"""Phase 4D — External TINA MCP OKF v0.3 Knowledge Hub tools tests.

Covers `list_knowledge_spaces`, `search_knowledge`, `read_knowledge_document` (including
`superseded_by` resolution & cycle guards), and `get_knowledge_health` across auth,
read-only annotations, prompt-injection notices, output bounds, identity vocabulary, and
graceful 404 handling on no-agents deployments.
"""
from __future__ import annotations

import httpx
import pytest
from fastapi.testclient import TestClient

from conftest import API_KEY, GATEWAY_URL, FakeGateway
from tina_mcp import create_app
from tina_mcp.identity import check_output_names


@pytest.mark.parametrize("path", [
    "/knowledge/spaces",
    "/knowledge/search?query=payment",
    "/knowledge/document?path=kg/entities/project/a.md",
    "/knowledge/health",
])
def test_knowledge_tools_require_credentials_401(client, path):
    r = client.get(path)
    assert r.status_code == 401
    assert r.headers.get("www-authenticate") == "Bearer"


def test_list_knowledge_spaces_uses_authoritative_active_set(client, gateway: FakeGateway, auth):
    gateway.routes[("GET", "/agent/workspace/active")] = (200, {
        "subject": "7",
        "active": [
            {"slug": "seed", "name": "My Space", "role": "private", "write": True, "primary": True},
            {"slug": "scratch", "name": "Scratchpad", "role": "private", "write": True, "primary": False},
            {"slug": "tina-dev-123", "name": "TINA Dev Team", "role": "contributor", "write": True, "primary": False},
            {"slug": "readonly-456", "name": "Exec Read", "role": "viewer", "write": False, "primary": False},
            {"slug": "_system", "name": "Internal System", "role": "private", "write": False, "primary": False},
        ],
    })

    r = client.get("/knowledge/spaces", headers=auth)
    assert r.status_code == 200
    body = r.json()
    assert list(body.keys())[0] == "security_notice"
    assert body["count"] == 4
    by_slug = {s["slug"]: s for s in body["spaces"]}
    assert by_slug[None]["kind"] == "personal" and by_slug[None]["writable"] is True
    assert by_slug["scratch"]["kind"] == "extra"
    assert "_system" not in by_slug
    assert by_slug["tina-dev-123"]["writable"] is True
    assert by_slug["readonly-456"]["writable"] is False
    assert check_output_names("list_knowledge_spaces", body) == []


def test_search_knowledge_forwards_okf_params_and_projects_metadata(client, gateway: FakeGateway, auth):
    gateway.routes[("GET", "/agent/workspace/okf/search")] = (200, {
        "query": "payment gateway",
        "bundle_version": "0.3",
        "include_deprecated": False,
        "total_matches": 1,
        "truncated": False,
        "hits": [{
            "path": "kg/entities/project/pay.md",
            "title": "Payment Gateway",
            "snippet": "Human-reviewed payment architecture.",
            "matches": 2,
            "trust_tier": "human-reviewed",
            "lifecycle_status": "stable",
            "stale": False,
            "superseded_by": None,
            "sources_count": 2,
        }],
    })

    r = client.get("/knowledge/search?query=payment+gateway&slug=tina-dev-123&limit=10", headers=auth)
    assert r.status_code == 200
    body = r.json()
    assert body["bundle_version"] == "0.3"
    assert body["hits"][0]["trust_tier"] == "human-reviewed"
    assert body["hits"][0]["sources_count"] == 2
    assert gateway.requests[-1].headers["x-api-key"] == API_KEY
    assert "slug=tina-dev-123" in str(gateway.requests[-1].url)
    assert check_output_names("search_knowledge", body) == []


