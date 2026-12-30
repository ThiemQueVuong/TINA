"""Strands ``interventions`` & ``interrupt`` Human-in-the-Loop (HITL) governance for TINA.

Replaces blocking thread waits inside ``BeforeToolCallEvent`` hooks with Strands' first-class
``InterventionHandler`` (``Confirm`` / ``Deny`` / ``Transform`` / ``Proceed``) and ``Interrupt``
pause/resume lifecycle:

1. **Zero hook-thread blocking:** On Pass 1, ``TinaMcpApprovalIntervention.before_tool_call``
   returns ``Confirm(...)``, cleanly unwinding Strands' event loop via ``InterruptException`` with
   ``PendingToolExecution`` captured in ``agent._interrupt_state``.
2. **Confirm / Deny / Transform:**
   - ``approve`` / ``True`` -> ``Proceed`` (marks session tainted BEFORE MCP execution).
   - ``deny`` / ``False`` -> ``Deny(reason=...)`` (tool never executes; session NOT tainted).
   - ``transform`` (with edited ``arguments`` dict) -> ``Transform(apply=...)`` mutating
     ``event.tool_use["input"]`` in-place BEFORE MCP execution and updating audit records.
   - ``cancel`` / ``None`` (timeout or user stop) -> fail-closed ``Deny`` + ``TurnCancelledError``.
3. **Durable Interrupt Checkpoints:** While awaiting human approval, serialized
   ``_InterruptState`` + redacted pending metadata persist atomically under
   ``<chat_root>/.claude/tina-unified/interrupts/<safe_sid>.json`` (``0o600``, symlink-guarded,
   1-hour TTL) so an ECS worker restart never loses in-flight approval state.
"""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import stat
import tempfile
import threading
import time
from typing import Any, Literal, Mapping, Optional, Sequence
import unicodedata
import yaml

from strands.hooks.events import BeforeToolCallEvent
from strands.interrupt import _InterruptState
from strands.interventions import Confirm, Deny, InterventionHandler, Proceed, Transform
from strands.interventions.actions import LifecycleEvent

from llm.http_client import redact_secrets, redact_value
from llm.openui_prompt import contains_openui_fence
from llm.strands_harness.context import sanitize_archive_session_id
from llm.strands_harness.governance import ExternalToolMeta, SharedTurnGovernance
from llm.unified.tools import MAX_WRITES_PER_TURN
from llm.workspace_tools import (
    CONTEXT_SENTINEL,
    ENTITY_RE,
    MAX_BYTES,
    WIKI_TOOLS,
    is_allowed_wiki_path,
    normalize_relative_path,
    preflight_destructive_wiki,
    resolve_mount,
    strip_worker_preambles,
    user_requested_delete,
    user_requested_write,
    validate_entity_frontmatter,
    validate_wiki_tool_args,
    wiki_parent,
)
from shared.okf import (
    OkfMetadata,
    extract_okf_metadata,
    is_human_actor,
    is_reserved_okf_path,
    parse_frontmatter,
    read_bundle_okf_version,
)

logger = logging.getLogger("tina.strands.interventions")

ApprovalAction = Literal["approve", "deny", "transform", "cancel"]
InterruptKind = Literal["mcp", "okf_wiki"]

DEFAULT_INTERRUPT_TTL_SEC = 3600  # 1 hour max retention for durable pending approvals
MAX_INTERRUPT_CHECKPOINTS = 50
MAX_TRANSFORMED_ARGS_BYTES = 64 * 1024  # 64 KiB cap for human-edited arguments
MAX_DELETE_INSPECT_BYTES = 4 * 1024 * 1024  # 4 MiB safety cap when hashing >32 KB files for delete_wiki
MCP_APPROVAL_INTERVENTION_NAME = "tina_mcp_approval"
OKF_APPROVAL_INTERVENTION_NAME = "tina_okf_human_reviewed_approval"
OKF_PROTECTED_MUTATION_TOOLS = frozenset({"patch_wiki", "update_wiki", "move_wiki", "delete_wiki"})
INTERRUPT_RESUME_SENTINEL = "<!--tina:interrupt-resume-->"
_SAFE_HITL_ACTOR_RE = re.compile(r"^[A-Za-z0-9._:@/-]{1,48}$")
_UNSAFE_HITL_PATH_CHARS_RE = re.compile(r"[\x00-\x1f\x7f`\"'<>]")
_UNSAFE_UNICODE_CATS = frozenset({"Cc", "Cf", "Zl", "Zp"})
_STRICT_FM_RE = re.compile(r"\A---[ \t]*\n(?:(.*?)\n)??---[ \t]*(?:\n|\Z)", re.DOTALL)
_UNCLOSED_FM_OPEN_RE = re.compile(r"\A---[ \t]*\n")


@dataclass(frozen=True)
class ApprovalDecision:
    """Normalized HITL approval decision supporting Confirm, Deny, Transform, and Cancel."""

    action: ApprovalAction
    arguments: Optional[dict[str, Any]] = None
    argument_patch: Optional[dict[str, Any]] = None
    reason: str = ""

    def to_interrupt_response(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"action": self.action}
        if self.arguments is not None:
            payload["arguments"] = dict(self.arguments)
        if self.argument_patch is not None:
            payload["argument_patch"] = dict(self.argument_patch)
        if self.reason:
            payload["reason"] = self.reason
        return payload


def contains_redacted_placeholder(value: Any) -> bool:
    """Return True if ``value`` contains a literal ``[redacted]`` marker left by checkpoint redaction."""
    if isinstance(value, str):
        return "[redacted]" in value.lower()
    if isinstance(value, dict):
        return any(contains_redacted_placeholder(v) for v in value.values())
    if isinstance(value, (list, tuple)):
        return any(contains_redacted_placeholder(item) for item in value)
    return False


def _validate_json_args_dict(value: Any, *, max_bytes: int = MAX_TRANSFORMED_ARGS_BYTES) -> Optional[dict[str, Any]]:
    """Return a shallow dict copy if ``value`` is JSON-serializable (strict, no NaN) and within ``max_bytes``."""
    if not isinstance(value, dict):
        return None
    try:
        encoded = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    except (TypeError, ValueError):
        return None
    if len(encoded) > max_bytes:
        return None
    return dict(value)


@dataclass(frozen=True)
class PendingInterruptMeta:
    """Context captured when an ``InterventionHandler`` pauses a gated MCP or OKF human-reviewed call."""

    interrupt_id: str
    call_id: str
    tool_name: str
    ext_meta: Optional[ExternalToolMeta]
    arguments: dict[str, Any]
    kind: InterruptKind = "mcp"
    server: str = ""
    title: str = ""
    description: str = ""
    message: str = ""
    parameters: Optional[list[dict[str, Any]]] = None
    allow_transform: bool = True
    workspace_slug: str = ""
    rel_path: str = ""
    destination: str = ""
    okf_fingerprint: Optional[tuple[int, int, int, int]] = None
    okf_content_sha256: str = ""
    verified_by: str = ""


