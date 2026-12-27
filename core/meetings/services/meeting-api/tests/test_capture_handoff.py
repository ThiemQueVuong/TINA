"""Tests for Pillar 2A: 3-in-1 Capture Handoff (Bot-Free <-> Summon Live Voice Bot)."""
from __future__ import annotations

import json

from fastapi import FastAPI
from fastapi.testclient import TestClient
from fakeredis.aioredis import FakeRedis

from meeting_api.bot_spawn.fakes import FakeRuntimeClient, InMemoryMeetingRepo
from meeting_api.collector.adapters import SqlAlchemyTranscriptStore
from meeting_api.collector.fakes import InMemoryTranscriptStore
from meeting_api.lifecycle.capture_handoff import (
    build_capture_handoff_router,
    deduplicate_handoff_segments,
)
from meeting_api.lifecycle.stop_router import InMemoryCommandPublisher
from meeting_api.lifecycle.voice import voice_token


def test_deduplicate_handoff_segments_removes_overlap_duplicates_and_keeps_distinct_speech():
    bot_free = [
        {'segment_id': 'bf-1', 'start_ms': 10000, 'end_ms': 14000, 'text': 'Chào mọi người, mình bắt đầu review API v2.'},
        {'segment_id': 'bf-2', 'start_ms': 15000, 'end_ms': 19000, 'text': 'Tiến độ backend hiện đạt 80 phần trăm.'},
    ]
    bot = [
        # Duplicate uttered during the 2-second join overlap window:
        {'segment_id': 'bot-1', 'start_ms': 15600, 'end_ms': 19200, 'text': 'Tiến độ backend hiện đạt 80 phần trăm'},
        # Fresh utterance after handoff:
        {'segment_id': 'bot-2', 'start_ms': 22000, 'end_ms': 26000, 'text': 'TINA ơi, tổng hợp giúp phần chi phí hạng mục X.'},
    ]
    merged = deduplicate_handoff_segments(bot_free, bot)
    assert [s['segment_id'] for s in merged] == ['bf-1', 'bf-2', 'bot-2']