def test_read_knowledge_document_follows_supersession_and_blocks_cycles(auth):
    def _doc_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path != "/agent/workspace/document":
            return httpx.Response(404, json={"detail": "Not Found"})
        p = request.url.params.get("path")
        if p == "kg/entities/project/v1.md":
            return httpx.Response(200, json={
                "content": "---\ntype: project\nstatus: deprecated\nsuperseded_by: v2.md\n---\nOld v1.",
                "sha256": "1" * 64,
                "writable": True,
                "okf": {
                    "trust_tier": "unverified",
                    "lifecycle_status": "deprecated",
                    "stale": False,
                    "superseded_by": "kg/entities/project/v2.md",
                },
            })
        if p == "kg/entities/project/v2.md":
            return httpx.Response(200, json={
                "content": "---\ntype: project\nstatus: stable\n---\nCurrent v2 spec.",
                "sha256": "2" * 64,
                "writable": True,
                "okf": {
                    "trust_tier": "human-reviewed",
                    "lifecycle_status": "stable",
                    "stale": False,
                    "sources": [{"id": "rfc-2", "resource": "https://example.com/v2", "title": "RFC v2"}],
                },
            })
        if p == "kg/entities/project/cyc-a.md":
            return httpx.Response(200, json={
                "content": "Cycle A",
                "sha256": "a" * 64,
                "writable": True,
                "okf": {
                    "trust_tier": "unverified",
                    "lifecycle_status": "deprecated",
                    "stale": False,
                    "superseded_by": "kg/entities/project/cyc-b.md",
                },
            })
        if p == "kg/entities/project/cyc-b.md":
            return httpx.Response(200, json={
                "content": "Cycle B",
                "sha256": "b" * 64,
                "writable": True,
                "okf": {
                    "trust_tier": "unverified",
                    "lifecycle_status": "deprecated",
                    "stale": False,
                    "superseded_by": "kg/entities/project/cyc-a.md",
                },
            })
        return httpx.Response(404, json={"detail": "Document not found"})

    local_client = TestClient(create_app(GATEWAY_URL, transport=httpx.MockTransport(_doc_handler)))

    # Auto-follow v1 -> v2
    r = local_client.get("/knowledge/document?path=kg/entities/project/v1.md", headers=auth)
    assert r.status_code == 200
    body = r.json()
    assert body["path"] == "kg/entities/project/v2.md"
    assert body["followed_from"] == ["kg/entities/project/v1.md"]
    assert body["okf"]["trust_tier"] == "human-reviewed"
    assert body["okf"]["sources"][0]["id"] == "rfc-2"
    assert "Current v2 spec." in body["content"]
    assert check_output_names("read_knowledge_document", body) == []

    # follow_supersession=false keeps v1 directly
    r_raw = local_client.get("/knowledge/document?path=kg/entities/project/v1.md&follow_supersession=false", headers=auth)
    assert r_raw.status_code == 200
    assert r_raw.json()["path"] == "kg/entities/project/v1.md"
    assert "followed_from" not in r_raw.json()

    # Cycle guard stops cleanly without looping infinitely
    r_cyc = local_client.get("/knowledge/document?path=kg/entities/project/cyc-a.md", headers=auth)
    assert r_cyc.status_code == 200
    assert "cycle" in r_cyc.json()["supersession_note"].lower()

    # Rejects path traversal, dotfiles, policy/*, non-.md, and internal underscore slugs before touching gateway
    assert local_client.get("/knowledge/document?path=../secret.md", headers=auth).status_code == 422
    assert local_client.get("/knowledge/document?path=kg/.env", headers=auth).status_code == 422
    assert local_client.get("/knowledge/document?path=policy/invites.json", headers=auth).status_code == 422
    assert local_client.get("/knowledge/document?path=policy/members.json", headers=auth).status_code == 422
    assert local_client.get("/knowledge/document?path=kg/script.py", headers=auth).status_code == 422
    assert local_client.get("/knowledge/document?path=kg/entities/project/v1.md&slug=_system", headers=auth).status_code == 422
    assert local_client.get("/knowledge/document?path=kg/entities/project/v1.md&slug=_global", headers=auth).status_code == 422


