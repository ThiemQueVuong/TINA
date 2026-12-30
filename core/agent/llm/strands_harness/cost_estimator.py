"""Hardened, zero-LLM-cost Strands Cost Estimator plugin (``TINA_STRANDS_COST_ESTIMATOR``).

Built on ``strands.vended_plugins.cost_estimator.GenAIPricesEstimator`` (bundled offline
``genai-prices`` list prices, MIT license, zero network calls) with strict TINA invariants:

- **Opt-in default-off:** ``TINA_STRANDS_COST_ESTIMATOR=1|true|yes|on|enabled`` enables the plugin
  (default ``off`` until explicitly opted in).
- **Fail-open:** missing ``genai-prices`` or any pricing lookup error never interrupts streaming or
  fails a turn.
- **Honest accounting:** maps TINA's ``TransportBridgeModel`` providers (``anthropic``, ``bedrock``,
  ``gemini``/``google``, ``openai``, ``chatgpt-plan``) when Strands' built-in MRO check returns
  ``None``, while leaving custom/Groq/DeepSeek endpoints honestly unpriced. Following Strands'
  ``CostEstimate.total_usd`` contract, returns ``estimated_cost_usd=None`` whenever ANY model call
  in the turn could not be priced.
- **Zero secret/content retention:** tracks only provider/model labels, call counts, and numeric USD
  totals — never prompts, completions, tool payloads, or credentials.
- **Strict isolation:** disabled on ``voice_sandbox`` and live lookups.
"""
from __future__ import annotations

import logging
import math
import os
import threading
from typing import Any, Optional

from opentelemetry import trace

logger = logging.getLogger(__name__)

COST_ESTIMATOR_PLUGIN_NAME = "tina:cost-estimator"
_MAX_ESTIMATED_COST_USD = 1000.0
_MAX_TRACKED_MODEL_LABELS = 32

_UNPRICED_PROVIDERS: frozenset[str] = frozenset({"deepseek", "groq", "custom"})

_BRIDGE_PROVIDER_IDS: dict[str, str] = {
    "anthropic": "anthropic",
    "bedrock": "bedrock",
    "gemini": "google",
    "google": "google",
    "openai": "openai",
    "chatgpt-plan": "openai",
    "mistral": "mistral",
}

_IMPORT_WARNED = False

try:
    from strands.agent.invocation_context import ModelUsage
    from strands.models._provider_name import _model_key
    from strands.vended_plugins.cost_estimator import (
        CostEstimate,
        CostEstimateEvent,
        GenAIPricesEstimator,
    )

    _STRANDS_COST_AVAILABLE = True
except ImportError as _import_exc:  # pragma: no cover — exercised when extra is absent
    _STRANDS_COST_AVAILABLE = False
    _IMPORT_ERROR: Optional[Exception] = _import_exc
    ModelUsage = Any  # type: ignore[misc,assignment]
    CostEstimate = Any  # type: ignore[misc,assignment]
    CostEstimateEvent = Any  # type: ignore[misc,assignment]
    GenAIPricesEstimator = object  # type: ignore[misc,assignment]

    def _model_key(_model: Any) -> tuple[Optional[str], Optional[str]]:
        return None, None
else:
    _IMPORT_ERROR = None


def resolve_cost_estimator_enabled() -> bool:
    """Resolve ``TINA_STRANDS_COST_ESTIMATOR`` rollout flag (default ``off`` until opted in)."""
    raw = (os.environ.get("TINA_STRANDS_COST_ESTIMATOR") or "").strip().lower()
    return raw in ("1", "true", "yes", "on", "enabled")