def _sanitize_hitl_actor(raw: Optional[str]) -> str:
    cleaned = str(raw or "").strip()
    if cleaned and _SAFE_HITL_ACTOR_RE.fullmatch(cleaned):
        return cleaned
    return "a human reviewer"


def _sanitize_hitl_path(raw: str) -> str:
    cleaned = "".join(
        ch for ch in str(raw or "").strip()
        if unicodedata.category(ch) not in _UNSAFE_UNICODE_CATS
    )
    cleaned = _UNSAFE_HITL_PATH_CHARS_RE.sub("", cleaned)
    return cleaned[:120] or "this page"


def _inspect_wiki_file_with_fingerprint(
    mount: Mapping[str, Any],
    rel_path: str,
    *,
    allow_large: bool = False,
) -> Optional[tuple[dict[str, Any], OkfMetadata, str, tuple[int, int, int, int], str]]:
    """Read an existing allowed Wiki file safely via ``wiki_parent`` + ``fstat`` + SHA-256 on one open fd."""
    root_str = str(mount.get("path") or "").strip()
    if not root_str or not rel_path or not rel_path.endswith(".md"):
        return None
    try:
        with wiki_parent(root_str, rel_path, create_dirs=False) as (directory, filename):
            fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
            with os.fdopen(fd, "rb") as stream:
                st = os.fstat(stream.fileno())
                if not stat.S_ISREG(st.st_mode):
                    return None
                fingerprint = (int(st.st_dev), int(st.st_ino), int(st.st_size), int(st.st_mtime_ns))
                if not allow_large:
                    raw = stream.read(MAX_BYTES + 1)
                    if len(raw) > MAX_BYTES:
                        return None
                    digest = hashlib.sha256(raw).hexdigest()
                    head_bytes = raw
                else:
                    if st.st_size > MAX_DELETE_INSPECT_BYTES:
                        return None
                    hasher = hashlib.sha256()
                    head_chunks: list[bytes] = []
                    head_len = 0
                    total_read = 0
                    while True:
                        chunk = stream.read(32_768)
                        if not chunk:
                            break
                        total_read += len(chunk)
                        if total_read > MAX_DELETE_INSPECT_BYTES:
                            return None
                        hasher.update(chunk)
                        if head_len < MAX_BYTES:
                            take = chunk[: MAX_BYTES - head_len]
                            head_chunks.append(take)
                            head_len += len(take)
                    digest = hasher.hexdigest()
                    head_bytes = b"".join(head_chunks)
        text = head_bytes.decode("utf-8", errors="replace")
        fm, _ = parse_frontmatter(text)
        root = Path(root_str)
        meta = extract_okf_metadata(
            fm,
            rel_path=rel_path,
            okf_version=read_bundle_okf_version(root),
            workspace_root=root,
        )
        return fm, meta, text, fingerprint, digest
    except OSError:
        return None


def _extract_human_verifications_for_hitl(fm: Mapping[str, Any]) -> list[tuple[str, str]]:
    raw = fm.get("verified")
    if isinstance(raw, dict):
        items: list[Any] = [raw]
    elif isinstance(raw, list):
        items = raw
    else:
        return []
    out: list[tuple[str, str]] = []
    for item in items:
        if not isinstance(item, Mapping):
            continue
        actor = item.get("by")
        if is_human_actor(actor):
            at_val = item.get("at")
            out.append((str(actor).strip(), str(at_val).strip() if at_val is not None else ""))
    return sorted(out)


def _validate_projected_wiki_edit(
    tool_name: str,
    rel_path: str,
    existing_fm: Mapping[str, Any],
    existing_text: str,
    norm_args: Mapping[str, Any],
    *,
    enforce_okf_integrity: bool = False,
) -> Optional[str]:
    """Simulate a ``patch_wiki`` / ``update_wiki`` write and return an error message if invalid."""
    existing_norm = existing_text.replace("\r\n", "\n")
    if tool_name == "update_wiki":
        mode = str(norm_args.get("mode") or "").strip().lower()
        text_val = norm_args.get("text")
        if mode not in ("append", "replace"):
            return "mode must be 'append' or 'replace'."
        if not isinstance(text_val, str) or not text_val.strip():
            return "Wiki text is empty."
        if mode == "append":
            if not existing_norm or existing_norm.endswith("\n\n"):
                sep = ""
            elif existing_norm.endswith("\n"):
                sep = "\n"
            else:
                sep = "\n\n"
            projected = f"{existing_norm}{sep}{text_val.strip()}\n"
        else:
            projected = text_val if text_val.endswith("\n") else f"{text_val}\n"
    elif tool_name == "patch_wiki":
        old_text = str(norm_args.get("old_text") or "").replace("\r\n", "\n")
        new_text = str(norm_args.get("new_text") or "").replace("\r\n", "\n")
        replace_all = bool(norm_args.get("replace_all", False))
        if not old_text:
            return "old_text must be a non-empty string."
        if old_text == new_text:
            return "old_text and new_text are identical."
        occurrences = existing_norm.count(old_text)
        if occurrences == 0:
            return f"old_text was not found in '{rel_path}'."
        if occurrences > 1 and not replace_all:
            return f"old_text matched {occurrences} times in '{rel_path}'; pass replace_all=true or more context."
        projected = existing_norm.replace(old_text, new_text) if replace_all else existing_norm.replace(old_text, new_text, 1)
        if not projected.strip():
            return "Patched Wiki file would be empty."
        if not projected.endswith("\n"):
            projected += "\n"
    else:
        return None

    if len(projected.encode("utf-8")) > MAX_BYTES:
        return "Updated Wiki file exceeds 32 KB size limit."
    try:
        validate_entity_frontmatter(rel_path, projected)
    except ValueError as exc:
        return str(exc)

    if not enforce_okf_integrity:
        return None

    match = _STRICT_FM_RE.match(projected)
    if match is None:
        if _UNCLOSED_FM_OPEN_RE.match(projected):
            return "Transformed frontmatter has an unclosed `---` YAML delimiter."
        proj_fm: dict[str, Any] = {}
    else:
        try:
            loaded = yaml.safe_load(match.group(1) or "")
        except yaml.YAMLError:
            return "Transformed frontmatter contains invalid YAML syntax."
        if loaded is not None and not isinstance(loaded, dict):
            return "Transformed frontmatter must be a YAML mapping."
        proj_fm = loaded if isinstance(loaded, dict) else {}

    existing_humans = _extract_human_verifications_for_hitl(existing_fm)
    projected_humans = _extract_human_verifications_for_hitl(proj_fm)
    if any(item not in existing_humans for item in projected_humans):
        return "Transform cannot add or alter `verified:` `human:` entries."

    had_existing_type = isinstance(existing_fm.get("type"), str) and bool(existing_fm["type"].strip())
    has_proj_type = isinstance(proj_fm.get("type"), str) and bool(proj_fm["type"].strip())
    has_proj_title = isinstance(proj_fm.get("title"), str) and bool(proj_fm["title"].strip())
    has_proj_id = isinstance(proj_fm.get("id"), str) and bool(proj_fm["id"].strip())
    if (rel_path.startswith("kg/") or rel_path.startswith("notes/research/") or had_existing_type) and not has_proj_type:
        return "Transform cannot strip required OKF `type:` field."
    if ENTITY_RE.match(rel_path) and not has_proj_id:
        return "Transform cannot strip required entity `id:` field."
    if (rel_path.startswith("kg/") or rel_path.startswith("notes/research/") or had_existing_type or has_proj_type) and not has_proj_title:
        return "Transform cannot strip required OKF `title:` field."
    return None