def test_okf_mcp_review_regressions(auth):
    """Phase 4D review regressions: P0-2, P0-6, P1-6, P1-7, P2-2."""
    long_target = "kg/entities/project/" + ("a" * 210) + ".md"

    def _handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/agent/workspace/document":
            p = request.url.params.get("path")
            if p == "kg/index.md":
                return httpx.Response(200, json={"content": "# KG Index", "sha256": "0" * 64, "writable": True})
            if p == "kg/entities/project/long-sup.md":
                return httpx.Response(200, json={
                    "content": "Long sup",
                    "sha256": "1" * 64,
                    "writable": True,
                    "okf": {
                        "trust_tier": "unverified",
                        "lifecycle_status": "deprecated",
                        "stale": False,
                        "superseded_by": long_target,
                        "sources": [
                            {"id": "evil", "resource": "javascript:alert(1)"},
                            *[
                                {"id": f"s-{i}", "resource": f"https://example.com/{i}"}
                                for i in range(22)
                            ],
                        ],
                    },
                })
            # 6-hop chain: hop0 -> hop1 -> ... -> hop6
            if p and p.startswith("kg/entities/project/hop") and p.endswith(".md"):
                idx = int(p.split("hop")[1].split(".")[0])
                if idx < 6:
                    return httpx.Response(200, json={
                        "content": f"Hop {idx}",
                        "sha256": str(idx) * 64,
                        "writable": True,
                        "okf": {
                            "trust_tier": "unverified",
                            "lifecycle_status": "deprecated",
                            "stale": False,
                            "superseded_by": f"kg/entities/project/hop{idx + 1}.md",
                        },
                    })
            if p == "kg/entities/project/missing-doc.md":
                return httpx.Response(404, json={"detail": "Document not found"})
            if p == "kg/entities/project/no-agent.md":
                return httpx.Response(404, json={"detail": "Not Found"})
        if request.url.path == "/agent/workspace/okf/status":
            return httpx.Response(200, json={
                "bundle_version": "0.3",
                "needs_bundle_upgrade": False,
                "truncated": True,
                "counts": {"total_concepts": 500, "human_reviewed": 10},
                "items": [],
            })
        if request.url.path == "/agent/workspace/okf/validate":
            return httpx.Response(200, json={
                "ok": False,
                "files_checked": 500,
                "truncated": True,
                "issues_truncated": False,
                "summary": {"errors": 0, "warnings": 0, "info": 0},
                "issues": [],
            })
        if request.url.path == "/agent/workspace/okf/search":
            return httpx.Response(200, json={
                "query": "test",
                "bundle_version": "0.3",
                "total_matches": None,
                "truncated": False,
                "hits": [],
            })
        return httpx.Response(404, json={"detail": "Not Found"})

    local_client = TestClient(create_app(GATEWAY_URL, transport=httpx.MockTransport(_handler)))

    # P0-6 & P1-6: long superseded_by (>200 chars) preserved, unsafe javascript: stripped, >20 sources sets metadata_truncated
    r_long = local_client.get(
        "/knowledge/document?path=kg/entities/project/long-sup.md&follow_supersession=false",
        headers=auth,
    )
    assert r_long.status_code == 200
    body_long = r_long.json()
    assert body_long["okf"]["superseded_by"] == long_target
    assert all(not s["resource"].startswith("javascript:") for s in body_long["okf"]["sources"])
    assert body_long["metadata_truncated"] is True

    # P2-2: Reserved kg/index.md returns okf=None instead of fabricating concept metadata
    r_idx = local_client.get("/knowledge/document?path=kg/index.md", headers=auth)
    assert r_idx.status_code == 200
    assert r_idx.json()["okf"] is None

    # P1-7: 6-hop chain emits explicit max-depth supersession_note
    r_hop = local_client.get("/knowledge/document?path=kg/entities/project/hop0.md", headers=auth)
    assert r_hop.status_code == 200
    hop_body = r_hop.json()
    assert hop_body["path"] == "kg/entities/project/hop5.md"
    assert "maximum supersession depth" in hop_body["supersession_note"].lower()

    # P1-7: Real agent-api 404 ("Document not found") preserved; bare gateway 404 ("Not Found") mapped to not enabled
    r_missing = local_client.get("/knowledge/document?path=kg/entities/project/missing-doc.md", headers=auth)
    assert r_missing.status_code == 404
    assert r_missing.json()["detail"] == "Document not found"

    r_noagent = local_client.get("/knowledge/document?path=kg/entities/project/no-agent.md", headers=auth)
    assert r_noagent.status_code == 404
    assert "not enabled" in r_noagent.json()["detail"].lower()

    # P1-6 & P2-2: get_knowledge_health propagates counts_truncated and projects counts/summary
    r_health = local_client.get("/knowledge/health", headers=auth)
    assert r_health.status_code == 200
    hb = r_health.json()
    assert hb["counts_truncated"] is True
    assert hb["counts"]["total_concepts"] == 500
    assert hb["counts"]["stale"] == 0

    # P2-2: search_knowledge tolerates explicit total_matches: null and rejects _system slug
    assert local_client.get("/knowledge/search?query=test", headers=auth).status_code == 200
    assert local_client.get("/knowledge/search?query=test&slug=_system", headers=auth).status_code == 422
    assert local_client.get("/knowledge/health?slug=_global", headers=auth).status_code == 422


def test_get_knowledge_health_combines_status_and_validation_and_handles_no_agents(client, gateway: FakeGateway, auth):
    gateway.routes[("GET", "/agent/workspace/okf/status")] = (200, {
        "bundle_version": "0.3",
        "needs_bundle_upgrade": False,
        "counts": {"total_concepts": 12, "human_reviewed": 4, "needs_review": 8, "stale": 1, "deprecated": 1, "draft": 0},
        "items": [],
    })
    gateway.routes[("GET", "/agent/workspace/okf/validate")] = (200, {
        "ok": True,
        "files_checked": 12,
        "truncated": False,
        "issues_truncated": False,
        "summary": {"errors": 0, "warnings": 1, "info": 0},
        "issues": [{
            "severity": "warning",
            "code": "stale_document",
            "path": "kg/entities/project/old.md",
            "message": "Review due.",
            "fix_action": "verify_page",
        }],
    })

    r = client.get("/knowledge/health", headers=auth)
    assert r.status_code == 200
    body = r.json()
    assert body["bundle_version"] == "0.3"
    assert body["counts"]["human_reviewed"] == 4
    assert body["validation"]["ok"] is True
    assert len(body["validation"]["issues"]) == 1
    assert check_output_names("get_knowledge_health", body) == []

    # No-agents deployment (gateway returns 404 on /agent/*) surfaces clear actionable message
    gateway.routes[("GET", "/agent/workspace/okf/status")] = (404, {"detail": "Not Found"})
    r404 = client.get("/knowledge/health", headers=auth)
    assert r404.status_code == 404
    assert "not enabled" in r404.json()["detail"].lower()


def test_knowledge_tools_have_read_only_mcp_annotations(client):
    by_name = {t.name: t for t in client.app.state.mcp.tools}
    for name in ("list_knowledge_spaces", "search_knowledge", "read_knowledge_document", "get_knowledge_health"):
        assert name in by_name
        ann = by_name[name].annotations
        assert ann is not None
        assert ann.readOnlyHint is True
        assert ann.destructiveHint is False
        assert ann.idempotentHint is True
        assert ann.openWorldHint is False
