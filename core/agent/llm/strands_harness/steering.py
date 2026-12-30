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
from pathlib import PurePosixPath
import re
import threading
import unicodedata
from typing import Any, Callable, Iterable, Mapping, Optional, Sequence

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

from llm.workspace_tools import resolve_mount

logger = logging.getLogger(__name__)

STEERING_PLUGIN_NAME = "tina:steering"

MAX_GUIDES_SOFT_RULE = 1
MAX_GUIDES_REPEAT_LOOP = 2
MAX_TOTAL_GUIDES_PER_TURN = 4
REPEAT_UNPRODUCTIVE_THRESHOLD = 2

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
    """Return True when the user's prompt explicitly confirms writing synced tasks without preview."""
    folded = _fold_ascii(user_input)
    return bool(_DIRECT_SYNC_CONFIRM_RE.search(folded))


def _norm_rel_path(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = raw.strip().replace("\\", "/")
    if not cleaned:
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
    ) -> None:
        self.lock = threading.RLock()
        self.read_wiki_keys: set[tuple[str, str]] = set(initial_read_wiki_keys)
        self.previewed_sync_meetings: set[int] = set(initial_previewed_sync_meetings)
        self.unproductive_counts: dict[str, int] = {}
        self.steering_cancelled_ids: set[str] = set()
        self.guide_counts: dict[str, int] = {}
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
        rel_path = _norm_rel_path(args.get("path"))
        if rel_path:
            ws = _norm_workspace(args.get("workspace"), mounts)
            read_keys.add((ws, rel_path))
    elif tool_name == _WIKI_DELETE_TOOL:
        rel_path = _norm_rel_path(args.get("path"))
        if rel_path:
            ws = _norm_workspace(args.get("workspace"), mounts)
            read_keys.discard((ws, rel_path))
    elif tool_name == _WIKI_MOVE_TOOL:
        src_path = _norm_rel_path(args.get("path"))
        dst_path = _norm_rel_path(args.get("destination"))
        ws = _norm_workspace(args.get("workspace"), mounts)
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

    Enforces 3 contextual just-in-time guidance rules without interfering with hard security
    governance hooks, MCP approval interrupts, or streaming text output:
    1. ``read_before_edit``: require ``read_wiki`` before ``patch_wiki`` / ``update_wiki(replace)``.
    2. ``sync_dry_run``: require ``sync_meeting_tasks(dry_run=true)`` before live task sync unless
       already previewed in this session or explicitly confirmed by the user.
    3. ``repeat_loop``: redirect the model if the exact same ``(tool, args)`` call has already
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
    ) -> None:
        self._state = _SteeringLedgerState(
            initial_read_wiki_keys=initial_read_wiki_keys,
            initial_previewed_sync_meetings=initial_previewed_sync_meetings,
        )
        self._user_input = user_input or ""
        self._direct_sync_confirmed = user_confirmed_direct_sync(self._user_input)
        self._mounts = mounts
        self._external_tools: frozenset[str] = frozenset(
            str(name).strip() for name in external_tools if str(name).strip()
        )
        self._is_cancelled = is_cancelled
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

    def _consume_guide_budget(self, rule: str, target_key: str, *, cap: int) -> bool:
        with self._state.lock:
            if self._state.total_guides >= MAX_TOTAL_GUIDES_PER_TURN:
                return False
            key = f"{rule}:{target_key}"
            used = self._state.guide_counts.get(key, 0)
            if used >= cap:
                return False
            self._state.guide_counts[key] = used + 1
            self._state.total_guides += 1
            self._state.triggered_rules.append(rule)
            return True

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

        # Rule 1: Read existing wiki page before patching or full-page replacing it.
        if tool_name in _WIKI_EDIT_TOOLS:
            mode = str(args.get("mode") or "").strip().lower()
            needs_read = tool_name == "patch_wiki" or mode != "append"
            rel_path = _norm_rel_path(args.get("path"))
            if needs_read and rel_path:
                ws = _norm_workspace(args.get("workspace"), self._mounts)
                with self._state.lock:
                    already_read = (ws, rel_path) in self._state.read_wiki_keys or (
                        "*",
                        rel_path,
                    ) in self._state.read_wiki_keys
                if not already_read and self._consume_guide_budget(
                    "read_before_edit", f"{ws}:{rel_path}", cap=MAX_GUIDES_SOFT_RULE
                ):
                    return Guide(
                        reason=(
                            f"Read '{rel_path}' via `read_wiki` before editing it with `{tool_name}` "
                            "so you verify the exact existing content and avoid overwriting or mismatching text."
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

        # Rule 3: Break identical failing/empty retry loops.
        if tool_name not in _REPEAT_SKIP_TOOLS:
            fp = _call_fingerprint(tool_name, args)
            with self._state.lock:
                prev_unproductive = self._state.unproductive_counts.get(fp, 0)
            if prev_unproductive >= REPEAT_UNPRODUCTIVE_THRESHOLD and self._consume_guide_budget(
                "repeat_loop", fp, cap=MAX_GUIDES_REPEAT_LOOP
            ):
                return Guide(
                    reason=(
                        f"`{tool_name}` already failed or returned empty {prev_unproductive} times with "
                        "these exact arguments in this turn. Change your query/parameters or pick a "
                        "different tool instead of repeating the identical call."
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
    for msg in prior_messages:
        calls = getattr(msg, "tool_calls", None) or ()
        if not calls:
            continue
        results = getattr(msg, "tool_results", None) or ()
        err_by_id = {
            getattr(tr, "call_id", ""): bool(getattr(tr, "is_error", False))
            for tr in results
            if getattr(tr, "call_id", "")
        }
        for tc in calls:
            cid = getattr(tc, "call_id", "")
            if cid and err_by_id.get(cid, False):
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
    )
    return plugin, "on"