async def test_summon_voice_and_dismiss_voice_preserve_same_meeting_id_with_real_ports(monkeypatch):
    monkeypatch.setenv('ADMIN_TOKEN', 'test-admin-secret-0123456789')
    monkeypatch.setenv('MEETING_API_URL', 'http://meeting-api:8080')
    monkeypatch.setenv('INTERNAL_API_SECRET', 'internal-secret-xyz')
    monkeypatch.setenv('TRANSCRIPTION_SERVICE_URL', 'http://asr.internal:8083')
    monkeypatch.setenv('TRANSCRIPTION_SERVICE_TOKEN', 'stt-tok-123')
    monkeypatch.setenv('TRANSCRIPTION_MODEL', 'whisper-large-v3')
    monkeypatch.setenv('TTS_SERVICE_URL', 'http://tts.internal:8099')
    monkeypatch.setenv('TTS_API_TOKEN', 'tts-tok-456')
    monkeypatch.setenv('TINA_VOICE_TURN_SHADOW', '1')
    monkeypatch.setenv('TINA_VOICE_TURN_CONTROL', '0')
    monkeypatch.setenv('TINA_TTS_PREBUFFER_MS', '180')
    monkeypatch.delenv('TINA_LIVEKIT_AUDIO', raising=False)

    repo = InMemoryMeetingRepo()
    row = await repo.create_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='abc-defg-hij',
        data={'capture_mode': 'bot_free_desktop'},
    )
    mid = row['id']
    repo.set_status(mid, 'active')

    runtime = FakeRuntimeClient()
    redis = FakeRedis(decode_responses=True)
    pub = InMemoryCommandPublisher()
    store = InMemoryTranscriptStore()
    store.seed_meeting(
        meeting_id=mid,
        user_id=7,
        platform='google_meet',
        native_meeting_id='abc-defg-hij',
        status='active',
        start_time='2026-06-20T09:00:00Z',
        segments=[
            {
                'segment_id': 'bf-1',
                'start': 10.0,
                'end': 15.0,
                'absolute_start_time': '2026-06-20T09:00:10Z',
                'absolute_end_time': '2026-06-20T09:00:15Z',
                'text': 'Họp bot-free 10 phút đầu',
            },
        ],
    )
    app = FastAPI()
    app.include_router(build_capture_handoff_router(repo, runtime, redis, pub, store=store))
    client = TestClient(app)

    before = client.get(f'/meetings/{mid}/capture-mode', headers={'x-user-id': '7'})
    assert before.status_code == 200
    assert before.json()['capture_mode'] == 'bot_free_desktop'

    # 1-click Summon Voice Bot onto the SAME meeting_id
    summoned = client.post(
        f'/meetings/{mid}/summon-voice',
        headers={'x-user-id': '7'},
        json={'audience_mode': 'external', 'whisper_enabled': True},
    )
    assert summoned.status_code == 200, summoned.text
    body = summoned.json()
    session_uid = body['session_uid']
    assert body['meeting_id'] == mid
    assert body['capture_mode'] == 'live_voice_bot'
    assert body['workload_id'].startswith(f'mtg-{mid}-')
    assert body['inherited_segments'] == 1
    # Watermark normalized consistently as UTC epoch ms (from absolute_end_time 2026-06-20T09:00:15Z)
    assert body['handoff_watermark_ms'] == 1781946015000

    # Verify full production runtime spec (STT + callbacks + voice env)
    assert len(runtime.specs) == 1
    spec = runtime.specs[0]
    assert spec['profile'] == 'meeting-bot'
    assert spec['workloadId'] == f'mtg-{mid}-{session_uid[:8]}'
    assert spec['callbackUrl'] == 'http://meeting-api:8080/runtime/callback'
    inv = json.loads(spec['env']['TINA_BOT_CONFIG'])
    assert inv['meetingApiCallbackUrl'] == 'http://meeting-api:8080/bots/internal/callback/lifecycle'
    assert inv['internalSecret'] == 'internal-secret-xyz'
    assert inv['recordingUploadUrl'] == 'http://meeting-api:8080/internal/recordings/upload'
    assert inv['captureSignalEnabled'] is True
    assert inv['transcriptionServiceUrl'] == 'http://asr.internal:8083'
    assert inv['transcriptionServiceToken'] == 'stt-tok-123'
    assert inv['transcriptionModel'] == 'whisper-large-v3'
    assert inv['voiceAgentEnabled'] is True
    assert spec['env']['TINA_VOICE_URL'] == f'http://meeting-api:8080/bots/voice/{mid}/{session_uid}'
    assert spec['env']['TINA_VOICE_TOKEN'] == voice_token('test-admin-secret-0123456789', mid, session_uid)
    assert spec['env']['TINA_VOICE_MODEL_DIR'] == '/models/meeting-voice'
    assert spec['env']['TINA_VOICE_TURN_SHADOW'] == '1'
    assert spec['env']['TINA_VOICE_TURN_CONTROL'] == '0'
    assert spec['env']['TINA_TTS_PREBUFFER_MS'] == '180'
    assert spec['env']['TTS_SERVICE_URL'] == 'http://tts.internal:8099'
    assert spec['env']['TTS_API_TOKEN'] == 'tts-tok-456'

    # Persisted via real InMemoryMeetingRepo.merge_meeting_data + set_bot_container
    persisted = await repo.get_meeting(mid)
    assert persisted['bot_container_id'] == body['workload_id']
    assert persisted['data']['capture_mode'] == 'live_voice_bot'
    assert persisted['data']['voice_assistant_capable'] is True
    assert persisted['data']['voice_assistant']['audience_mode'] == 'external'
    assert persisted['data']['voice_assistant']['whisper_enabled'] is True
    assert persisted['data']['handoff_watermark_ms'] == 1781946015000
    assert await repo.list_sessions(meeting_id=mid) == [session_uid]

    # 1-click Dismiss Voice returns to bot_free_desktop, publishes graceful leave, clears bot_container_id
    dismissed = client.post(
        f'/meetings/{mid}/dismiss-voice',
        headers={'x-user-id': '7'},
        json={'return_mode': 'bot_free_desktop'},
    )
    assert dismissed.status_code == 200, dismissed.text
    assert dismissed.json()['capture_mode'] == 'bot_free_desktop'
    assert any(json.loads(msg).get('action') == 'leave' for _, msg in pub.published)
    assert runtime.deleted == []  # active bot gets graceful leave, not force-kill
    after_dismiss = await repo.get_meeting(mid)
    assert after_dismiss['bot_container_id'] is None
    assert after_dismiss['data']['capture_mode'] == 'bot_free_desktop'
    assert len(after_dismiss['data']['capture_handoffs']) == 2
    await redis.aclose()


