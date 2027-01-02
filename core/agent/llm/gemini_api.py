"""gemini_api.py — native Google Gemini v1beta CompletionPort adapter.

Calls ``POST {base}/models/{model}:generateContent`` directly instead of Google's OpenAI-compat
shim (which adds multi-second gateway overhead and ignores zero-thinking budgets on Gemini 3
Flash-Lite). Supports explicit zero-thinking (`thinkingBudget: 0`) for ultra-low-latency live
translation (~300–400 ms vs ~2–5 s) with automatic fallback when a model rejects a thinking hint.
"""
from __future__ import annotations

import os
import threading
from typing import Optional
from urllib.parse import quote, urlsplit

import httpx

from llm.errors import LLMAuthError, LLMConfigError, LLMError, LLMResponseError
from llm.ports import CompletionResult

_DEFAULT_GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta"
_UNSUPPORTED_THINKING: set[tuple[str, str]] = set()
_UNSUPPORTED_THINKING_LOCK = threading.Lock()
_MAX_UNSUPPORTED_THINKING = 256
_THINKING_REJECT_TERMS = (
    "thinking", "thinkingbudget", "thinkinglevel", "thinking_config",
    "thinkingconfig", "budget", "unknown name", "invalid_argument",
)


def normalize_gemini_v1beta_base(base_url: Optional[str]) -> str:
    raw = (base_url or "").strip().rstrip("/")
    if not raw:
        return _DEFAULT_GEMINI_BASE
    if raw.lower().endswith("/openai"):
        raw = raw[:-len("/openai")].rstrip("/")
    return raw or _DEFAULT_GEMINI_BASE


def _gemini_thinking_config(model: str) -> Optional[dict]:
    """Select the lowest-latency valid Gemini thinkingConfig when disable_thinking=True."""
    low = (model or "").lower()
    if "gemini-2.5-flash" in low or ("flash" in low and any(tok in low for tok in ("gemini-3", "gemini-4"))):
        return {"thinkingBudget": 0}
    if any(tok in low for tok in ("gemini-2.5-pro", "gemini-3", "gemini-4")):
        return {"thinkingLevel": "low"}
    return None


