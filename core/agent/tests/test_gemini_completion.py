"""L2 unit tests for native Gemini v1beta CompletionPort (zero-thinking fast path)."""
import json

import httpx
import pytest

from llm import LLMAuthError, LLMConfigError, LLMError, completion_failure_code
from llm.gemini_api import (
    GeminiCompletion,
    _UNSUPPORTED_THINKING,
    is_gemini_api_host,
    normalize_gemini_v1beta_base,
)


def test_normalize_gemini_base_strips_openai_suffix():
    assert (
        normalize_gemini_v1beta_base("https://generativelanguage.googleapis.com/v1beta/openai")
        == "https://generativelanguage.googleapis.com/v1beta"
    )
    assert is_gemini_api_host("https://generativelanguage.googleapis.com/v1beta/openai") is True
    assert is_gemini_api_host("https://evilgenerativelanguage.googleapis.com/v1beta") is False


@pytest.mark.parametrize(
    "model,expected_thinking",
    [
        ("gemini-3.1-flash-lite", {"thinkingBudget": 0}),
        ("gemini-2.5-flash", {"thinkingBudget": 0}),
        ("gemini-3-flash", {"thinkingBudget": 0}),
        ("gemini-3.1-pro", {"thinkingLevel": "low"}),
        ("gemini-2.5-pro", {"thinkingLevel": "low"}),
        ("gemini-2.0-flash", None),
    ],
)
def test_gemini_completion_sends_native_v1beta_thinking_config(model, expected_thinking):
    _UNSUPPORTED_THINKING.clear()
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["key"] = request.headers.get("x-goog-api-key")
        seen["body"] = json.loads(request.content)
        return httpx.Response(
            200,
            json={
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {"thought": True, "text": "hidden"},
                                {"text": "What day is it today?"},
                            ]
                        }
                    }
                ],
                "usageMetadata": {
                    "promptTokenCount": 42,
                    "candidatesTokenCount": 6,
                    "thoughtsTokenCount": 0,
                },
            },
        )

    comp = GeminiCompletion(
        base_url="https://generativelanguage.googleapis.com/v1beta/openai",
        api_key="AIza-secret",
        model=model,
        max_tokens=160,
        temperature=0.0,
        disable_thinking=True,
        transport=httpx.MockTransport(handler),
    )
    res = comp.complete("Hôm nay thứ mấy?", system="Translate to English.")
    assert res.text == "What day is it today?"
    assert res.usage["input_tokens"] == 42
    assert res.usage["output_tokens"] == 6
    assert seen["url"] == f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
    assert seen["key"] == "AIza-secret"
    assert seen["body"]["systemInstruction"] == {"parts": [{"text": "Translate to English."}]}
    gen = seen["body"]["generationConfig"]
    assert gen["maxOutputTokens"] == 160
    assert gen.get("thinkingConfig") == expected_thinking


def test_gemini_completion_retries_and_caches_when_thinking_config_rejected():
    _UNSUPPORTED_THINKING.clear()
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append(body)
        if "thinkingConfig" in body["generationConfig"]:
            return httpx.Response(400, text="INVALID_ARGUMENT: thinkingBudget not supported")
        return httpx.Response(
            200,
            json={"candidates": [{"content": {"parts": [{"text": "Hello"}]}}]},
        )

    comp = GeminiCompletion(
        api_key="AIza-secret",
        model="gemini-3.1-flash-lite",
        disable_thinking=True,
        transport=httpx.MockTransport(handler),
    )
    assert comp.complete("Xin chào").text == "Hello"
    assert len(calls) == 2
    assert "thinkingConfig" in calls[0]["generationConfig"]
    assert "thinkingConfig" not in calls[1]["generationConfig"]

    # Second call skips thinkingConfig immediately from cache.
    assert comp.complete("Chào buổi sáng").text == "Hello"
    assert len(calls) == 3
    assert "thinkingConfig" not in calls[2]["generationConfig"]
    _UNSUPPORTED_THINKING.clear()


@pytest.mark.parametrize(
    "status,expected_code,exc_type",
    [
        (401, "auth", LLMAuthError),
        (403, "auth", LLMAuthError),
        (429, "rate_limit", LLMError),
        (503, "unavailable", LLMError),
    ],
)
def test_gemini_completion_error_taxonomy_and_secret_redaction(status, expected_code, exc_type):
    comp = GeminiCompletion(
        api_key="AIza-super-secret",
        model="gemini-3.1-flash-lite",
        transport=httpx.MockTransport(
            lambda _req: httpx.Response(status, text="rejected AIza-super-secret")
        ),
    )
    with pytest.raises(exc_type) as err:
        comp.complete("hello")
    assert err.value.status_code == status
    assert completion_failure_code(err.value) == expected_code
    assert "AIza-super-secret" not in str(err.value)
    assert "[redacted]" in str(err.value)


def test_gemini_completion_missing_key_or_model_fails_loud(monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("TINA_LLM_API_KEY", raising=False)
    with pytest.raises(LLMConfigError):
        GeminiCompletion(api_key="", model="gemini-3.1-flash-lite").complete("hi")
    with pytest.raises(LLMConfigError):
        GeminiCompletion(api_key="k", model="").complete("hi")
    with pytest.raises(LLMConfigError):
        GeminiCompletion(base_url="https://user:pass@generativelanguage.googleapis.com/v1beta", api_key="k", model="gemini-3.1-flash-lite").complete("hi")


def test_gemini_completion_raises_response_error_on_max_tokens_truncation():
    from llm.errors import LLMResponseError

    comp = GeminiCompletion(
        api_key="AIza-test",
        model="gemini-3.1-flash-lite",
        transport=httpx.MockTransport(
            lambda _req: httpx.Response(
                200,
                json={
                    "candidates": [
                        {
                            "finishReason": "MAX_TOKENS",
                            "content": {"parts": [{"text": "Truncated output"}]},
                        }
                    ]
                },
            )
        ),
    )
    with pytest.raises(LLMResponseError, match="truncated"):
        comp.complete("hello")