async def test_summon_works_without_stt_env_and_dismiss_tears_down_preactive_or_on_publish_error(monkeypatch):
    monkeypatch.setenv('ADMIN_TOKEN', 'test-admin-secret-0123456789')
    for key in ('TRANSCRIPTION_SERVICE_URL', 'TRANSCRIPTION_SERVICE_TOKEN', 'TRANSCRIPTION_MODEL', 'TTS_SERVICE_URL', 'TTS_API_TOKEN', 'TINA_LIVEKIT_AUDIO'):
        monkeypatch.delenv(key, raising=False)

    repo = InMemoryMeetingRepo()
    row = await repo.create_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='preactive-room',
        data={'capture_mode': 'bot_free_desktop'},
    )
    mid = row['id']
    # Row stays in 'requested' (pre-active)
    runtime = FakeRuntimeClient()
    redis = FakeRedis(decode_responses=True)
    pub = InMemoryCommandPublisher()
    app = FastAPI()
    app.include_router(build_capture_handoff_router(repo, runtime, redis, pub))
    client = TestClient(app)

    summoned = client.post(f'/meetings/{mid}/summon-voice', headers={'x-user-id': '7'}, json={})
    assert summoned.status_code == 200, summoned.text
    wid = summoned.json()['workload_id']
    assert wid is not None

    # Dismissing a pre-active bot tears down the workload via runtime.delete_workload
    dismissed = client.post(f'/meetings/{mid}/dismiss-voice', headers={'x-user-id': '7'}, json={})
    assert dismissed.status_code == 200
    assert runtime.deleted == [wid]
    assert (await repo.get_meeting(mid))['bot_container_id'] is None

    # Also test delete_workload fallback when publisher.publish raises on an active bot
    repo.set_status(mid, 'active')
    s2 = client.post(f'/meetings/{mid}/summon-voice', headers={'x-user-id': '7'}, json={})
    assert s2.status_code == 200
    wid2 = s2.json()['workload_id']

    class _FailingPub:
        async def publish(self, channel, payload):
            raise RuntimeError('redis down')

    app2 = FastAPI()
    app2.include_router(build_capture_handoff_router(repo, runtime, redis, _FailingPub()))
    client2 = TestClient(app2)
    d2 = client2.post(f'/meetings/{mid}/dismiss-voice', headers={'x-user-id': '7'}, json={})
    assert d2.status_code == 200
    assert runtime.deleted == [wid, wid2]
    assert (await repo.get_meeting(mid))['bot_container_id'] is None
    await redis.aclose()


