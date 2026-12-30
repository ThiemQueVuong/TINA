"""Tests for opt-in static Strands ``AgentSkills`` plugin (capability filtering, validation, zero taint, ephemeral replay)."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Optional

import pytest
from opentelemetry.sdk.trace.export import SpanExporter, SpanExportResult

from llm.strands_harness.executor import is_parallel_safe_tool_use
from llm.strands_harness.governance import SharedTurnGovernance
from llm.strands_harness.harness import StrandsWorkspaceHarness
from llm.strands_harness.models import TransportBridgeModel
from llm.strands_harness.skills import (
    SKILLS_TOOL_NAME,
    build_skills_plugin,
    build_static_skills,
    is_skill_error_message,
    is_valid_skill_name,
    resolve_skills_enabled,
)
from llm.strands_harness.todos import TODO_WRITE_TOOL_NAME
from llm.unified.history import append_turn, load_session, new_session_id
from llm.unified.types import (
    CanonicalMessage,
    StepComplete,
    TextDelta,
    ToolCallComplete,
    ToolCallPart,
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
        self.seen_tools: list[list[str]] = []
        self.seen_systems: list[str] = []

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
        del cfg, messages, output_schema, deadline
        self.seen_tools.append([t.name for t in tools])
        self.seen_systems.append("\n".join(system_blocks))
        assert self._steps, "unexpected extra model call"
        yield from self._steps.pop(0)


def test_skills_opt_in_gating_and_name_validation(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TINA_STRANDS_SKILLS", raising=False)
    assert resolve_skills_enabled() is False
    assert build_skills_plugin(
        voice_sandbox=False,
        structured_output=False,
        available_tools=("get_meeting_summary",),
    ) == (None, "off")

    assert is_valid_skill_name("a") is True
    assert is_valid_skill_name("meeting-coach") is True
    assert is_valid_skill_name("openui-layout") is True
    assert is_valid_skill_name("a" * 64) is True
    for bad in (
        "",
        "-leading",
        "trailing-",
        "double--dash",
        "a" * 65,
        "Meeting-Coach",
        "../secret",
        "a/b",
        "has space",
        "https://evil.test/SKILL.md",
        None,
        123,
    ):
        assert is_valid_skill_name(bad) is False

    assert is_skill_error_message("Error: skill_name is required. Available skills: meeting-coach") is True
    assert is_skill_error_message("Skill 'missing' not found. Available skills: meeting-coach") is True
    assert is_skill_error_message("Skill 'meeting-coach' activated (no instructions available).") is False
    assert is_skill_error_message("Error: handle gracefully in playbook instructions.") is False
    assert is_skill_error_message("Skill 'note' example inside instructions.") is False
    assert is_parallel_safe_tool_use({"toolUseId": "sk_par", "name": SKILLS_TOOL_NAME, "input": {"skill_name": "meeting-coach"}}) is True

    for on_val in ("1", "true", "yes", "on", "enabled"):
        monkeypatch.setenv("TINA_STRANDS_SKILLS", on_val)
        assert resolve_skills_enabled() is True
        plugin, mode = build_skills_plugin(
            voice_sandbox=False,
            structured_output=False,
            available_tools=("get_meeting_summary",),
        )
        assert plugin is not None and mode == "on"
        assert build_skills_plugin(
            voice_sandbox=True,
            structured_output=False,
            available_tools=("get_meeting_summary",),
        ) == (None, "off")
        assert build_skills_plugin(
            voice_sandbox=False,
            structured_output=True,
            available_tools=("get_meeting_summary",),
        ) == (None, "off")
        assert build_skills_plugin(
            voice_sandbox=False,
            structured_output=False,
            available_tools=("calculate",),
            openui_enabled=False,
        ) == (None, "off")


def test_static_skills_capability_filtering_and_no_external_sources() -> None:
    # Only meeting summary tools granted -> meeting-recap, meeting-prep, meeting-follow-up only
    m_skills = build_static_skills(
        available_tools=("list_meetings", "get_meeting_summary"),
        openui_enabled=False,
    )
    assert [s.name for s in m_skills] == ["meeting-recap", "meeting-prep", "meeting-follow-up"]
    assert m_skills[0].allowed_tools == ["list_meetings", "get_meeting_summary"]
    assert m_skills[0].path is None

    # Schedule-only tool -> meeting-prep only
    assert [
        s.name for s in build_static_skills(available_tools=("list_upcoming_schedule",))
    ] == ["meeting-prep"]

    # Transcript-only tool -> recap, coach, clip, follow-up (no prep without schedule/list_meetings)
    assert [
        s.name for s in build_static_skills(available_tools=("search_transcript",))
    ] == ["meeting-recap", "meeting-coach", "meeting-clip", "meeting-follow-up"]

    # Navigation-only open_ui must NOT unlock the Canvas openui-layout playbook
    assert build_static_skills(available_tools=("open_ui",), openui_enabled=True) == []
    # Canvas viz tools unlock openui-layout ONLY when openui_enabled is True (not widget/off)
    assert build_static_skills(available_tools=("render_table",), openui_enabled=False) == []
    ou_skills = build_static_skills(available_tools=("open_ui", "render_table"), openui_enabled=True)
    assert [s.name for s in ou_skills] == ["openui-layout"]
    assert ou_skills[0].allowed_tools == ["render_table"]

    # Full toolbelt with OpenUI -> all 7 static skills
    all_skills = build_static_skills(
        available_tools=(
            "list_upcoming_schedule",
            "list_meetings",
            "get_meeting_summary",
            "search_transcript",
            "get_transcript_window",
            "reach_web_search",
            "reach_web_read",
            "open_ui",
            "render_table",
        ),
        openui_enabled=True,
    )
    assert [s.name for s in all_skills] == [
        "meeting-recap",
        "meeting-coach",
        "meeting-clip",
        "meeting-prep",
        "meeting-follow-up",
        "deep-research",
        "openui-layout",
    ]
    assert all(s.path is None for s in all_skills)


def test_skills_end_to_end_with_todos_validation_no_taint_and_ephemeral_replay(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    chat_root = tmp_path / "chat"
    monkeypatch.setenv("TINA_STRANDS_SKILLS", "on")
    monkeypatch.setenv("TINA_STRANDS_TODOS", "on")
    monkeypatch.setenv("TINA_STRANDS_MEMORY", "off")
    monkeypatch.setenv("TINA_STRANDS_BACKGROUND_TASKS", "off")
    monkeypatch.setenv("TINA_MOUNTS", json.dumps([{"slug": "seed", "role": "private", "path": str(ws), "write": True, "primary": True}]))
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-skills-test-key-12345")
    monkeypatch.setenv("LLM_MODEL", "claude-3-5-haiku-latest")

    transport = _ScriptedTransport([
        [
            ToolCallComplete(call=ToolCallPart(
                call_id="sk_bad",
                name=SKILLS_TOOL_NAME,
                arguments={"skill_name": "../etc/passwd"},
            )),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=20, output_tokens=10)),
        ],
        [
            ToolCallComplete(call=ToolCallPart(
                call_id="sk_missing",
                name=SKILLS_TOOL_NAME,
                arguments={"skill_name": "nonexistent-skill"},
            )),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=20, output_tokens=10)),
        ],
        [
            ToolCallComplete(call=ToolCallPart(
                call_id="sk_ok",
                name=SKILLS_TOOL_NAME,
                arguments={"skill_name": "openui-layout"},
            )),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=30, output_tokens=15)),
        ],
        [
            TextDelta(text="Used openui-layout guidance cleanly."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=25, output_tokens=10)),
        ],
    ])
    exporter = _RecordingExporter()
    harness = StrandsWorkspaceHarness(
        transport_factory=lambda _c: transport,
        span_exporter=exporter,
    )
    harness.prepare(ws, chat_root=chat_root)
    events = list(harness.run_turn(ws, "/ui compare options", allowed_tools=("Read",)))

    # Both plugins coexist cleanly and metadata XML is injected into system prompt
    assert SKILLS_TOOL_NAME in transport.seen_tools[0]
    assert TODO_WRITE_TOOL_NAME in transport.seen_tools[0]
    assert "<available_skills>" in transport.seen_systems[0]
    assert "<name>openui-layout</name>" in transport.seen_systems[0]

    done = events[-1]
    assert done["ok"] is True
    assert done["reply"] == "Used openui-layout guidance cleanly."

    t_results = [e for e in events if e["type"] == "tool-result"]
    assert len(t_results) == 3
    assert t_results[0]["ok"] is False
    assert "Invalid skill_name" in t_results[0]["summary"]
    assert t_results[1]["ok"] is False
    assert "not found" in t_results[1]["summary"].lower()
    assert t_results[2]["ok"] is True
    assert "openui-layout" in t_results[2]["summary"]

    # Turn-2 LLM replay strips `skills` (unified rollback safe) while ui_steps retains it
    sid = done["sessionId"]
    assert sid
    reloaded, _ = load_session(chat_root, sid)
    assert len(reloaded) == 2
    assert reloaded[1].tool_calls == ()
    assert reloaded[1].tool_results == ()

    jsonl_path = next((chat_root / ".claude" / "tina-unified").glob("unified-*.jsonl"))
    agent_rec = json.loads(jsonl_path.read_text(encoding="utf-8").splitlines()[1])
    assert agent_rec["external_taint"] is False
    assert any(s.get("tool") == SKILLS_TOOL_NAME for s in (agent_rec.get("ui_steps") or []))
    assert any((sp.attributes or {}).get("tina.skills_mode") == "on" for sp in exporter.spans)


def test_skills_excluded_when_default_off_or_voice_sandbox(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-skills-off-key")
    monkeypatch.setenv("LLM_MODEL", "claude-3-5-haiku-latest")
    monkeypatch.setenv("TINA_STRANDS_MEMORY", "off")
    monkeypatch.setenv("TINA_STRANDS_BACKGROUND_TASKS", "off")
    monkeypatch.delenv("TINA_STRANDS_SKILLS", raising=False)

    t_def = _ScriptedTransport([
        [TextDelta(text="Off ok"), StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=5, output_tokens=5))]
    ])
    h = StrandsWorkspaceHarness(transport_factory=lambda _c: t_def)
    h.prepare(ws, chat_root=tmp_path / "chat_def")
    assert list(h.run_turn(ws, "/ui hi", allowed_tools=("Read",)))[-1]["ok"] is True
    assert SKILLS_TOOL_NAME not in t_def.seen_tools[0]
    assert "<available_skills>" not in t_def.seen_systems[0]

    monkeypatch.setenv("TINA_STRANDS_SKILLS", "on")
    t_voice = _ScriptedTransport([
        [TextDelta(text="Voice ok"), StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=5, output_tokens=5))]
    ])
    h2 = StrandsWorkspaceHarness(transport_factory=lambda _c: t_voice)
    h2.prepare(ws, chat_root=None)
    assert list(h2.run_turn(ws, "hi", allowed_tools=()))[-1]["ok"] is True
    assert SKILLS_TOOL_NAME not in t_voice.seen_tools[0]


def test_transport_bridge_forwards_tail_available_skills_despite_prose_mention(
    tmp_path: Path,
) -> None:
    import asyncio
    from llm.unified.tools import ToolRouter

    ws = tmp_path / "ws"
    ws.mkdir()
    transport = _ScriptedTransport([
        [TextDelta(text="ok"), StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=5, output_tokens=2))]
    ])
    gov = SharedTurnGovernance(
        router=ToolRouter(work=ws, allowed_tools=(), write_intent_text=""),
        deadline=1e12,
        voice_sandbox=True,
        gated_servers=frozenset(),
        approval_handler=None,
        secrets=(),
        emit_event=lambda _ev: None,
    )
    cfg = TransportConfig(
        dialect="anthropic",
        provider_label="anthropic",
        model="claude-3-5-haiku-latest",
        api_key="sk-test",
        max_tokens=128,
    )
    real_xml = "<available_skills>\n<skill>\n<name>meeting-coach</name>\n<description>Coach</description>\n</skill>\n</available_skills>"
    model = TransportBridgeModel(
        cfg=cfg,
        transport=transport,
        gov=gov,
        system_blocks=["Workspace note mentions <available_skills> as plain prose."],
    )
    full_prompt = f"Note about <available_skills>docs</available_skills>\n\n{real_xml}"

    async def _run() -> None:
        async for _ in model.stream(messages=[], system_prompt=full_prompt):
            pass

    asyncio.run(_run())
    assert len(transport.seen_systems) == 1
    assert real_xml in transport.seen_systems[0]
    assert transport.seen_systems[0].count("<name>meeting-coach</name>") == 1


def test_skills_mixed_with_normal_tool_and_tainted_turn_preserves_replay_and_taint(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    chat_root = tmp_path / "chat"
    monkeypatch.setenv("TINA_STRANDS_SKILLS", "on")
    monkeypatch.setenv("TINA_STRANDS_TODOS", "off")
    monkeypatch.setenv("TINA_STRANDS_MEMORY", "off")
    monkeypatch.setenv("TINA_STRANDS_BACKGROUND_TASKS", "off")
    monkeypatch.setenv("TINA_MOUNTS", json.dumps([{"slug": "seed", "role": "private", "path": str(ws), "write": True, "primary": True}]))
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-skills-mixed-key")
    monkeypatch.setenv("LLM_MODEL", "claude-3-5-haiku-latest")

    # Seed a tainted prior turn so Turn 2 starts tainted.
    sid = new_session_id()
    append_turn(
        chat_root,
        sid,
        user_text="prior web lookup",
        agent_text="prior tainted answer",
        provider="anthropic",
        dialect="anthropic",
        model="claude-3-5-haiku-latest",
        thinking=[],
        tool_calls=[],
        tool_results=[],
        ops=[],
        sources=[],
        external_taint=True,
    )

    transport = _ScriptedTransport([
        [
            ToolCallComplete(call=ToolCallPart(
                call_id="sk_1",
                name=SKILLS_TOOL_NAME,
                arguments={"skill_name": "openui-layout"},
            )),
            ToolCallComplete(call=ToolCallPart(
                call_id="dt_1",
                name="current_datetime",
                arguments={},
            )),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=30, output_tokens=15)),
        ],
        [
            TextDelta(text="Mixed turn completed."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=20, output_tokens=10)),
        ],
    ])
    harness = StrandsWorkspaceHarness(transport_factory=lambda _c: transport)
    harness.prepare(ws, chat_root=chat_root)
    events = list(harness.run_turn(ws, "/ui compare current status", session=sid, allowed_tools=("Read",)))
    done = events[-1]
    assert done["ok"] is True

    reloaded, is_tainted = load_session(chat_root, sid)
    assert is_tainted is True
    assert len(reloaded) == 6
    # Turn-2 LLM replay strips `skills` while preserving normal `current_datetime` tool calls/results.
    assert [tc.name for m in reloaded for tc in m.tool_calls] == ["current_datetime"]
    assert [tr.name for m in reloaded for tr in m.tool_results] == ["current_datetime"]

    jsonl_path = next((chat_root / ".claude" / "tina-unified").glob("unified-*.jsonl"))
    agent_rec = json.loads(jsonl_path.read_text(encoding="utf-8").splitlines()[3])
    assert agent_rec["external_taint"] is True
    ui_tools = [s.get("tool") for s in (agent_rec.get("ui_steps") or [])]
    assert SKILLS_TOOL_NAME in ui_tools
    assert "current_datetime" in ui_tools


def test_okf_steward_static_skill_capability_filtering_and_invocation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Item 3: `okf-steward` static skill activates for wiki toolbelts, enforces read-only audit defaults,
    and runs cleanly through `StrandsWorkspaceHarness` with zero taint and ephemeral replay."""
    # Capability filtering: unlocked by list_entities / search_wiki / list_wiki; NOT unlocked by non-wiki tools
    assert [s.name for s in build_static_skills(available_tools=("calculate",))] == []
    steward_skills = build_static_skills(
        available_tools=("list_wiki", "list_entities", "search_wiki", "read_wiki", "get_backlinks", "current_datetime", "patch_wiki"),
    )
    assert [s.name for s in steward_skills] == ["okf-steward"]
    steward = steward_skills[0]
    assert steward.path is None
    assert steward.allowed_tools == [
        "list_wiki",
        "list_entities",
        "search_wiki",
        "read_wiki",
        "get_backlinks",
        "current_datetime",
        "patch_wiki",
    ]
    assert "Contested decisions" in steward.instructions
    assert "Needs re-review" in steward.instructions
    assert "Stale / malformed review dates" in steward.instructions
    assert "stale_malformed" in steward.instructions
    assert "stale_after" in steward.instructions
    assert "verified_before_last_change" in steward.instructions
    assert "contested" in steward.instructions
    assert "§8.1–8.2" in steward.instructions
    assert "superseded_by" in steward.instructions
    assert "not `append`" in steward.instructions
    assert "NEVER fabricate `verified:`" in steward.instructions
    assert "Read-only audit by default" in steward.instructions
    assert "Confirm/Deny" in steward.instructions

    # Read-only capability set omits write tools from steward.allowed_tools (P2-9)
    ro_skills = build_static_skills(available_tools=("list_entities", "read_wiki", "search_wiki"))
    assert [s.name for s in ro_skills] == ["okf-steward"]
    assert ro_skills[0].allowed_tools == ["list_entities", "search_wiki", "read_wiki"]

    # Cross-check exact `list_entities` & `search_wiki` OKF fields referenced by `okf-steward` (P1-2)
    from llm.workspace_tools import execute_wiki_tool

    audit_ws = tmp_path / "ws_audit_fields"
    (audit_ws / "kg" / "entities" / "decision").mkdir(parents=True)
    (audit_ws / "kg" / "entities" / "decision" / "contested-item.md").write_text(
        "---\ntype: decision\nid: contested-item\ntitle: Contested Item\nstatus: stable\n"
        "x-tina-decision-status: contested\n---\nConflicting options.\n",
        encoding="utf-8",
    )
    (audit_ws / "kg" / "entities" / "decision" / "needs-rereview.md").write_text(
        "---\ntype: decision\nid: needs-rereview\ntitle: Needs Re-review Item\nstatus: stable\n"
        "generated:\n  by: tina-agent/0.12\n  at: '2026-12-20T09:00:00Z'\n"
        "verified:\n  - by: human:2\n    at: '2026-12-10T09:00:00Z'\n"
        "stale_after: '2020-01-01'\n---\nEdited after verification.\n",
        encoding="utf-8",
    )
    (audit_ws / "kg" / "entities" / "decision" / "bad-stale.md").write_text(
        "---\ntype: decision\nid: bad-stale\ntitle: Bad Stale Date\nstatus: stable\n"
        "stale_after: 'not-a-date'\n---\nMalformed stale_after.\n",
        encoding="utf-8",
    )
    audit_mounts = {"seed": {"slug": "seed", "path": str(audit_ws), "role": "private", "write": True}}
    listed = execute_wiki_tool(audit_mounts, "list_entities", {"workspace": "seed", "entity_type": "decision"}, "")
    assert "error" not in listed
    by_id = {e["id"]: e for e in listed["entities"]}
    assert by_id["contested-item"].get("contested") is True
    assert by_id["needs-rereview"].get("verified_before_last_change") is True
    assert by_id["needs-rereview"].get("stale_after") == "2020-01-01"
    assert by_id["needs-rereview"].get("stale") is True
    assert by_id["bad-stale"].get("stale_malformed") is True
    searched = execute_wiki_tool(audit_mounts, "search_wiki", {"workspace": "seed", "query": "Contested"}, "")
    assert any(r.get("contested") is True for r in searched.get("matches", []))
    searched_rr = execute_wiki_tool(audit_mounts, "search_wiki", {"workspace": "seed", "query": "Edited after verification"}, "")
    assert any(
        r.get("verified_before_last_change") is True and r.get("stale_after") == "2020-01-01"
        for r in searched_rr.get("matches", [])
    )

    # End-to-end invocation via StrandsWorkspaceHarness (including read-only global mount & topology exclusion)
    ws = tmp_path / "ws_steward"
    ws.mkdir()
    chat_root = tmp_path / "chat_steward"
    monkeypatch.setenv("TINA_STRANDS_SKILLS", "on")
    monkeypatch.setenv("TINA_STRANDS_MEMORY", "off")
    monkeypatch.setenv("TINA_STRANDS_TODOS", "off")
    monkeypatch.setenv("TINA_STRANDS_BACKGROUND_TASKS", "off")
    monkeypatch.setenv("TINA_MOUNTS", json.dumps([{"slug": "_global", "role": "global", "path": str(ws), "write": False, "primary": True}]))
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-steward-test-key-12345")
    monkeypatch.setenv("LLM_MODEL", "claude-3-5-haiku-latest")

    transport = _ScriptedTransport([
        [
            ToolCallComplete(call=ToolCallPart(
                call_id="st_1",
                name=SKILLS_TOOL_NAME,
                arguments={"skill_name": "okf-steward"},
            )),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=30, output_tokens=15)),
        ],
        [
            TextDelta(text="Completed OKF v0.3 audit report."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=40, output_tokens=15)),
        ],
    ])
    h = StrandsWorkspaceHarness(transport_factory=lambda _c: transport)
    h.prepare(ws, chat_root=chat_root)
    evs = list(h.run_turn(ws, "Audit stale and contested OKF pages", allowed_tools=("Read", "Glob", "Grep")))
    assert evs[-1]["ok"] is True
    assert "<name>okf-steward</name>" in transport.seen_systems[0]
    t_res = [e for e in evs if e.get("type") == "tool-result" and e.get("callId") == "st_1"]
    assert t_res and t_res[0]["ok"] is True and "okf-steward" in t_res[0]["summary"]
    _, tainted = load_session(chat_root, evs[-1]["sessionId"])
    assert tainted is False

    # Excluded in multi-agent topologies (research_graph / swarm pass voice_sandbox=True into build_skills_plugin)
    plugin_off, mode_off = build_skills_plugin(
        voice_sandbox=True,
        structured_output=False,
        available_tools=("list_entities", "read_wiki"),
    )
    assert plugin_off is None and mode_off == "off"

    # Item 4 bridge: okf-steward exposes search_memory & promote_memory_to_wiki when available,
    # and omits promote_memory_to_wiki on read-only capability sets.
    bridge_skills = build_static_skills(
        available_tools=("list_entities", "read_wiki", "search_memory", "promote_memory_to_wiki"),
    )
    assert [s.name for s in bridge_skills] == ["okf-steward"]
    assert "search_memory" in bridge_skills[0].allowed_tools
    assert "promote_memory_to_wiki" in bridge_skills[0].allowed_tools
    assert "promote_memory_to_wiki" in bridge_skills[0].instructions
    assert "Unverified memory candidates" in bridge_skills[0].instructions

    ro_mem_skills = build_static_skills(available_tools=("list_entities", "read_wiki", "search_memory"))
    assert "search_memory" in ro_mem_skills[0].allowed_tools
    assert "promote_memory_to_wiki" not in ro_mem_skills[0].allowed_tools