class GeminiCompletion:
    name = "gemini"

    def __init__(
        self,
        *,
        base_url: Optional[str] = None,
        api_key: Optional[str] = None,
        model: Optional[str] = None,
        timeout: float = 30.0,
        transport: Optional[httpx.BaseTransport] = None,
        client: Optional[httpx.Client] = None,
        temperature: Optional[float] = None,
        max_tokens: Optional[int] = None,
        disable_thinking: bool = False,
    ) -> None:
        resolved_base = (
            os.environ.get("TINA_LLM_BASE_URL") or _DEFAULT_GEMINI_BASE
            if base_url is None
            else base_url
        )
        self._base = normalize_gemini_v1beta_base(resolved_base)
        # Never fall back to host env API keys when a caller explicitly passed api_key=""
        # (e.g. BYOK/custom endpoint) — prevents exfiltrating host GEMINI_API_KEY / TINA_LLM_API_KEY.
        self._key = (
            (os.environ.get("GEMINI_API_KEY") or os.environ.get("TINA_LLM_API_KEY") or "")
            if api_key is None
            else api_key
        ).strip()
        self._model = (
            (os.environ.get("TINA_LLM_MODEL") or "") if model is None else model
        ).strip()
        self._owns_client = client is None
        self._timeout = timeout
        self._client = client if client is not None else httpx.Client(timeout=timeout, transport=transport)
        self._temperature = temperature
        self._max_tokens = max_tokens
        self._disable_thinking = bool(disable_thinking)

    def complete(
        self,
        prompt: str,
        *,
        system: Optional[str] = None,
        model: Optional[str] = None,
        response_schema: Optional[dict] = None,
    ) -> CompletionResult:
        target = (model or "").strip() or self._model
        parsed_base = urlsplit(self._base)
        if (
            parsed_base.scheme not in ("http", "https")
            or not parsed_base.hostname
            or parsed_base.username is not None
            or parsed_base.password is not None
            or parsed_base.query
            or parsed_base.fragment
            or "#" in self._base
            or "?" in self._base
        ):
            raise LLMConfigError("invalid Gemini base_url: must be an http(s) URL without credentials, query, or fragment")
        if not self._key:
            raise LLMConfigError("no Gemini API key: set GEMINI_API_KEY or TINA_LLM_API_KEY")
        if not target:
            raise LLMConfigError("no Gemini model selected")

        model_id = target[len("models/"):] if target.startswith("models/") else target
        url = f"{self._base}/models/{quote(model_id, safe='')}:generateContent"
        headers = {"x-goog-api-key": self._key, "Content-Type": "application/json"}

        if self._max_tokens is not None:
            max_tokens = self._max_tokens
        else:
            try:
                max_tokens = int(os.environ.get("TINA_LLM_MAX_TOKENS", "4096"))
            except ValueError:
                max_tokens = 4096

        gen_config: dict = {"maxOutputTokens": max_tokens}
        if self._temperature is not None:
            gen_config["temperature"] = self._temperature
        if response_schema is not None:
            gen_config["responseMimeType"] = "application/json"
            gen_config["responseJsonSchema"] = response_schema

        applied_thinking: Optional[dict] = None
        if self._disable_thinking:
            hint_key = (self._base, model_id)
            with _UNSUPPORTED_THINKING_LOCK:
                blocked = hint_key in _UNSUPPORTED_THINKING
            if not blocked:
                applied_thinking = _gemini_thinking_config(model_id)
                if applied_thinking is not None:
                    gen_config["thinkingConfig"] = dict(applied_thinking)

        payload: dict = {
            "contents": [{"role": "user", "parts": [{"text": prompt}]}],
            "generationConfig": gen_config,
        }
        if system and system.strip():
            payload["systemInstruction"] = {"parts": [{"text": system}]}

        def _post(body: dict) -> httpx.Response:
            try:
                return self._client.post(url, json=body, headers=headers, timeout=self._timeout)
            except httpx.HTTPError as exc:
                detail = str(exc).replace(self._key, "[redacted]") if self._key else str(exc)
                raise LLMError(f"Gemini completion transport failure: {detail}") from exc

        r = _post(payload)
        if applied_thinking is not None and r.status_code in (400, 422):
            low_err = (r.text or "").lower()
            if any(term in low_err for term in _THINKING_REJECT_TERMS):
                with _UNSUPPORTED_THINKING_LOCK:
                    if len(_UNSUPPORTED_THINKING) >= _MAX_UNSUPPORTED_THINKING:
                        _UNSUPPORTED_THINKING.clear()
                    _UNSUPPORTED_THINKING.add((self._base, model_id))
                gen_config.pop("thinkingConfig", None)
                r = _post(payload)

        if r.status_code in (401, 403):
            detail = r.text.replace(self._key, "[redacted]") if self._key else r.text
            raise LLMAuthError(f"{r.status_code} from {self._base}: {detail[:300]}", status_code=r.status_code)
        if r.status_code >= 400:
            detail = r.text.replace(self._key, "[redacted]") if self._key else r.text
            raise LLMError(f"{r.status_code} from {self._base}: {detail[:300]}", status_code=r.status_code)

        try:
            body = r.json()
            candidates = body.get("candidates")
            if not isinstance(candidates, list) or not candidates:
                raise KeyError("missing candidates")
            candidate = candidates[0]
            if candidate.get("finishReason") == "MAX_TOKENS":
                raise LLMResponseError("Completion truncated at max_tokens")
            parts = candidate.get("content", {}).get("parts") or []
            if not isinstance(parts, list):
                raise TypeError("parts not list")
            text = "".join(
                p.get("text", "")
                for p in parts
                if isinstance(p, dict) and not p.get("thought") and isinstance(p.get("text"), str)
            )
        except LLMResponseError:
            raise
        except (ValueError, AttributeError, KeyError, IndexError, TypeError) as exc:
            raise LLMResponseError("Malformed Gemini completion payload") from exc

        raw_u = body.get("usageMetadata")
        raw_u = raw_u if isinstance(raw_u, dict) else {}
        count = lambda v: v if type(v) is int and v >= 0 else None
        return CompletionResult(
            text=str(text),
            model=target,
            usage={
                "input_tokens": count(raw_u.get("promptTokenCount")),
                "output_tokens": count(raw_u.get("candidatesTokenCount")),
                "cache_read_tokens": count(raw_u.get("cachedContentTokenCount")),
                "thinking_tokens": count(raw_u.get("thoughtsTokenCount")),
            },
        )


def is_gemini_api_host(base_url: str) -> bool:
    host = (urlsplit((base_url or "").strip()).hostname or "").rstrip(".").lower()
    return host == "generativelanguage.googleapis.com"