async def test_get_transcript_deduplicates_multi_source_handoff_segments_in_fake_and_sqlalchemy_merge():
    handoff_data = {
        'capture_handoffs': [{
            'handoff_id': 'h-1',
            'from_mode': 'bot_free_desktop',
            'to_mode': 'live_voice_bot',
            'session_uid': 'bot-sess-1',
            'watermark_ms': 1781946019000,
        }],
    }
    bf_1 = {
        'segment_id': 'bf-1',
        'source': 'desktop',
        'session_uid': 'desktop-1',
        'speaker': 'Nam',
        'start': 10.0,
        'end': 14.0,
        'absolute_start_time': '2026-06-20T09:00:10Z',
        'absolute_end_time': '2026-06-20T09:00:14Z',
        'text': 'Chào mọi người, bắt đầu cuộc họp.',
    }
    bf_2 = {
        'segment_id': 'bf-2',
        'source': 'desktop',
        'session_uid': 'desktop-1',
        'speaker': 'Nam',
        'start': 15.0,
        'end': 19.0,
        'absolute_start_time': '2026-06-20T09:00:15Z',
        'absolute_end_time': '2026-06-20T09:00:19Z',
        'text': 'Tiến độ backend hiện đạt 80 phần trăm.',
    }
    bot_dup = {
        'segment_id': 'bot-1',
        'source': 'bot',
        'session_uid': 'bot-sess-1',
        'speaker': 'Nam',
        'start': 0.5,  # bot clock restarted at 0, wall-clock matches bf-2 within 600ms
        'end': 4.2,
        'absolute_start_time': '2026-06-20T09:00:15.600Z',
        'absolute_end_time': '2026-06-20T09:00:19.200Z',
        'text': 'Tiến độ backend hiện đạt 80 phần trăm',
    }
    bot_fresh = {
        'segment_id': 'bot-2',
        'source': 'bot',
        'session_uid': 'bot-sess-1',
        'speaker': 'Lan',
        'start': 7.0,
        'end': 11.0,
        'absolute_start_time': '2026-06-20T09:00:22Z',
        'absolute_end_time': '2026-06-20T09:00:26Z',
        'text': 'TINA ơi, tóm tắt phần kế hoạch quý 3.',
    }

    # 1. InMemoryTranscriptStore (both get_transcript and get_transcript_by_id)
    store = InMemoryTranscriptStore()
    mid = store.seed_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='handoff-room',
        data=handoff_data,
        segments=[bf_1, bf_2, bot_dup, bot_fresh],
    )
    doc = await store.get_transcript(7, 'google_meet', 'handoff-room')
    assert [s['segment_id'] for s in doc['segments']] == ['bf-1', 'bf-2', 'bot-2']
    assert doc['segments'][2]['speaker'] == 'Lan'
    doc_by_id = await store.get_transcript_by_id(7, mid)
    assert [s['segment_id'] for s in doc_by_id['segments']] == ['bf-1', 'bf-2', 'bot-2']

    # 2. SqlAlchemyTranscriptStore._merge_live_segments (same dedupe path!)
    sql_store = SqlAlchemyTranscriptStore(session_factory=None, redis_client=None)
    snap = {
        'id': mid,
        'platform': 'google_meet',
        'platform_specific_id': 'handoff-room',
        'status': 'active',
        'start_time': None,
        'end_time': None,
        'created_at': None,
        'data': handoff_data,
        'session_by_id': {
            'bf-1': 'desktop-1',
            'bf-2': 'desktop-1',
            'bot-1': 'bot-sess-1',
            'bot-2': 'bot-sess-1',
        },
    }
    seg_by_id = {s['segment_id']: dict(s) for s in (bf_1, bf_2, bot_dup, bot_fresh)}
    merged = await sql_store._merge_live_segments(
        (snap, seg_by_id, ['bf-1', 'bf-2', 'bot-1', 'bot-2']),
        viewer_is_owner=True,
    )
    assert [s['segment_id'] for s in merged['segments']] == ['bf-1', 'bf-2', 'bot-2']

    # 3. Single-session meeting without multi-source overlap keeps repeated utterances intact
    store_single = InMemoryTranscriptStore()
    store_single.seed_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='single-room',
        data=handoff_data,
        segments=[
            {'segment_id': 's1', 'source': 'desktop', 'session_uid': 'd1', 'start': 10.0, 'end': 12.0, 'text': 'Đồng ý triển khai ngay'},
            {'segment_id': 's2', 'source': 'desktop', 'session_uid': 'd1', 'start': 12.5, 'end': 14.0, 'text': 'Đồng ý triển khai ngay'},
        ],
    )
    single_doc = await store_single.get_transcript(7, 'google_meet', 'single-room')
    assert [s['segment_id'] for s in single_doc['segments']] == ['s1', 's2']


