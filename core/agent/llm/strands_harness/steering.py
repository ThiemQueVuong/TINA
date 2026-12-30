"""Hardened, zero-LLM-cost Strands Steering plugin (``TINA_STRANDS_STEERING``).

Built on ``strands.vended_plugins.steering`` (``SteeringHandler``, ``Proceed``, ``Guide``,
``SteeringContextProvider``) with strict TINA invariants:

- **Opt-in default-off:** ``TINA_STRANDS_STEERING=1|true|yes|on|enabled`` enables the plugin
  (default ``off`` until explicitly opted in).
- **Zero extra LLM calls & zero stream corruption:** deterministic ``steer_before_tool`` only;
  ``provide_model_steering_guidance`` is a no-op so streamed ``message-delta`` output is never
  duplicated by an ``AfterModelCallEvent`` retry.
- **Security precedence:** if ``TinaGovernanceHookProvider`` (or any earlier hook) already set
  ``event.cancel_tool``, steering yields immediately and NEVER overwrites hard security blocks.
  External ``mcp__*`` calls are also skipped so ``TinaMcpApprovalIntervention`` is untouched.
- **Zero secret retention:** the internal thread-safe ledger tracks ONLY normalized
  ``(workspace, path)`` read pairs, previewed ``meeting_id`` ints, and SHA-256 fingerprints of
  ``(tool_name, canonical_args)`` — never raw file bodies, transcript text, or credentials.
- **Anti-loop caps:** each ``(rule, target_key)`` guides at most ``1`` time (``2`` for identical
  repeat loops) and at most ``MAX_TOTAL_GUIDES_PER_TURN = 4`` guides per turn, so steering can
  never trap a turn.
- **Strict isolation:** disabled on ``voice_sandbox``, live lookups, ``output_schema`` structured
  turns, and ``research_graph`` / ``swarm`` topologies.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
from pathlib import Path, PurePosixPath
import re
import threading
import unicodedata
from typing import Any, Callable, Iterable, Mapping, Optional, Sequence
import yaml

from strands.hooks.events import AfterModelCallEvent, AfterToolCallEvent, BeforeToolCallEvent
from strands.plugins import hook
from strands.vended_plugins.steering import (
    Guide,
    Proceed,
    SteeringContextCallback,
    SteeringContextProvider,
    SteeringHandler,
    ToolSteeringAction,
)
from strands.vended_plugins.steering.core.context import SteeringContext
from strands.types.tools import ToolUse

from llm.workspace_tools import (
    ENTITY_RE,
    MAX_BYTES,
    is_allowed_wiki_path,
    normalize_relative_path,
    read_regular_file,
    resolve_mount,
    wiki_parent,
)
from shared.okf import (
    OkfMetadata,
    extract_okf_metadata,
    is_human_actor,
    is_okf_version_at_least,
    is_reserved_okf_path,
    parse_frontmatter,
    read_bundle_okf_version,
)

logger = logging.getLogger(__name__)

STEERING_PLUGIN_NAME = "tina:steering"

MAX_GUIDES_SOFT_RULE = 1
MAX_GUIDES_REPEAT_LOOP = 2
MAX_TOTAL_GUIDES_PER_TURN = 4
MAX_INTEGRITY_GUIDES_PER_TURN = 4
REPEAT_UNPRODUCTIVE_THRESHOLD = 2

_SAFE_ACTOR_RE = re.compile(r"^[A-Za-z0-9._:@/-]{1,48}$")
_UNSAFE_UNICODE_CATS = frozenset({"Cc", "Cf", "Zl", "Zp"})
_STRICT_FM_RE = re.compile(r"\A---[ \t]*\n(?:(.*?)\n)??---[ \t]*(?:\n|\Z)", re.DOTALL)
_UNCLOSED_FM_OPEN_RE = re.compile(r"\A---[ \t]*(?:\n|\Z)")

_WIKI_EDIT_TOOLS = frozenset({"patch_wiki", "update_wiki"})
_WIKI_READ_SEED_TOOLS = frozenset({"read_wiki", "create_wiki"})
_WIKI_DELETE_TOOL = "delete_wiki"
_WIKI_MOVE_TOOL = "move_wiki"
_SYNC_MEETING_TOOL = "sync_meeting_tasks"

_REPEAT_SKIP_TOOLS = frozenset({
    "todo_write",
    "skills",
    "strands_manage_background_task",
    "retrieve_context",
    "open_ui",
    "ask_user",
    "handoff_to_agent",
})

_EMPTY_RESULT_TOOLS = frozenset({
    "search_wiki",
    "search_transcript",
    "list_tasks",
    "list_meetings",
    "list_upcoming_schedule",
    "list_entities",
    "get_backlinks",
    "reach_web_search",
    "reach_github_search",
    "search_memory",
})

_EMPTY_LIST_KEYS = (
    "matches",
    "hits",
    "results",
    "items",
    "tasks",
    "meetings",
    "entities",
    "backlinks",
    "files",
)

_EMPTY_TEXT_RE = re.compile(
    r"^\s*(?:0\s+(?:matches|hits|results|transcript matches|tasks|meetings|files)|no\s+(?:matches|results|hits)\b)",
    re.IGNORECASE,
)

_DIRECT_SYNC_CONFIRM_RE = re.compile(
    r"\b(?:"
    r"confirm(?:ed)?\s+(?:the\s+)?(?:sync|tasks?|creating|creation|writing)|"
    r"yes,?\s+(?:sync|create\s+(?:all\s+)?(?:the\s+)?tasks?)|"
    r"proceed\s+(?:with\s+)?(?:the\s+)?sync|"
    r"skip\s+dry[- ]?run|without\s+dry[- ]?run|"
    r"create\s+(?:all\s+)?(?:the\s+)?tasks?\s+(?:now|directly|immediately)|"
    r"sync\s+(?:now|directly|immediately)|"
    r"(?:da\s+)?xac\s+nhan\s+(?:dong\s+bo|tao|ghi)|"
    r"tao\s+luon|tao\s+ngay|"
    r"dong\s+bo\s+(?:luon|ngay)|"
    r"khong\s+can\s+(?:dry[- ]?run|xem\s+truoc)"
    r")\b",
    re.IGNORECASE,
)

_DIRECT_SYNC_NEGATION_PREFIX_RE = re.compile(
    r"\b(?:"
    r"not|no|never|without|neither|"
    r"don'?t|do\s+not|did(?:n'?t|\s+not)|have(?:n'?t|\s+not)|has(?:n'?t|\s+not)|won'?t|will\s+not|"
    r"chua|dung|khoan|"
    r"khong(?:\s+(?:can|muon|nen|phai|duoc|he))?"
    r")(?:\s+\w+){0,2}\s*$",
    re.IGNORECASE,
)

_CLAUSE_BOUNDARY_RE = re.compile(r"[.,;!?()\[\]\n]")


def _is_true_flag(val: Any) -> bool:
    """Strict boolean parser matching ``executor._is_true_flag`` (rejects truthy strings like ``'false'``)."""
    if val is True:
        return True
    if isinstance(val, str):
        return val.strip().lower() == "true"
    return False


def _fold_ascii(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", text or "")
    stripped = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return stripped.replace("đ", "d").replace("Đ", "D")


def user_confirmed_direct_sync(user_input: str) -> bool:
    """Return True when the user's prompt explicitly confirms writing synced tasks without preview.

    Rejects matches preceded by an English or Vietnamese negation within the same clause
    (e.g. ``không cần xác nhận ghi ngay``, ``chưa xác nhận tạo``, ``do not create tasks now``).
    """
    folded = _fold_ascii(user_input)
    for match in _DIRECT_SYNC_CONFIRM_RE.finditer(folded):
        prefix = folded[: match.start()]
        clause_prefix = _CLAUSE_BOUNDARY_RE.split(prefix)[-1]
        if _DIRECT_SYNC_NEGATION_PREFIX_RE.search(clause_prefix):
            continue
        return True
    return False


def _has_unsafe_unicode(value: str) -> bool:
    return any(unicodedata.category(ch) in _UNSAFE_UNICODE_CATS for ch in value)


def _sanitize_steering_actor(raw: Any) -> str:
    """Restrict untrusted YAML actor names interpolated into steering text to prevent prompt injection."""
    if not isinstance(raw, str):
        return "a human reviewer"
    cleaned = raw.strip()
    if not cleaned or _has_unsafe_unicode(cleaned) or not _SAFE_ACTOR_RE.fullmatch(cleaned):
        return "a human reviewer"
    return cleaned


def _sanitize_steering_path(raw: Any, *, max_len: int = 120) -> str:
    """Sanitize any file path before interpolating into ``Guide.reason``."""
    if not isinstance(raw, str):
        return "(path)"
    cleaned = raw.strip()
    if (
        not cleaned
        or _has_unsafe_unicode(cleaned)
        or any(ch in cleaned for ch in ("'", '"', "`", "\n", "\r", "\t", "\\"))
    ):
        return "(path)"
    if len(cleaned) > max_len:
        return cleaned[: max_len - 1] + "…"
    return cleaned


def _norm_rel_path(raw: Any, mount: Optional[Mapping[str, Any]] = None) -> str:
    if mount is not None:
        normalized = normalize_relative_path(dict(mount), raw)
        return normalized or ""
    if not isinstance(raw, str):
        return ""
    cleaned = raw.strip()
    if not cleaned or _has_unsafe_unicode(cleaned) or "\\" in cleaned:
        return ""
    parts = [p for p in PurePosixPath(cleaned).parts if p not in ("", ".", "/")]
    if not parts or any(p == ".." for p in parts):
        return ""
    return "/".join(parts)


def _norm_workspace(raw: Any, mounts: Optional[Mapping[str, dict[str, Any]]] = None) -> str:
    cleaned = str(raw or "").strip()
    if mounts:
        resolved = resolve_mount(dict(mounts), cleaned or "personal")
        if resolved is not None:
            return resolved[0].lower()
    return (cleaned or "personal").lower()


def _resolve_wiki_target(
    mounts: Optional[Mapping[str, dict[str, Any]]],
    raw_workspace: Any,
    raw_path: Any,
    *,
    writing: bool,
) -> tuple[str, Optional[dict[str, Any]], str, bool]:
    """Resolve ``(workspace_key, mount_dict, rel_path, is_allowed)`` matching ``workspace_tools.py``."""
    if not mounts:
        return _norm_workspace(raw_workspace, None), None, _norm_rel_path(raw_path), True
    resolved = resolve_mount(dict(mounts), str(raw_workspace or "").strip() or "personal")
    if resolved is None:
        return _norm_workspace(raw_workspace, None), None, _norm_rel_path(raw_path), False
    slug, mount = resolved
    rel = _norm_rel_path(raw_path, mount)
    is_global = mount.get("role") == "global"
    if writing and (mount.get("write") is not True or is_global):
        return slug.lower(), mount, rel, False
    allowed = bool(rel and is_allowed_wiki_path(rel, is_global=is_global, writing=writing))
    return slug.lower(), mount, rel, allowed


def _inspect_wiki_page(
    mount: Optional[Mapping[str, Any]],
    rel_path: str,
) -> Optional[tuple[dict[str, Any], OkfMetadata, str]]:
    """Read an existing allowed Wiki file via ``wiki_parent`` (O_DIRECTORY|O_NOFOLLOW, up to MAX_BYTES)."""
    if not mount or not rel_path or not rel_path.endswith(".md"):
        return None
    root_str = str(mount.get("path") or "").strip()
    if not root_str:
        return None
    try:
        with wiki_parent(root_str, rel_path, create_dirs=False) as (directory, filename):
            text = read_regular_file(directory, filename, max_bytes=MAX_BYTES)
        fm, _ = parse_frontmatter(text)
        root = Path(root_str)
        bundle_ver = read_bundle_okf_version(root)
        meta = extract_okf_metadata(fm, rel_path=rel_path, okf_version=bundle_ver, workspace_root=root)
        return fm, meta, text
    except Exception:
        return None


def _is_contested_page(fm: Mapping[str, Any], meta: OkfMetadata) -> bool:
    if meta.lifecycle_status == "deprecated":
        return False
    raw_dec = str(fm.get("x-tina-decision-status") or "").strip().lower()
    return (meta.raw_status or "").strip().lower() == "contested" or raw_dec == "contested"


def _latest_human_verifier(meta: OkfMetadata) -> str:
    human_actors = [ev["by"] for ev in meta.current_verifications if is_human_actor(ev.get("by"))]
    return _sanitize_steering_actor(human_actors[-1] if human_actors else None)


def _resolve_active_superseded_target(
    mount: Optional[Mapping[str, Any]],
    start_rel: str,
    start_meta: OkfMetadata,
    *,
    max_hops: int = 5,
) -> Optional[str]:
    """Walk ``superseded_by`` chains up to ``max_hops``, rejecting broken, unallowed, symlink, or cyclic links."""
    if not mount or not start_meta.superseded_by:
        return None
    visited: set[str] = {start_rel}
    cur_target: Optional[str] = start_meta.superseded_by
    for _ in range(max_hops):
        if not cur_target or cur_target in visited:
            return None
        if is_reserved_okf_path(cur_target) or not is_allowed_wiki_path(cur_target, is_global=False, writing=False):
            return None
        visited.add(cur_target)
        inspected = _inspect_wiki_page(mount, cur_target)
        if inspected is None:
            return None
        _, next_meta, _ = inspected
        if next_meta.lifecycle_status != "deprecated":
            return cur_target
        cur_target = next_meta.superseded_by
    return None


def _parse_frontmatter_strict(text: str) -> tuple[dict[str, Any], Optional[str]]:
    """Parse YAML frontmatter strictly so malformed or unclosed YAML is surfaced explicitly."""
    normalized = text.replace("\r\n", "\n")
    match = _STRICT_FM_RE.match(normalized)
    if match is None:
        if _UNCLOSED_FM_OPEN_RE.match(normalized):
            return {}, "close the YAML frontmatter with a matching `---` delimiter"
        return {}, None
    raw_yaml = match.group(1) or ""
    try:
        loaded = yaml.safe_load(raw_yaml)
    except yaml.YAMLError:
        return {}, "fix invalid YAML syntax in frontmatter (quote values containing `:`)"
    if loaded is None:
        return {}, None
    if not isinstance(loaded, dict):
        return {}, "make YAML frontmatter a key-value mapping"
    return loaded, None


def _extract_human_verifications(fm: Mapping[str, Any]) -> list[tuple[str, str]]:
    """Return canonical sorted `(by, at)` tuples for ALL `human:` entries in `verified` (even malformed `at`)."""
    raw = fm.get("verified")
    if isinstance(raw, dict):
        items: Sequence[Any] = (raw,)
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
            out.append((str(actor).strip(), str(item.get("at") or "").strip()))
    out.sort()
    return out


def _project_edited_wiki_text(
    tool_name: str,
    args: Mapping[str, Any],
    existing_text: Optional[str],
) -> Optional[str]:
    """Compute projected post-write Markdown for ``create_wiki``, ``update_wiki(replace)``, or ``patch_wiki``."""
    if tool_name == "create_wiki":
        raw = args.get("text")
        return raw if isinstance(raw, str) and raw.strip() else None
    if tool_name == "update_wiki":
        mode = str(args.get("mode") or "append").strip().lower()
        if mode != "replace":
            return None
        raw = args.get("text")
        return raw if isinstance(raw, str) and raw.strip() else None
    if tool_name == "patch_wiki" and existing_text is not None:
        old_text = args.get("old_text")
        new_text = args.get("new_text")
        if not isinstance(old_text, str) or not isinstance(new_text, str) or not old_text or old_text == new_text:
            return None
        old_norm = old_text.replace("\r\n", "\n")
        new_norm = new_text.replace("\r\n", "\n")
        existing_norm = existing_text.replace("\r\n", "\n")
        occurrences = existing_norm.count(old_norm)
        replace_all = _is_true_flag(args.get("replace_all"))
        if occurrences == 0 or (occurrences > 1 and not replace_all):
            return None
        replaced_count = occurrences if replace_all else 1
        projected_bytes = (
            len(existing_norm.encode("utf-8"))
            + replaced_count * (len(new_norm.encode("utf-8")) - len(old_norm.encode("utf-8")))
        )
        if projected_bytes > MAX_BYTES:
            return None
        return existing_norm.replace(old_norm, new_norm) if replace_all else existing_norm.replace(old_norm, new_norm, 1)
    return None


def _safe_pos_int(raw: Any) -> Optional[int]:
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        return raw if raw > 0 else None
    if isinstance(raw, str) and raw.strip().isdigit():
        val = int(raw.strip())
        return val if val > 0 else None
    return None


def _strip_internal_args(raw_input: Any) -> dict[str, Any]:
    if not isinstance(raw_input, dict):
        return {}
    return {k: v for k, v in raw_input.items() if k != "_background_execution"}


def _call_fingerprint(tool_name: str, args: Mapping[str, Any]) -> str:
    """Deterministic SHA-256 hash of ``(tool_name, args)`` so raw inputs/secrets are never retained."""
    try:
        canonical = json.dumps(
            {"tool": tool_name, "args": args},
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
            default=str,
        )
    except Exception:
        canonical = f"{tool_name}:{sorted(args.keys())}"
    return hashlib.sha256(canonical.encode("utf-8", errors="replace")).hexdigest()[:24]


def _extract_result_text(result: Any) -> str:
    if not isinstance(result, dict):
        return ""
    chunks: list[str] = []
    for block in result.get("content") or ():
        if isinstance(block, dict):
            if isinstance(block.get("text"), str):
                chunks.append(block["text"])
            elif "json" in block:
                try:
                    chunks.append(json.dumps(block["json"], ensure_ascii=False))
                except Exception:
                    pass
    return "\n".join(chunks).strip()


def _is_empty_search_output(tool_name: str, raw_text: str) -> bool:
    if tool_name not in _EMPTY_RESULT_TOOLS:
        return False
    cleaned = raw_text.strip()
    if cleaned.startswith("[OKF Trust:"):
        cleaned = cleaned.split("\n", 1)[1].strip() if "\n" in cleaned else ""
    if not cleaned:
        return True
    if _EMPTY_TEXT_RE.match(cleaned):
        return True
    if cleaned.startswith("{") and cleaned.endswith("}"):
        try:
            parsed = json.loads(cleaned)
        except ValueError:
            return False
        if isinstance(parsed, dict):
            if parsed.get("error"):
                return True
            for total_key in ("total", "total_hits", "count"):
                if total_key in parsed and parsed[total_key] == 0:
                    return True
            for list_key in _EMPTY_LIST_KEYS:
                val = parsed.get(list_key)
                if isinstance(val, list) and len(val) == 0:
                    return True
    elif cleaned == "[]":
        return True
    return False


class _SteeringLedgerState:
    """Thread-safe, zero-secret structural ledger shared across one turn's steering hooks."""

    def __init__(
        self,
        *,
        initial_read_wiki_keys: Sequence[tuple[str, str]] = (),
        initial_previewed_sync_meetings: Sequence[int] = (),
        mounts: Optional[Mapping[str, dict[str, Any]]] = None,
    ) -> None:
        self.lock = threading.RLock()
        normalized_reads: set[tuple[str, str]] = set()
        for raw_ws, raw_path in initial_read_wiki_keys:
            if raw_ws == "*":
                clean_p = _norm_rel_path(raw_path)
                if clean_p:
                    normalized_reads.add(("*", clean_p))
            else:
                ws_key, mount, rel, _ = _resolve_wiki_target(mounts, raw_ws, raw_path, writing=False)
                if rel:
                    normalized_reads.add((ws_key, rel))
        self.read_wiki_keys: set[tuple[str, str]] = normalized_reads
        self.previewed_sync_meetings: set[int] = set(initial_previewed_sync_meetings)
        self.unproductive_counts: dict[str, int] = {}
        self.steering_cancelled_ids: set[str] = set()
        self.guide_counts: dict[str, int] = {}
        self.soft_guides: int = 0
        self.integrity_guides: int = 0
        self.total_guides: int = 0
        self.triggered_rules: list[str] = []