def _resolve_model_key(model: Any) -> tuple[Optional[str], Optional[str]]:
    """Resolve ``(provider_name, model_id)`` across native models, ``_ErrorNormalizingModel``, and ``TransportBridgeModel``."""
    explicit_unpriced = False
    provider_name: Optional[str] = None
    model_id: Optional[str] = None

    # Walk wrapper chains (e.g. _ErrorNormalizingModel -> GeminiModel/AnthropicModel/BedrockModel)
    # while honoring TINA's explicit _provider_label first so DeepSeek/Groq/custom stay unpriced.
    cur: Any = model
    for _ in range(4):
        if cur is None:
            break
        raw_label = getattr(cur, "_provider_label", None)
        if isinstance(raw_label, str) and raw_label.strip():
            norm_label = raw_label.strip().lower()
            if norm_label in _UNPRICED_PROVIDERS:
                explicit_unpriced = True
                provider_name = None
            elif provider_name is None:
                provider_name = _BRIDGE_PROVIDER_IDS.get(norm_label)

        raw_mid = getattr(cur, "_model_id", None)
        if model_id is None and isinstance(raw_mid, str) and raw_mid.strip():
            model_id = raw_mid.strip()

        try:
            cfg = cur.get_config()
        except Exception:
            cfg = None
        if isinstance(cfg, dict):
            if model_id is None and isinstance(cfg.get("model_id"), str) and cfg["model_id"].strip():
                model_id = cfg["model_id"].strip()
            raw_cfg_prov = str(cfg.get("provider") or "").strip().lower()
            if raw_cfg_prov:
                if raw_cfg_prov in _UNPRICED_PROVIDERS:
                    explicit_unpriced = True
                    provider_name = None
                elif provider_name is None:
                    provider_name = _BRIDGE_PROVIDER_IDS.get(raw_cfg_prov)

        if not explicit_unpriced and (provider_name is None or model_id is None):
            k_prov, k_mid = _model_key(cur)
            if provider_name is None and k_prov is not None:
                provider_name = k_prov
            if model_id is None and k_mid is not None:
                model_id = k_mid

        if explicit_unpriced and model_id is not None:
            break
        if provider_name is not None and model_id is not None:
            break
        nxt = getattr(cur, "_inner", None)
        if nxt is cur:
            break
        cur = nxt

    return (None if explicit_unpriced else provider_name), model_id


def _clean_label(provider_name: Optional[str], model_id: Optional[str]) -> str:
    prov = (provider_name or "unknown").strip()[:40]
    mid = (model_id or "unknown").strip()[:80]
    return f"{prov}/{mid}"


