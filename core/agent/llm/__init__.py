"""llm — the detached, provider-agnostic LLM + agent-harness module (see README.md).

The locked front door: product code imports ONLY these names. Vendor specifics (claude-code argv,
Anthropic headers, OpenAI dialect) never leak past this surface.
"""
from llm.errors import (
    LLMAuthError,
    LLMConfigError,
    LLMError,
    LLMStructuredOutputUnsupported,
    auth_error_event,
    completion_failure_code,
    looks_like_auth_failure,
    model_error_event,
    preflight_provider_guard,
    provider_host,
)
from llm.citations import render_citations, web_sources, safe_web_source
from llm.http_client import compact_and_redact_tool_args, redact_secrets, runtime_env_secrets
from llm.ports import (
    CompletionPort,
    CompletionResult,
    HarnessExec,
    HarnessPort,
    run_harness_turn,
    harness_subprocess_env,
)
from llm.registry import (
    COMPLETION_PROVIDERS,
    HARNESS_RUNNERS,
    completion_from_env,
    harness_from_env,
)

_LAZY_POST_MEETING_EXPORTS = frozenset({
    "PostMeetingGraphResult",
    "resolve_workspace_ref_with_okf",
    "run_post_meeting_graph",
})


def __getattr__(name: str):
    """Defer importing Strands multi-agent post-meeting graph until actually referenced."""
    if name in _LAZY_POST_MEETING_EXPORTS:
        from llm.strands_harness.multiagent import post_meeting_graph as _pmg

        return getattr(_pmg, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

__all__ = [
    "render_citations",
    "web_sources",
    "safe_web_source",
    "compact_and_redact_tool_args",
    "redact_secrets",
    "runtime_env_secrets",
    "LLMAuthError",
    "LLMConfigError",
    "LLMError",
    "LLMStructuredOutputUnsupported",
    "auth_error_event",
    "completion_failure_code",
    "looks_like_auth_failure",
    "model_error_event",
    "preflight_provider_guard",
    "provider_host",
    "CompletionPort",
    "CompletionResult",
    "HarnessExec",
    "HarnessPort",
    "PostMeetingGraphResult",
    "resolve_workspace_ref_with_okf",
    "run_harness_turn",
    "run_post_meeting_graph",
    "harness_subprocess_env",
    "COMPLETION_PROVIDERS",
    "HARNESS_RUNNERS",
    "completion_from_env",
    "harness_from_env",
]