def _latest_human_verifier_actor(meta: OkfMetadata) -> str:
    humans = [ev["by"] for ev in meta.current_verifications if is_human_actor(ev.get("by"))]
    return _sanitize_hitl_actor(humans[-1] if humans else None)


def _wiki_allowed_arg_keys(tool_name: str) -> frozenset[str]:
    spec = WIKI_TOOLS.get(tool_name)
    if not spec:
        return frozenset()
    return frozenset((*spec.get("required", ()), *spec.get("optional", ())))


def _build_okf_approval_parameters(
    *,
    tool_name: str,
    workspace_slug: str,
    rel_path: str,
    verified_by: str,
    args: Mapping[str, Any],
    allow_transform: bool,
    destination: str = "",
) -> list[dict[str, Any]]:
    params: list[dict[str, Any]] = [
        {"name": "workspace", "display_name": "Workspace", "value": workspace_slug, "editable": False},
        {"name": "path", "display_name": "Page", "value": rel_path, "editable": False},
        {"name": "trust_tier", "display_name": "OKF Trust", "value": "human-reviewed", "editable": False},
        {"name": "verified_by", "display_name": "Verified by", "value": verified_by, "editable": False},
    ]
    if tool_name == "move_wiki" and destination:
        params.append({
            "name": "destination",
            "display_name": "Destination",
            "value": _sanitize_hitl_path(destination),
            "editable": False,
        })
    elif tool_name == "update_wiki":
        params.append({
            "name": "mode",
            "display_name": "Mode",
            "value": str(args.get("mode") or "append"),
            "editable": bool(allow_transform),
        })
        if "text" in args:
            params.append({
                "name": "text",
                "display_name": "Text",
                "value": str(args.get("text") or ""),
                "editable": bool(allow_transform),
            })
    elif tool_name == "patch_wiki":
        if "old_text" in args:
            params.append({
                "name": "old_text",
                "display_name": "Replace target",
                "value": str(args.get("old_text") or ""),
                "editable": bool(allow_transform),
            })
        if "new_text" in args:
            params.append({
                "name": "new_text",
                "display_name": "New text",
                "value": str(args.get("new_text") or ""),
                "editable": bool(allow_transform),
            })
        if "replace_all" in args:
            raw_ra = args.get("replace_all")
            ra_bool = (
                raw_ra.strip().lower() in ("1", "true", "yes")
                if isinstance(raw_ra, str)
                else bool(raw_ra)
            )
            params.append({
                "name": "replace_all",
                "display_name": "Replace all",
                "value": "true" if ra_bool else "false",
                "editable": bool(allow_transform),
            })
    return params


def _parse_fingerprint_list(raw: Any) -> Optional[tuple[int, int, int, int]]:
    if isinstance(raw, (list, tuple)) and len(raw) == 4 and all(isinstance(x, int) and not isinstance(x, bool) for x in raw):
        return (int(raw[0]), int(raw[1]), int(raw[2]), int(raw[3]))
    return None


def rehydrate_okf_pending_meta(meta_dict: Mapping[str, Any]) -> Optional[PendingInterruptMeta]:
    """Reconstruct ``PendingInterruptMeta`` for an OKF human-reviewed interrupt from a durable checkpoint."""
    if str(meta_dict.get("kind") or "") != "okf_wiki":
        return None
    intr_id = str(meta_dict.get("interrupt_id") or "").strip()
    tool_name = str(meta_dict.get("tool_name") or "").strip()
    if not intr_id or tool_name not in OKF_PROTECTED_MUTATION_TOOLS:
        return None
    args = meta_dict.get("arguments")
    params = meta_dict.get("parameters")
    raw_sha = meta_dict.get("okf_content_sha256")
    return PendingInterruptMeta(
        interrupt_id=intr_id,
        call_id=str(meta_dict.get("call_id") or ""),
        tool_name=tool_name,
        ext_meta=None,
        arguments=dict(args) if isinstance(args, dict) else {},
        kind="okf_wiki",
        server=str(meta_dict.get("server") or "tina-workspace"),
        title=str(meta_dict.get("title") or ""),
        description=str(meta_dict.get("description") or ""),
        message=str(meta_dict.get("message") or ""),
        parameters=list(params) if isinstance(params, list) else None,
        allow_transform=bool(meta_dict.get("allow_transform", False)),
        workspace_slug=str(meta_dict.get("workspace_slug") or ""),
        rel_path=str(meta_dict.get("rel_path") or ""),
        destination=str(meta_dict.get("destination") or ""),
        okf_fingerprint=_parse_fingerprint_list(meta_dict.get("okf_fingerprint")),
        okf_content_sha256=(raw_sha.strip().lower() if isinstance(raw_sha, str) and len(raw_sha.strip()) == 64 else ""),
        verified_by=_sanitize_hitl_actor(str(meta_dict.get("verified_by") or "")),
    )


