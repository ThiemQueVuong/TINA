"""Phase 3 — Live Meeting MCP Read-Only Gateway tests.

Covers the four new read-only MCP tools (`list_active_meetings`, `get_live_state`,
`get_open_questions`, `get_live_metrics`), bilingual EN/VI metrics parity with
`SpeakerTalkTime.tsx` & `liveCoachingNudges.ts`, prompt-injection notices, output bounds,
strict JSON Schema compliance (`array` with top-level `items`), identity vocabulary,
MCP annotations, and per-caller ACL/auth forwarding.
"""
from __future__ import annotations

import json
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from conftest import API_KEY, FakeGateway, GATEWAY_URL
from tina_mcp import create_app, metrics
from tina_mcp.identity import check_output_names
from tina_mcp.prompts import get_prompt_result


# ── Auth & ACL boundary (fail-closed) ───────────────────────────────────────────────────────────

@pytest.mark.parametrize("path", [
    "/active-meetings",
    "/live-state?meeting_db_id=7",
    "/open-questions?meeting_db_id=7",
    "/live-metrics?meeting_db_id=7",
])
def test_live_tools_require_credentials_401(client, path):
    r = client.get(path)
    assert r.status_code == 401
    assert r.headers.get("www-authenticate") == "Bearer"


@pytest.mark.parametrize("path,upstream_path", [
    ("/live-state?meeting_db_id=99", "/transcripts/by-id/99/state"),
    ("/open-questions?meeting_db_id=99", "/transcripts/by-id/99/state"),
    ("/live-metrics?meeting_db_id=99", "/transcripts/by-id/99"),
])
def test_live_tools_propagate_upstream_acl_refusals(client, gateway: FakeGateway, auth, path, upstream_path):
    gateway.routes[("GET", upstream_path)] = (404, {"detail": "Meeting 99 not found"})
    r = client.get(path, headers=auth)
    assert r.status_code == 404
    assert gateway.requests[-1].headers["x-api-key"] == API_KEY


@pytest.mark.parametrize("status_code", [401, 403])
def test_live_metrics_propagates_auth_refusals_from_state_hop(client, gateway: FakeGateway, auth, status_code):
    gateway.routes[("GET", "/transcripts/by-id/12")] = (200, {"status": "active", "segments": []})
    gateway.routes[("GET", "/transcripts/by-id/12/state")] = (status_code, {"detail": "Denied"})
    r = client.get("/live-metrics?meeting_db_id=12", headers=auth)
    assert r.status_code == status_code


def test_live_metrics_gracefully_handles_missing_live_assist_state(client, gateway: FakeGateway, auth):
    gateway.routes[("GET", "/transcripts/by-id/12")] = (200, {
        "status": "active",
        "segments": [{"speaker": "Alice", "text": "Hello everyone welcome to the sync.", "start": 0, "end": 4}],
    })
    gateway.routes[("GET", "/transcripts/by-id/12/state")] = (404, {"detail": "Not configured"})
    r = client.get("/live-metrics?meeting_db_id=12", headers=auth)
    assert r.status_code == 200
    body = r.json()
    assert list(body.keys())[0] == "security_notice"
    assert body["meeting_db_id"] == 12
    assert body["is_live"] is True
    assert body["total_words"] == 6
    assert check_output_names("get_live_metrics", body) == []


def test_live_metrics_fails_closed_on_missing_status_and_skips_state_on_ended_meetings(client, gateway: FakeGateway, auth):
    # P0-5 & P2-1: missing status must fail closed (`is_live=False`) and never hit `/state`.
    gateway.routes[("GET", "/transcripts/by-id/13")] = (200, {
        "segments": [{"speaker": "Alice", "text": " ".join(["word"] * 300), "start": 0, "end": 160}],
    })
    r = client.get("/live-metrics?meeting_db_id=13", headers=auth)
    assert r.status_code == 200
    body = r.json()
    assert body["is_live"] is False
    assert body["active_nudges"] == []
    assert all(req.url.path != "/transcripts/by-id/13/state" for req in gateway.requests)

    # Stopped (`completed` + `stop_requested`) also skips `/state` and emits zero nudges.
    gateway.requests.clear()
    gateway.routes[("GET", "/transcripts/by-id/14")] = (200, {
        "status": "completed",
        "data": {"stop_requested": True},
        "segments": [{"speaker": "Alice", "text": " ".join(["word"] * 300), "start": 0, "end": 160}],
    })
    r2 = client.get("/live-metrics?meeting_db_id=14", headers=auth)
    assert r2.status_code == 200
    assert r2.json()["status"] == "stopped"
    assert r2.json()["is_live"] is False
    assert r2.json()["active_nudges"] == []
    assert all(req.url.path != "/transcripts/by-id/14/state" for req in gateway.requests)