def _apply_wiki_ledger_mutation(
    read_keys: set[tuple[str, str]],
    tool_name: str,
    args: Mapping[str, Any],
    *,
    mounts: Optional[Mapping[str, dict[str, Any]]] = None,
) -> None:
    """Keep ``read_keys`` accurate across read/create/delete/move wiki operations."""
    if tool_name in _WIKI_READ_SEED_TOOLS:
        ws, _mount, rel_path, _ = _resolve_wiki_target(mounts, args.get("workspace"), args.get("path"), writing=False)
        if rel_path:
            read_keys.add((ws, rel_path))
    elif tool_name == _WIKI_DELETE_TOOL:
        ws, _mount, rel_path, _ = _resolve_wiki_target(mounts, args.get("workspace"), args.get("path"), writing=False)
        if rel_path:
            read_keys.discard((ws, rel_path))
    elif tool_name == _WIKI_MOVE_TOOL:
        ws, mount, src_path, _ = _resolve_wiki_target(mounts, args.get("workspace"), args.get("path"), writing=False)
        dst_path = _norm_rel_path(args.get("destination"), mount)
        was_read = bool(src_path and (ws, src_path) in read_keys)
        if src_path:
            read_keys.discard((ws, src_path))
        if dst_path:
            if was_read:
                read_keys.add((ws, dst_path))
            else:
                read_keys.discard((ws, dst_path))