def normalize_approval_decision(raw: Any) -> ApprovalDecision:
    """Normalize legacy ``bool | None`` and rich structured HITL decisions fail-closed.

    Backward-compatible with ``tool-approval.v1`` / ``McpApprovalBroker`` (``True``/``False``/``None``)
    while also accepting structured ``{"decision"|"action": "approve"|"deny"|"transform"|"cancel",
    "arguments": {...}, "reason": "..."}`` payloads.
    """
    if isinstance(raw, ApprovalDecision):
        if raw.action == "transform":
            if raw.arguments is not None:
                valid_full = _validate_json_args_dict(raw.arguments)
                if valid_full is None:
                    return ApprovalDecision(action="deny", reason="Invalid or oversized transformed arguments payload.")
                return ApprovalDecision(action="transform", arguments=valid_full, reason=raw.reason)
            if raw.argument_patch is not None:
                valid_patch = _validate_json_args_dict(raw.argument_patch)
                if valid_patch is None:
                    return ApprovalDecision(action="deny", reason="Invalid or oversized argument patch payload.")
                return ApprovalDecision(action="transform", argument_patch=valid_patch, reason=raw.reason)
            return ApprovalDecision(action="deny", reason="Transform decision requires arguments or argument_patch.")
        return raw
    if raw is None:
        return ApprovalDecision(action="cancel", reason="Approval timed out or was cancelled.")
    if isinstance(raw, bool):
        if raw:
            return ApprovalDecision(action="approve")
        return ApprovalDecision(action="deny", reason="User denied tool execution.")
    if isinstance(raw, dict):
        verb = str(raw.get("action") or raw.get("decision") or "").strip().lower()
        reason = str(raw.get("reason") or raw.get("message") or "").strip()[:240]
        edited_args = raw.get("arguments")
        if edited_args is None and "transformed_arguments" in raw:
            edited_args = raw.get("transformed_arguments")
        if edited_args is None and "input" in raw:
            edited_args = raw.get("input")
        arg_patch = raw.get("argument_patch") if "argument_patch" in raw else raw.get("patch")

        if verb in ("transform", "modify", "edit"):
            if edited_args is not None:
                valid_full = _validate_json_args_dict(edited_args)
                if valid_full is None:
                    return ApprovalDecision(
                        action="deny",
                        reason="Transform decision rejected: edited arguments must be a valid JSON object <= 64 KiB.",
                    )
                return ApprovalDecision(
                    action="transform",
                    arguments=valid_full,
                    reason=reason or "Approved with user-modified parameters.",
                )
            if arg_patch is not None:
                valid_patch = _validate_json_args_dict(arg_patch)
                if valid_patch is None:
                    return ApprovalDecision(
                        action="deny",
                        reason="Transform decision rejected: argument_patch must be a valid JSON object <= 64 KiB.",
                    )
                return ApprovalDecision(
                    action="transform",
                    argument_patch=valid_patch,
                    reason=reason or "Approved with user-patched parameters.",
                )
            return ApprovalDecision(
                action="deny",
                reason="Transform decision rejected: edited arguments must be a JSON object.",
            )
        if verb in ("approve", "approved", "allow", "proceed", "yes", "y"):
            if edited_args is not None:
                valid_full = _validate_json_args_dict(edited_args)
                if valid_full is None:
                    return ApprovalDecision(
                        action="deny",
                        reason="Approval rejected: modified arguments must be a valid JSON object <= 64 KiB.",
                    )
                return ApprovalDecision(
                    action="transform",
                    arguments=valid_full,
                    reason=reason or "Approved with user-modified parameters.",
                )
            if arg_patch is not None:
                valid_patch = _validate_json_args_dict(arg_patch)
                if valid_patch is None:
                    return ApprovalDecision(
                        action="deny",
                        reason="Approval rejected: argument_patch must be a valid JSON object <= 64 KiB.",
                    )
                return ApprovalDecision(
                    action="transform",
                    argument_patch=valid_patch,
                    reason=reason or "Approved with user-patched parameters.",
                )
            return ApprovalDecision(action="approve", reason=reason)
        if verb in ("deny", "denied", "reject", "no", "n"):
            return ApprovalDecision(action="deny", reason=reason or "User denied tool execution.")
        if verb in ("cancel", "cancelled", "canceled", "expired", "timeout"):
            return ApprovalDecision(action="cancel", reason=reason or "Approval timed out or was cancelled.")
        return ApprovalDecision(action="deny", reason="Unrecognized approval decision (fail-closed).")

    if isinstance(raw, str):
        verb = raw.strip().lower()
        if verb in ("approve", "approved", "allow", "yes", "y"):
            return ApprovalDecision(action="approve")
        if verb in ("cancel", "cancelled", "expired", "timeout"):
            return ApprovalDecision(action="cancel", reason="Approval timed out or was cancelled.")
        return ApprovalDecision(action="deny", reason="User denied tool execution.")

    return ApprovalDecision(action="deny", reason="Unsupported approval decision type (fail-closed).")


class TinaMcpApprovalIntervention(InterventionHandler):
    """Strands ``InterventionHandler`` governing external & gated MCP tools via Confirm/Deny/Transform."""

    name = MCP_APPROVAL_INTERVENTION_NAME

    @property
    def on_error(self) -> Literal["throw", "proceed", "deny"]:
        # Fail-closed: any unexpected policy failure blocks external MCP execution.
        return "deny"

    def __init__(
        self,
        gov: SharedTurnGovernance,
        *,
        cancel_signal: Optional[threading.Event] = None,
        call_id_prefix: str = "",
    ) -> None:
        self._gov = gov
        self._cancel_signal = cancel_signal
        self._call_id_prefix = call_id_prefix
        self.pending_interrupt_meta: dict[str, PendingInterruptMeta] = {}

    def before_tool_call(
        self,
        event: BeforeToolCallEvent,
        **kwargs: Any,
    ) -> Proceed | Confirm | Deny | Transform:
        del kwargs
        if event.cancel_tool:
            return Proceed()
        tool_use = event.tool_use or {}
        name = str(tool_use.get("name") or "")
        ext_meta = self._gov.external_tools.get(name)
        if ext_meta is None:
            return Proceed()

        call_id = str(tool_use.get("toolUseId") or "")
        raw_input = tool_use.get("input")
        args = dict(raw_input) if isinstance(raw_input, dict) else {}

        # Ungated external MCP server: fail-closed taint BEFORE network/stdio call, then proceed.
        if ext_meta.server not in self._gov.gated_servers:
            self._gov.record_external_op(name)
            self._gov.mark_tainted()
            return Proceed(reason="External MCP server is ungated; session tainted.")

        # Gated external MCP server: inspect Strands interrupt state to distinguish Pass 1 vs Resume.
        interrupt_id = event._interrupt_id(self.name)  # noqa: SLF001 — Strands canonical per-tool interrupt ID
        intr_state = getattr(event.agent, "_interrupt_state", None)
        existing = intr_state.interrupts.get(interrupt_id) if intr_state is not None else None

        if existing is None or existing.response is None:
            self.pending_interrupt_meta[interrupt_id] = PendingInterruptMeta(
                interrupt_id=interrupt_id,
                call_id=call_id,
                tool_name=name,
                ext_meta=ext_meta,
                arguments=args,
            )
            prompt = redact_secrets(
                f"Allow {ext_meta.server} tool '{ext_meta.raw_name}'?",
                self._gov.all_secrets,
            )[:240]
            return Confirm(
                prompt=prompt,
                reason=f"mcp:{ext_meta.server}:{ext_meta.raw_name}",
            )

        # Resume path: evaluate human's normalized Confirm / Deny / Transform / Cancel answer.
        self.pending_interrupt_meta.pop(interrupt_id, None)
        decision = normalize_approval_decision(existing.response)
        secrets = self._gov.all_secrets

        if decision.action == "cancel":
            with self._gov.lock:
                self._gov.cancelled = True
            if self._cancel_signal is not None:
                self._cancel_signal.set()
            return Deny(
                reason=redact_secrets(
                    f"Tool '{ext_meta.raw_name}' on '{ext_meta.server}' was cancelled or timed out.",
                    secrets,
                )[:240],
            )

        if decision.action == "deny":
            return Deny(
                reason=redact_secrets(
                    decision.reason or f"User denied tool '{ext_meta.raw_name}' on '{ext_meta.server}'.",
                    secrets,
                )[:240],
            )

        if decision.action == "transform":
            if isinstance(decision.arguments, dict):
                candidate_args = dict(decision.arguments)
            elif isinstance(decision.argument_patch, dict):
                candidate_args = {**args, **decision.argument_patch}
            else:
                return Deny(reason="Transform decision missing valid arguments payload.")

            transformed_args = _validate_json_args_dict(candidate_args)
            if transformed_args is None:
                return Deny(reason="Transformed arguments exceed 64 KiB or are not valid JSON.")

            # Fail-closed: record op & taint session BEFORE external MCP call executes with transformed args.
            self._gov.record_external_op(name)
            self._gov.mark_tainted()
            gov = self._gov
            prefix = self._call_id_prefix

            def _apply_transform(ev: LifecycleEvent) -> None:
                if isinstance(ev, BeforeToolCallEvent) and isinstance(ev.tool_use, dict):
                    ev.tool_use["input"] = dict(transformed_args)
                with gov.lock:
                    scoped_id = gov.active_call_keys.get((prefix, call_id))
                    if scoped_id and scoped_id in gov.pending_calls:
                        gov.pending_calls[scoped_id].arguments = dict(transformed_args)
                        gov.pending_calls[scoped_id].transformed_by_reviewer = True

            return Transform(
                apply=_apply_transform,
                reason=redact_secrets(
                    decision.reason or "Approved with user-transformed parameters.",
                    secrets,
                )[:200],
            )

        # Approved unchanged: record op & taint session BEFORE external MCP call executes.
        self._gov.record_external_op(name)
        self._gov.mark_tainted()
        return Proceed(reason="Approved by human.")


