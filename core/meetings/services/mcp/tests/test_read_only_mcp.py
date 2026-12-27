import json

import httpx
from fastapi.testclient import TestClient

from tina_mcp.app import create_app


def test_read_only_transport_exposes_seven_tools_blocks_writes_and_binds_session_to_owner(monkeypatch):
    monkeypatch.setenv("TINA_MCP_READ_ONLY", "1")
    monkeypatch.setenv("TINA_MCP_TRANSPORT_HOST", "mcp.test")
    monkeypatch.setenv("TINA_MCP_PUBLIC_ORIGIN", "https://tina.test")
    headers = {"Accept": "application/json, text/event-stream", "X-User-Id": "1", "X-User-Scopes": "tx",
               "X-API-Key": "resolved-key", "Authorization": "Bearer unused-key"}
    initialize = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
                  "params": {"protocolVersion": "2025-03-26", "capabilities": {},
                             "clientInfo": {"name": "fixture", "version": "1"}}}
    listing = {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}
    upstream_paths = []

    def upstream(request: httpx.Request) -> httpx.Response:
        upstream_paths.append((request.method, request.url.path))
        assert request.headers["X-API-Key"] == "resolved-key"
        if request.url.path == "/meetings":
            return httpx.Response(200, json={"meetings": [
                {"id": 7, "platform": "google_meet", "native_meeting_id": "abc-defg-hij",
                 "status": "active", "data": {"title": "RO Live"}},
            ]})
        if request.url.path == "/transcripts/by-id/7/state":
            return httpx.Response(200, json={
                "configured": True, "enabled": True, "readonly": False, "items": [],
                "summaries": {"current": "Live", "meeting": "Live", "stale": False},
            })
        if request.url.path == "/transcripts/by-id/7":
            return httpx.Response(200, json={"status": "active", "segments": []})
        return httpx.Response(404, json={"detail": "unexpected"})

    app = create_app(
        transport=httpx.MockTransport(upstream),
        assembly_env={"FLOWS_API_URL": "http://flows.test"},
    )
    # P0-1: non-read-only write routes must not even exist on the ASGI router in read-only mode.
    route_ops = {getattr(r, "operation_id", None) for r in app.router.routes}
    for forbidden in ("speak_in_meeting", "request_meeting_bot", "stop_bot", "update_bot_config",
                      "annotate_meeting", "report_issue"):
        assert forbidden not in route_ops

    with TestClient(app, base_url="http://mcp.test") as client:
        # Direct HTTP calls bypassing /mcp are rejected (both write and read routes), with zero upstream hops.
        assert client.post("/meeting-speak?native_meeting_id=abc", json={"text": "hi", "asked_by_a_human": True}).status_code == 403
        assert client.post("/request-meeting-bot", json={"native_meeting_id": "abc"}).status_code == 403
        assert client.delete("/bot?native_meeting_id=abc").status_code == 403
        assert client.get("/meetings", headers={"X-API-Key": "resolved-key"}).status_code == 403
        assert client.get("/live-state?meeting_db_id=7", headers={"X-API-Key": "resolved-key"}).status_code == 403
        assert upstream_paths == []

        # /health stays accessible for liveness probes.
        assert client.get("/health").status_code == 200

        assert client.post("/mcp", json=initialize).status_code == 403
        assert client.post("/mcp", json=initialize, headers=headers | {"Origin": "https://other.test"}).status_code == 403
        ready = client.post("/mcp", json=initialize, headers=headers)
        assert ready.status_code == 200
        session = headers | {"Mcp-Session-Id": ready.headers["mcp-session-id"]}
        client.post("/mcp", headers=session, json={"jsonrpc": "2.0", "method": "notifications/initialized"})
        tools = client.post("/mcp", json=listing, headers=session).json()["result"]["tools"]
        assert {tool["name"] for tool in tools} == {
            "list_meetings",
            "list_active_meetings",
            "search_transcripts",
            "get_meeting_transcript",
            "get_live_state",
            "get_open_questions",
            "get_live_metrics",
        }
        live_tools = {
            tool["name"]: tool for tool in tools
            if tool["name"] in {"list_active_meetings", "get_live_state", "get_open_questions", "get_live_metrics"}
        }
        for name, tool in live_tools.items():
            assert tool["annotations"] == {
                "readOnlyHint": True,
                "destructiveHint": False,
                "idempotentHint": True,
                "openWorldHint": False,
            }, f"{name} missing read-only annotations"

        for call_id, name, args in [
            (3, "list_meetings", {}),
            (4, "list_active_meetings", {}),
            (5, "get_live_state", {"meeting_db_id": 7}),
            (6, "get_open_questions", {"meeting_db_id": 7}),
            (7, "get_live_metrics", {"meeting_db_id": 7}),
        ]:
            call = {"jsonrpc": "2.0", "id": call_id, "method": "tools/call", "params": {"name": name, "arguments": args}}
            res = client.post("/mcp", json=call, headers=session).json()["result"]
            assert not res.get("isError"), f"{name} failed in read-only mode: {res}"
            body = json.loads(res["content"][0]["text"])
            assert "notices" not in body  # P2-2: no direct FLOWS_API_URL side-hop in read-only mode

        assert all(path != "/queue/notices" for _, path in upstream_paths)
        assert client.post("/mcp", json=listing, headers=session | {"X-User-Id": "2"}).status_code == 404
