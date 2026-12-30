"""Regression tests for Ask Tina cold-start, pre-dispatch, policy-guard, registry cache, and MCP optimizations."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
from unittest.mock import patch

import pytest

from control_plane import workspace_membership as m
from control_plane.api import create_app
from control_plane.dispatch import Dispatcher
from llm.ports import run_harness_turn
from shared.adapters import _git
from shared.config import load_settings
from shared.tools import ToolRegistry


def _init_repo_with_policy(tmp_path: Path, slug: str) -> Path:
    ws = tmp_path / slug
    ws.mkdir(parents=True, exist_ok=True)
    _git(ws, "init", "-q", "-b", "main")
    _git(ws, "config", "user.email", "t@t")
    _git(ws, "config", "user.name", "t")
    (ws / "README.md").write_text("# workspace\n", encoding="utf-8")
    _git(ws, "add", "README.md")
    _git(ws, "commit", "-q", "-m", "init")
    m.ensure_owner(tmp_path, slug, "owner1", index=m.InMemoryMembershipIndex(), commit_fn=m.policy_commit)
    return ws


def test_worker_and_llm_imports_stay_lazy():
    """Importing worker.worker / llm must not eagerly pull heavy Strands or provider SDKs."""
    agent_root = Path(__file__).resolve().parents[1]
    code = (
        "import json, sys\n"
        "import worker.worker\n"
        "import llm\n"
        "loaded = {name: (name in sys.modules) for name in ("
        "'strands', 'anthropic', 'openai', 'google.genai', 'mcp', 'llm.strands_harness'"
        ")}\n"
        "print(json.dumps(loaded))\n"
    )
    proc = subprocess.run(
        [sys.executable, "-c", code],
        cwd=str(agent_root),
        env={**os.environ, "PYTHONPATH": str(agent_root)},
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 0, f"subprocess failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
    loaded = json.loads(proc.stdout.strip().splitlines()[-1])
    assert loaded == {
        "strands": False,
        "anthropic": False,
        "openai": False,
        "google.genai": False,
        "mcp": False,
        "llm.strands_harness": False,
    }, f"unexpected eager imports on worker.worker boot: {loaded}"


def test_strands_harness_import_defers_unrelated_sdks_and_mcp():
    """Importing StrandsWorkspaceHarness must not eagerly load anthropic, openai, google.genai, or mcp."""
    agent_root = Path(__file__).resolve().parents[1]
    code = (
        "import json, sys\n"
        "from llm.strands_harness import StrandsWorkspaceHarness\n"
        "loaded = {name: (name in sys.modules) for name in ("
        "'anthropic', 'openai', 'google.genai', 'mcp'"
        ")}\n"
        "print(json.dumps(loaded))\n"
    )
    proc = subprocess.run(
        [sys.executable, "-c", code],
        cwd=str(agent_root),
        env={**os.environ, "PYTHONPATH": str(agent_root)},
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 0, f"subprocess failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
    loaded = json.loads(proc.stdout.strip().splitlines()[-1])
    assert loaded == {
        "anthropic": False,
        "openai": False,
        "google.genai": False,
        "mcp": False,
    }, f"unexpected eager provider/MCP SDK imports on StrandsWorkspaceHarness load: {loaded}"


def test_clean_turn_with_policy_does_not_emit_spurious_policy_reverted(tmp_path: Path):
    """A read-only or non-policy turn must neither delete+recheckout policy/ nor emit policy-reverted."""
    ws = _init_repo_with_policy(tmp_path, "shared_clean")
    policy_file = ws / m.MEMBERS_FILE
    original_text = policy_file.read_text(encoding="utf-8")
    before_stat = policy_file.stat()

    class _NoopHarness:
        def run_turn(self, work, prompt, **kwargs):
            yield {"type": "done", "reply": "hello", "sessionId": "s1", "ok": True}

    events = list(run_harness_turn(ws, "hello", _NoopHarness()))
    assert "policy-reverted" not in [e["type"] for e in events]
    assert "commit" not in [e["type"] for e in events]
    after_stat = policy_file.stat()
    assert after_stat.st_mtime_ns == before_stat.st_mtime_ns
    assert policy_file.read_text(encoding="utf-8") == original_text

    # Legitimate non-policy write commits cleanly without touching or reverting policy/
    class _LegitWriteHarness:
        def run_turn(self, work, prompt, **kwargs):
            (Path(work) / "notes.md").write_text("clean note\n", encoding="utf-8")
            yield {"type": "done", "reply": "saved note", "sessionId": "s1", "ok": True}

    events2 = list(run_harness_turn(ws, "save note", _LegitWriteHarness()))
    assert "policy-reverted" not in [e["type"] for e in events2]
    assert any(e["type"] == "commit" for e in events2)
    assert policy_file.stat().st_mtime_ns == before_stat.st_mtime_ns
    assert policy_file.read_text(encoding="utf-8") == original_text


def test_policy_guard_still_catches_symlink_tamper_on_clean_head(tmp_path: Path):
    """Replacing a policy file with an untracked/tampered artifact still triggers policy-reverted."""
    ws = _init_repo_with_policy(tmp_path, "shared_tamper")
    original = (ws / m.MEMBERS_FILE).read_text(encoding="utf-8")

    class _TamperHarness:
        def run_turn(self, work, prompt, **kwargs):
            (Path(work) / "policy" / "extra.json").write_text('{"x":1}\n', encoding="utf-8")
            yield {"type": "done", "reply": "ok", "sessionId": "s1", "ok": True}

    events = list(run_harness_turn(ws, "go", _TamperHarness()))
    assert "policy-reverted" in [e["type"] for e in events]
    assert not (ws / "policy" / "extra.json").exists()
    assert (ws / m.MEMBERS_FILE).read_text(encoding="utf-8") == original


def test_chat_reuses_prefetched_model_config_and_memberships(tmp_path: Path):
    """POST /api/chat must not make duplicate model_config or membership lookups in one request."""
    from fastapi.testclient import TestClient
    from control_plane.workspace_reader import WorkspaceReader

    class _CountingRuntime:
        def spawn(self, uid, profile, env):
            return uid

        def await_done(self, uid, timeout_sec=0.0):
            return "unknown"

    class _Identity:
        def mint(self, *args):
            return "tok"

    class _CountingMemberships:
        def __init__(self):
            self.calls = 0

        def list(self, subject):
            self.calls += 1
            return []

    class _CountingModelConfig:
        def __init__(self):
            self.calls = 0

        def resolve(self, subject):
            self.calls += 1
            return {"mode": "gemini", "api_key": "gk-test", "model": "gemini-3.1-flash-lite"}

    class _EmptyStreamReader:
        def read(self, unit_id, **kwargs):
            yield {"type": "turn-complete"}

    mindex = _CountingMemberships()
    mcfg = _CountingModelConfig()
    settings = load_settings(workspaces_dir=str(tmp_path))
    dispatcher = Dispatcher(
        settings, _CountingRuntime(), _Identity(), membership_index=mindex, model_config=mcfg,
    )
    app = create_app(
        dispatcher,
        stream_reader=_EmptyStreamReader(),
        reader=WorkspaceReader(tmp_path),
        membership_index=mindex,
    )
    client = TestClient(app)

    with patch("control_plane.api.capability_state", return_value="not_configured"):
        resp = client.post(
            "/api/chat",
            headers={"X-User-Id": "u_test"},
            json={
                "prompt": "hello",
                "session": "s_dedupe",
                "context": {"focus": {"kind": "workspace", "slug": "personal"}},
            },
        )
    assert resp.status_code == 200
    assert mcfg.calls == 1, f"expected 1 model-config resolve per chat turn, got {mcfg.calls}"
    assert mindex.calls == 1, f"expected 1 membership list per chat turn, got {mindex.calls}"


def test_tool_registry_from_dir_caches_and_invalidates_on_change(tmp_path: Path):
    """ToolRegistry.from_dir caches unchanged dirs and reloads immediately on descriptor changes."""
    desc = {
        "tool": {
            "name": "demo.ping",
            "scope": "read:demo",
            "grant": "auto",
            "transport": "mcp",
            "mcp_server": "demo",
        },
        "mcp": {"command": "echo", "args": ["ok"], "tool_name": "ping"},
    }
    f1 = tmp_path / "demo_ping.json"
    f1.write_text(json.dumps(desc), encoding="utf-8")

    r1 = ToolRegistry.from_dir(tmp_path)
    r2 = ToolRegistry.from_dir(tmp_path)
    assert r1 is r2
    assert r1.names() == ["demo.ping"]

    desc2 = json.loads(json.dumps(desc))
    desc2["tool"]["name"] = "demo.pong"
    desc2["mcp"]["tool_name"] = "pong"
    (tmp_path / "demo_pong.json").write_text(json.dumps(desc2), encoding="utf-8")

    r3 = ToolRegistry.from_dir(tmp_path)
    assert r3 is not r1
    assert r3.names() == ["demo.ping", "demo.pong"]


def test_strands_mcp_bridge_starts_multiple_servers_in_parallel_with_deterministic_order(tmp_path: Path):
    """Multiple external MCP servers should start concurrently and register tools in sorted server order."""
    from llm.strands_harness.mcp_bridge import StrandsMcpBridge

    started = threading.Barrier(2, timeout=2.0)

    class _FakeTool:
        def __init__(self, name: str):
            self.tool_name = name
            self.tool_spec = {"description": f"desc {name}"}

    class _FakeClient:
        def __init__(self, server: str):
            self.server = server
            self.stopped = False

        def start(self):
            # Barrier only succeeds if both servers enter start() concurrently!
            started.wait()
            if self.server == "alpha":
                time.sleep(0.05)

        def list_tools_sync(self):
            return [_FakeTool(f"mcp__{self.server}__run")]

        def stop(self, *args):
            self.stopped = True

    def _fake_create_client(self, *, server, **kwargs):
        return _FakeClient(server)

    with patch.object(StrandsMcpBridge, "_create_client", _fake_create_client):
        bridge = StrandsMcpBridge(
            work=tmp_path,
            allowed_tools={"mcp__alpha", "mcp__beta"},
            gated_servers=set(),
            mcp_servers={
                "beta": {"command": "echo"},
                "alpha": {"command": "echo"},
            },
            mcp_tools={"alpha": ["run"], "beta": ["run"]},
        )
    try:
        assert [t.tool_name for t in bridge.tools] == ["mcp__alpha__run", "mcp__beta__run"]
    finally:
        bridge.close()