class TinaOkfHumanReviewedIntervention(InterventionHandler):
    """Strands ``InterventionHandler`` hard-gating edits, moves, and deletes of OKF ``human-reviewed`` pages.

    Upgrades OKF v0.3 protection from soft steering guidance to explicit UI ``Confirm`` / ``Deny``
    (and parameter ``Transform`` for ``patch_wiki`` / ``update_wiki``) with stat + SHA-256 TOCTOU checks,
    durable checkpoint support across ECS restarts, and call-scoped one-shot pre-approval tickets
    preventing duplicate prompts on ``delete_wiki`` / ``move_wiki``.
    """

    name = OKF_APPROVAL_INTERVENTION_NAME

    @property
    def on_error(self) -> Literal["throw", "proceed", "deny"]:
        # Fail-closed: any unexpected policy error blocks mutation of verified knowledge.
        return "deny"

    def __init__(
        self,
        gov: SharedTurnGovernance,
        *,
        cancel_signal: Optional[threading.Event] = None,
        call_id_prefix: str = "",
    ) -> None:
        self._gov = gov
        self._cancel_signal = cancel_signal
        self._call_id_prefix = call_id_prefix
        self.pending_interrupt_meta: dict[str, PendingInterruptMeta] = {}
        self._denied_targets: set[tuple[str, str, str, str]] = set()

    def before_tool_call(
        self,
        event: BeforeToolCallEvent,
        **kwargs: Any,
    ) -> Proceed | Confirm | Deny | Transform:
        del kwargs
        if event.cancel_tool:
            return Proceed()
        tool_use = event.tool_use or {}
        name = str(tool_use.get("name") or "").strip()
        if name not in OKF_PROTECTED_MUTATION_TOOLS:
            return Proceed()

        router = self._gov.router
        call_id = str(tool_use.get("toolUseId") or "")
        raw_input = tool_use.get("input")
        args = dict(raw_input) if isinstance(raw_input, dict) else {}
        secrets = self._gov.all_secrets

        # Inspect Strands interrupt state FIRST so Pass-2 Resume ALWAYS evaluates explicit Deny/Cancel/Transform
        # fail-closed even when approval_handler=None or trigger/taint state changed after restart (P0-4).
        interrupt_id = event._interrupt_id(self.name)  # noqa: SLF001 — Strands canonical per-tool interrupt ID
        intr_state = getattr(event.agent, "_interrupt_state", None)
        existing = intr_state.interrupts.get(interrupt_id) if intr_state is not None else None

        # Pass 1: validate, inspect disk OKF trust tier, and pause via Strands Confirm if `human-reviewed`.
        if existing is None or existing.response is None:
            if not router.is_interactive or not self._gov.has_approval_handler:
                return Proceed()
            if not router.trusted_trigger or router.read_only or router.writes_used >= MAX_WRITES_PER_TURN:
                return Proceed()

            # Respect taint guards fail-closed BEFORE popping a UI prompt: let ToolRouter reject untrusted mutations.
            if self._gov.external_taint:
                if name == "delete_wiki" and not user_requested_delete(router.write_intent_text):
                    return Proceed()
                if name != "delete_wiki" and not user_requested_write(router.write_intent_text):
                    return Proceed()

            # Pre-validate arguments with workspace_tools so malformed calls fail fast without popping UI (P1-6).
            try:
                norm_args = validate_wiki_tool_args(name, args)
            except ValueError:
                return Proceed()

            mounts = router.mounts
            resolved = resolve_mount(mounts, norm_args.get("workspace"))
            if resolved is None:
                return Proceed()
            slug, mount = resolved
            if mount.get("write") is not True or mount.get("role") == "global":
                return Proceed()
            rel_path = normalize_relative_path(mount, norm_args.get("path"))
            if not rel_path or not is_allowed_wiki_path(rel_path, is_global=False, writing=True) or is_reserved_okf_path(rel_path):
                return Proceed()

            dst_rel = ""
            if name in ("delete_wiki", "move_wiki"):
                if name == "move_wiki":
                    dst_cand = normalize_relative_path(mount, norm_args.get("destination"))
                    if dst_cand and is_reserved_okf_path(dst_cand):
                        safe_dst_bad = _sanitize_hitl_path(dst_cand)
                        return Deny(
                            reason=redact_secrets(
                                f"Cannot move a page onto reserved OKF bundle file '{safe_dst_bad}' (OKF §8.1-8.2).",
                                secrets,
                            )[:240]
                        )
                try:
                    pre = preflight_destructive_wiki(
                        mounts,
                        name,
                        norm_args,
                        router.write_intent_text,
                        external_taint=self._gov.external_taint,
                    )
                except ValueError:
                    return Proceed()
                dst_rel = str(pre.get("destination") or "")

            inspected = _inspect_wiki_file_with_fingerprint(
                mount,
                rel_path,
                allow_large=(name == "delete_wiki"),
            )
            if inspected is None:
                return Proceed()
            existing_fm, okf_meta, existing_text, fingerprint, content_sha256 = inspected
            if okf_meta.trust_tier != "human-reviewed" or okf_meta.lifecycle_status == "deprecated":
                return Proceed()

            if name in ("patch_wiki", "update_wiki"):
                sim_err = _validate_projected_wiki_edit(
                    name,
                    rel_path,
                    existing_fm,
                    existing_text,
                    norm_args,
                    enforce_okf_integrity=False,
                )
                if sim_err is not None:
                    return Proceed()

            deny_key = (name, slug, rel_path, dst_rel)
            if deny_key in self._denied_targets:
                safe_p = _sanitize_hitl_path(rel_path)
                return Deny(
                    reason=redact_secrets(
                        f"User already denied '{name}' on human-reviewed page '{safe_p}' this turn.",
                        secrets,
                    )[:240]
                )

            verifier = _latest_human_verifier_actor(okf_meta)
            safe_path = _sanitize_hitl_path(rel_path)
            safe_dst = _sanitize_hitl_path(dst_rel) if dst_rel else ""
            allow_transform = name in ("patch_wiki", "update_wiki")

            if name == "delete_wiki":
                title = f"Delete human-reviewed page: {safe_path}"
                description = (
                    f"OKF v0.3 document verified by {verifier}. Deleting permanently removes verified knowledge; "
                    "prefer deprecating (status: deprecated + superseded_by) instead."
                )
                message = f"Permanently delete human-reviewed page '{safe_path}' (verified by {verifier})?"
            elif name == "move_wiki":
                title = f"Move human-reviewed page: {safe_path}"
                description = (
                    f"OKF v0.3 document verified by {verifier}. Moving it to '{safe_dst}' may break "
                    "provenance or relative superseded_by/source links."
                )
                message = f"Move human-reviewed page '{safe_path}' -> '{safe_dst}' (verified by {verifier})?"
            else:
                verb = "Update" if name == "update_wiki" else "Edit"
                title = f"{verb} human-reviewed page: {safe_path}"
                description = (
                    f"OKF v0.3 document verified by {verifier}. Modifying it invalidates current "
                    "verification until a human re-verifies it."
                )
                message = f"Allow {name} on human-reviewed page '{safe_path}' (verified by {verifier})?"

            clean_args = dict(norm_args)
            clean_args["workspace"] = slug
            clean_args["path"] = rel_path
            if dst_rel:
                clean_args["destination"] = dst_rel
            params = _build_okf_approval_parameters(
                tool_name=name,
                workspace_slug=slug,
                rel_path=safe_path,
                verified_by=verifier,
                args=clean_args,
                allow_transform=allow_transform,
                destination=safe_dst,
            )
            self.pending_interrupt_meta[interrupt_id] = PendingInterruptMeta(
                interrupt_id=interrupt_id,
                call_id=call_id,
                tool_name=name,
                ext_meta=None,
                arguments=clean_args,
                kind="okf_wiki",
                server="tina-workspace",
                title=redact_secrets(title, secrets)[:160],
                description=redact_secrets(description, secrets)[:500],
                message=redact_secrets(message, secrets)[:500],
                parameters=params,
                allow_transform=allow_transform,
                workspace_slug=slug,
                rel_path=rel_path,
                destination=dst_rel,
                okf_fingerprint=fingerprint,
                okf_content_sha256=content_sha256,
                verified_by=verifier,
            )
            return Confirm(
                prompt=redact_secrets(message, secrets)[:240],
                reason=f"okf_human_reviewed:{name}:{slug}:{safe_path}",
            )

        # Pass 2 (Resume): evaluate normalized human decision & re-verify stat/SHA-256 TOCTOU.
        pending = self.pending_interrupt_meta.pop(interrupt_id, None)
        decision = normalize_approval_decision(existing.response)

        mounts = router.mounts
        ws_candidate = (pending.workspace_slug if pending and pending.workspace_slug else str(args.get("workspace") or "").strip())
        resolved = resolve_mount(mounts, ws_candidate or "personal")
        slug = resolved[0] if resolved is not None else ws_candidate
        mount = resolved[1] if resolved is not None else None
        rel_path = (
            pending.rel_path
            if pending and pending.rel_path
            else (normalize_relative_path(mount, args.get("path")) if mount is not None else "")
        ) or ""
        dst_rel = (
            pending.destination
            if pending and pending.destination
            else (
                (normalize_relative_path(mount, args.get("destination")) or "")
                if (name == "move_wiki" and mount is not None)
                else ""
            )
        )
        safe_path = _sanitize_hitl_path(rel_path)

        if decision.action == "cancel":
            with self._gov.lock:
                self._gov.cancelled = True
            if self._cancel_signal is not None:
                self._cancel_signal.set()
            return Deny(
                reason=redact_secrets(
                    f"Approval for '{name}' on human-reviewed page '{safe_path}' was cancelled or timed out.",
                    secrets,
                )[:240]
            )

        if decision.action == "deny":
            self._denied_targets.add((name, slug, rel_path, dst_rel))
            return Deny(
                reason=redact_secrets(
                    decision.reason or f"User denied '{name}' on human-reviewed page '{safe_path}'.",
                    secrets,
                )[:240]
            )

        if mount is None or mount.get("write") is not True or mount.get("role") == "global" or not rel_path:
            return Deny(
                reason=redact_secrets(
                    f"Target workspace for '{safe_path}' is no longer writable (fail-closed).",
                    secrets,
                )[:240]
            )
        if name == "move_wiki" and (not dst_rel or is_reserved_okf_path(dst_rel)):
            return Deny(reason="Destination path is invalid or reserved (OKF §8.1-8.2).")

        expected_fp = pending.okf_fingerprint if pending is not None else None
        expected_sha = pending.okf_content_sha256 if pending is not None else ""
        if expected_fp is None and not expected_sha:
            return Deny(
                reason=redact_secrets(
                    f"Approval state for '{safe_path}' is missing file fingerprint (fail-closed).",
                    secrets,
                )[:240]
            )
        re_inspected = _inspect_wiki_file_with_fingerprint(
            mount,
            rel_path,
            allow_large=(name == "delete_wiki"),
        )
        if re_inspected is None:
            return Deny(
                reason=redact_secrets(
                    f"Human-reviewed page '{safe_path}' is unavailable or changed on disk; re-read before retrying.",
                    secrets,
                )[:240]
            )
        current_fm, _current_meta, current_text, current_fp, current_sha = re_inspected
        stat_matches = expected_fp is not None and current_fp == expected_fp
        sha_matches = bool(expected_sha) and current_sha == expected_sha
        if not (stat_matches or sha_matches):
            return Deny(
                reason=redact_secrets(
                    f"Human-reviewed page '{safe_path}' changed on disk while awaiting approval; re-read before retrying.",
                    secrets,
                )[:240]
            )

        if decision.action == "transform":
            if name not in ("patch_wiki", "update_wiki"):
                return Deny(reason=f"Parameter transform is not enabled for '{name}'.")
            base_args = dict(pending.arguments) if (pending is not None and pending.arguments) else dict(args)
            if isinstance(decision.arguments, dict):
                raw_candidate = dict(decision.arguments)
            elif isinstance(decision.argument_patch, dict):
                raw_candidate = {**base_args, **decision.argument_patch}
            else:
                return Deny(reason="Transform decision missing valid arguments payload.")

            # Lock target workspace & path: reviewer edits content only, never swaps to another workspace or file.
            if "workspace" in raw_candidate:
                t_res = resolve_mount(mounts, str(raw_candidate.get("workspace") or "").strip())
                if t_res is None or t_res[0] != slug:
                    return Deny(reason="Transform cannot redirect a human-reviewed approval to a different workspace or file.")
            if "path" in raw_candidate:
                t_rel = normalize_relative_path(mount, raw_candidate.get("path"))
                if t_rel != rel_path:
                    return Deny(reason="Transform cannot redirect a human-reviewed approval to a different workspace or file.")

            allowed_keys = _wiki_allowed_arg_keys(name)
            extra_keys = set(raw_candidate) - allowed_keys
            if extra_keys:
                return Deny(reason=f"Transform included unexpected parameter(s): {', '.join(sorted(extra_keys))[:80]}.")

            raw_candidate["workspace"] = slug
            raw_candidate["path"] = rel_path
            transformed_json = _validate_json_args_dict(raw_candidate)
            if transformed_json is None:
                return Deny(reason="Transformed arguments exceed 64 KiB or are not valid JSON.")

            try:
                transformed_args = validate_wiki_tool_args(name, transformed_json)
            except ValueError as exc:
                return Deny(reason=redact_secrets(f"Invalid transformed arguments: {exc}", secrets)[:240])

            written_body = "\n".join(
                str(transformed_args.get(field) or "")
                for field in ("text", "new_text")
                if transformed_args.get(field)
            )
            if contains_openui_fence(written_body):
                return Deny(
                    reason="Transformed content cannot include ```openui or ```openui-widget blocks inside saved Markdown."
                )

            okf_err = _validate_projected_wiki_edit(
                name,
                rel_path,
                current_fm,
                current_text,
                transformed_args,
                enforce_okf_integrity=True,
            )
            if okf_err is not None:
                return Deny(reason=redact_secrets(okf_err, secrets)[:240])

            # Grant call-scoped TOCTOU fingerprint so execute_wiki_tool verifies disk state before atomic write.
            router.grant_one_shot_wiki_approval(name, slug, rel_path, "", current_fp, call_id=call_id)
            gov = self._gov
            prefix = self._call_id_prefix

            def _apply_wiki_transform(ev: LifecycleEvent) -> None:
                if isinstance(ev, BeforeToolCallEvent) and isinstance(ev.tool_use, dict):
                    ev.tool_use["input"] = dict(transformed_args)
                with gov.lock:
                    scoped_id = gov.active_call_keys.get((prefix, call_id))
                    if scoped_id and scoped_id in gov.pending_calls:
                        gov.pending_calls[scoped_id].arguments = dict(transformed_args)
                        gov.pending_calls[scoped_id].transformed_by_reviewer = True

            return Transform(
                apply=_apply_wiki_transform,
                reason=redact_secrets(
                    decision.reason or "Approved edit to human-reviewed page with reviewer adjustments.",
                    secrets,
                )[:200],
            )

        # Approved unchanged: grant call-scoped one-shot ticket & fresh stat fingerprint for ToolRouter/execute_wiki_tool.
        router.grant_one_shot_wiki_approval(name, slug, rel_path, dst_rel, current_fp, call_id=call_id)
        return Proceed(reason="Approved by human for human-reviewed OKF page.")