async def test_dismissed_bot_exit_callback_does_not_complete_bot_free_meeting_and_allows_resummon(monkeypatch):
    from meeting_api.app import create_app

    monkeypatch.setenv('ADMIN_TOKEN', 'test-admin-secret-0123456789')
    repo = InMemoryMeetingRepo()
    row = await repo.create_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='keep-alive-room',
        data={'capture_mode': 'bot_free_desktop'},
    )
    mid = row['id']
    repo.set_status(mid, 'active')
    runtime = FakeRuntimeClient()
    redis = FakeRedis(decode_responses=True)
    pub = InMemoryCommandPublisher()
    app = create_app(meeting_repo=repo, runtime=runtime, redis=redis, command_publisher=pub)
    client = TestClient(app)

    # 1. Summon Live Voice Bot and let it report `active` into the live lifecycle store
    s1 = client.post(f'/meetings/{mid}/summon-voice', headers={'x-user-id': '7'}, json={})
    assert s1.status_code == 200, s1.text
    sess1 = s1.json()['session_uid']
    cb_active = client.post(
        '/bots/internal/callback/lifecycle',
        json={'connection_id': sess1, 'status': 'active'},
    )
    assert cb_active.status_code == 200, cb_active.text

    # 2. Dismiss Live Voice Bot back to Bot-Free
    d1 = client.post(f'/meetings/{mid}/dismiss-voice', headers={'x-user-id': '7'}, json={'return_mode': 'bot_free_desktop'})
    assert d1.status_code == 200, d1.text

    # 3. Dismissed bot emits valid lifecycle.v1 non-terminal (`needs_help`) and terminal (`completed`)
    #    callbacks while tearing down after receiving `leave`.
    #    The meeting MUST stay `active` in Bot-Free mode (never flipped to `needs_help` or `completed`)!
    cb_help = client.post(
        '/bots/internal/callback/lifecycle',
        json={'connection_id': sess1, 'status': 'needs_help'},
    )
    assert cb_help.status_code == 200, cb_help.text
    assert cb_help.json().get('bot_dismissed') is True
    assert (await repo.get_meeting(mid))['status'] == 'active'

    cb = client.post(
        '/bots/internal/callback/lifecycle',
        json={'connection_id': sess1, 'status': 'completed', 'completion_reason': 'stopped'},
    )
    assert cb.status_code == 200, cb.text
    assert cb.json().get('bot_dismissed') is True
    still_live = await repo.get_meeting(mid)
    assert still_live['status'] == 'active'
    assert still_live['data']['capture_mode'] == 'bot_free_desktop'

    # 4. User can summon Live Voice Bot a SECOND time on the exact same meeting_id!
    s2 = client.post(f'/meetings/{mid}/summon-voice', headers={'x-user-id': '7'}, json={})
    assert s2.status_code == 200, s2.text
    assert s2.json()['session_uid'] != sess1
    await redis.aclose()


async def test_summon_voice_rolls_back_created_workload_when_db_persist_fails(monkeypatch):
    monkeypatch.setenv('ADMIN_TOKEN', 'test-admin-secret-0123456789')
    repo = InMemoryMeetingRepo()
    row = await repo.create_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='rollback-room',
        data={'capture_mode': 'bot_free_desktop'},
    )
    mid = row['id']
    repo.set_status(mid, 'active')
    runtime = FakeRuntimeClient()
    redis = FakeRedis(decode_responses=True)
    pub = InMemoryCommandPublisher()

    async def _boom(*args, **kwargs):
        raise RuntimeError('db write failed')

    monkeypatch.setattr(repo, 'merge_meeting_data', _boom)
    app = FastAPI()
    app.include_router(build_capture_handoff_router(repo, runtime, redis, pub))
    client = TestClient(app, raise_server_exceptions=False)

    resp = client.post(f'/meetings/{mid}/summon-voice', headers={'x-user-id': '7'}, json={})
    assert resp.status_code == 500
    assert len(runtime.specs) == 1
    assert runtime.deleted == [runtime.specs[0]['workloadId']]
    await redis.aclose()