class _TinaSteeringAfterToolCallback(SteeringContextCallback[AfterToolCallEvent]):
    """Updates structural ledger on tool completion without retaining raw outputs or secrets."""

    def __init__(
        self,
        state: _SteeringLedgerState,
        *,
        mounts: Optional[Mapping[str, dict[str, Any]]] = None,
        external_tools: frozenset[str] = frozenset(),
    ) -> None:
        self._state = state
        self._mounts = mounts
        self._external_tools = external_tools

    def __call__(self, event: AfterToolCallEvent, steering_context: SteeringContext, **kwargs: Any) -> None:
        del steering_context, kwargs
        try:
            tool_use = event.tool_use
            if not isinstance(tool_use, Mapping):
                return
            tool_name = str(tool_use.get("name") or "").strip()
            if not tool_name or tool_name.startswith("mcp__") or tool_name in self._external_tools:
                return
            tool_use_id = str(tool_use.get("toolUseId") or "")
            if getattr(event, "cancel_message", None) is not None:
                if tool_use_id:
                    with self._state.lock:
                        self._state.steering_cancelled_ids.discard(tool_use_id)
                return

            args = _strip_internal_args(tool_use.get("input"))
            raw_text = _extract_result_text(event.result)
            is_err = (
                event.exception is not None
                or (isinstance(event.result, dict) and event.result.get("status") == "error")
            )

            with self._state.lock:
                if tool_use_id and tool_use_id in self._state.steering_cancelled_ids:
                    self._state.steering_cancelled_ids.discard(tool_use_id)
                    return

                if not is_err:
                    if tool_name in _WIKI_READ_SEED_TOOLS or tool_name in (_WIKI_DELETE_TOOL, _WIKI_MOVE_TOOL):
                        _apply_wiki_ledger_mutation(
                            self._state.read_wiki_keys, tool_name, args, mounts=self._mounts
                        )
                    elif tool_name == "promote_memory_to_wiki":
                        try:
                            promoted_payload = json.loads(raw_text) if raw_text.startswith("{") else {}
                        except ValueError:
                            promoted_payload = {}
                        if isinstance(promoted_payload, Mapping):
                            p_ws = promoted_payload.get("workspace") or args.get("workspace")
                            p_path = promoted_payload.get("path") or args.get("path")
                            if p_path:
                                _apply_wiki_ledger_mutation(
                                    self._state.read_wiki_keys,
                                    "create_wiki",
                                    {"workspace": p_ws, "path": p_path},
                                    mounts=self._mounts,
                                )
                    elif tool_name == _SYNC_MEETING_TOOL and _is_true_flag(args.get("dry_run")):
                        mid = _safe_pos_int(args.get("meeting_id"))
                        if mid is not None:
                            self._state.previewed_sync_meetings.add(mid)

                if tool_name in _REPEAT_SKIP_TOOLS:
                    return

                fp = _call_fingerprint(tool_name, args)
                if is_err or _is_empty_search_output(tool_name, raw_text):
                    self._state.unproductive_counts[fp] = self._state.unproductive_counts.get(fp, 0) + 1
                else:
                    self._state.unproductive_counts.pop(fp, None)
        except Exception as exc:
            logger.debug("Steering after-tool callback failed open: %s", exc)
            return


