"""Tests for hardened, zero-LLM-cost Strands ``TinaSteeringHandler`` plugin."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any, Optional

import httpx
import pytest
from opentelemetry.sdk.trace.export import SpanExporter, SpanExportResult
from strands.vended_plugins.steering import Guide, Proceed

from llm.strands_harness.harness import StrandsWorkspaceHarness
from llm.strands_harness.steering import (
    MAX_TOTAL_GUIDES_PER_TURN,
    TinaSteeringHandler,
    build_steering_plugin,
    resolve_steering_enabled,
    seed_steering_from_history,
    user_confirmed_direct_sync,
)
from llm.unified.types import (
    CanonicalMessage,
    StepComplete,
    TextDelta,
    ToolCallComplete,
    ToolCallPart,
    ToolResultPart,
    ToolSchema,
    TransportConfig,
    Usage,
)


class _RecordingExporter(SpanExporter):
    def __init__(self) -> None:
        self.spans: list[Any] = []

    def export(self, spans: Any) -> SpanExportResult:
        self.spans.extend(spans)
        return SpanExportResult.SUCCESS

    def shutdown(self) -> None:
        return None


class _ScriptedTransport:
    def __init__(self, steps: list[list[Any]]) -> None:
        self._steps = list(steps)
        self.seen_messages: list[list[CanonicalMessage]] = []

    def preflight(self, cfg: TransportConfig) -> Optional[str]:
        del cfg
        return None

    def stream_step(
        self,
        *,
        cfg: TransportConfig,
        system_blocks: list[str],
        messages: list[CanonicalMessage],
        tools: list[ToolSchema],
        output_schema: Optional[dict[str, Any]],
        deadline: float,
    ):
        del cfg, system_blocks, tools, output_schema, deadline
        self.seen_messages.append(list(messages))
        assert self._steps, "unexpected extra model call"
        yield from self._steps.pop(0)


def _seed_workspace_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    ws = tmp_path / "ws"
    (ws / "notes").mkdir(parents=True)
    (ws / "notes" / "roadmap.md").write_text("# Roadmap\n- Alpha\n", encoding="utf-8")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-test-steering-secret-999")
    monkeypatch.setenv("LLM_MODEL", "claude-3-5-haiku-latest")
    monkeypatch.setenv("TINA_STRANDS_MEMORY", "off")
    monkeypatch.setenv("TINA_STRANDS_BACKGROUND_TASKS", "off")
    monkeypatch.setenv("TINA_STRANDS_TODOS", "off")
    monkeypatch.setenv("TINA_STRANDS_SKILLS", "off")
    monkeypatch.setenv(
        "TINA_MOUNTS",
        json.dumps([{"slug": "seed", "path": str(ws), "role": "private", "write": True}]),
    )
    return ws


def test_steering_opt_in_gating_and_isolation(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TINA_STRANDS_STEERING", raising=False)
    assert resolve_steering_enabled() is False
    assert build_steering_plugin(voice_sandbox=False, structured_output=False, has_tools=True) == (None, "off")

    for on_val in ("1", "true", "yes", "on", "enabled"):
        monkeypatch.setenv("TINA_STRANDS_STEERING", on_val)
        assert resolve_steering_enabled() is True
        plugin, mode = build_steering_plugin(voice_sandbox=False, structured_output=False, has_tools=True)
        assert isinstance(plugin, TinaSteeringHandler) and mode == "on"
        assert build_steering_plugin(voice_sandbox=True, structured_output=False, has_tools=True) == (None, "off")
        assert build_steering_plugin(voice_sandbox=False, structured_output=True, has_tools=True) == (None, "off")
        assert build_steering_plugin(voice_sandbox=False, structured_output=False, has_tools=False) == (None, "off")

    for off_val in ("0", "false", "off", "no", "disabled"):
        monkeypatch.setenv("TINA_STRANDS_STEERING", off_val)
        assert resolve_steering_enabled() is False
        assert build_steering_plugin(voice_sandbox=False, structured_output=False, has_tools=True) == (None, "off")


def test_steering_read_before_edit_end_to_end_and_cross_turn_seeding(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws = _seed_workspace_env(monkeypatch, tmp_path)
    monkeypatch.setenv("TINA_STRANDS_STEERING", "on")
    chat_root = tmp_path / "chat"
    exporter = _RecordingExporter()

    # Step 1: blind patch_wiki -> steering cancels & guides read_wiki first
    # Step 2: read_wiki via alias "personal" -> succeeds (seeds canonical "seed" mount)
    # Step 3: patch_wiki via "seed" -> allowed & applies patch cleanly
    # Step 4: final answer
    transport = _ScriptedTransport([
        [
            ToolCallComplete(
                call=ToolCallPart(
                    call_id="c1",
                    name="patch_wiki",
                    arguments={
                        "workspace": "seed",
                        "path": "notes/roadmap.md",
                        "old_text": "- Alpha",
                        "new_text": "- Beta",
                    },
                )
            ),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=40, output_tokens=20)),
        ],
        [
            ToolCallComplete(
                call=ToolCallPart(
                    call_id="c2",
                    name="read_wiki",
                    arguments={"workspace": "personal", "path": "notes/roadmap.md"},
                )
            ),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=60, output_tokens=20)),
        ],
        [
            ToolCallComplete(
                call=ToolCallPart(
                    call_id="c3",
                    name="patch_wiki",
                    arguments={
                        "workspace": "seed",
                        "path": "notes/roadmap.md",
                        "old_text": "- Alpha",
                        "new_text": "- Beta",
                    },
                )
            ),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=80, output_tokens=20)),
        ],
        [
            TextDelta(text="Updated roadmap to Beta."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=90, output_tokens=15)),
        ],
    ])

    h = StrandsWorkspaceHarness(transport_factory=lambda _c: transport, span_exporter=exporter)
    h.prepare(ws, chat_root=chat_root)
    events = list(h.run_turn(ws, "Update notes/roadmap.md to Beta", allowed_tools=("Read", "Edit")))

    done = events[-1]
    assert done["type"] == "done" and done["ok"] is True
    assert "- Beta" in (ws / "notes" / "roadmap.md").read_text(encoding="utf-8")

    t_results = [e for e in events if e.get("type") == "tool-result"]
    assert len(t_results) == 3
    assert t_results[0]["ok"] is False and "read_wiki" in t_results[0]["summary"]
    assert t_results[1]["ok"] is True
    assert t_results[2]["ok"] is True
    assert any((sp.attributes or {}).get("tina.steering_mode") == "on" for sp in exporter.spans)

    # Turn 2 in the SAME session: file was already read in Turn 1, so direct patch_wiki proceeds immediately.
    sid = done["sessionId"]
    transport2 = _ScriptedTransport([
        [
            ToolCallComplete(
                call=ToolCallPart(
                    call_id="c4",
                    name="patch_wiki",
                    arguments={
                        "workspace": "seed",
                        "path": "notes/roadmap.md",
                        "old_text": "- Beta",
                        "new_text": "- Gamma",
                    },
                )
            ),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=60, output_tokens=20)),
        ],
        [
            TextDelta(text="Updated to Gamma."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=70, output_tokens=10)),
        ],
    ])
    h2 = StrandsWorkspaceHarness(transport_factory=lambda _c: transport2)
    h2.prepare(ws, chat_root=chat_root)
    events2 = list(h2.run_turn(ws, "Update notes/roadmap.md to Gamma", allowed_tools=("Read", "Edit"), session=sid))
    assert events2[-1]["ok"] is True
    assert "- Gamma" in (ws / "notes" / "roadmap.md").read_text(encoding="utf-8")
    t_res2 = [e for e in events2 if e.get("type") == "tool-result"]
    assert len(t_res2) == 1 and t_res2[0]["ok"] is True


def test_steering_append_and_create_not_blocked_and_hard_governance_precedence(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws = _seed_workspace_env(monkeypatch, tmp_path)
    monkeypatch.setenv("TINA_STRANDS_STEERING", "on")

    # 1. update_wiki(mode='append') without prior read_wiki is allowed immediately.
    # 2. patch_wiki containing ```openui fence is blocked by TinaGovernanceHookProvider FIRST —
    #    steering MUST NOT overwrite that hard security error message!
    transport = _ScriptedTransport([
        [
            ToolCallComplete(
                call=ToolCallPart(
                    call_id="c_app",
                    name="update_wiki",
                    arguments={
                        "workspace": "seed",
                        "path": "notes/roadmap.md",
                        "mode": "append",
                        "text": "- Appended item\n",
                    },
                )
            ),
            ToolCallComplete(
                call=ToolCallPart(
                    call_id="c_oui",
                    name="patch_wiki",
                    arguments={
                        "workspace": "seed",
                        "path": "notes/roadmap.md",
                        "old_text": "- Alpha",
                        "new_text": "```openui\nCard()\n```",
                    },
                )
            ),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=40, output_tokens=20)),
        ],
        [
            TextDelta(text="Done."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=50, output_tokens=10)),
        ],
    ])
    h = StrandsWorkspaceHarness(transport_factory=lambda _c: transport)
    h.prepare(ws, chat_root=tmp_path / "chat")
    events = list(h.run_turn(ws, "Append item and test openui fence", allowed_tools=("Read", "Edit")))
    assert events[-1]["ok"] is True
    t_results = [e for e in events if e.get("type") == "tool-result"]
    assert t_results[0]["ok"] is True
    assert "- Appended item" in (ws / "notes" / "roadmap.md").read_text(encoding="utf-8")
    assert t_results[1]["ok"] is False
    assert "openui" in t_results[1]["summary"].lower()
    assert "read_wiki" not in t_results[1]["summary"].lower()


def test_steering_sync_meeting_tasks_dry_run_preview_and_direct_confirm(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws = _seed_workspace_env(monkeypatch, tmp_path)
    monkeypatch.setenv("TINA_STRANDS_STEERING", "on")
    monkeypatch.setenv("TINA_MEETING_BRIDGE_URL", "http://agent-api.internal:8100")
    monkeypatch.setenv("TINA_AGENT_IDENTITY_TOKEN", "tok-meeting-bridge-test")

    def _bridge_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/meetings/116/summary"):
            return httpx.Response(
                200,
                json={
                    "meeting_id": 116,
                    "title": "Sprint Planning",
                    "shared": False,
                    "action_items": [{"text": "Finalize Sprint Goal", "owner": "Quang"}],
                },
            )
        return httpx.Response(404, json={"detail": "not found"})

    # Step 1: sync_meeting_tasks(dry_run=False) without preview -> guided to run dry_run=true
    # Step 2: sync_meeting_tasks(dry_run=True) -> succeeds, unlocks meeting 116
    # Step 3: sync_meeting_tasks(dry_run=False) -> succeeds and writes task file
    transport = _ScriptedTransport([
        [
            ToolCallComplete(
                call=ToolCallPart(
                    call_id="s1",
                    name="sync_meeting_tasks",
                    arguments={"meeting_id": 116, "dry_run": False},
                )
            ),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=40, output_tokens=20)),
        ],
        [
            ToolCallComplete(
                call=ToolCallPart(
                    call_id="s2",
                    name="sync_meeting_tasks",
                    arguments={"meeting_id": 116, "dry_run": True},
                )
            ),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=60, output_tokens=20)),
        ],
        [
            ToolCallComplete(
                call=ToolCallPart(
                    call_id="s3",
                    name="sync_meeting_tasks",
                    arguments={"meeting_id": 116, "dry_run": False},
                )
            ),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=80, output_tokens=20)),
        ],
        [
            TextDelta(text="Synced task from meeting 116."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=90, output_tokens=10)),
        ],
    ])
    h = StrandsWorkspaceHarness(
        transport_factory=lambda _c: transport,
        http_transport=httpx.MockTransport(_bridge_handler),
    )
    from llm.workspace_tools import CONTEXT_SENTINEL

    h.prepare(ws, chat_root=tmp_path / "chat")
    # Even if server-injected context BEFORE CONTEXT_SENTINEL contains "confirm", steering must still
    # require dry_run=true because direct-sync confirmation only trusts `write_intent_text`.
    prompt_with_preamble = (
        "Meeting title: Confirm Sprint Plan\n"
        f"{CONTEXT_SENTINEL}\n"
        "Lưu các task từ cuộc họp 116 vào workspace"
    )
    events = list(h.run_turn(ws, prompt_with_preamble, allowed_tools=("Read", "Edit")))
    assert events[-1]["ok"] is True
    t_results = [e for e in events if e.get("type") == "tool-result"]
    assert len(t_results) == 3
    assert t_results[0]["ok"] is False and "dry_run=true" in t_results[0]["summary"]
    assert t_results[1]["ok"] is True
    assert t_results[2]["ok"] is True
    assert list((ws / "kg" / "entities" / "task").glob("meeting-116-*.md"))

    # Explicit confirmation phrases bypass dry-run steering immediately.
    assert user_confirmed_direct_sync("Tôi đã xác nhận đồng bộ task ngay") is True
    assert user_confirmed_direct_sync("Please confirm and create tasks immediately") is True
    assert user_confirmed_direct_sync("Đồng bộ action item cuộc họp 116") is False

    handler_confirmed = TinaSteeringHandler(user_input="Tạo luôn task từ họp 116 không cần xem trước")
    action = asyncio.run(
        handler_confirmed.steer_before_tool(
            agent=None,
            tool_use={"toolUseId": "sc1", "name": "sync_meeting_tasks", "input": {"meeting_id": 116}},
        )
    )
    assert isinstance(action, Proceed)


def test_steering_repeat_loop_guard_zero_secret_ledger_and_total_cap(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws = _seed_workspace_env(monkeypatch, tmp_path)
    monkeypatch.setenv("TINA_STRANDS_STEERING", "on")

    # Search for a nonexistent query twice (empty results) -> 3rd identical call is guided to change query ->
    # 4th call uses a new query that matches roadmap.md and succeeds!
    transport = _ScriptedTransport([
        [
            ToolCallComplete(
                call=ToolCallPart(call_id="r1", name="search_wiki", arguments={"query": "zzznonexistent999"})
            ),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=30, output_tokens=15)),
        ],
        [
            ToolCallComplete(
                call=ToolCallPart(call_id="r2", name="search_wiki", arguments={"query": "zzznonexistent999"})
            ),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=45, output_tokens=15)),
        ],
        [
            ToolCallComplete(
                call=ToolCallPart(call_id="r3", name="search_wiki", arguments={"query": "zzznonexistent999"})
            ),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=60, output_tokens=15)),
        ],
        [
            ToolCallComplete(
                call=ToolCallPart(call_id="r4", name="search_wiki", arguments={"query": "Alpha"})
            ),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=75, output_tokens=15)),
        ],
        [
            TextDelta(text="Found Alpha in roadmap."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=90, output_tokens=10)),
        ],
    ])
    h = StrandsWorkspaceHarness(transport_factory=lambda _c: transport)
    h.prepare(ws, chat_root=tmp_path / "chat")
    events = list(h.run_turn(ws, "Find roadmap info", allowed_tools=("Read",)))
    assert events[-1]["ok"] is True
    t_results = [e for e in events if e.get("type") == "tool-result"]
    assert len(t_results) == 4
    assert t_results[0]["ok"] is True
    assert t_results[1]["ok"] is True
    assert t_results[2]["ok"] is False and "Change your query" in t_results[2]["summary"]
    assert t_results[3]["ok"] is True

    # Unit check: anti-loop total guide cap + history seeding ignores errored reads + zero-secret ledger.
    handler = TinaSteeringHandler(user_input="edit files")
    for idx in range(MAX_TOTAL_GUIDES_PER_TURN + 2):
        act = asyncio.run(
            handler.steer_before_tool(
                agent=None,
                tool_use={
                    "toolUseId": f"cap_{idx}",
                    "name": "patch_wiki",
                    "input": {"workspace": "seed", "path": f"notes/p{idx}.md", "old_text": "a", "new_text": "b"},
                },
            )
        )
        if idx < MAX_TOTAL_GUIDES_PER_TURN:
            assert isinstance(act, Guide)
        else:
            assert isinstance(act, Proceed)
    assert handler.total_guides == MAX_TOTAL_GUIDES_PER_TURN

    # Prior errored read_wiki does NOT seed read_wiki_keys; successful dry_run sync DOES seed previewed meetings.
    prior = [
        CanonicalMessage(
            role="assistant",
            text="",
            tool_calls=(
                ToolCallPart(call_id="p_err", name="read_wiki", arguments={"workspace": "seed", "path": "notes/bad.md"}),
                ToolCallPart(call_id="p_ok", name="read_wiki", arguments={"workspace": "seed", "path": "notes/good.md"}),
                ToolCallPart(call_id="p_sync", name="sync_meeting_tasks", arguments={"meeting_id": 77, "dry_run": True}),
            ),
            tool_results=(
                ToolResultPart(call_id="p_err", name="read_wiki", content="Not found", is_error=True),
                ToolResultPart(call_id="p_ok", name="read_wiki", content="# Good", is_error=False),
                ToolResultPart(call_id="p_sync", name="sync_meeting_tasks", content='{"candidates": []}', is_error=False),
            ),
        )
    ]
    reads, previews = seed_steering_from_history(prior)
    assert ("seed", "notes/good.md") in reads
    assert ("seed", "notes/bad.md") not in reads
    assert previews == [77]


def test_steering_review_regressions_dry_run_string_confirm_regex_and_wiki_mutations() -> None:
    from types import SimpleNamespace

    # P1-1: dry_run="false" (string) must STILL trigger sync_dry_run Guide and NEVER seed previewed_sync_meetings.
    handler = TinaSteeringHandler(user_input="Sync meeting 116 tasks")
    cb = handler._context_callbacks[0]
    ctx = handler.steering_context

    act_str_false = asyncio.run(
        handler.steer_before_tool(
            agent=None,
            tool_use={
                "toolUseId": "df1",
                "name": "sync_meeting_tasks",
                "input": {"meeting_id": 116, "dry_run": "false"},
            },
        )
    )
    assert isinstance(act_str_false, Guide)

    cb(
        SimpleNamespace(
            tool_use={
                "toolUseId": "df2",
                "name": "sync_meeting_tasks",
                "input": {"meeting_id": 116, "dry_run": "false"},
            },
            result={"status": "success", "content": [{"text": '{"created": 1}'}]},
            exception=None,
            cancel_message=None,
        ),
        ctx,
    )
    assert 116 not in handler._state.previewed_sync_meetings

    cb(
        SimpleNamespace(
            tool_use={
                "toolUseId": "dt1",
                "name": "sync_meeting_tasks",
                "input": {"meeting_id": 116, "dry_run": "true"},
            },
            result={"status": "success", "content": [{"text": '{"candidates": []}'}]},
            exception=None,
            cancel_message=None,
        ),
        ctx,
    )
    assert 116 in handler._state.previewed_sync_meetings

    prior_str_flags = [
        CanonicalMessage(
            role="assistant",
            text="",
            tool_calls=(
                ToolCallPart(call_id="sf1", name="sync_meeting_tasks", arguments={"meeting_id": 201, "dry_run": "false"}),
                ToolCallPart(call_id="sf2", name="sync_meeting_tasks", arguments={"meeting_id": 202, "dry_run": "true"}),
            ),
            tool_results=(
                ToolResultPart(call_id="sf1", name="sync_meeting_tasks", content="{}", is_error=False),
                ToolResultPart(call_id="sf2", name="sync_meeting_tasks", content="{}", is_error=False),
            ),
        )
    ]
    _, previews_str = seed_steering_from_history(prior_str_flags)
    assert previews_str == [202]

    # P1-2: Bare "confirmed" / "đã xác nhận" must NOT bypass sync_dry_run.
    assert user_confirmed_direct_sync("Check what decisions were confirmed and sync meeting 116 tasks") is False
    assert user_confirmed_direct_sync("Kiểm tra các quyết định đã xác nhận và đồng bộ task họp 116") is False
    assert user_confirmed_direct_sync("Please confirm the sync for meeting 116") is True
    assert user_confirmed_direct_sync("Yes, create the tasks") is True
    assert user_confirmed_direct_sync("skip dry-run and sync meeting 116") is True

    h_bare_confirmed = TinaSteeringHandler(
        user_input="Check what decisions were confirmed and sync meeting 116 tasks"
    )
    act_bare = asyncio.run(
        h_bare_confirmed.steer_before_tool(
            agent=None,
            tool_use={"toolUseId": "bc1", "name": "sync_meeting_tasks", "input": {"meeting_id": 116}},
        )
    )
    assert isinstance(act_bare, Guide)

    # P2-1: delete_wiki invalidates & move_wiki remaps read_wiki_keys (both in-turn and history seeding).
    h_mut = TinaSteeringHandler(user_input="manage wiki")
    cb_mut = h_mut._context_callbacks[0]
    for tid, name, inp in (
        ("m1", "read_wiki", {"workspace": "seed", "path": "notes/a.md"}),
        ("m2", "delete_wiki", {"workspace": "seed", "path": "notes/a.md"}),
        ("m3", "read_wiki", {"workspace": "seed", "path": "notes/b.md"}),
        ("m4", "move_wiki", {"workspace": "seed", "path": "notes/b.md", "destination": "notes/c.md"}),
    ):
        cb_mut(
            SimpleNamespace(
                tool_use={"toolUseId": tid, "name": name, "input": inp},
                result={"status": "success", "content": [{"text": "ok"}]},
                exception=None,
                cancel_message=None,
            ),
            ctx,
        )
    assert ("seed", "notes/a.md") not in h_mut._state.read_wiki_keys
    assert ("seed", "notes/b.md") not in h_mut._state.read_wiki_keys
    assert ("seed", "notes/c.md") in h_mut._state.read_wiki_keys

    # Moving an unread source onto a previously-read path invalidates that destination path.
    cb_mut(
        SimpleNamespace(
            tool_use={
                "toolUseId": "m5",
                "name": "move_wiki",
                "input": {"workspace": "seed", "path": "notes/unread.md", "destination": "notes/c.md"},
            },
            result={"status": "success", "content": [{"text": "ok"}]},
            exception=None,
            cancel_message=None,
        ),
        ctx,
    )
    assert ("seed", "notes/c.md") not in h_mut._state.read_wiki_keys

    prior_mut = [
        CanonicalMessage(
            role="assistant",
            text="",
            tool_calls=(
                ToolCallPart(call_id="h1", name="read_wiki", arguments={"workspace": "seed", "path": "notes/del.md"}),
                ToolCallPart(call_id="h2", name="delete_wiki", arguments={"workspace": "seed", "path": "notes/del.md"}),
                ToolCallPart(call_id="h3", name="read_wiki", arguments={"workspace": "seed", "path": "notes/old.md"}),
                ToolCallPart(
                    call_id="h4",
                    name="move_wiki",
                    arguments={"workspace": "seed", "path": "notes/old.md", "destination": "notes/new.md"},
                ),
            ),
            tool_results=(
                ToolResultPart(call_id="h1", name="read_wiki", content="body", is_error=False),
                ToolResultPart(call_id="h2", name="delete_wiki", content="deleted", is_error=False),
                ToolResultPart(call_id="h3", name="read_wiki", content="body", is_error=False),
                ToolResultPart(call_id="h4", name="move_wiki", content="moved", is_error=False),
            ),
        )
    ]
    reads_mut, _ = seed_steering_from_history(prior_mut)
    assert reads_mut == [("seed", "notes/new.md")]


def test_steering_fail_open_model_noop_cancel_message_and_external_tools(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    handler = TinaSteeringHandler(user_input="test", external_tools=("custom_external_post",))
    cb = handler._context_callbacks[0]
    ctx = handler.steering_context

    # Model steering is an intentional no-op so streamed message-delta is never duplicated.
    model_event = SimpleNamespace(retry=False, agent=None, stop_response=None)
    asyncio.run(handler.provide_model_steering_guidance(model_event))  # type: ignore[arg-type]
    assert model_event.retry is False

    # P1-3: cancel_message short-circuits after-tool tracking even without toolUseId.
    cb(
        SimpleNamespace(
            tool_use={"toolUseId": "", "name": "search_wiki", "input": {"query": "q"}},
            result={"status": "error", "content": [{"text": "Cancelled by governance"}]},
            exception=None,
            cancel_message="Cancelled by governance",
        ),
        ctx,
    )
    assert handler._state.unproductive_counts == {}

    # P2-2: explicit external_tools are skipped in both after-tool tracking and before-tool steering.
    for idx in range(4):
        cb(
            SimpleNamespace(
                tool_use={"toolUseId": f"ext_{idx}", "name": "custom_external_post", "input": {"x": 1}},
                result={"status": "error", "content": [{"text": "boom"}]},
                exception=None,
                cancel_message=None,
            ),
            ctx,
        )
    assert handler._state.unproductive_counts == {}
    ext_ev = SimpleNamespace(
        cancel_tool=False,
        agent=None,
        tool_use={"toolUseId": "ext_5", "name": "custom_external_post", "input": {"x": 1}},
    )
    asyncio.run(handler.provide_tool_steering_guidance(ext_ev))  # type: ignore[arg-type]
    assert ext_ev.cancel_tool is False

    # P1-3: unexpected exceptions or malformed tool_use in steering fail open and never crash the turn.
    malformed_ev = SimpleNamespace(cancel_tool=False, agent=None, tool_use=None)
    asyncio.run(handler.provide_tool_steering_guidance(malformed_ev))  # type: ignore[arg-type]
    assert malformed_ev.cancel_tool is False
    cb(SimpleNamespace(tool_use=None, result=None, exception=None, cancel_message=None), ctx)

    async def _boom(**_kwargs: Any) -> Any:
        raise RuntimeError("injected steering failure")

    monkeypatch.setattr(handler, "steer_before_tool", _boom)
    boom_ev = SimpleNamespace(
        cancel_tool=False,
        agent=None,
        tool_use={"toolUseId": "b1", "name": "patch_wiki", "input": {"workspace": "seed", "path": "notes/a.md"}},
    )
    asyncio.run(handler.provide_tool_steering_guidance(boom_ev))  # type: ignore[arg-type]
    assert boom_ev.cancel_tool is False