def test_live_metrics_suppresses_question_nudges_when_live_assist_disabled_or_readonly(client, gateway: FakeGateway, auth):
    base_ms = int(time.time() * 1000) - 200_000
    gateway.routes[("GET", "/transcripts/by-id/15")] = (200, {
        "status": "active",
        "segments": [{"segment_id": "s0", "speaker": "Bob", "text": "Any blockers?", "start": base_ms / 1000, "end": (base_ms + 4000) / 1000}],
    })
    gateway.routes[("GET", "/transcripts/by-id/15/state")] = (200, {
        "configured": True,
        "enabled": False,
        "readonly": False,
        "items": [{"id": "q1", "type": "question", "status": "open", "text": "Blocked?",
                   "evidence": [{"segment_id": "s0", "start_ms": base_ms}]}],
    })
    r = client.get("/live-metrics?meeting_db_id=15", headers=auth)
    assert r.status_code == 200
    assert r.json()["active_nudges"] == []


def test_live_metrics_respects_meeting_type_preset_and_clips_speaker_names(client, gateway: FakeGateway, auth):
    long_name = "Alice " + "A" * 200
    gateway.routes[("GET", "/transcripts/by-id/16")] = (200, {
        "status": "active",
        "data": {"metadata": {"tina_meeting_type": "client"}},
        "segments": [
            {"segment_id": "s1", "speaker": long_name, "text": " ".join(["hello"] * 120), "start": 0, "end": 120},
            {"segment_id": "s2", "speaker": "Client", "text": " ".join(["thanks"] * 80), "start": 122, "end": 202},
        ],
    })
    r = client.get("/live-metrics?meeting_db_id=16&include_open_question_nudges=false", headers=auth)
    assert r.status_code == 200
    body = r.json()
    assert len(body["speakers"][0]["speaker"]) <= metrics.MAX_SPEAKER_NAME_CHARS
    # 60% share > 50% client target -> talk_heavy fires (would NOT fire under 65% general default)
    assert any(n["kind"] == "talk_heavy" for n in body["active_nudges"])


@pytest.mark.parametrize("qs", [
    "meeting_db_id=12&window_sec=5",
    "meeting_db_id=12&window_sec=4000",
    "meeting_db_id=12&lang=fr",
    "meeting_db_id=12&unknown_arg=1",
])
def test_live_metrics_rejects_invalid_or_unknown_query_params(client, auth, qs):
    assert client.get(f"/live-metrics?{qs}", headers=auth).status_code == 422


# ── Tool 1: list_active_meetings ────────────────────────────────────────────────────────────────

def test_list_active_meetings_filters_live_only_sends_exclude_planned_and_bounds_titles(client, gateway: FakeGateway, auth):
    long_title = "Sprint Sync " + "T" * 260
    gateway.routes[("GET", "/meetings")] = (200, {
        "meetings": [
            {"id": 101, "platform": "google_meet", "native_meeting_id": "aaa-bbbb-ccc",
             "status": "active", "start_time": "2026-12-27T10:00:00Z", "data": {"title": long_title}},
            {"id": 102, "platform": "teams", "native_meeting_id": "9361792952021",
             "status": "awaiting_admission", "start_time": "2026-12-27T10:05:00Z", "data": {"title": "Client Call"}},
            {"id": 103, "platform": "zoom", "native_meeting_id": "123456789",
             "status": "completed", "data": {"title": "Done Call"}},
            {"id": 104, "platform": "google_meet", "native_meeting_id": "ddd-eeee-fff",
             "status": "completed", "data": {"title": "Stopped Call", "stop_requested": True}},
            {"id": 105, "platform": "google_meet", "native_meeting_id": "ggg-hhhh-iii",
             "status": "scheduled", "data": {"title": "Future Call"}},
            {"id": 106, "platform": "google_meet", "native_meeting_id": "jjj-kkkk-lll",
             "status": "active", "data": {"title": "Deleted Call", "artifact_deletion": {"state": "completed"}}},
            {"id": 107, "platform": "google_meet", "native_meeting_id": "legacy-del",
             "status": "active", "data": {"title": "Legacy Deleted", "artifact_deletion": {"deleted_at": "2026-12-27"}}},
            {"id": 0, "platform": "google_meet", "native_meeting_id": "bad-id",
             "status": "active", "data": {"title": "Non-positive id"}},
            {"id": 108, "platform": "google_meet", "native_meeting_id": "mmm-nnnn-ooo",
             "status": "needs_human_help", "start_time": "2026-12-27T10:10:00Z", "data": {}},
        ]
    })
    r = client.get("/active-meetings?limit=2", headers=auth)
    assert r.status_code == 200
    assert gateway.requests[-1].url.params.get("exclude_planned") == "true"
    body = r.json()
    assert list(body.keys())[0] == "security_notice"
    assert "untrusted" in body["security_notice"].lower()
    assert body["count"] == 2
    assert body["total_active"] == 3
    assert body["truncated"] is True
    assert [m["meeting_db_id"] for m in body["meetings"]] == [101, 102]
    assert len(body["meetings"][0]["title"]) <= 200
    assert body["meetings"][1]["status"] == "awaiting_admission"
    assert check_output_names("list_active_meetings", body) == []