class _TinaSteeringLedgerProvider(SteeringContextProvider):
    """Context provider wiring ``_TinaSteeringAfterToolCallback`` onto the agent."""

    def __init__(
        self,
        state: _SteeringLedgerState,
        *,
        mounts: Optional[Mapping[str, dict[str, Any]]] = None,
        external_tools: frozenset[str] = frozenset(),
    ) -> None:
        self._state = state
        self._mounts = mounts
        self._external_tools = external_tools

    def context_providers(self, **kwargs: Any) -> list[SteeringContextCallback]:
        del kwargs
        return [
            _TinaSteeringAfterToolCallback(
                self._state, mounts=self._mounts, external_tools=self._external_tools
            )
        ]


class TinaSteeringHandler(SteeringHandler):
    """Deterministic, zero-LLM-cost Strands ``SteeringHandler`` for TINA workspaces.

    Enforces contextual just-in-time guidance rules without interfering with hard security
    governance hooks, MCP approval interrupts, or streaming text output:
    1. ``okf_reserved_type`` / ``okf_create_frontmatter``: prevent reserved ``index.md``/``log.md``
       ``type:`` violations, missing ``type``/``title`` on OKF concepts/research notes, and fabricated
       ``human:`` verification entries on ``create_wiki``.
    2. ``okf_deprecated_edit``: redirect edits away from ``status: deprecated`` pages toward their
       ``superseded_by`` replacement.
    3. ``read_before_edit``: require ``read_wiki`` before ``patch_wiki`` / ``update_wiki(replace)``.
    4. ``okf_human_reviewed_edit``: warn once before modifying or deleting an OKF ``human-reviewed``
       concept (which invalidates verification to ``Needs re-review``).
    5. ``sync_dry_run``: require ``sync_meeting_tasks(dry_run=true)`` before live task sync unless
       already previewed in this session or explicitly confirmed by the user.
    6. ``repeat_loop``: redirect the model if the exact same ``(tool, args)`` call has already
       failed or returned empty ``>= 2`` times in this turn.
    """

    name: str = STEERING_PLUGIN_NAME

    def __init__(
        self,
        *,
        user_input: str = "",
        mounts: Optional[Mapping[str, dict[str, Any]]] = None,
        initial_read_wiki_keys: Sequence[tuple[str, str]] = (),
        initial_previewed_sync_meetings: Sequence[int] = (),
        external_tools: Iterable[str] = (),
        is_cancelled: Optional[Callable[[], bool]] = None,
        hitl_okf_human_reviewed_active: bool = False,
    ) -> None:
        self._state = _SteeringLedgerState(
            initial_read_wiki_keys=initial_read_wiki_keys,
            initial_previewed_sync_meetings=initial_previewed_sync_meetings,
            mounts=mounts,
        )
        self._user_input = user_input or ""
        self._direct_sync_confirmed = user_confirmed_direct_sync(self._user_input)
        self._mounts = mounts
        self._external_tools: frozenset[str] = frozenset(
            str(name).strip() for name in external_tools if str(name).strip()
        )
        self._is_cancelled = is_cancelled
        self._hitl_okf_human_reviewed_active = bool(hitl_okf_human_reviewed_active)
        super().__init__(
            context_providers=[
                _TinaSteeringLedgerProvider(
                    self._state, mounts=mounts, external_tools=self._external_tools
                )
            ]
        )

    @property
    def total_guides(self) -> int:
        with self._state.lock:
            return self._state.total_guides

    @property
    def triggered_rules(self) -> tuple[str, ...]:
        with self._state.lock:
            return tuple(self._state.triggered_rules)

    def restore_user_input(self, user_input: str) -> None:
        """Restore pre-interrupt turn intent when resuming from a durable HITL checkpoint."""
        cleaned = user_input or ""
        if cleaned:
            self._user_input = cleaned
            self._direct_sync_confirmed = user_confirmed_direct_sync(cleaned)

    def _consume_guide_budget(
        self,
        rule: str,
        target_key: str,
        *,
        cap: int,
        integrity: bool = False,
    ) -> bool:
        with self._state.lock:
            if integrity:
                if self._state.integrity_guides >= MAX_INTEGRITY_GUIDES_PER_TURN:
                    return False
            elif self._state.soft_guides >= MAX_TOTAL_GUIDES_PER_TURN:
                return False
            key = f"{rule}:{target_key}"
            used = self._state.guide_counts.get(key, 0)
            if used >= cap:
                return False
            self._state.guide_counts[key] = used + 1
            if integrity:
                self._state.integrity_guides += 1
            else:
                self._state.soft_guides += 1
            self._state.total_guides += 1
            self._state.triggered_rules.append(rule)
            return True

    def _mark_rule_consumed(self, rule: str, target_key: str) -> None:
        with self._state.lock:
            key = f"{rule}:{target_key}"
            if self._state.guide_counts.get(key, 0) < MAX_GUIDES_SOFT_RULE:
                self._state.guide_counts[key] = MAX_GUIDES_SOFT_RULE

    @hook
    async def provide_tool_steering_guidance(self, event: BeforeToolCallEvent) -> None:
        """Yield immediately on already-cancelled tools and external MCP calls; always fail open."""
        try:
            if event.cancel_tool:
                return
            if self._is_cancelled is not None and self._is_cancelled():
                return
            tool_use = event.tool_use
            if not isinstance(tool_use, Mapping):
                return
            # Never cancel the SPECIFIC tool call resuming from an answered Strands HITL Interrupt,
            # while still steering sibling tool calls in the same multi-tool batch (Strands keeps
            # `_interrupt_state.activated == True` until every tool_use in the step completes).
            tool_use_id = str(tool_use.get("toolUseId") or "").strip()
            intr_state = getattr(event.agent, "_interrupt_state", None)
            if tool_use_id and intr_state is not None and getattr(intr_state, "activated", False):
                interrupts_map = getattr(intr_state, "interrupts", None)
                if isinstance(interrupts_map, Mapping):
                    id_prefixes = (
                        f"v1:before_tool_call:{tool_use_id}:",
                        f"v1:tool_call:{tool_use_id}:",
                        f"v1:middleware_execute_tool:{tool_use_id}:",
                    )
                    if any(
                        isinstance(intr_id, str)
                        and intr_id.startswith(id_prefixes)
                        and getattr(intr, "response", None) is not None
                        for intr_id, intr in interrupts_map.items()
                    ):
                        return
            tool_name = str(tool_use.get("name") or "").strip()
            if not tool_name or tool_name.startswith("mcp__") or tool_name in self._external_tools:
                return

            action = await self.steer_before_tool(agent=event.agent, tool_use=tool_use)
            if isinstance(action, Guide):
                tool_use_id = str(tool_use.get("toolUseId") or "")
                if tool_use_id:
                    with self._state.lock:
                        self._state.steering_cancelled_ids.add(tool_use_id)
            self._handle_tool_steering_action(action, event, tool_name)
        except Exception as exc:
            logger.debug("Steering before-tool hook failed open: %s", exc)
            return

    @hook
    async def provide_model_steering_guidance(self, event: AfterModelCallEvent) -> None:
        """Intentional no-op: TINA streams text directly to UI, so model-call retries are disabled."""
        del event
        return

    async def steer_before_tool(self, *, agent: Any, tool_use: ToolUse, **kwargs: Any) -> ToolSteeringAction:
        del agent, kwargs
        if not isinstance(tool_use, Mapping):
            return Proceed(reason="Malformed tool_use payload; failing open.")
        tool_name = str(tool_use.get("name") or "").strip()
        if not tool_name or tool_name.startswith("mcp__") or tool_name in self._external_tools:
            return Proceed(reason="External or unnamed tool skipped by steering.")
        args = _strip_internal_args(tool_use.get("input"))
        is_wiki_write = tool_name in ("create_wiki", "update_wiki", "patch_wiki", _WIKI_DELETE_TOOL, _WIKI_MOVE_TOOL)
        if is_wiki_write:
            ws, mount, rel_path, target_allowed = _resolve_wiki_target(
                self._mounts, args.get("workspace"), args.get("path"), writing=True
            )
            if target_allowed and rel_path:
                safe_path = _sanitize_steering_path(rel_path)
                inspected = _inspect_wiki_page(mount, rel_path) if tool_name != "create_wiki" else None
                existing_fm: dict[str, Any] = inspected[0] if inspected is not None else {}
                existing_okf: Optional[OkfMetadata] = inspected[1] if inspected is not None else None
                existing_text: Optional[str] = inspected[2] if inspected is not None else None

                # OKF Rule A1: Block moving any concept onto reserved `index.md` / `log.md`.
                if tool_name == _WIKI_MOVE_TOOL:
                    dst_rel = _norm_rel_path(args.get("destination"), mount)
                    if dst_rel and is_reserved_okf_path(dst_rel) and self._consume_guide_budget(
                        "okf_reserved_type", f"{ws}:{dst_rel}", cap=MAX_GUIDES_SOFT_RULE, integrity=True
                    ):
                        safe_dst = _sanitize_steering_path(dst_rel)
                        return Guide(
                            reason=(
                                f"Cannot move '{safe_path}' onto reserved OKF file '{safe_dst}' "
                                "(index.md/log.md are non-concept bundle files, §8.1-8.2). Pick a different path."
                            )
                        )

                # OKF Rule A2: Inspect projected Markdown on create_wiki, update_wiki(replace), and patch_wiki.
                projected = _project_edited_wiki_text(tool_name, args, existing_text)
                if projected is not None:
                    proj_fm, yaml_err = _parse_frontmatter_strict(projected)
                    if is_reserved_okf_path(rel_path):
                        reserved_problems: list[str] = []
                        if yaml_err:
                            reserved_problems.append(yaml_err)
                        if "type" in proj_fm:
                            reserved_problems.append("remove forbidden `type:` field (OKF §8.1-8.2)")
                        if (
                            rel_path == "kg/index.md"
                            and is_okf_version_at_least(existing_fm.get("okf_version"), (0, 3))
                            and not is_okf_version_at_least(proj_fm.get("okf_version"), (0, 3))
                        ):
                            reserved_problems.append('keep `okf_version: "0.3"`')
                        if reserved_problems and self._consume_guide_budget(
                            "okf_reserved_type", f"{ws}:{rel_path}", cap=MAX_GUIDES_SOFT_RULE, integrity=True
                        ):
                            return Guide(
                                reason=f"Before writing reserved OKF file '{safe_path}': {'; '.join(reserved_problems)}."
                            )
                    else:
                        existing_humans = _extract_human_verifications(existing_fm)
                        projected_humans = _extract_human_verifications(proj_fm)
                        forged_human = (
                            bool(projected_humans)
                            if tool_name == "create_wiki"
                            else any(item not in existing_humans for item in projected_humans)
                        )
                        is_kg_concept = rel_path.startswith("kg/")
                        is_entity = bool(ENTITY_RE.match(rel_path))
                        is_research = rel_path.startswith("notes/research/")
                        had_existing_type = isinstance(existing_fm.get("type"), str) and bool(existing_fm["type"].strip())
                        has_proj_type = isinstance(proj_fm.get("type"), str) and bool(proj_fm["type"].strip())
                        has_proj_title = isinstance(proj_fm.get("title"), str) and bool(proj_fm["title"].strip())
                        has_proj_id = isinstance(proj_fm.get("id"), str) and bool(proj_fm["id"].strip())

                        problems: list[str] = []
                        if forged_human:
                            problems.append("remove forged `verified:` `human:` entries")
                        if yaml_err:
                            problems.append(yaml_err)
                        else:
                            if (is_kg_concept or is_research or had_existing_type) and not has_proj_type:
                                problems.append("add `type:`" + (" (`research`)" if is_research else ""))
                            if is_entity and not has_proj_id:
                                problems.append("add `id:`")
                            if (is_kg_concept or is_research or had_existing_type or has_proj_type) and not has_proj_title:
                                problems.append("add `title:`")

                        if problems:
                            rule_name = "okf_create_frontmatter" if tool_name == "create_wiki" else "okf_frontmatter_integrity"
                            if self._consume_guide_budget(
                                rule_name, f"{ws}:{rel_path}", cap=MAX_GUIDES_SOFT_RULE, integrity=True
                            ):
                                return Guide(
                                    reason=(
                                        f"Fix OKF v0.3 frontmatter for '{safe_path}' before `{tool_name}`: "
                                        + "; ".join(problems)
                                        + "."
                                    )
                                )

                # OKF Rule B: Redirect edits/moves away from `status: deprecated` concepts toward active `superseded_by`.
                if (
                    tool_name in (*_WIKI_EDIT_TOOLS, _WIKI_MOVE_TOOL)
                    and existing_okf is not None
                    and existing_okf.lifecycle_status == "deprecated"
                    and self._consume_guide_budget("okf_deprecated_edit", f"{ws}:{rel_path}", cap=MAX_GUIDES_SOFT_RULE)
                ):
                    if tool_name == _WIKI_MOVE_TOOL:
                        return Guide(
                            reason=(
                                f"'{safe_path}' is `deprecated`; moving it can break relative `superseded_by`/source "
                                "links (OKF §6.2). Leave deprecated records in place unless explicitly requested."
                            )
                        )
                    active_rep = _resolve_active_superseded_target(mount, rel_path, existing_okf)
                    if active_rep:
                        safe_rep = _sanitize_steering_path(active_rep)
                        return Guide(
                            reason=(
                                f"'{safe_path}' is `deprecated` (superseded by '{safe_rep}'). "
                                "Read and update that active replacement instead of editing the deprecated page."
                            )
                        )
                    note = " (`superseded_by` is missing or broken)" if existing_okf.raw_superseded_by else ""
                    return Guide(
                        reason=(
                            f"'{safe_path}' has OKF status `deprecated`{note}. "
                            "Avoid editing deprecated records; update or create an active replacement page instead."
                        )
                    )

                is_human_reviewed = bool(
                    existing_okf is not None
                    and existing_okf.trust_tier == "human-reviewed"
                    and existing_okf.lifecycle_status != "deprecated"
                )
                is_contested = bool(existing_okf is not None and _is_contested_page(existing_fm, existing_okf))

                # Rule 1: Read existing wiki page before patching or full-page replacing it.
                if tool_name in _WIKI_EDIT_TOOLS:
                    mode = str(args.get("mode") or "append").strip().lower()
                    needs_read = tool_name == "patch_wiki" or mode != "append"
                    if needs_read:
                        with self._state.lock:
                            already_read = (ws, rel_path) in self._state.read_wiki_keys or (
                                "*",
                                rel_path,
                            ) in self._state.read_wiki_keys
                        if not already_read and self._consume_guide_budget(
                            "read_before_edit", f"{ws}:{rel_path}", cap=MAX_GUIDES_SOFT_RULE
                        ):
                            extra = ""
                            if is_human_reviewed and existing_okf is not None:
                                verifier = _latest_human_verifier(existing_okf)
                                extra = (
                                    f" Note: page is `human-reviewed` (by {verifier}); if you edit it, "
                                    "bump `generated.at` to current UTC while keeping `verified:` history."
                                )
                                self._mark_rule_consumed("okf_human_reviewed_edit", f"{ws}:{rel_path}")
                            elif is_contested:
                                extra = " Note: page is a `contested` decision; preserve provenance/sources."
                                self._mark_rule_consumed("okf_contested_edit", f"{ws}:{rel_path}")
                            return Guide(
                                reason=(
                                    f"Read '{safe_path}' via `read_wiki` before `{tool_name}` "
                                    f"to verify exact existing content.{extra}"
                                )
                            )

                # OKF Rule C1: Warn once before editing, moving, or deleting an OKF `human-reviewed` concept
                # when no interactive HITL Confirm/Deny interrupt handler is active.
                if (
                    not self._hitl_okf_human_reviewed_active
                    and tool_name in (*_WIKI_EDIT_TOOLS, _WIKI_DELETE_TOOL, _WIKI_MOVE_TOOL)
                    and is_human_reviewed
                    and existing_okf is not None
                    and self._consume_guide_budget(
                        "okf_human_reviewed_edit", f"{ws}:{rel_path}", cap=MAX_GUIDES_SOFT_RULE
                    )
                ):
                    verifier = _latest_human_verifier(existing_okf)
                    if tool_name == _WIKI_DELETE_TOOL:
                        return Guide(
                            reason=(
                                f"'{safe_path}' is `human-reviewed` (by {verifier}). "
                                "Prefer deprecating (`status: deprecated` + `superseded_by`) over deleting "
                                "unless deletion was explicitly requested."
                            )
                        )
                    if tool_name == _WIKI_MOVE_TOOL:
                        return Guide(
                            reason=(
                                f"'{safe_path}' is `human-reviewed` (by {verifier}). "
                                "Moving it may disrupt provenance/backlinks; confirm the move was requested."
                            )
                        )
                    return Guide(
                        reason=(
                            f"'{safe_path}' is `human-reviewed` (by {verifier}). "
                            f"Confirm `{tool_name}` was requested; if editing, keep `verified:` history and bump "
                            "`generated: {by, at}` to current UTC so it transitions to `Needs re-review`."
                        )
                    )

                # OKF Rule C2: Warn once before editing, moving, or deleting a `contested` decision.
                if (
                    tool_name in (*_WIKI_EDIT_TOOLS, _WIKI_DELETE_TOOL, _WIKI_MOVE_TOOL)
                    and is_contested
                    and self._consume_guide_budget(
                        "okf_contested_edit", f"{ws}:{rel_path}", cap=MAX_GUIDES_SOFT_RULE
                    )
                ):
                    return Guide(
                        reason=(
                            f"'{safe_path}' is a `contested` decision with conflicting meeting statements. "
                            "Preserve provenance/sources and do not overwrite/delete it unless the user resolved the dispute."
                        )
                    )

        # Rule 2: Preview meeting task sync with dry_run=true before writing task files.
        if tool_name == _SYNC_MEETING_TOOL and not _is_true_flag(args.get("dry_run")):
            mid = _safe_pos_int(args.get("meeting_id"))
            if mid is not None and not self._direct_sync_confirmed:
                with self._state.lock:
                    previewed = mid in self._state.previewed_sync_meetings
                if not previewed and self._consume_guide_budget(
                    "sync_dry_run", str(mid), cap=MAX_GUIDES_SOFT_RULE
                ):
                    return Guide(
                        reason=(
                            f"Run `sync_meeting_tasks(meeting_id={mid}, dry_run=true)` first to preview "
                            "new/existing/dismissed task candidates before writing task files."
                        )
                    )

        # Rule 3: Break identical failing/empty retry loops (protected integrity budget).
        if tool_name not in _REPEAT_SKIP_TOOLS:
            fp = _call_fingerprint(tool_name, args)
            with self._state.lock:
                prev_unproductive = self._state.unproductive_counts.get(fp, 0)
            if prev_unproductive >= REPEAT_UNPRODUCTIVE_THRESHOLD and self._consume_guide_budget(
                "repeat_loop", fp, cap=MAX_GUIDES_REPEAT_LOOP, integrity=True
            ):
                return Guide(
                    reason=(
                        f"`{tool_name}` failed or returned empty {prev_unproductive} times with identical args. "
                        "Change your query/parameters or pick a different tool."
                    )
                )

        return Proceed(reason="No steering intervention required.")


