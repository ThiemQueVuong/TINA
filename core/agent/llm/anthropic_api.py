"""anthropic_api.py — CompletionPort adapter for the Anthropic Messages API (and compatibles).

For deployments that point completions directly at ``api.anthropic.com`` — or at any endpoint
speaking the Messages dialect (LiteLLM proxies, DeepSeek/GLM/Kimi Anthropic-compatible endpoints).
Raw httpx, no vendor SDK (same doctrine as ``openai_compat``). Named ``anthropic_api`` to never
shadow the ``anthropic`` pip package.

Config (constructor args win over env): ``TINA_LLM_BASE_URL`` (default ``https://api.anthropic.com``),
``TINA_LLM_API_KEY`` (falls back ``ANTHROPIC_AUTH_TOKEN`` → ``ANTHROPIC_API_KEY``),
``TINA_LLM_MODEL``, ``TINA_LLM_MAX_TOKENS`` (the Messages API requires max_tokens; default 4096).
"""
from __future__ import annotations

import os
from urllib.parse import quote, urlparse, urlsplit
from typing import Optional

import httpx

from llm.errors import LLMAuthError, LLMConfigError, LLMError, LLMResponseError
from llm.ports import CompletionResult, schema_system

_DEFAULT_BASE = "https://api.anthropic.com"
_API_VERSION = "2023-06-01"


def bedrock_request(base: str, key: str, model: str, payload: dict) -> tuple[str, dict, dict] | None:
    """Adapt the Messages body to Bedrock InvokeModel, including older Claude models."""
    parsed = urlparse(base)
    if (parsed.scheme != "https" or not (parsed.hostname or "").startswith("bedrock-runtime.")
            or not (parsed.hostname or "").endswith(".amazonaws.com") or parsed.path != "/anthropic"):
        return None
    body = {k: v for k, v in payload.items() if k != "model"}
    body["anthropic_version"] = "bedrock-2023-05-31"
    return (f"https://{parsed.netloc}/model/{quote(model, safe='')}/invoke", body,
            {"Authorization": f"Bearer {key}"})


def _max_tokens() -> int:
    try:
        return int(os.environ.get("TINA_LLM_MAX_TOKENS", "4096"))
    except ValueError:
        return 4096


class AnthropicCompletion:
    name = "anthropic"

    def __init__(self, *, base_url: Optional[str] = None, api_key: Optional[str] = None,
                 model: Optional[str] = None, timeout: float = 120.0,
                 transport: Optional[httpx.BaseTransport] = None,
                 client: Optional[httpx.Client] = None,
                 max_tokens: Optional[int] = None,
                 temperature: Optional[float] = None) -> None:
        self._base = (
            base_url if base_url is not None
            else (os.environ.get("TINA_LLM_BASE_URL") or _DEFAULT_BASE)
        ).rstrip("/")
        self._key = (
            api_key if api_key is not None
            else (os.environ.get("TINA_LLM_API_KEY")
                  or os.environ.get("ANTHROPIC_AUTH_TOKEN")
                  or os.environ.get("ANTHROPIC_API_KEY") or "")
        )
        self._model = model if model is not None else (os.environ.get("TINA_LLM_MODEL") or "")
        self._owns_client = client is None
        self._timeout = timeout
        self._client = client if client is not None else httpx.Client(timeout=timeout, transport=transport, follow_redirects=False)
        self._max_tokens = int(max_tokens) if isinstance(max_tokens, int) and max_tokens > 0 else None
        self._temperature = float(temperature) if isinstance(temperature, (int, float)) else None

    def complete(self, prompt: str, *, system: Optional[str] = None,
                  model: Optional[str] = None, response_schema: Optional[dict] = None) -> CompletionResult:
        system = schema_system(system, response_schema)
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
            raise LLMConfigError("invalid completion base_url: must be an http(s) URL without credentials, query, or fragment")
        if not target:
            raise LLMConfigError(
                "no model: set TINA_LLM_MODEL (deployment default) or a model in the workspace's "
                "agents/meeting.md"
            )
        payload: dict = {
            "model": target,
            "max_tokens": self._max_tokens if self._max_tokens is not None else _max_tokens(),
            "messages": [{"role": "user", "content": prompt}],
        }
        if self._temperature is not None:
            payload["temperature"] = self._temperature
        if system:
            payload["system"] = system
        headers = {"x-api-key": self._key, "anthropic-version": _API_VERSION}
        url = f"{self._base}/v1/messages"
        native = bedrock_request(self._base, self._key, target, payload)
        if native:
            url, payload, headers = native
        try:
            r = self._client.post(url, json=payload, headers=headers, timeout=self._timeout)
        except httpx.HTTPError as exc:
            detail = str(exc).replace(self._key, "[redacted]") if self._key else str(exc)
            raise LLMError(f"completion transport failure against {self._base}: {detail}") from exc
        if r.status_code in (401, 403):
            raise LLMAuthError(f"{r.status_code} from {self._base}: {r.text[:300]}", status_code=r.status_code)
        if r.status_code >= 400:
            raise LLMError(f"{r.status_code} from {self._base}: {r.text[:300]}", status_code=r.status_code)
        try:
            body = r.json()
            if body.get('stop_reason') == 'max_tokens':
                raise LLMResponseError('Anthropic completion truncated at max_tokens')
            blocks = body['content']
            if not isinstance(blocks, list):
                raise TypeError('Expected content blocks')
            text = "".join(b.get("text", "") for b in blocks if b.get("type") == "text")
        except LLMResponseError:
            raise
        except (ValueError, AttributeError, KeyError, TypeError) as exc:
            raise LLMResponseError('Malformed completion payload') from exc
        usage = body.get('usage') or {}
        usage = usage if isinstance(usage, dict) else {}
        count = lambda v: v if type(v) is int and v >= 0 else None
        return CompletionResult(text=text, model=target, usage={'input_tokens': count(usage.get('input_tokens')),
            'output_tokens': count(usage.get('output_tokens')), 'cache_read_tokens': count(usage.get('cache_read_input_tokens'))})