async def test_summon_voice_enforces_ssrf_authority_lock_and_revokes_dismissed_bot_token(monkeypatch):
    from datetime import datetime, timezone
    from meeting_api.lifecycle.voice import build_voice_router
    from meeting_api.lifecycle.speech_status import PlaybackStore
    from meeting_api.service_authority import ServiceAuthorityDecision
    from meeting_api.service_authority.models import AUTHORITY_VERSION

    monkeypatch.setenv('ADMIN_TOKEN', 'test-admin-secret-0123456789')
    repo = InMemoryMeetingRepo()
    row = await repo.create_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='abc-defg-hij',
        data={'capture_mode': 'bot_free_extension'},
    )
    mid = row['id']
    repo.set_status(mid, 'active')
    runtime = FakeRuntimeClient()
    redis = FakeRedis(decode_responses=True)
    pub = InMemoryCommandPublisher()

    class _ToggleAuthority:
        mode = 'enforced'
        configured = True
        allow = True

        async def decide(self, req):
            return ServiceAuthorityDecision(
                authority_version=AUTHORITY_VERSION,
                request_id=req.request_id,
                service_identity=req.service_identity,
                decided_at=datetime.now(timezone.utc),
                allow=self.allow,
                reason='ok' if self.allow else 'quota_denied',
                decision_id='dec-1',
                enforced=True,
                message=None if self.allow else 'Summon blocked by policy',
            )

    authority = _ToggleAuthority()
    app = FastAPI()
    app.include_router(
        build_capture_handoff_router(repo, runtime, redis, pub, service_authority=authority)
    )
    app.include_router(build_voice_router(repo, redis, pub, PlaybackStore(redis, repo.save_voice_reply)))
    client = TestClient(app)

    # 1. SSRF / non-allowlist meeting_url rejected 422 before spawning anything
    for bad_url in (
        'http://meet.google.com/abc-defg-hij',
        'https://169.254.169.254/latest/meta-data/',
        'https://localhost/abc-defg-hij',
        'https://evil.example/abc-defg-hij',
        'https://user:pass@meet.google.com/abc-defg-hij',
    ):
        r_bad = client.post(
            f'/meetings/{mid}/summon-voice',
            headers={'x-user-id': '7'},
            json={'meeting_url': bad_url},
        )
        assert r_bad.status_code == 422, f'Expected 422 for {bad_url}, got {r_bad.status_code}'
    assert runtime.specs == []

    # 2. X-User-Limits: 0 rejected 429 and service_authority denial rejected 403
    r_limit = client.post(
        f'/meetings/{mid}/summon-voice',
        headers={'x-user-id': '7', 'x-user-limits': '0'},
        json={},
    )
    assert r_limit.status_code == 429
    authority.allow = False
    r_denied = client.post(f'/meetings/{mid}/summon-voice', headers={'x-user-id': '7'}, json={})
    assert r_denied.status_code == 403
    authority.allow = True

    # 3. Pre-held Redis summon lock rejects concurrent worker 409
    await redis.set(f'meeting:capture:{mid}:summon-lock', 'other-worker', ex=30)
    r_locked = client.post(f'/meetings/{mid}/summon-voice', headers={'x-user-id': '7'}, json={})
    assert r_locked.status_code == 409
    await redis.delete(f'meeting:capture:{mid}:summon-lock')

    # 4. Valid summon spawns once, seeds full voice policy defaults, and dismiss revokes token immediately!
    r_ok = client.post(f'/meetings/{mid}/summon-voice', headers={'x-user-id': '7'}, json={})
    assert r_ok.status_code == 200, r_ok.text
    sess = r_ok.json()['session_uid']
    tok = voice_token('test-admin-secret-0123456789', mid, sess)
    persisted = await repo.get_meeting(mid)
    assert persisted['data']['voice_assistant']['noise_suppression'] is True

    r_dismiss = client.post(
        f'/meetings/{mid}/dismiss-voice',
        headers={'x-user-id': '7'},
        json={'return_mode': 'bot_free_extension'},
    )
    assert r_dismiss.status_code == 200
    # Dismissed bot's token is IMMEDIATELY revoked (409) even though no newer session replaced it
    r_revoked = client.post(
        f'/bots/voice/{mid}/{sess}/state',
        headers={'Authorization': f'Bearer {tok}'},
        json={'state': 'LISTENING'},
    )
    assert r_revoked.status_code == 409
    # Owner snapshot reports session_active=False and Cache-Control: no-store
    snap = client.get(f'/meetings/{mid}/voice-assistant', headers={'x-user-id': '7'})
    assert snap.status_code == 200
    assert snap.headers.get('cache-control') == 'no-store'
    assert snap.json()['runtime']['session_active'] is False

    # 5. stop_requested blocks new summon (409); artifact_deletion hides meeting (404)
    await repo.merge_meeting_data(mid, {'stop_requested': True})
    assert client.post(f'/meetings/{mid}/summon-voice', headers={'x-user-id': '7'}, json={}).status_code == 409
    await repo.merge_meeting_data(mid, {'artifact_deletion': {'deleted_at': '2026-12-26T00:00:00Z'}})
    assert client.get(f'/meetings/{mid}/capture-mode', headers={'x-user-id': '7'}).status_code == 404
    assert client.post(f'/meetings/{mid}/summon-voice', headers={'x-user-id': '7'}, json={}).status_code == 404
    await redis.aclose()


