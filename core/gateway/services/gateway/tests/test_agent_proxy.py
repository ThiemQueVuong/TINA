"""Stage 2 (P20) — the gateway fronts the AGENT control plane (agent-api) under /agent/*.

Proves, in isolation from agent-api (injected FakeDownstream), the load-bearing guarantees:
  * fail-closed auth — a keyless agent call is 401 BEFORE any downstream hop;
  * the request is forwarded to agent-api's matching /api/<path> (path + method verbatim);
  * X-User-Id is injected from the RESOLVED key — never trusted from the client (anti-spoof),
    so agent-api (Stage 1) scopes `subject` to the authenticated user;
  * chat (SSE) is STREAMED, not buffered, and carries the same injected identity.
This is the seam every agent surface (sessions · routines · workspace · chat) rides for per-user scope.
"""
from fastapi.testclient import TestClient

from gateway import create_app
from conftest import VALID_KEY, FakeAuthorizer, FakeDownstream, FakeRedis, needs_agent

# EVERY test here names the agent domain explicitly and asserts its proxy. A build that ships no
# agent manifest has no such surface, and an app that NAMED it would rightly refuse to boot — so
# the file reports as skipped there, with the reason, rather than passing on a fiction.
pytestmark = needs_agent

AUTH = {"x-api-key": VALID_KEY}


def test_meeting_knowledge_long_job_preserves_json_errors_and_owner():
    client, downstream = _client(FakeDownstream(status_code=409, stream_chunks=[b'{"detail":"Sources changed"}']))
    response = client.post('/agent/workspace/meeting-knowledge/42/ask',
                           headers={**AUTH, 'x-user-id': '999'}, json={'question': 'demo?'})
    assert response.status_code == 409
    assert response.json() == {'detail': 'Sources changed'}
    assert downstream.last['headers']['x-user-id'] == '7'
    assert downstream.last['url'] == 'http://agent-api/api/workspace/meeting-knowledge/42/ask'


def test_meeting_knowledge_recap_long_job_streams_and_injects_owner():
    client, downstream = _client(
        FakeDownstream(
            status_code=200,
            body={'buffered': True},
            stream_chunks=[b'{"saved":true,"meeting_type":"tech_review"}'],
        )
    )
    response = client.post('/agent/workspace/meeting-knowledge/42/recap',
                           headers={**AUTH, 'x-user-id': '999'}, json={'meeting_type': 'tech_review'})
    assert response.status_code == 200
    # Returning stream_chunks (not body) proves /recap bypassed the 30s buffered _forward leg.
    assert response.json() == {'saved': True, 'meeting_type': 'tech_review'}
    assert downstream.last['headers']['x-user-id'] == '7'
    assert downstream.last['url'] == 'http://agent-api/api/workspace/meeting-knowledge/42/recap'


def test_discussion_review_long_job_preserves_json_errors_and_owner():
    client, downstream = _client(FakeDownstream(status_code=409, stream_chunks=[b'{"detail":"Transcript changed"}']))
    response = client.post('/agent/discussion-reviews/42', headers={**AUTH, 'x-user-id': '999'}, json={'agenda': 'Retry'})
    assert response.status_code == 409 and response.json() == {'detail': 'Transcript changed'}
    assert downstream.last['headers']['x-user-id'] == '7'
    assert downstream.last['url'] == 'http://agent-api/api/discussion-reviews/42'


def _client(downstream=None):
    downstream = downstream or FakeDownstream(status_code=200, body={"sessions": []})
    app = create_app(FakeAuthorizer(), downstream, FakeRedis(), agent_api_url="http://agent-api")
    return TestClient(app), downstream


def test_keyless_agent_call_is_401_before_downstream():
    client, downstream = _client()
    r = client.get("/agent/sessions")
    assert r.status_code == 401
    assert r.json()["detail"] == "Missing API key"
    assert downstream.last is None, "must reject before any downstream hop"


def test_invalid_key_is_401():
    client, _ = _client()
    r = client.get("/agent/sessions", headers={"x-api-key": "nope"})
    assert r.status_code == 401
    assert r.json()["detail"] == "Invalid API key"


def test_agent_route_forwards_to_agent_api_with_injected_user():
    """A GET /api/sessions reaches agent-api's /api/sessions, body+status verbatim, X-User-Id injected."""
    client, downstream = _client(FakeDownstream(status_code=200, body={"sessions": [{"id": "s1"}]}))
    r = client.get("/agent/sessions", headers=AUTH)
    assert r.status_code == 200
    assert r.json() == {"sessions": [{"id": "s1"}]}
    assert downstream.last["url"] == "http://agent-api/api/sessions"
    assert downstream.last["headers"]["x-user-id"] == "7"  # the resolved user, not the client's