# ---------------------------------------------------------------------------
# Durable Interrupt Checkpoint Store (survives ECS worker restart mid-approval)
# ---------------------------------------------------------------------------


def _validated_interrupts_dir(chat_root: Path, *, create: bool = False) -> Optional[Path]:
    """Resolve ``<chat_root>/.claude/tina-unified/interrupts`` fail-closed against symlinks."""
    try:
        base = chat_root.resolve()
        claude_dir = base / ".claude"
        if claude_dir.is_symlink():
            return None
        if create:
            claude_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        elif not claude_dir.is_dir():
            return None

        unified_dir = claude_dir / "tina-unified"
        if unified_dir.is_symlink():
            return None
        if create:
            unified_dir.mkdir(mode=0o700, exist_ok=True)
        elif not unified_dir.is_dir():
            return None

        intr_dir = unified_dir / "interrupts"
        if intr_dir.is_symlink():
            return None
        if create:
            intr_dir.mkdir(mode=0o700, exist_ok=True)
        elif not intr_dir.is_dir():
            return None

        resolved = intr_dir.resolve()
        expected = base / ".claude" / "tina-unified" / "interrupts"
        if resolved != expected:
            return None
        return resolved
    except OSError:
        return None


def _prune_stale_interrupt_checkpoints(
    intr_dir: Path,
    *,
    active_name: str = "",
    ttl_sec: float = DEFAULT_INTERRUPT_TTL_SEC,
    max_files: int = MAX_INTERRUPT_CHECKPOINTS,
) -> None:
    try:
        now = time.time()
        kept: list[tuple[float, Path]] = []
        for entry in intr_dir.iterdir():
            if entry.is_symlink() or not entry.is_file() or not entry.name.endswith(".json"):
                continue
            if entry.name == active_name:
                continue
            try:
                mtime = entry.stat().st_mtime
            except OSError:
                continue
            if ttl_sec > 0 and (now - mtime) > ttl_sec:
                try:
                    entry.unlink(missing_ok=True)
                except OSError:
                    pass
                continue
            kept.append((mtime, entry))
        if max_files > 0 and len(kept) >= max_files:
            kept.sort(key=lambda item: item[0])
            excess = len(kept) - max(0, max_files - 1)
            for _, victim in kept[:excess]:
                try:
                    victim.unlink(missing_ok=True)
                except OSError:
                    pass
    except OSError:
        pass