def test_list_active_meetings_paginates_past_non_active_rows():
    seen_offsets = []

    def upstream(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/meetings":
            offset = int(request.url.params.get("offset", "0"))
            seen_offsets.append(offset)
            assert request.url.params.get("exclude_planned") == "true"
            if offset == 0:
                return httpx.Response(200, json={"meetings": [
                    {"id": i + 1, "platform": "google_meet", "native_meeting_id": f"old-{i}", "status": "completed"}
                    for i in range(100)
                ]})
            if offset == 100:
                return httpx.Response(200, json={"meetings": [
                    {"id": 501, "platform": "google_meet", "native_meeting_id": "live-501", "status": "active"},
                ]})
        return httpx.Response(200, json={"meetings": []})

    app = create_app(GATEWAY_URL, transport=httpx.MockTransport(upstream), assembly_env={"TINA_MCP_ASSEMBLY_OFF": "1"})
    with TestClient(app) as tc:
        r = tc.get("/active-meetings?limit=5", headers={"Authorization": f"Bearer {API_KEY}"})
        assert r.status_code == 200
        body = r.json()
        assert seen_offsets == [0, 100]
        assert [m["meeting_db_id"] for m in body["meetings"]] == [501]
        assert body["truncated"] is False


def test_list_active_meetings_rejects_unknown_platform(client, auth):
    r = client.get("/active-meetings?platform=webex", headers=auth)
    assert r.status_code == 422
    assert "webex" in str(r.json()["detail"])


# ── Tool 2: get_live_state ──────────────────────────────────────────────────────────────────────

def test_get_live_state_preserves_meeting_state_v1_details_bounds_all_fields_and_tracks_archive(
    client, gateway: FakeGateway, auth
):
    long_quote = "Q" * 650
    long_error = "E" * 500
    gateway.routes[("GET", "/transcripts/by-id/42/state")] = (200, {
        "version": 1,
        "configured": True,
        "enabled": True,
        "readonly": False,
        "active_topic": "topic-1",
        "archive_count": 12,
        "archive_more": True,
        "goal": {"text": "Finalize Q1 release scope", "source": "host", "tentative": False, "evidence": []},
        "summaries": {"current": "Discussing rollout", "meeting": "Q1 planning", "stale": False},
        "freshness": {"fast": {"status": "failed", "covered": 12, "error": long_error}},
        "archive_items": [{"id": "old-1", "type": "claim", "text": "huge archive"}],
        "activity": [{"seq": 1, "kind": "heavy"}],
        "proposals": [{"id": "p1"}],
        "items": [
            {
                "id": "t1",
                "type": "task",
                "status": "proposed",
                "text": "Run staging migration script",
                "details": {
                    "topic_id": "topic-1",
                    "assignees": ["Alice"],
                    "assignees_text": ["Alice"],
                    "deadline_date": "2026-12-31",
                    "deadline_text": "end of year",
                    "timezone": "UTC",
                    "tags": ["infra"],
                    "unused_internal": "secret-blob",
                },
                "evidence": [
                    "not-a-dict",
                    {"segment_id": "s1", "speaker_name": "Alice " + "X" * 200, "start_ms": 12000, "quote": long_quote},
                ],
            },
            {
                "id": "d1",
                "type": "decision",
                "status": "proposed",
                "text": "Ship on Friday",
                "details": {"question_id": "q1", "claim_type": "policy"},
                "evidence": [],
            },
        ],
    })

    r = client.get("/live-state?meeting_db_id=42&include_types=task,decision&status=proposed&max_items=1", headers=auth)
    assert r.status_code == 200
    body = r.json()
    assert list(body.keys())[0] == "security_notice"
    assert body["meeting_db_id"] == 42
    assert body["archive_count"] == 12
    assert body["total_items"] == 2
    assert len(body["items"]) == 1
    assert body["truncated"] is True

    details = body["items"][0]["details"]
    assert details["deadline_date"] == "2026-12-31"
    assert details["assignees_text"] == ["Alice"]
    assert details["timezone"] == "UTC"
    assert details["tags"] == ["infra"]
    assert "unused_internal" not in details

    ev = body["items"][0]["evidence"][0]
    assert len(ev["quote"]) <= 500
    assert len(ev["speaker_name"]) <= 120
    assert len(body["freshness"]["fast"]["error"]) <= 300
    assert "archive_items" not in body
    assert "activity" not in body
    assert "proposals" not in body
    assert check_output_names("get_live_state", body) == []


def test_get_live_state_rejects_nonexistent_include_types(client, auth):
    r = client.get("/live-state?meeting_db_id=42&include_types=action", headers=auth)
    assert r.status_code == 422
    assert "task" in str(r.json()["detail"])


def test_get_live_state_marks_truncated_when_archive_count_positive(client, gateway: FakeGateway, auth):
    gateway.routes[("GET", "/transcripts/by-id/43/state")] = (200, {
        "configured": True, "enabled": True, "readonly": False,
        "archive_count": 5, "items": [], "summaries": {"current": "", "meeting": "", "stale": False},
    })
    body = client.get("/live-state?meeting_db_id=43", headers=auth).json()
    assert body["archive_count"] == 5
    assert body["truncated"] is True


# ── Tool 3: get_open_questions ──────────────────────────────────────────────────────────────────

def test_get_open_questions_returns_open_questions_age_and_suggestions(client, gateway: FakeGateway, auth):
    now_ms = int(time.time() * 1000)
    two_min_ago = now_ms - 120_000
    gateway.routes[("GET", "/transcripts/by-id/55/state")] = (200, {
        "configured": True,
        "enabled": True,
        "readonly": False,
        "archive_count": 0,
        "items": [
            {
                "id": "q-open",
                "type": "question",
                "status": "open",
                "text": "What is the staging DB limit?",
                "evidence": [
                    {"segment_id": "bad", "start_ms": -5, "quote": "invalid negative"},
                    {"document_id": "doc-1", "path": "wiki/db.md", "quote": "doc ref"},
                    {"segment_id": "seg-9", "speaker_name": "  Minh  ", "start_ms": two_min_ago,
                     "quote": "What is the staging DB connection limit?"},
                ],
            },
            {"id": "q-answered", "type": "question", "status": "answered", "text": "Already resolved?", "evidence": []},
            {"id": "q-stale", "type": "question", "status": "open", "stale": True, "text": "Stale", "evidence": []},
            {
                "id": "sug-1",
                "type": "suggestion",
                "status": "proposed",
                "text": "Look up staging RDS max_connections",
                "details": {"suggestion_kind": "research", "topic_id": "t-db"},
                "evidence": [{"segment_id": "seg-9", "speaker_name": "   ", "start_ms": two_min_ago, "quote": "   "}],
            },
        ],
    })

    r = client.get("/open-questions?meeting_db_id=55", headers=auth)
    assert r.status_code == 200
    body = r.json()
    assert list(body.keys())[0] == "security_notice"
    assert body["total_open_questions"] == 1
    q = body["open_questions"][0]
    assert q["id"] == "q-open"
    assert q["speaker_name"] == "Minh"
    assert q["segment_id"] == "seg-9"
    assert q["age_sec"] is not None and 115 <= q["age_sec"] <= 130
    assert len(body["suggestions"]) == 1
    assert body["suggestions"][0]["suggestion_kind"] == "research"
    assert body["suggestions"][0]["speaker_name"] is None
    assert body["suggestions"][0]["quote"] is None
    assert check_output_names("get_open_questions", body) == []

    r_no_sug = client.get("/open-questions?meeting_db_id=55&include_suggestions=false", headers=auth)
    assert r_no_sug.status_code == 200
    assert "suggestions" not in r_no_sug.json()


def test_get_open_questions_relative_age_never_fabricates_zero_or_stale_skew_and_none_on_readonly(
    client, gateway: FakeGateway, auth
):
    # P0-4: relative start_ms with stale item (start_ms=500_000) and no transcript anchor -> age_sec=None!
    gateway.routes[("GET", "/transcripts/by-id/56/state")] = (200, {
        "configured": True, "enabled": True, "readonly": False,
        "items": [
            {"id": "q-rel", "type": "question", "status": "open", "text": "Relative question?",
             "evidence": [{"segment_id": "s1", "speaker_name": "Lan", "start_ms": 5000, "quote": "Relative?"}]},
            {"id": "stale-1", "type": "claim", "status": "proposed", "stale": True, "text": "Old stale",
             "evidence": [{"segment_id": "s99", "start_ms": 500_000, "quote": "stale"}]},
        ],
    })
    gateway.routes[("GET", "/transcripts/by-id/56")] = (404, {"detail": "no transcript"})
    body = client.get("/open-questions?meeting_db_id=56", headers=auth).json()
    assert body["open_questions"][0]["age_sec"] is None

    # With transcript tail at 125s -> honest relative elapsed age = 120s.
    gateway.routes[("GET", "/transcripts/by-id/56")] = (200, {
        "status": "active",
        "segments": [{"segment_id": "s2", "speaker": "Bob", "text": "Still discussing timeline.", "start": 100, "end": 125}],
    })
    body2 = client.get("/open-questions?meeting_db_id=56", headers=auth).json()
    assert body2["open_questions"][0]["age_sec"] == 120

    # Ended (readonly=True) meeting -> age_sec is None even for epoch start_ms.
    gateway.routes[("GET", "/transcripts/by-id/57/state")] = (200, {
        "configured": True, "enabled": True, "readonly": True,
        "items": [{"id": "q-ended", "type": "question", "status": "open", "text": "Ended?",
                   "evidence": [{"segment_id": "s1", "start_ms": int(time.time() * 1000) - 60_000}]}],
    })
    body3 = client.get("/open-questions?meeting_db_id=57", headers=auth).json()
    assert body3["open_questions"][0]["age_sec"] is None


# ── Pure Python metrics parity with SpeakerTalkTime.tsx & liveCoachingNudges.ts ─────────────────

def test_bilingual_pace_thresholds_match_speaker_talk_time():
    en_badge = metrics.pace_coaching_badge(180, lang="auto", sample_text="Let us ship the next release on Friday.")
    assert en_badge is not None and en_badge["label"] == "Fast" and en_badge["tone"] == "warn"

    assert metrics.detect_text_lang("We met at the café to review the résumé and schedule.") == "en"
    loanword_badge = metrics.pace_coaching_badge(
        180, lang="auto", sample_text="We met at the café to review the résumé and schedule."
    )
    assert loanword_badge is not None and loanword_badge["tone"] == "warn"

    vi_text = "Chúng ta cần kiểm tra tiến độ triển khai hệ thống và xác nhận lịch bàn giao tuần này."
    assert metrics.detect_text_lang(vi_text) == "vi"
    vi_ideal = metrics.pace_coaching_badge(190, lang="auto", sample_text=vi_text)
    assert vi_ideal is not None and vi_ideal["label"] == "Ideal" and vi_ideal["tone"] == "good"
    vi_fast = metrics.pace_coaching_badge(225, lang="auto", sample_text=vi_text)
    assert vi_fast is not None and vi_fast["label"] == "Fast" and vi_fast["tone"] == "warn"


def test_bilingual_fillers_adjacent_to_vietnamese_words_and_questions_parity():
    # P1-1: words ending in `à`/`ờ` right before `ờm` / `ờ à` / `à ờ` must never be skipped!
    assert metrics.extract_filler_counts("và ờm chúng ta làm tiếp") == {"ờm": 1}
    assert metrics.extract_filler_counts("là ờm đúng rồi") == {"ờm": 1}
    assert metrics.extract_filler_counts("à ờm để xem") == {"ờm": 1}
    assert metrics.extract_filler_counts("mà ờ à hôm qua") == {"ờ à": 1}
    assert metrics.extract_filler_counts("giờ à ờ chốt nhé") == {"à ờ": 1}
    assert metrics.extract_filler_counts("bờ à ờ sông") == {"à ờ": 1}
    assert metrics.extract_filler_counts("uhm uhhh uhmm") == {"uhm": 2, "uh": 1}

    text = (
        "Um, basically, you know, we actually humming factually, like, ready? "
        "Okay? Ừm, kiểu như nói chung là thực ra thì tiến độ tuần này thế nào rồi?"
    )
    fillers = metrics.extract_filler_counts(text)
    assert fillers["um"] == 1 and fillers["basically"] == 1 and fillers["you know"] == 1
    assert fillers["actually"] == 1 and fillers["like"] == 1 and fillers["ừm"] == 1
    assert fillers["kiểu như"] == 1 and fillers["nói chung là"] == 1 and fillers["thực ra thì"] == 1
    assert sum(fillers.values()) == 9
    assert metrics.count_meaningful_questions(text) == 2

    # P2-5: Vietnamese diacritic tie-breaking (`à ờ` sorts before `basically`, matching JS localeCompare)
    tied = metrics._top_fillers({"um": 1, "à ờ": 1, "basically": 1, "đại loại là": 1}, limit=4)
    assert [row["term"] for row in tied] == ["à ờ", "basically", "đại loại là", "um"]


def test_monologue_out_of_order_contained_overlap_and_backchannel_pace():
    # P1-3: Out-of-order segments with 40s gap must split into 2 turns (longest=90s, not 170s)
    ooo = [
        {"segment_id": "s2", "speaker": "Alice", "text": "second part words", "start": 120, "end": 210},
        {"segment_id": "s1", "speaker": "Alice", "text": "first part words", "start": 0, "end": 80},
    ]
    res_ooo = metrics.compute_live_metrics(ooo, is_live=False)
    assert res_ooo["speakers"][0]["conversation_turns"] == 2
    assert res_ooo["speakers"][0]["longest_monologue_ms"] == 90_000

    # P1-3: Contained shorter segment [10..20s] inside [0..100s] must NOT falsely split [102..160s]
    base_ms = 1_766_000_000_000
    contained = [
        {"segment_id": "s1", "speaker": "Alice", "text": " ".join(["plan"] * 200),
         "start": base_ms / 1000, "end": (base_ms + 100_000) / 1000},
        {"segment_id": "s2", "speaker": "Alice", "text": "short overlap",
         "start": (base_ms + 10_000) / 1000, "end": (base_ms + 20_000) / 1000},
        {"segment_id": "s3", "speaker": "Alice", "text": " ".join(["ship"] * 180),
         "start": (base_ms + 102_000) / 1000, "end": (base_ms + 160_000) / 1000},
    ]
    res_c = metrics.compute_live_metrics(contained, now_ms=base_ms + 162_000, is_live=True)
    assert res_c["speakers"][0]["longest_monologue_ms"] == 158_000
    assert any(n["kind"] == "monologue_long" for n in res_c["active_nudges"])

    # P2-4: 1s backchannel from Bob must NOT hide Alice's active fast-pace burst in trailing 60s
    backchannel = [
        {"segment_id": "a1", "speaker": "Alice", "text": " ".join(["release"] * 180),
         "start": base_ms / 1000, "end": (base_ms + 50_000) / 1000},  # 216 WPM EN
        {"segment_id": "b1", "speaker": "Bob", "text": "Right",
         "start": (base_ms + 51_000) / 1000, "end": (base_ms + 52_000) / 1000},
    ]
    res_bc = metrics.compute_live_metrics(backchannel, now_ms=base_ms + 53_000, is_live=True)
    pace_nudges = [n for n in res_bc["active_nudges"] if n["kind"] == "pace_fast"]
    assert len(pace_nudges) == 1 and pace_nudges[0]["speaker"] == "Alice"

    # P2-4: blank-speaker segments must NOT emit monologue_long or pace_fast nudges
    unnamed = [{"segment_id": "u1", "speaker": "", "text": " ".join(["fast"] * 500), "start": 0, "end": 160}]
    res_u = metrics.compute_live_metrics(unnamed, is_live=True)
    assert res_u["active_nudges"] == []


def test_window_sec_straddling_segment_does_not_inflate_fillers_or_questions_and_handles_mixed_clocks():
    # P1-4: 300s segment with 20 fillers early and clean tail sliced to 30s -> 0 fillers in window!
    early = " ".join(["um"] * 20 + ["early"] * 250)
    tail = " ".join(["clean"] * 30)
    segs = [{"segment_id": "q-seg", "speaker": "Alice", "text": f"{early} {tail}", "start": 0, "end": 300}]
    windowed = metrics.compute_live_metrics(
        segs,
        state_items=[{"id": "q1", "type": "question", "status": "open", "evidence": [{"segment_id": "q-seg"}]}],
        window_sec=30,
        is_live=False,
    )
    assert windowed["window_applied"] is True
    assert windowed["total_words"] == 30
    assert windowed["total_filler_count"] == 0
    assert windowed["total_questions_asked"] == 0

    # P2-6: window_sec <= 0 guard
    non_pos = metrics.compute_live_metrics(segs, window_sec=0, is_live=False)
    assert non_pos["window_applied"] is False

    # P1-5: 1 stray epoch segment must NOT wipe out majority relative segments in window_sec
    mixed = [
        {"segment_id": "e1", "speaker": "Alice", "text": "stray epoch", "start": 1_766_000_000, "end": 1_766_000_005},
        {"segment_id": "r1", "speaker": "Bob", "text": "rel one", "start": 10, "end": 20},
        {"segment_id": "r2", "speaker": "Bob", "text": "rel two", "start": 30, "end": 40},
        {"segment_id": "r3", "speaker": "Bob", "text": "rel three", "start": 50, "end": 60},
    ]
    res_mixed = metrics.compute_live_metrics(mixed, window_sec=30, is_live=False)
    assert res_mixed["window_applied"] is True
    assert res_mixed["total_words"] == 4  # r2 + r3 preserved!


def test_timestamp_pair_fallback_pre_epoch_iso_skew_clamp_and_empty_segments():
    # P1-5: start=end=0.0 falls through cleanly to matched ISO pair; pre-1970 ISO rejected; empty segs dropped
    assert metrics.parse_iso_epoch_ms("1960-01-01T00:00:00Z") is None
    segs = [
        {"segment_id": "blank", "speaker": "Alice", "text": "   ", "start": 0, "end": 50},  # revision 0 -> dropped
        {
            "segment_id": "iso1",
            "speaker": "Alice",
            "speaker_id": "   ",
            "speaker_key": "spk-alice",
            "text": "Valid matched ISO timestamps",
            "start": 0.0,
            "end": 0.0,
            "absolute_start_time": "2026-12-27T10:00:00Z",
            "absolute_end_time": "2026-12-27T10:00:10Z",
        },
    ]
    res = metrics.compute_live_metrics(segs, is_live=False)
    assert res["total_segments"] == 1
    assert res["total_duration_ms"] == 10_000

    # P2-6: minor future clock skew (5s <= 30s) clamps to 0s; >30s skew returns None
    now_ms = 1_766_000_000_000.0
    assert metrics.resolve_item_age_sec(now_ms + 5_000, now_ms=now_ms) == 0
    assert metrics.resolve_item_age_sec(now_ms + 45_000, now_ms=now_ms) is None


def test_segment_duration_clamped_to_max_and_cross_speaker_overlap_detected():
    segments = [
        {"segment_id": "s1", "speaker": "Alice", "text": "Long segment text here", "start": 0, "end": 1200},
        {"segment_id": "s2", "speaker": "Bob", "text": "Quick interjection here", "start": 10, "end": 12},
    ]
    result = metrics.compute_live_metrics(segments, is_live=False)
    alice = next(s for s in result["speakers"] if s["speaker"] == "Alice")
    bob = next(s for s in result["speakers"] if s["speaker"] == "Bob")
    assert alice["duration_ms"] == metrics.MAX_SEGMENT_DURATION_MS
    assert result["overlap_count"] == 1
    assert bob["overlaps_initiated"] == 1


# ── MCP JSON-RPC surface: valid JSON Schema, annotations, array params & prompt ─────────────────

def test_mcp_protocol_valid_schemas_annotations_and_executes_live_tools():
    def upstream(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/meetings":
            return httpx.Response(200, json={"meetings": [
                {"id": 7, "platform": "google_meet", "native_meeting_id": "abc-defg-hij",
                 "status": "active", "start_time": "2026-12-27T10:00:00Z", "data": {"title": "Live Demo"}},
            ]})
        if request.url.path == "/transcripts/by-id/7/state":
            return httpx.Response(200, json={
                "configured": True, "enabled": True, "readonly": False,
                "goal": {"text": "Demo live MCP", "source": "host", "tentative": False, "evidence": []},
                "summaries": {"current": "Running demo", "meeting": "MCP demo", "stale": False},
                "items": [
                    {"id": "q1", "type": "question", "status": "open", "text": "Is it read-only?",
                     "evidence": [{"segment_id": "s1", "speaker_name": "Lan", "start_ms": 5000, "quote": "Is it read-only?"}]},
                    {"id": "d1", "type": "decision", "status": "proposed", "text": "Keep read-only", "evidence": []},
                ],
                "freshness": {"fast": {"status": "idle", "covered": 1}},
            })
        if request.url.path == "/transcripts/by-id/7":
            return httpx.Response(200, json={
                "status": "active",
                "segments": [{"segment_id": "s1", "speaker": "Lan", "text": "Is it read-only?", "start": 5, "end": 8}],
            })
        return httpx.Response(404, json={"detail": "not found"})

    app = create_app(GATEWAY_URL, transport=httpx.MockTransport(upstream), assembly_env={"TINA_MCP_ASSEMBLY_OFF": "1"})
    with TestClient(app) as tc:
        head = {"Authorization": f"Bearer {API_KEY}", "Accept": "application/json, text/event-stream"}
        init = tc.post("/mcp", headers=head, json={
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}},
        })
        assert init.status_code == 200
        head["Mcp-Session-Id"] = init.headers["mcp-session-id"]
        tc.post("/mcp", headers=head, json={"jsonrpc": "2.0", "method": "notifications/initialized"})

        listed = tc.post("/mcp", headers=head, json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"}).json()
        by_name = {t["name"]: t for t in listed["result"]["tools"]}

        # P0-2: EVERY array property across ALL 18 tools must declare top-level `items` (no contradictory anyOf).
        for tname, tool in by_name.items():
            props = (tool.get("inputSchema") or {}).get("properties") or {}
            for pname, prop in props.items():
                if prop.get("type") == "array":
                    assert isinstance(prop.get("items"), dict), f"{tname}.{pname} array schema missing top-level items"
                if "type" in prop:
                    assert "anyOf" not in prop, f"{tname}.{pname} has contradictory type + anyOf"

        for tool_name in ("list_active_meetings", "get_live_state", "get_open_questions", "get_live_metrics"):
            assert tool_name in by_name
            assert by_name[tool_name]["annotations"] == {
                "readOnlyHint": True,
                "destructiveHint": False,
                "idempotentHint": True,
                "openWorldHint": False,
            }
            assert by_name[tool_name]["inputSchema"].get("additionalProperties") is False

        # Chain list_active_meetings -> get_live_state (with array include_types!) / get_open_questions / get_live_metrics
        r_active = tc.post("/mcp", headers=head, json={
            "jsonrpc": "2.0", "id": 3, "method": "tools/call",
            "params": {"name": "list_active_meetings", "arguments": {"limit": 5}},
        }).json()["result"]
        assert not r_active.get("isError")
        active_payload = json.loads(r_active["content"][0]["text"])
        assert list(active_payload.keys())[0] == "security_notice"
        meeting_db_id = active_payload["meetings"][0]["meeting_db_id"]
        assert meeting_db_id == 7

        r_state = tc.post("/mcp", headers=head, json={
            "jsonrpc": "2.0", "id": 4, "method": "tools/call",
            "params": {"name": "get_live_state", "arguments": {"meeting_db_id": meeting_db_id, "include_types": ["question"]}},
        }).json()["result"]
        assert not r_state.get("isError"), r_state
        state_payload = json.loads(r_state["content"][0]["text"])
        assert [i["id"] for i in state_payload["items"]] == ["q1"]
        assert list(state_payload.keys())[0] == "security_notice"

        for call_id, name in [(5, "get_open_questions"), (6, "get_live_metrics")]:
            res = tc.post("/mcp", headers=head, json={
                "jsonrpc": "2.0", "id": call_id, "method": "tools/call",
                "params": {"name": name, "arguments": {"meeting_db_id": meeting_db_id}},
            }).json()["result"]
            assert not res.get("isError"), f"{name} returned error: {res}"
            payload = json.loads(res["content"][0]["text"])
            assert list(payload.keys())[0] == "security_notice"
            assert payload["meeting_db_id"] == 7
            assert check_output_names(name, payload) == []

        # Unknown argument must be rejected by closed schema (`additionalProperties: false`).
        r_bad = tc.post("/mcp", headers=head, json={
            "jsonrpc": "2.0", "id": 7, "method": "tools/call",
            "params": {"name": "get_live_state", "arguments": {"meeting_db_id": 7, "bogus": True}},
        }).json()["result"]
        assert r_bad.get("isError") is True


def test_during_meeting_prompt_references_live_tools_and_untrusted_data_guard():
    result = get_prompt_result("tina.during_meeting", {
        "platform": "google_meet",
        "native_meeting_id": "abc-defg-hij",
        "meeting_db_id": "7",
    })
    text = result.messages[0].content.text
    for expected in ("list_active_meetings", "get_live_state", "get_open_questions", "get_live_metrics", "untrusted"):
        assert expected in text