def test_nested_agent_path_and_query_carry_through():
    """Workspace tree is a nested path with a query — both forward verbatim under /api/."""
    client, downstream = _client()
    client.get("/agent/workspace/tree?hidden=1", headers=AUTH)
    assert downstream.last["url"] == "http://agent-api/api/workspace/tree"
    assert downstream.last["params"] == {"hidden": "1"}
    assert downstream.last["headers"]["x-user-id"] == "7"


def test_event_ingress_targets_the_agent_api_path_used_by_the_gateway():
    client, downstream = _client()

    response = client.post(
        "/agent/events",
        headers=AUTH,
        json={"name": "email.received", "subject": "7"},
    )

    assert response.status_code == 200
    assert downstream.last["method"] == "POST"
    assert downstream.last["url"] == "http://agent-api/api/events"
    assert downstream.last["headers"]["x-user-id"] == "7"


def test_client_supplied_user_id_is_stripped_then_reinjected():
    """A spoofed X-User-Id is dropped; the gateway re-injects the RESOLVED user (anti-spoof)."""
    client, downstream = _client()
    client.post("/agent/routines", headers={**AUTH, "x-user-id": "999", "x-gateway-verified": "forged"},
                json={"name": "x"})
    assert downstream.last["headers"]["x-user-id"] == "7"
    assert downstream.last["headers"]["x-gateway-verified"] == "1"


def test_agent_write_methods_forward():
    """POST/PUT/DELETE reach agent-api too (routine enable, session reset, workspace write)."""
    client, downstream = _client()
    client.put("/agent/routines/daily/enabled", headers=AUTH, json={"enabled": True})
    assert downstream.last["method"] == "PUT"
    assert downstream.last["url"] == "http://agent-api/api/routines/daily/enabled"


def test_agent_patch_method_forwards():
    """PATCH reaches agent-api too — the Routines surface toggles enable/disable via PATCH
    (routinesApi.setRoutineEnabled), and agent-api defines @app.patch(.../enabled). Regression:
    PATCH was absent from the proxy's methods list, so the toggle 405'd before any downstream hop."""
    client, downstream = _client()
    client.patch("/agent/routines/daily/enabled", headers=AUTH, json={"enabled": False})
    assert downstream.last["method"] == "PATCH"
    assert downstream.last["url"] == "http://agent-api/api/routines/daily/enabled"
    assert downstream.last["headers"]["x-user-id"] == "7"  # resolved user, injected downstream


def test_chat_is_streamed_not_buffered_with_injected_user():
    """POST /api/chat returns an SSE stream (text/event-stream), relays the downstream chunks, and
    carries the injected X-User-Id (so the streamed turn is scoped to the authenticated user)."""
    client, downstream = _client(FakeDownstream(stream_chunks=[
        b'data: {"type":"token","text":"he"}\n\n',
        b'data: {"type":"token","text":"llo"}\n\n',
        b'data: {"type":"done"}\n\n',
    ]))
    r = client.post("/agent/chat", headers=AUTH, json={"prompt": "hi", "session": "s1"})
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/event-stream")
    body = r.text
    assert '"text":"he"' in body and '"text":"llo"' in body and '"type":"done"' in body
    assert downstream.last["url"] == "http://agent-api/api/chat"
    assert downstream.last["headers"]["x-user-id"] == "7"


def test_chat_keyless_is_401():
    client, downstream = _client()
    r = client.post("/agent/chat", json={"prompt": "hi"})
    assert r.status_code == 401
    assert downstream.last is None


def test_meeting_stream_is_streamed_with_injected_user():
    """GET /api/meeting/stream (the live transcript SSE) is streamed (not buffered by the
    catch-all) and carries the injected X-User-Id, with its query (meeting_id/session_uid) forwarded."""
    client, downstream = _client(FakeDownstream(stream_chunks=[
        b'data: {"type":"transcript","text":"hello"}\n\n',
        b'data: {"type":"meeting-end"}\n\n',
    ]))
    r = client.get("/agent/meeting/stream?meeting_id=m1&session_uid=s1", headers=AUTH)
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/event-stream")
    assert '"type":"transcript"' in r.text and '"type":"meeting-end"' in r.text
    assert downstream.last["url"] == "http://agent-api/api/meeting/stream"
    assert downstream.last["params"] == {"meeting_id": "m1", "session_uid": "s1"}
    assert downstream.last["headers"]["x-user-id"] == "7"


