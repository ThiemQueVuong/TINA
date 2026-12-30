"""registry.py — env-driven adapter selection (the ``RUNTIME_BACKEND`` factory pattern).

Two independent dials:
- ``TINA_LLM_PROVIDER`` picks the CompletionPort adapter (card beats). Default ``openai-compat``.
- ``TINA_RUNNER`` picks the HarnessPort adapter (workspace turns). Default ``claude-code`` — the
  ONLY place that default string lives; worker/ code never names a runner.

Unknown keys fail LOUD with the known set — a typo'd provider must never limp into a confusing
downstream error. To add a provider: implement the port, add one line to the table, done.
"""
from __future__ import annotations

from collections.abc import Iterator, Mapping
import importlib
import os

from llm.errors import LLMConfigError
from llm.ports import CompletionPort, HarnessPort


class _LazyClassRegistry(Mapping[str, type]):
    """Read-only mapping from adapter key -> class that imports each adapter lazily on demand.

    Avoids loading heavy provider/Strands SDKs during non-Strands worker startup (e.g. dictation,
    meeting state, canonical notes, unified/claude-code) while preserving full Mapping semantics.
    """

    def __init__(self, specs: dict[str, tuple[str, str]]) -> None:
        self._specs = dict(specs)
        self._cache: dict[str, type] = {}

    def __getitem__(self, key: str) -> type:
        cached = self._cache.get(key)
        if cached is not None:
            return cached
        spec = self._specs[key]
        mod_name, attr_name = spec
        cls = getattr(importlib.import_module(mod_name), attr_name)
        self._cache[key] = cls
        return cls

    def __iter__(self) -> Iterator[str]:
        return iter(self._specs)

    def __len__(self) -> int:
        return len(self._specs)

    def __contains__(self, key: object) -> bool:
        return key in self._specs


COMPLETION_PROVIDERS: Mapping[str, type] = _LazyClassRegistry({
    "openai-compat": ("llm.openai_compat", "OpenAICompatCompletion"),
    "openai-responses": ("llm.openai_responses", "OpenAIResponsesCompletion"),
    "chatgpt-plan": ("llm.openai_responses", "ChatGPTPlanCompletion"),
    "anthropic": ("llm.anthropic_api", "AnthropicCompletion"),
    "bedrock-converse": ("llm.bedrock_converse", "BedrockConverseCompletion"),
    # Subscription-credential deployments: beats ride the claude CLI (no API key needed).
    "claude-cli": ("llm.claude_cli", "ClaudeCliCompletion"),
})

HARNESS_RUNNERS: Mapping[str, type] = _LazyClassRegistry({
    "claude-code": ("llm.claude_code", "ClaudeCodeHarness"),
    "unified": ("llm.unified", "UnifiedWorkspaceHarness"),
    "strands": ("llm.strands_harness", "StrandsWorkspaceHarness"),
})


def completion_from_env(*, timeout: float | None = None) -> CompletionPort:
    key = (os.environ.get("TINA_LLM_PROVIDER") or "").strip() or "openai-compat"
    cls = COMPLETION_PROVIDERS.get(key)
    if cls is None:
        raise LLMConfigError(
            f"unknown TINA_LLM_PROVIDER {key!r} — known providers: {sorted(COMPLETION_PROVIDERS)}"
        )
    return cls(timeout=timeout) if timeout is not None else cls()


def harness_from_env() -> HarnessPort:
    key = (os.environ.get("TINA_RUNNER") or "").strip() or "claude-code"
    cls = HARNESS_RUNNERS.get(key)
    if cls is None:
        raise LLMConfigError(
            f"unknown TINA_RUNNER {key!r} — known runners: {sorted(HARNESS_RUNNERS)}"
        )
    return cls()