def save_interrupt_checkpoint(
    chat_root: Optional[Path],
    session_id: Optional[str],
    *,
    agent: Any,
    pending_meta: Sequence[PendingInterruptMeta],
    secrets: Sequence[str] = (),
    external_taint: bool = False,
    write_intent_text: str = "",
    writes_used: int = 0,
) -> Optional[Path]:
    """Atomically persist active Strands ``_InterruptState`` so worker restarts can resume approval."""
    if chat_root is None or not session_id:
        return None
    safe_sid = sanitize_archive_session_id(session_id)
    if not safe_sid:
        return None
    intr_dir = _validated_interrupts_dir(chat_root, create=True)
    if intr_dir is None:
        return None

    intr_state = getattr(agent, "_interrupt_state", None)
    if intr_state is None or not getattr(intr_state, "activated", False):
        return None

    target = intr_dir / f"{safe_sid}.json"
    if target.is_symlink():
        return None

    _prune_stale_interrupt_checkpoints(intr_dir, active_name=target.name)

    raw_istate = intr_state.to_dict()
    redacted_istate = redact_value(raw_istate, secrets)
    istate_redacted = redacted_istate != raw_istate

    pending_rows: list[dict[str, Any]] = []
    for m in pending_meta:
        redacted_args = redact_value(m.arguments, secrets)
        args_redacted = (redacted_args != m.arguments) or istate_redacted
        row: dict[str, Any] = {
            "kind": m.kind,
            "interrupt_id": m.interrupt_id,
            "call_id": m.call_id,
            "tool_name": m.tool_name,
            "server": (m.ext_meta.server if m.ext_meta is not None else (m.server or "tina-workspace")),
            "raw_name": (m.ext_meta.raw_name if m.ext_meta is not None else m.tool_name),
            "description": redact_secrets(
                (m.ext_meta.description if m.ext_meta is not None else m.description),
                secrets,
            )[:500],
            "arguments": redacted_args,
            "args_redacted": bool(args_redacted),
            "allow_transform": bool(m.allow_transform),
        }
        if m.kind == "okf_wiki":
            row["title"] = redact_secrets(m.title, secrets)[:160]
            row["message"] = redact_secrets(m.message, secrets)[:500]
            if m.parameters is not None:
                row["parameters"] = redact_value(m.parameters, secrets)
            row["workspace_slug"] = m.workspace_slug
            row["rel_path"] = m.rel_path
            if m.destination:
                row["destination"] = m.destination
            if m.okf_fingerprint is not None:
                row["okf_fingerprint"] = list(m.okf_fingerprint)
            if m.okf_content_sha256:
                row["okf_content_sha256"] = m.okf_content_sha256
            if m.verified_by:
                row["verified_by"] = _sanitize_hitl_actor(m.verified_by)
        pending_rows.append(row)

    payload = {
        "v": 1,
        "session_id": session_id,
        "created_at": int(time.time()),
        "external_taint": bool(external_taint),
        "write_intent_text": redact_secrets(str(write_intent_text or ""), secrets)[:8192],
        "writes_used": max(0, int(writes_used)),
        "interrupt_state": redacted_istate,
        "messages": redact_value(list(getattr(agent, "messages", None) or []), secrets),
        "pending_approvals": pending_rows,
    }
    encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    fd, tmp_name = tempfile.mkstemp(prefix=f".{safe_sid}.", suffix=".tmp", dir=str(intr_dir))
    tmp_path = Path(tmp_name)
    try:
        try:
            os.fchmod(fd, 0o600)
        except OSError:
            pass
        with os.fdopen(fd, "wb") as fh:
            fh.write(encoded)
            fh.flush()
        os.replace(tmp_path, target)
        try:
            os.chmod(target, 0o600)
        except OSError:
            pass
        return target
    except OSError:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        return None