def test_verified_email_injected_and_spoof_stripped():
    """Lane M / AMENDMENT 5: the gateway injects the RESOLVED verified email as x-user-email (never the
    client's) — agent-api's restricted-invite redeem checks it."""
    client, downstream = _client()
    client.post("/agent/workspace/invites/accept",
                headers={**AUTH, "x-user-email": "attacker@evil.com"}, json={"token": "t"})
    assert downstream.last["headers"]["x-user-email"] == "u@example.com"  # resolved, not the spoof


def test_agent_proxy_blocks_path_traversal_and_strips_authorization():
    """Stage 2B P0-1: /agent/{path} rejects dot-segments/control chars and strips client Authorization."""
    client, downstream = _client()
    for bad in (
        "/agent/%2e%2e/internal/worker/meetings",
        "/agent/..%2finternal/worker/meetings",
        "/agent/sessions/%2e/secret",
        "/agent/sessions%5csecret",
        "/agent/sessions%3ffoo=1",
        "/agent/sessions%23frag",
    ):
        r = client.get(bad, headers={**AUTH, "authorization": "Bearer forged.jwt.sig"})
        assert r.status_code == 400, (bad, r.status_code)
        assert downstream.last is None

    ok = client.get("/agent/sessions", headers={**AUTH, "authorization": "Bearer client-token"})
    assert ok.status_code == 200
    assert "authorization" not in downstream.last["headers"]


def test_okf_export_streams_zip_and_relays_okf_headers():
    """Phase 4D P1-1: GET /agent/workspace/okf/export relays ZIP bytes and X-OKF-Export-* headers."""
    client, downstream = _client(
        FakeDownstream(
            status_code=200,
            content_type="application/zip",
            stream_chunks=[b"PK\x05\x06" + b"\x00" * 18],
            extra_headers={
                "content-disposition": 'attachment; filename="tina-okf-personal-20261230.zip"',
                "cache-control": "no-store",
                "x-okf-export-count": "42",
                "x-okf-export-truncated": "true",
            },
        )
    )
    r = client.get("/agent/workspace/okf/export?scope=kg", headers=AUTH)
    assert r.status_code == 200
    assert r.headers["content-type"] == "application/zip"
    assert r.headers["x-okf-export-count"] == "42"
    assert r.headers["x-okf-export-truncated"] == "true"
    assert r.headers["cache-control"] == "no-store"
    assert r.content.startswith(b"PK\x05\x06")
    assert downstream.last["url"] == "http://agent-api/api/workspace/okf/export"
    assert downstream.last["headers"]["x-user-id"] == "7"


def test_okf_import_enforces_body_size_cap_before_downstream():
    """Phase 4D P0-3 & P1-1: POST /agent/workspace/okf/import rejects >16MB early with 413 and streams valid uploads."""
    client, downstream = _client(
        FakeDownstream(status_code=200, stream_chunks=[b'{"total_imported":1}'])
    )
    # Oversized declared Content-Length fails 413 before any downstream hop
    r_big = client.post(
        "/agent/workspace/okf/import?mode=merge",
        headers={**AUTH, "content-length": str(20 * 1024 * 1024)},
        content=b"small",
    )
    assert r_big.status_code == 413
    assert downstream.last is None

    # Valid small import streams verbatim to agent-api
    r_ok = client.post(
        "/agent/workspace/okf/import?mode=merge",
        headers=AUTH,
        files={"file": ("okf.zip", b"PK\x05\x06" + b"\x00" * 18, "application/zip")},
    )
    assert r_ok.status_code == 200
    assert r_ok.json() == {"total_imported": 1}
    assert downstream.last["url"] == "http://agent-api/api/workspace/okf/import"
    assert downstream.last["headers"]["x-user-id"] == "7"


def test_live_translation_and_dictation_post_bypass_30s_buffered_timeout():
    """P1-4: POST /agent/meeting-translations/{id} and /agent/dictation/translate stream verbatim past 30s."""
    for path, expected_url in (
        ("/agent/meeting-translations/42", "http://agent-api/api/meeting-translations/42"),
        ("/agent/dictation/translate", "http://agent-api/api/dictation/translate"),
    ):
        client, downstream = _client(
            FakeDownstream(
                status_code=200,
                body={"buffered": True},
                stream_chunks=[b'{"ok":true}'],
            )
        )
        r = client.post(path, headers={**AUTH, "x-user-id": "999"}, json={"retry": False})
        assert r.status_code == 200
        # stream_chunks (not body) proves both routes bypassed the 30s buffered _forward path.
        assert r.json() == {"ok": True}
        assert downstream.last["headers"]["x-user-id"] == "7"
        assert downstream.last["url"] == expected_url