def seed_steering_from_history(
    prior_messages: Sequence[Any],
    *,
    mounts: Optional[Mapping[str, dict[str, Any]]] = None,
) -> tuple[list[tuple[str, str]], list[int]]:
    """Extract already-read wiki pages and dry-run previewed meetings from prior session turns."""
    read_keys: set[tuple[str, str]] = set()
    previewed_meetings: set[int] = set()
    # Collect tool results across ALL messages first: live `load_session()` stores `tool_calls`
    # on `role="assistant"` messages and paired `tool_results` on the subsequent `role="tool"` message.
    err_by_id: dict[str, bool] = {}
    for msg in prior_messages:
        for tr in getattr(msg, "tool_results", None) or ():
            tr_cid = getattr(tr, "call_id", "")
            if tr_cid:
                err_by_id[tr_cid] = err_by_id.get(tr_cid, False) or bool(getattr(tr, "is_error", False))
    for msg in prior_messages:
        calls = getattr(msg, "tool_calls", None) or ()
        if not calls:
            continue
        for tc in calls:
            cid = getattr(tc, "call_id", "")
            # Fail closed when a tool call errored, was cancelled by steering, or has no paired result.
            if cid and err_by_id.get(cid, True):
                continue
            name = str(getattr(tc, "name", "") or "").strip()
            args = getattr(tc, "arguments", None)
            if not isinstance(args, dict):
                continue
            if name in _WIKI_READ_SEED_TOOLS or name in (_WIKI_DELETE_TOOL, _WIKI_MOVE_TOOL):
                _apply_wiki_ledger_mutation(read_keys, name, args, mounts=mounts)
            elif name == _SYNC_MEETING_TOOL and _is_true_flag(args.get("dry_run")):
                mid = _safe_pos_int(args.get("meeting_id"))
                if mid is not None:
                    previewed_meetings.add(mid)
    return sorted(read_keys), sorted(previewed_meetings)