def load_interrupt_checkpoint(
    chat_root: Optional[Path],
    session_id: Optional[str],
    *,
    ttl_sec: float = DEFAULT_INTERRUPT_TTL_SEC,
) -> Optional[dict[str, Any]]:
    """Load a valid, non-expired durable interrupt checkpoint for ``session_id`` if present."""
    if chat_root is None or not session_id:
        return None
    safe_sid = sanitize_archive_session_id(session_id)
    if not safe_sid:
        return None
    intr_dir = _validated_interrupts_dir(chat_root, create=False)
    if intr_dir is None:
        return None
    target = intr_dir / f"{safe_sid}.json"
    try:
        if target.is_symlink() or not target.is_file() or target.resolve().parent != intr_dir:
            return None
        if ttl_sec > 0 and (time.time() - target.stat().st_mtime) > ttl_sec:
            target.unlink(missing_ok=True)
            return None
        data = json.loads(target.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or data.get("v") != 1:
            return None
        istate = data.get("interrupt_state")
        if not isinstance(istate, dict) or not istate.get("activated"):
            return None
        return data
    except (OSError, ValueError):
        return None


def clear_interrupt_checkpoint(chat_root: Optional[Path], session_id: Optional[str]) -> None:
    """Remove a session's interrupt checkpoint once resolved or cancelled."""
    if chat_root is None or not session_id:
        return
    safe_sid = sanitize_archive_session_id(session_id)
    if not safe_sid:
        return
    intr_dir = _validated_interrupts_dir(chat_root, create=False)
    if intr_dir is None:
        return
    target = intr_dir / f"{safe_sid}.json"
    try:
        if not target.is_symlink() and target.is_file() and target.resolve().parent == intr_dir:
            target.unlink(missing_ok=True)
    except OSError:
        pass


def parse_interrupt_resume_prompt(prompt: str) -> Optional[dict[str, Any]]:
    """Parse an explicit ``<!--tina:interrupt-resume-->`` restart-resume payload fail-closed.

    Rejects prompts containing ``CONTEXT_SENTINEL``, duplicate sentinels, or non-preamble text before
    the sentinel so ordinary user/context text can never spoof a HITL resume decision.
    """
    if not prompt or INTERRUPT_RESUME_SENTINEL not in prompt:
        return None
    if CONTEXT_SENTINEL in prompt or prompt.count(INTERRUPT_RESUME_SENTINEL) != 1:
        return None
    head, _sep, tail = prompt.partition(INTERRUPT_RESUME_SENTINEL)
    head_stripped = head.strip()
    if head_stripped:
        # Allow ONLY exact server-prepended worker preambles (public retrieval, kg links, mounts).
        if strip_worker_preambles(head_stripped).strip():
            return None
    tail = tail.strip()
    if not tail:
        return {}
    try:
        parsed = json.loads(tail)
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


def restore_agent_interrupt_state(agent: Any, checkpoint: dict[str, Any]) -> bool:
    """Restore serialized Strands ``_InterruptState`` and messages onto a fresh ``Agent`` after restart."""
    if not isinstance(checkpoint, dict):
        return False
    istate = checkpoint.get("interrupt_state")
    if not isinstance(istate, dict) or not istate.get("activated"):
        return False
    try:
        restored = _InterruptState.from_dict(istate)
    except (KeyError, TypeError, ValueError):
        return False
    if not restored.activated:
        return False
    agent._interrupt_state = restored  # noqa: SLF001 — restores serialized Strands interrupt state
    saved_msgs = checkpoint.get("messages")
    if isinstance(saved_msgs, list) and saved_msgs:
        agent.messages = list(saved_msgs)
    return True
