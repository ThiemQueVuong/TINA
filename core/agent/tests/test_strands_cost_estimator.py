"""Tests for hardened, offline Strands ``TinaCostEstimator`` plugin (``TINA_STRANDS_COST_ESTIMATOR``)."""
from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Optional

import pytest
from opentelemetry.sdk.trace.export import SpanExporter, SpanExportResult

from control_plane.workspace_reader import _safe_history_usage
from llm.strands_harness.cost_estimator import (
    TinaCostEstimator,
    _resolve_model_key,
    build_cost_estimator_plugin,
    resolve_cost_estimator_enabled,
)
from llm.strands_harness.harness import StrandsWorkspaceHarness
from llm.strands_harness.models import _bridge_total_tokens
from llm.unified.types import (
    CanonicalMessage,
    StepComplete,
    TextDelta,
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

    def preflight(self, cfg: TransportConfig) -> Optional[str]:
        del cfg
        return None

    def stream_step(
        self,
        *,
        cfg: TransportConfig,
        system_blocks: list[str],
        messages: list[CanonicalMessage],
        tools: list[Any],
        output_schema: Optional[dict[str, Any]],
        deadline: float,
    ):
        del cfg, system_blocks, messages, tools, output_schema, deadline
        assert self._steps, "unexpected extra model call"
        yield from self._steps.pop(0)


def _seed_workspace_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    ws = tmp_path / "ws"
    (ws / "notes").mkdir(parents=True)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-test-cost-secret-xyz")
    monkeypatch.setenv("LLM_MODEL", "claude-sonnet-4-6")
    monkeypatch.setenv("TINA_STRANDS_MEMORY", "off")
    monkeypatch.setenv("TINA_STRANDS_BACKGROUND_TASKS", "off")
    monkeypatch.setenv("TINA_STRANDS_TODOS", "off")
    monkeypatch.setenv("TINA_STRANDS_SKILLS", "off")
    monkeypatch.setenv("TINA_STRANDS_STEERING", "off")
    monkeypatch.setenv(
        "TINA_MOUNTS",
        json.dumps([{"slug": "seed", "path": str(ws), "role": "private", "write": True}]),
    )
    return ws


def test_cost_estimator_opt_in_gating_and_isolation(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TINA_STRANDS_COST_ESTIMATOR", raising=False)
    assert resolve_cost_estimator_enabled() is False
    assert build_cost_estimator_plugin(voice_sandbox=False) == (None, "off")

    for on_val in ("1", "true", "yes", "on", "enabled"):
        monkeypatch.setenv("TINA_STRANDS_COST_ESTIMATOR", on_val)
        assert resolve_cost_estimator_enabled() is True
        plugin, mode = build_cost_estimator_plugin(voice_sandbox=False)
        assert isinstance(plugin, TinaCostEstimator) and mode == "on"
        assert build_cost_estimator_plugin(voice_sandbox=True) == (None, "off")
        assert build_cost_estimator_plugin(voice_sandbox=False, is_live_lookup=True) == (None, "off")

    for off_val in ("0", "false", "off", "no", "disabled"):
        monkeypatch.setenv("TINA_STRANDS_COST_ESTIMATOR", off_val)
        assert resolve_cost_estimator_enabled() is False
        assert build_cost_estimator_plugin(voice_sandbox=False) == (None, "off")


def test_bridge_total_tokens_and_separate_cache_pricing_accuracy() -> None:
    # Anthropic/Bedrock report uncached input separately from cache_read/cache_write.
    anth_total = _bridge_total_tokens("anthropic", 1000, 200, 5000, 0)
    assert anth_total == 6200
    assert _bridge_total_tokens("bedrock", 1000, 200, 5000, 300) == 6500
    # Gemini/OpenAI already include cached input inside input_tokens.
    assert _bridge_total_tokens("gemini", 10000, 200, 5000, 0) == 10200
    assert _bridge_total_tokens("openai-responses", 10000, 200, 5000, 0) == 10200

    est = TinaCostEstimator()
    anth_model = SimpleNamespace(
        get_config=lambda: {"provider": "anthropic", "model_id": "claude-sonnet-4-6", "dialect": "anthropic"}
    )
    assert _resolve_model_key(anth_model) == ("anthropic", "claude-sonnet-4-6")

    ev = est._event_after_call(
        SimpleNamespace(model=anth_model),
        SimpleNamespace(
            usage={
                "inputTokens": 1000,
                "outputTokens": 200,
                "totalTokens": anth_total,
                "cacheReadInputTokens": 5000,
                "cacheWriteInputTokens": 0,
            }
        ),
    )
    assert ev is not None
    # 1000 * $3/1M + 5000 * $0.30/1M + 200 * $15/1M = $0.0075 (not $0.0045!)
    assert ev["model_call"].cost_usd == pytest.approx(0.0075, abs=1e-9)
    assert est.summary()["estimated_cost_usd"] == 0.0075
    assert est.summary()["calls"] == 1
    assert est.summary()["unpriced_calls"] == 0


def test_cost_estimator_provider_mapping_unpriced_and_fail_open(monkeypatch: pytest.MonkeyPatch) -> None:
    est = TinaCostEstimator()
    # Custom/Groq/DeepSeek stay honestly unpriced rather than falling back to OpenAI prices.
    for prov, mid in (("groq", "llama-3.3-70b"), ("deepseek", "deepseek-chat"), ("custom", "my-vllm")):
        m = SimpleNamespace(get_config=lambda p=prov, id_=mid: {"provider": p, "model_id": id_})
        assert _resolve_model_key(m) == (None, mid)

    # chatgpt-plan maps to OpenAI API list prices (explicitly an estimate, not a bill).
    plan_m = SimpleNamespace(get_config=lambda: {"provider": "chatgpt-plan", "model_id": "gpt-4o"})
    assert _resolve_model_key(plan_m) == ("openai", "gpt-4o")

    gem_m = SimpleNamespace(get_config=lambda: {"provider": "gemini", "model_id": "gemini-2.5-flash"})
    assert _resolve_model_key(gem_m) == ("google", "gemini-2.5-flash")

    est._event_after_call(
        SimpleNamespace(model=gem_m),
        SimpleNamespace(usage={"inputTokens": 10000, "outputTokens": 200, "totalTokens": 10200}),
    )
    assert est.summary()["estimated_cost_usd"] is not None

    # Mixing an unpriced model call makes total_usd None (honest partial-pricing contract).
    groq_m = SimpleNamespace(get_config=lambda: {"provider": "groq", "model_id": "llama-3.3-70b"})
    est._event_after_call(
        SimpleNamespace(model=groq_m),
        SimpleNamespace(usage={"inputTokens": 100, "outputTokens": 50, "totalTokens": 150}),
    )
    snap = est.summary()
    assert snap["estimated_cost_usd"] is None
    assert snap["calls"] == 2
    assert snap["unpriced_calls"] == 1
    assert "unknown/llama-3.3-70b" in snap["unpriced_models"]

    # Fail-open: injected lookup crash never escapes _event_after_call.
    def _boom(_usage: Any) -> Any:
        raise RuntimeError("injected pricing failure")

    monkeypatch.setattr(est, "_estimate_model", _boom)
    assert est._event_after_call(SimpleNamespace(model=gem_m), SimpleNamespace(usage={})) is None


def test_cost_estimator_end_to_end_harness_persistence_and_telemetry(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws = _seed_workspace_env(monkeypatch, tmp_path)
    monkeypatch.setenv("TINA_STRANDS_COST_ESTIMATOR", "on")
    chat_root = tmp_path / "chat"
    exporter = _RecordingExporter()

    transport = _ScriptedTransport([
        [
            TextDelta(text="Hello from priced turn."),
            StepComplete(
                stop_reason="end_turn",
                usage=Usage(input_tokens=1000, output_tokens=200, cached_tokens=5000),
            ),
        ]
    ])
    h = StrandsWorkspaceHarness(transport_factory=lambda _c: transport, span_exporter=exporter)
    h.prepare(ws, chat_root=chat_root)
    events = list(h.run_turn(ws, "Say hello", allowed_tools=("Read",)))

    done = events[-1]
    assert done["type"] == "done" and done["ok"] is True
    assert done["usage"]["estimated_cost_usd"] == 0.0075

    # Session JSONL persists estimated_cost_usd and workspace_reader reloads it cleanly.
    jsonl_files = list((chat_root / ".claude" / "tina-unified").glob("unified-*.jsonl"))
    assert len(jsonl_files) == 1
    records = [json.loads(line) for line in jsonl_files[0].read_text(encoding="utf-8").splitlines() if line.strip()]
    agent_rec = next(r for r in records if r.get("role") == "agent")
    assert agent_rec["usage"]["estimated_cost_usd"] == 0.0075
    assert _safe_history_usage(agent_rec["usage"])["estimated_cost_usd"] == 0.0075
    # Invalid/malicious cost values are stripped cleanly by _safe_history_usage.
    assert "estimated_cost_usd" not in (_safe_history_usage({"input_tokens": 10, "estimated_cost_usd": float("nan")}) or {})
    assert "estimated_cost_usd" not in (_safe_history_usage({"input_tokens": 10, "estimated_cost_usd": -1.0}) or {})
    assert "estimated_cost_usd" not in (_safe_history_usage({"input_tokens": 10, "estimated_cost_usd": 99999.0}) or {})
    assert "estimated_cost_usd" not in (_safe_history_usage({"input_tokens": 10, "estimated_cost_usd": True}) or {})

    # OTel spans record tina.cost_estimator=on, tina.cost.complete=True, and tina.cost.estimated_usd without leaking secrets.
    assert any((sp.attributes or {}).get("tina.cost_estimator") == "on" for sp in exporter.spans)
    assert any((sp.attributes or {}).get("tina.cost.complete") is True for sp in exporter.spans)
    assert any((sp.attributes or {}).get("tina.cost.estimated_usd") == 0.0075 for sp in exporter.spans)
    assert "sk-test-cost-secret-xyz" not in repr([sp.attributes for sp in exporter.spans])


def test_cost_estimator_resolves_error_normalizing_native_models_and_keeps_deepseek_unpriced() -> None:
    from llm.strands_harness.models import _ErrorNormalizingModel
    from strands.models.anthropic import AnthropicModel
    from strands.models.bedrock import BedrockModel
    from strands.models.gemini import GeminiModel

    gm = _ErrorNormalizingModel(
        GeminiModel(model_id="gemini-2.5-flash", client_args={"api_key": "dummy"}),
        provider_label="gemini",
        dialect="gemini",
        gov=SimpleNamespace(),
    )
    am = _ErrorNormalizingModel(
        AnthropicModel(model_id="claude-sonnet-4-6", max_tokens=1024, client_args={"api_key": "dummy"}),
        provider_label="anthropic",
        dialect="anthropic",
        gov=SimpleNamespace(),
    )
    bm = _ErrorNormalizingModel(
        BedrockModel(model_id="us.anthropic.claude-sonnet-4-6", region_name="us-east-1", max_tokens=1024),
        provider_label="bedrock",
        dialect="bedrock",
        gov=SimpleNamespace(),
    )
    dm = _ErrorNormalizingModel(
        AnthropicModel(
            model_id="deepseek-chat",
            max_tokens=1024,
            client_args={"api_key": "dummy", "base_url": "https://api.deepseek.com"},
        ),
        provider_label="deepseek",
        dialect="anthropic",
        gov=SimpleNamespace(),
    )

    assert _resolve_model_key(gm) == ("google", "gemini-2.5-flash")
    assert _resolve_model_key(am) == ("anthropic", "claude-sonnet-4-6")
    assert _resolve_model_key(bm) == ("bedrock", "us.anthropic.claude-sonnet-4-6")
    # DeepSeek routed via AnthropicModel MUST stay unpriced (never fall back to Anthropic pricing).
    assert _resolve_model_key(dm) == (None, "deepseek-chat")

    est = TinaCostEstimator()
    est._event_after_call(
        SimpleNamespace(model=bm),
        SimpleNamespace(
            usage={
                "inputTokens": 1000,
                "outputTokens": 200,
                "totalTokens": 6200,
                "cacheReadInputTokens": 5000,
            }
        ),
    )
    assert est.summary()["estimated_cost_usd"] == 0.00825
    assert est.span_attributes()["tina.cost.complete"] is True

    # Follow-up unpriced call flips tina.cost.complete to False and omits tina.cost.estimated_usd.
    est._event_after_call(
        SimpleNamespace(model=dm),
        SimpleNamespace(usage={"inputTokens": 500, "outputTokens": 100, "totalTokens": 600}),
    )
    attrs = est.span_attributes()
    assert attrs["tina.cost.complete"] is False
    assert attrs["tina.cost.calls"] == 2
    assert attrs["tina.cost.unpriced_models"] == 1
    assert "tina.cost.estimated_usd" not in attrs
    assert est.summary()["estimated_cost_usd"] is None


def test_cost_estimator_omits_partial_cost_when_delegation_tool_ran(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from llm.unified.types import ToolCallComplete, ToolCallPart

    ws = _seed_workspace_env(monkeypatch, tmp_path)
    (ws / "notes" / "alpha.md").write_text("# Alpha\nSome project details.\n", encoding="utf-8")
    monkeypatch.setenv("TINA_STRANDS_COST_ESTIMATOR", "on")
    monkeypatch.setenv("TINA_STRANDS_MULTIAGENT", "delegation")

    transport_del = _ScriptedTransport([
        [
            ToolCallComplete(
                call=ToolCallPart(
                    call_id="d1",
                    name="consult_wiki_researcher",
                    arguments={"question": "Summarize alpha.md"},
                )
            ),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=500, output_tokens=50)),
        ],
        # Sub-agent step
        [
            TextDelta(text="Alpha has project details."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=400, output_tokens=30)),
        ],
        # Orchestrator final reply
        [
            TextDelta(text="Based on the wiki: Alpha has project details."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=600, output_tokens=40)),
        ],
    ])
    h = StrandsWorkspaceHarness(transport_factory=lambda _c: transport_del)
    h.prepare(ws, chat_root=tmp_path / "chat")
    events = list(h.run_turn(ws, "Use wiki specialist to summarize alpha.md", allowed_tools=("Read",)))
    done = events[-1]
    assert done["type"] == "done" and done["ok"] is True
    # Since consult_wiki ran a separate sub-agent not attached to cost_plugin, omit partial cost.
    assert "estimated_cost_usd" not in (done.get("usage") or {})