def resolve_steering_enabled() -> bool:
    """Resolve ``TINA_STRANDS_STEERING`` rollout flag (default ``off`` until explicitly opted in)."""
    raw = (os.environ.get("TINA_STRANDS_STEERING") or "").strip().lower()
    return raw in ("1", "true", "yes", "on", "enabled")


def build_steering_plugin(
    *,
    voice_sandbox: bool,
    structured_output: bool,
    has_tools: bool,
    user_input: str = "",
    mounts: Optional[Mapping[str, dict[str, Any]]] = None,
    prior_messages: Sequence[Any] = (),
    external_tools: Iterable[str] = (),
    is_cancelled: Optional[Callable[[], bool]] = None,
    hitl_okf_human_reviewed_active: bool = False,
) -> tuple[Optional[TinaSteeringHandler], str]:
    """Return ``(steering_plugin, mode_label)`` honoring opt-in flag and isolation gates."""
    if voice_sandbox or structured_output or not has_tools:
        return None, "off"
    if not resolve_steering_enabled():
        return None, "off"
    initial_reads, initial_previews = seed_steering_from_history(prior_messages, mounts=mounts)
    plugin = TinaSteeringHandler(
        user_input=user_input,
        mounts=mounts,
        initial_read_wiki_keys=initial_reads,
        initial_previewed_sync_meetings=initial_previews,
        external_tools=external_tools,
        is_cancelled=is_cancelled,
        hitl_okf_human_reviewed_active=hitl_okf_human_reviewed_active,
    )
    return plugin, "on"