async def test_reconcile_dismissed_workloads_reaps_orphan_and_releases_userdata(monkeypatch):
    import logging
    from meeting_api.lifecycle.reconcile import reconcile_dismissed_workloads_sweep

    monkeypatch.setenv('ADMIN_TOKEN', 'test-admin-secret-0123456789')
    monkeypatch.setenv('BOT_AUTHENTICATED', '1')
    monkeypatch.setenv('BOT_USERDATA_S3_PATH', 'profiles/profile-a')
    monkeypatch.setenv('BOT_S3_ENDPOINT', 'http://minio:9000')
    monkeypatch.setenv('BOT_S3_BUCKET', 'bucket')

    repo = InMemoryMeetingRepo()
    row = await repo.create_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='orphan-reap-test',
        data={'capture_mode': 'bot_free_desktop'},
    )
    mid = row['id']
    repo.set_status(mid, 'active')

    runtime = FakeRuntimeClient()
    redis = FakeRedis(decode_responses=True)
    pub = InMemoryCommandPublisher()
    app = FastAPI()
    app.include_router(build_capture_handoff_router(repo, runtime, redis, pub))
    client = TestClient(app)

    summon = client.post(f'/meetings/{mid}/summon-voice', headers={'x-user-id': '7'}, json={})
    assert summon.status_code == 200, summon.text
    wid = summon.json()['workload_id']
    assert (await repo.get_meeting(mid))['data']['auth_userdata_path'] == 'profiles/profile-a'

    # Dismiss active bot: graceful leave only (no sync delete), workload tracked in dismissed_bot_workloads
    dismiss = client.post(
        f'/meetings/{mid}/dismiss-voice',
        headers={'x-user-id': '7'},
        json={'return_mode': 'bot_free_desktop'},
    )
    assert dismiss.status_code == 200
    assert runtime.deleted == []
    before_sweep = await repo.get_meeting(mid)
    assert before_sweep['status'] == 'active'
    dismissed_at_ms = before_sweep['data']['dismissed_bot_workloads'][0]['dismissed_at_ms']

    # Within grace window: bot is NOT force-killed yet
    reaped_early = await reconcile_dismissed_workloads_sweep(
        repo, runtime, grace_s=45.0, log=logging.getLogger('test'), now_ms=dismissed_at_ms + 10_000,
    )
    assert reaped_early == 0
    assert runtime.deleted == []

    # Past grace window: orphaned workload is deleted, dismissed list cleared, auth_userdata_path freed,
    # and the continuing Bot-Free meeting remains `active`!
    reaped = await reconcile_dismissed_workloads_sweep(
        repo, runtime, grace_s=45.0, log=logging.getLogger('test'), now_ms=dismissed_at_ms + 60_000,
    )
    assert reaped == 1
    assert wid in runtime.deleted
    after_sweep = await repo.get_meeting(mid)
    assert after_sweep['status'] == 'active'
    assert 'dismissed_bot_workloads' not in after_sweep['data']
    assert 'auth_userdata_path' not in after_sweep['data']
    assert await repo.find_active_by_userdata('profiles/profile-a') is None
    await redis.aclose()