if _STRANDS_COST_AVAILABLE:

    class TinaCostEstimator(GenAIPricesEstimator):
        """Thread-safe, fail-open wrapper over Strands ``GenAIPricesEstimator`` for TINA turns."""

        name = COST_ESTIMATOR_PLUGIN_NAME

        def __init__(self, *, prices: tuple[Any, ...] = ()) -> None:
            super().__init__(prices=prices)
            self._lock = threading.RLock()
            self._call_costs_usd: list[float] = []
            self._total_calls = 0
            self._unpriced_calls = 0
            self._priced_models: set[str] = set()
            self._unpriced_models: set[str] = set()

        def _record_call(self, model_call: Any) -> tuple[Optional[float], int, int, bool]:
            label = _clean_label(model_call.provider_name, model_call.model_id)
            raw_usd = model_call.cost_usd
            with self._lock:
                self._total_calls += 1
                if (
                    isinstance(raw_usd, (int, float))
                    and not isinstance(raw_usd, bool)
                    and math.isfinite(raw_usd)
                    and 0.0 <= float(raw_usd) <= _MAX_ESTIMATED_COST_USD
                ):
                    self._call_costs_usd.append(float(raw_usd))
                    if len(self._priced_models) < _MAX_TRACKED_MODEL_LABELS:
                        self._priced_models.add(label)
                else:
                    self._unpriced_calls += 1
                    if len(self._unpriced_models) < _MAX_TRACKED_MODEL_LABELS:
                        self._unpriced_models.add(label)
                complete = self._total_calls > 0 and self._unpriced_calls == 0
                running_usd: Optional[float] = None
                if complete and self._call_costs_usd:
                    total = math.fsum(self._call_costs_usd)
                    if math.isfinite(total) and 0.0 <= total <= _MAX_ESTIMATED_COST_USD:
                        running_usd = total
                return running_usd, self._total_calls, len(self._unpriced_models), complete

        def _event_after_call(self, context: Any, stop_event: Any) -> Optional[CostEstimateEvent]:
            """Estimate the just-ended model call using TINA-aware provider resolution; always fail open."""
            try:
                provider_name, model_id = _resolve_model_key(context.model)
                model_call = self._estimate_model(
                    ModelUsage(provider_name=provider_name, model_id=model_id, usage=stop_event.usage)
                )
                running_usd, calls, unpriced_count, complete = self._record_call(model_call)
                try:
                    span = trace.get_current_span()
                    if span is not None and span.is_recording():
                        span.set_attribute("tina.cost.calls", calls)
                        span.set_attribute("tina.cost.unpriced_models", unpriced_count)
                        span.set_attribute("tina.cost.complete", complete)
                        if complete and running_usd is not None and running_usd > 0.0:
                            span.set_attribute("tina.cost.estimated_usd", round(running_usd, 6))
                except Exception:  # noqa: BLE001 — telemetry attribute write must never fail a call
                    pass
                estimate_out = CostEstimate(total_usd=running_usd, models=(model_call,))
                return CostEstimateEvent(estimate_out, model_call)
            except Exception as exc:  # noqa: BLE001 — cost estimation must never break a live turn
                logger.debug("Cost estimator call skipped (fail-open): %s", type(exc).__name__)
                return None

        @property
        def calls(self) -> int:
            with self._lock:
                return self._total_calls

        @property
        def unpriced_models(self) -> tuple[str, ...]:
            with self._lock:
                return tuple(sorted(self._unpriced_models))

        def summary(self) -> dict[str, Any]:
            """Return a JSON-safe, secret-free cost summary for ``done_ev`` and session persistence."""
            with self._lock:
                total_usd: Optional[float] = None
                if self._total_calls > 0 and self._unpriced_calls == 0 and self._call_costs_usd:
                    raw_total = math.fsum(self._call_costs_usd)
                    if math.isfinite(raw_total) and 0.0 < raw_total <= _MAX_ESTIMATED_COST_USD:
                        total_usd = round(raw_total, 6)
                return {
                    "estimated_cost_usd": total_usd,
                    "calls": self._total_calls,
                    "unpriced_calls": self._unpriced_calls,
                    "priced_models": sorted(self._priced_models),
                    "unpriced_models": sorted(self._unpriced_models),
                }

        def span_attributes(self) -> dict[str, Any]:
            """Return allowlisted OTel ``tina.cost.*`` scalar attributes."""
            snap = self.summary()
            complete = snap["calls"] > 0 and snap["unpriced_calls"] == 0
            attrs: dict[str, Any] = {
                "tina.cost.calls": snap["calls"],
                "tina.cost.unpriced_models": len(snap["unpriced_models"]),
                "tina.cost.complete": complete,
            }
            if complete and snap["estimated_cost_usd"] is not None:
                attrs["tina.cost.estimated_usd"] = snap["estimated_cost_usd"]
            return attrs

else:  # pragma: no cover

    class TinaCostEstimator:  # type: ignore[no-redef]
        """Placeholder when the optional ``cost-estimator`` extra is unavailable."""


def build_cost_estimator_plugin(
    *,
    voice_sandbox: bool,
    is_live_lookup: bool = False,
) -> tuple[Optional[TinaCostEstimator], str]:
    """Return ``(cost_estimator_plugin, mode_label)`` honoring opt-in flag and isolation gates."""
    global _IMPORT_WARNED
    if voice_sandbox or is_live_lookup:
        return None, "off"
    if not resolve_cost_estimator_enabled():
        return None, "off"
    if not _STRANDS_COST_AVAILABLE:
        if not _IMPORT_WARNED:
            _IMPORT_WARNED = True
            logger.warning("TINA_STRANDS_COST_ESTIMATOR enabled but unavailable: %s", _IMPORT_ERROR)
        return None, "off"
    try:
        return TinaCostEstimator(), "on"
    except Exception as exc:  # noqa: BLE001 — fail open
        logger.warning("Failed to initialize TinaCostEstimator (fail-open): %s", type(exc).__name__)
        return None, "off"