async def test_summon_blocks_planned_handles_summoned_bot_callbacks_and_reconcile_skips_bot_free(monkeypatch):
    from datetime import datetime, timedelta, timezone
    from meeting_api.app import create_app as create_meeting_app
    from meeting_api.bot_spawn.service import build_meeting_bot_spec
    from meeting_api.lifecycle.reconcile import reconcile_stale_nonterminal_sweep
    import logging

    monkeypatch.setenv('ADMIN_TOKEN', 'test-admin-secret-0123456789')
    repo = InMemoryMeetingRepo()
    runtime = FakeRuntimeClient()
    redis = FakeRedis(decode_responses=True)
    pub = InMemoryCommandPublisher()

    app = create_meeting_app(
        meeting_repo=repo,
        runtime=runtime,
        redis=redis,
        command_publisher=pub,
    )
    client = TestClient(app)

    # 1. Planned (idle / scheduled) meetings MUST be rejected 409 on summon-voice
    planned = await repo.create_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='planned-idle-room',
        data={'capture_mode': 'bot_free_desktop'},
    )
    for st in ('idle', 'scheduled'):
        repo.set_status(planned['id'], st)
        r_plan = client.post(f"/meetings/{planned['id']}/summon-voice", headers={'x-user-id': '7'}, json={})
        assert r_plan.status_code == 409, f'Expected 409 for {st}, got {r_plan.status_code}'

    # 2. Active Bot-Free meeting: summoned bot's joining/awaiting_admission callbacks return 200 (NO 409),
    #    and a summoned bot `failed` falls back to `bot_free_desktop` without terminalizing the meeting!
    live_bf = await repo.create_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='bf-summon-fallback',
        data={'capture_mode': 'bot_free_desktop'},
    )
    mid = live_bf['id']
    repo.set_status(mid, 'active')
    r_cm = client.get(f'/meetings/{mid}/capture-mode', headers={'x-user-id': '7'})
    assert r_cm.status_code == 200
    assert r_cm.headers.get('cache-control') == 'no-store'

    s1 = client.post(f'/meetings/{mid}/summon-voice', headers={'x-user-id': '7'}, json={})
    assert s1.status_code == 200, s1.text
    sess_summoned = s1.json()['session_uid']

    for st in ('joining', 'awaiting_admission'):
        cb = client.post(
            '/bots/internal/callback/lifecycle',
            json={'connection_id': sess_summoned, 'status': st},
        )
        assert cb.status_code == 200, f'Expected 200 for summoned bot {st}, got {cb.status_code}: {cb.text}'
        assert (await repo.get_meeting(mid))['status'] == 'active'

    cb_fail = client.post(
        '/bots/internal/callback/lifecycle',
        json={
            'connection_id': sess_summoned,
            'status': 'failed',
            'failure_stage': 'awaiting_admission',
            'completion_reason': 'awaiting_admission_rejected',
        },
    )
    assert cb_fail.status_code == 200, cb_fail.text
    after_fb = await repo.get_meeting(mid)
    assert after_fb['status'] == 'active'
    assert after_fb['bot_container_id'] is None
    assert after_fb['data']['capture_mode'] == 'bot_free_desktop'
    assert sess_summoned in after_fb['data']['dismissed_bot_sessions']

    # 3. Stale non-terminal reconcile sweep MUST NOT kill active Bot-Free meetings with dismissed bot sessions!
    repo._meetings[mid]['updated_at'] = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
    stale = await repo.list_stale_nonterminal(stop_grace=60.0, active_grace=60.0, preactive_grace=60.0)
    assert all(row[0] != mid for row in stale), f'Bot-Free active meeting should not be listed stale: {stale}'
    posted: list[dict] = []

    async def _post_lifecycle(payload: dict):
        posted.append(payload)
        return 200

    reaped = await reconcile_stale_nonterminal_sweep(
        repo,
        runtime,
        _post_lifecycle,
        stop_grace=60.0,
        active_grace=60.0,
        preactive_grace=60.0,
        log=logging.getLogger('test'),
    )
    assert reaped == 0
    assert posted == []
    assert (await repo.get_meeting(mid))['status'] == 'active'

    # 4. Normal POST /bots (NOT summoned) STILL terminalizes cleanly on `failed` (feature boundary preserved!)
    normal = await repo.create_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='normal-bot-room',
        data={'capture_mode': 'live_voice_bot'},
    )
    await repo.create_session(meeting_id=normal['id'], session_uid='sess-normal-1')
    repo.set_status(normal['id'], 'joining')
    cb_norm = client.post(
        '/bots/internal/callback/lifecycle',
        json={
            'connection_id': 'sess-normal-1',
            'status': 'failed',
            'failure_stage': 'joining',
            'completion_reason': 'join_failure',
        },
    )
    assert cb_norm.status_code == 200, cb_norm.text
    assert (await repo.get_meeting(normal['id']))['status'] == 'failed'

    # 5. Non-voice Zoom bot receives TINA_OTR_URL/TINA_OTR_TOKEN (without TINA_VOICE_URL)
    zoom_spec = build_meeting_bot_spec(
        meeting_id=501,
        user_id=7,
        platform='zoom',
        native_meeting_id='123456789',
        join_url='https://zoom.us/wc/join/123456789',
        connection_id='zoom-sess-1',
        bot_name='TINA',
        voice_assistant_capable=False,
        token_secret='test-admin-secret-0123456789',
    )
    zoom_env = zoom_spec['env']
    assert 'TINA_VOICE_URL' not in zoom_env
    assert zoom_env['TINA_OTR_URL'].endswith('/bots/voice/501/zoom-sess-1')
    assert len(zoom_env['TINA_OTR_TOKEN']) == 64
    await redis.aclose()

