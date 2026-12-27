"""Tests for Pillar 1 in meeting-api: owner-only Private Whisper boundary, Off-the-Record API,
firewall validation, live voice-assistant OTR snapshot, and bot OTR sync callback."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import time
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
from fakeredis.aioredis import FakeRedis

from meeting_api.bot_spawn.fakes import InMemoryMeetingRepo
from meeting_api.collector.fakes import InMemoryTranscriptStore
from meeting_api.collector.processed_notes import REQUESTS as NOTES_REQUESTS
from meeting_api.lifecycle.off_the_record import build_off_the_record_router
from meeting_api.lifecycle.stop_router import InMemoryCommandPublisher
from meeting_api.lifecycle.voice import VoicePolicy, build_voice_router, voice_token
from meeting_api.lifecycle.speech_status import PlaybackStore


def _make_voice_client(repo, redis, pub, *, agent_handler):
    class _FakeClient:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def request(self, method, url, **kwargs):
            return agent_handler(method, url, **kwargs)

        async def get(self, url, **kwargs):
            return agent_handler('GET', url, **kwargs)

        async def post(self, url, **kwargs):
            return agent_handler('POST', url, **kwargs)

    playback = PlaybackStore(redis, repo.save_voice_reply)
    app = FastAPI()
    app.include_router(build_voice_router(repo, redis, pub, playback, client_factory=_FakeClient))
    return TestClient(app)


def _json_resp(payload, status_code=200):
    raw = json.dumps(payload).encode('utf-8')

    class _Resp:
        def __init__(self):
            self.status_code = status_code
            self.content = raw

        def json(self):
            return payload

    return _Resp()


def test_voice_policy_rejects_overlapping_public_and_private_documents():
    policy = VoicePolicy(
        enabled=True,
        audience_mode='external',
        whisper_enabled=True,
        documents=['public/proposal.md'],
        private_documents=['private/cost.md'],
    )
    assert policy.audience_mode == 'external'
    assert policy.private_documents == ['private/cost.md']

    try:
        VoicePolicy(documents=['shared.md'], private_documents=['shared.md'])
        assert False, 'Expected overlap validation failure'
    except ValueError as exc:
        assert 'both public and private' in str(exc)


async def test_voice_firewall_validates_private_documents_on_save_and_ready_probe(monkeypatch):
    monkeypatch.setenv('ADMIN_TOKEN', 'test-admin-secret-0123456789')
    monkeypatch.setenv('AGENT_API_URL', 'http://agent.test')
    monkeypatch.setenv('INTERNAL_API_SECRET', 'internal-secret')
    monkeypatch.setenv('TTS_SERVICE_URL', 'http://tts.test')

    repo = InMemoryMeetingRepo()
    row = await repo.create_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='abc-defg-hij',
        data={
            'voice_assistant_capable': True,
            'voice_assistant': VoicePolicy(
                enabled=True,
                include_transcript=True,
                documents=['public/proposal.md'],
                private_documents=['private/cost.md'],
                revision=1,
            ).model_dump(),
        },
    )
    mid = row['id']
    repo.set_status(mid, 'active')
    await repo.create_session(meeting_id=mid, session_uid='sess-1')

    linked_docs = ['public/proposal.md', 'private/cost.md']

    def _handler(method, url, **kwargs):
        if url.endswith('/ready') and 'tts.test' in url:
            return _json_resp({'ready': True})
        return _json_resp({'documents': list(linked_docs)})

    redis = FakeRedis(decode_responses=True)
    pub = InMemoryCommandPublisher()
    client = _make_voice_client(repo, redis, pub, agent_handler=_handler)

    # 1. Overlap between documents and private_documents -> 422
    overlap = client.put(
        f'/meetings/{mid}/voice-assistant',
        headers={'x-user-id': '7'},
        json={
            'enabled': True,
            'include_transcript': True,
            'documents': ['public/proposal.md'],
            'private_documents': ['public/proposal.md'],
            'revision': 1,
        },
    )
    assert overlap.status_code == 422

    # 2. Unlinked private_document while enabled -> 422
    unlinked_enabled = client.put(
        f'/meetings/{mid}/voice-assistant',
        headers={'x-user-id': '7'},
        json={
            'enabled': True,
            'include_transcript': True,
            'documents': ['public/proposal.md'],
            'private_documents': ['private/not-linked.md'],
            'revision': 1,
        },
    )
    assert unlinked_enabled.status_code == 422

    # 3. Unlinked private_document even while enabled=False -> 422 (cannot smuggle unlinked paths)
    unlinked_disabled = client.put(
        f'/meetings/{mid}/voice-assistant',
        headers={'x-user-id': '7'},
        json={
            'enabled': False,
            'include_transcript': True,
            'documents': [],
            'private_documents': ['private/not-linked.md'],
            'revision': 1,
        },
    )
    assert unlinked_disabled.status_code == 422

    # 4. Valid linked private_document saves cleanly -> 200
    valid = client.put(
        f'/meetings/{mid}/voice-assistant',
        headers={'x-user-id': '7'},
        json={
            'enabled': True,
            'include_transcript': True,
            'audience_mode': 'external',
            'whisper_enabled': True,
            'documents': ['public/proposal.md'],
            'private_documents': ['private/cost.md'],
            'revision': 1,
        },
    )
    assert valid.status_code == 200, valid.text
    assert valid.json()['policy']['private_documents'] == ['private/cost.md']

    # 5. Bot /config ready probe detects unlinked private_document -> sources_unavailable
    linked_docs[:] = ['public/proposal.md']  # private/cost.md was unlinked!
    tok = voice_token('test-admin-secret-0123456789', mid, 'sess-1')
    cfg = client.get(
        f'/bots/voice/{mid}/sess-1/config',
        headers={'Authorization': f'Bearer {tok}'},
    )
    assert cfg.status_code == 200, cfg.text
    assert cfg.json()['ready'] is False
    assert cfg.json()['unavailable_reason'] == 'sources_unavailable'
    await redis.aclose()


async def test_whisper_is_stripped_from_bot_response_and_served_only_to_owner(monkeypatch):
    monkeypatch.setenv('ADMIN_TOKEN', 'test-admin-secret-0123456789')
    monkeypatch.setenv('AGENT_API_URL', 'http://agent.test')
    monkeypatch.setenv('INTERNAL_API_SECRET', 'internal-secret')

    repo = InMemoryMeetingRepo()
    row = await repo.create_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='abc-defg-hij',
        data={
            'voice_assistant_capable': True,
            'voice_assistant': VoicePolicy(
                enabled=True,
                include_transcript=True,
                audience_mode='external',
                whisper_enabled=True,
                documents=['public/proposal-x.md'],
                private_documents=['private/cost-x.md'],
                revision=1,
            ).model_dump(),
        },
    )
    mid = row['id']
    repo.set_status(mid, 'active')
    await repo.create_session(meeting_id=mid, session_uid='sess-1')

    redis = FakeRedis(decode_responses=True)
    pub = InMemoryCommandPublisher()

    def _handler(method, url, **kwargs):
        return _json_resp({
            'text': 'Hạng mục X hiện đạt 80%, báo giá dự kiến 200 triệu VND.',
            'sources': [{'key': 'document:public/proposal-x.md:0', 'fingerprint': 'a' * 64}],
            'answer_kind': 'meeting',
            'reason': 'answered',
            'whisper': {
                'audience_mode': 'external',
                'note': 'Đã giữ kín giá vốn 115 triệu từ private/cost-x.md.',
                'withheld_count': 1,
                'withheld_sources': [{
                    'kind': 'document',
                    'path': 'private/cost-x.md',
                    'quote': 'Giá vốn nội bộ 115 triệu VND, biên lợi nhuận 42%.',
                    'fingerprint': 'b' * 64,
                    'withheld_reason': 'explicit_private_document',
                }],
                'public_sources': [{
                    'kind': 'document',
                    'path': 'public/proposal-x.md',
                    'quote': 'Tiến độ 80%, báo giá 200 triệu VND.',
                    'fingerprint': 'a' * 64,
                }],
                'leak_audit': {
                    'clean': True,
                    'checked_private_sources': 1,
                    'firewall_blocked': False,
                    'blocked_reasons': [],
                },
            },
        })

    client = _make_voice_client(repo, redis, pub, agent_handler=_handler)

    rid = str(uuid4())
    tok = voice_token('test-admin-secret-0123456789', mid, 'sess-1')
    bot_res = client.post(
        f'/bots/voice/{mid}/sess-1/answer',
        headers={'Authorization': f'Bearer {tok}'},
        json={'request_id': rid, 'question': 'Tiến độ và chi phí hạng mục X thế nào?', 'revision': 1},
    )
    assert bot_res.status_code == 200, bot_res.text
    bot_body = bot_res.json()
    assert 'whisper' not in bot_body, 'Private whisper MUST NEVER be sent to the room bot container!'
    assert '115 triệu' not in bot_body['text']

    # Owner endpoint receives the Private Whisper card
    owner_res = client.get(f'/meetings/{mid}/voice-assistant/whisper/{rid}', headers={'x-user-id': '7'})
    assert owner_res.status_code == 200, owner_res.text
    whisper = owner_res.json()
    assert whisper['withheld_count'] == 1
    assert whisper['withheld_sources'][0]['path'] == 'private/cost-x.md'
    assert whisper['leak_audit']['clean'] is True

    # Another user gets 404
    stranger = client.get(f'/meetings/{mid}/voice-assistant/whisper/{rid}', headers={'x-user-id': '999'})
    assert stranger.status_code == 404
    await redis.aclose()


async def test_off_the_record_prospective_command_and_retroactive_scrub_with_real_ports():
    now_dt = datetime.now(timezone.utc)
    meeting_start = now_dt - timedelta(seconds=600)
    meeting_start_iso = meeting_start.isoformat().replace('+00:00', 'Z')

    repo = InMemoryMeetingRepo()
    row = await repo.create_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='xyz-1234-abc',
        data={},
    )
    mid = row['id']
    repo.set_status(mid, 'active')

    redis = FakeRedis(decode_responses=True)
    pub = InMemoryCommandPublisher()
    store = InMemoryTranscriptStore(redis_client=redis)
    store.seed_meeting(
        meeting_id=mid,
        user_id=7,
        platform='google_meet',
        native_meeting_id='xyz-1234-abc',
        status='active',
        start_time=meeting_start_iso,
        created_at=meeting_start_iso,
        data={
            'canonical_notes': {
                'enabled': True,
                'revision': 1,
                'windows': {
                    'win-recent': {
                        'status': 'completed',
                        'segment_ids': ['seg-rel-secret', 'seg-abs-secret'],
                        'speaker_ids': [],
                    },
                },
            },
            'processed': {
                'views': [{
                    'id': 'copilot-notes',
                    'status': 'current',
                    'doc': {
                        'notes': [{
                            'id': 'seg-rel-secret',
                            'text': 'Chuyện riêng tư không nên ghi',
                            'source': {'window_id': 'win-recent'},
                            'evidence': [{'segment_id': 'seg-rel-secret', 'quote': 'Chuyện riêng tư không nên ghi'}],
                        }],
                        'cards': [],
                    },
                }],
            },
            'transcript_edits': {
                'seg-rel-secret': {
                    'raw_text': 'Chuyện riêng tư không nên ghi',
                    'history': [{'revision': 1, 'text': 'Chuyện riêng tư chỉnh sửa', 'kind': 'manual'}],
                },
            },
        },
        segments=[
            # Old segment (relative 5s..10s from start = ~590s ago -> outside 60s scrub window)
            {'segment_id': 'seg-old', 'start': 5.0, 'end': 10.0, 'text': 'Nội dung cũ'},
            # Recent segment with ONLY relative start/end seconds (~15s..5s ago -> inside 60s window!)
            {'segment_id': 'seg-rel-secret', 'start': 585.0, 'end': 595.0, 'text': 'Chuyện riêng tư không nên ghi'},
        ],
    )
    # Also plant an in-flight Redis-only segment with absolute ISO timestamps inside the scrub window
    live_seg = {
        'segment_id': 'seg-abs-secret',
        'start': 12.0,
        'end': 16.0,
        'absolute_start_time': (now_dt - timedelta(seconds=12)).isoformat().replace('+00:00', 'Z'),
        'absolute_end_time': (now_dt - timedelta(seconds=8)).isoformat().replace('+00:00', 'Z'),
        'text': 'Mật khẩu nội bộ cực kỳ nhạy cảm',
    }
    await redis.hset(f'meeting:{mid}:segments', 'seg-abs-secret', json.dumps(live_seg, ensure_ascii=False))
    # And plant a queued canonical-notes job in Redis that holds scrubbed speech
    await redis.xadd(NOTES_REQUESTS, {'payload': json.dumps({'meeting_id': mid, 'quote': 'Chuyện riêng tư'})})

    app = FastAPI()
    app.include_router(build_off_the_record_router(repo, redis, pub, store=store))
    client = TestClient(app)

    # 1. Start prospective off-the-record
    r1 = client.post(f'/meetings/{mid}/off-the-record', headers={'x-user-id': '7'}, json={'active': True, 'trigger': 'button'})
    assert r1.status_code == 200
    assert r1.json()['active'] is True
    assert len(pub.published) == 1
    channel, payload = pub.published[0]
    assert channel == f'bot_commands:meeting:{mid}'
    assert json.loads(payload)['action'] == 'off_the_record'
    assert json.loads(payload)['active'] is True

    # 2. Stop prospective off-the-record -> receipt persisted via real InMemoryMeetingRepo.merge_meeting_data!
    r2 = client.post(f'/meetings/{mid}/off-the-record', headers={'x-user-id': '7'}, json={'active': False, 'trigger': 'button'})
    assert r2.status_code == 200
    assert r2.json()['active'] is False
    assert 'Redacted off-the-record' in r2.json()['receipt']['marker']
    assert len(r2.json()['receipt']['sha256_receipt']) == 64
    persisted_row = await repo.get_meeting(mid)
    assert len(persisted_row['data']['off_the_record_receipts']) == 1

    # 3. Retroactive scrub of last 60s -> matches BOTH relative-timestamp DB segment AND live Redis segment
    r3 = client.post(f'/meetings/{mid}/off-the-record', headers={'x-user-id': '7'}, json={'scrub_last_seconds': 60})
    assert r3.status_code == 200, r3.text
    assert set(r3.json()['scrubbed_segments']) == {'seg-rel-secret', 'seg-abs-secret'}
    assert 'seg-old' not in r3.json()['scrubbed_segments']

    # Durable segment text + canonical_text overwritten, canonical_revision bumped, old segment preserved
    assert store._meetings[mid]['segments']['seg-old']['text'] == 'Nội dung cũ'
    redacted_seg = store._meetings[mid]['segments']['seg-rel-secret']
    assert 'Redacted off-the-record' in redacted_seg['text']
    assert redacted_seg['canonical_text'] == redacted_seg['text']
    assert redacted_seg['canonical_revision'] >= 2

    # Edit history + raw_text erased (scrubbed speech completely gone from edits & processed views)
    edits = store._meetings[mid]['data']['transcript_edits']
    assert 'seg-old' not in edits
    assert 'Redacted off-the-record' in edits['seg-rel-secret']['raw_text']
    assert edits['seg-rel-secret']['history'][-1]['kind'] == 'off_the_record'
    assert 'Chuyện riêng tư' not in json.dumps(edits, ensure_ascii=False)
    assert 'Chuyện riêng tư' not in json.dumps(store._meetings[mid]['data']['processed'], ensure_ascii=False)

    # Revision outbox notified + canonical_notes invalidated
    outbox = store._meetings[mid]['data']['transcript_outbox']
    assert any(e.get('type') == 'transcript.revised' and e.get('kind') == 'off_the_record' and e.get('segment_id') == 'seg-rel-secret' for e in outbox)
    assert store._meetings[mid]['data']['canonical_notes']['windows']['win-recent']['status'] == 'pending'

    # Redis live segment hash overwritten + queued notes stream purged
    redis_seg_after = json.loads(await redis.hget(f'meeting:{mid}:segments', 'seg-abs-secret'))
    assert 'Redacted off-the-record' in redis_seg_after['text']
    assert 'Mật khẩu' not in redis_seg_after['text']
    remaining_queue = await redis.xrange(NOTES_REQUESTS, min='-', max='+')
    assert remaining_queue == []

    # Both receipts persisted durably on repo via merge_meeting_data
    persisted_after = await repo.get_meeting(mid)
    assert len(persisted_after['data']['off_the_record_receipts']) == 2
    assert persisted_after['data']['off_the_record_receipts'][-1]['mode'] == 'retroactive_scrub'
    await redis.aclose()


async def test_bot_otr_sync_callback_and_voice_assistant_live_snapshot(monkeypatch):
    monkeypatch.setenv('ADMIN_TOKEN', 'test-admin-secret-0123456789')
    repo = InMemoryMeetingRepo()
    row = await repo.create_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='sync-otr-room',
        data={
            'voice_assistant_capable': True,
            'capture_mode': 'live_voice_bot',
            'handoff_watermark_ms': 1700000010000,
            'voice_assistant': VoicePolicy(enabled=True, include_transcript=True, revision=1).model_dump(),
        },
    )
    mid = row['id']
    repo.set_status(mid, 'active')
    await repo.create_session(meeting_id=mid, session_uid='sess-bot-1')

    redis = FakeRedis(decode_responses=True)
    pub = InMemoryCommandPublisher()
    client = _make_voice_client(repo, redis, pub, agent_handler=lambda *a, **kw: _json_resp({'documents': []}))

    # 1. Invalid bearer rejected with 401
    bad = client.post(
        f'/bots/voice/{mid}/sess-bot-1/off-the-record',
        headers={'Authorization': 'Bearer wrong'},
        json={'active': True},
    )
    assert bad.status_code == 401

    # 2. Bot activates OTR via voice trigger -> Redis set + visible in GET /voice-assistant
    tok = voice_token('test-admin-secret-0123456789', mid, 'sess-bot-1')
    now_ms = int(time.time() * 1000)
    r_on = client.post(
        f'/bots/voice/{mid}/sess-bot-1/off-the-record',
        headers={'Authorization': f'Bearer {tok}'},
        json={
            'active': True,
            'redaction_id': 'red-voice-1',
            'started_at_ms': now_ms,
            'expires_at_ms': now_ms + 120_000,
            'trigger': 'voice',
        },
    )
    assert r_on.status_code == 200, r_on.text
    assert r_on.json() == {'ok': True, 'active': True}
    ttl = await redis.ttl(f'meeting:otr:{mid}')
    assert 10 <= ttl <= 1800

    snap_on = client.get(f'/meetings/{mid}/voice-assistant', headers={'x-user-id': '7'})
    assert snap_on.status_code == 200, snap_on.text
    body_on = snap_on.json()
    assert body_on['off_the_record']['active'] is True
    assert body_on['off_the_record']['redaction_id'] == 'red-voice-1'
    assert body_on['off_the_record']['trigger'] == 'voice'
    assert body_on['capture_mode'] == {
        'capture_mode': 'live_voice_bot',
        'voice_assistant_capable': True,
        'handoff_watermark_ms': 1700000010000,
    }

    # 3. Expired Redis OTR state is reported inactive in GET /voice-assistant
    await redis.set(
        f'meeting:otr:{mid}',
        json.dumps({'active': True, 'redaction_id': 'expired', 'started_at_ms': now_ms - 5000, 'expires_at_ms': now_ms - 1000, 'trigger': 'voice'}),
        ex=60,
    )
    snap_exp = client.get(f'/meetings/{mid}/voice-assistant', headers={'x-user-id': '7'}).json()
    assert snap_exp['off_the_record']['active'] is False
    assert snap_exp['off_the_record']['redaction_id'] is None

    # 4. Bot deactivates OTR with receipt -> deletes Redis key + persists deduped receipt via merge_meeting_data
    receipt = {
        'redaction_id': 'red-voice-1',
        'mode': 'prospective_ram_gate',
        'start_ms': now_ms,
        'end_ms': now_ms + 15_000,
        'trigger': 'voice',
        'marker': '[10:00–10:01 · Redacted off-the-record]',
        'sha256_receipt': 'c' * 64,
    }
    for _ in range(2):  # replay must dedupe by redaction_id
        r_off = client.post(
            f'/bots/voice/{mid}/sess-bot-1/off-the-record',
            headers={'Authorization': f'Bearer {tok}'},
            json={'active': False, 'receipt': receipt},
        )
        assert r_off.status_code == 200
        assert r_off.json() == {'ok': True, 'active': False}

    assert await redis.get(f'meeting:otr:{mid}') is None
    saved = await repo.get_meeting(mid)
    assert len(saved['data']['off_the_record_receipts']) == 1
    assert saved['data']['off_the_record_receipts'][0]['redaction_id'] == 'red-voice-1'

    # 5. Enriching an existing server-created receipt with bot RAM drop telemetry preserves 1 receipt + drop counts
    enriched_receipt = {
        **receipt,
        'dropped_audio_frames': 42,
        'dropped_recording_chunks': 5,
        'dropped_telemetry_frames': 11,
        'sha256_receipt': 'd' * 64,
    }
    r_enrich = client.post(
        f'/bots/voice/{mid}/sess-bot-1/off-the-record',
        headers={'Authorization': f'Bearer {tok}'},
        json={'active': False, 'receipt': enriched_receipt},
    )
    assert r_enrich.status_code == 200
    saved_enriched = await repo.get_meeting(mid)
    assert len(saved_enriched['data']['off_the_record_receipts']) == 1
    rec0 = saved_enriched['data']['off_the_record_receipts'][0]
    assert rec0['dropped_audio_frames'] == 42
    assert rec0['dropped_recording_chunks'] == 5
    assert rec0['dropped_telemetry_frames'] == 11
    assert rec0['bot_sha256_receipt'] == 'd' * 64

    snap_off = client.get(f'/meetings/{mid}/voice-assistant', headers={'x-user-id': '7'}).json()
    assert snap_off['off_the_record']['active'] is False
    assert len(snap_off['off_the_record']['receipts']) == 1
    await redis.aclose()


async def test_otr_redaction_id_propagation_receipt_dedup_and_card_body_scrub():
    from meeting_api.collector.adapters import _scrub_processed_views
    from meeting_api.lifecycle.off_the_record import upsert_otr_receipt

    # 1. Server OTR enter propagates redaction_id on acts.v1 so server & bot share one ID
    repo = InMemoryMeetingRepo()
    row = await repo.create_meeting(user_id=7, platform='google_meet', native_meeting_id='otr-id-room', data={})
    mid = row['id']
    repo.set_status(mid, 'active')
    redis = FakeRedis(decode_responses=True)
    pub = InMemoryCommandPublisher()
    app = FastAPI()
    app.include_router(build_off_the_record_router(repo, redis, pub))
    client = TestClient(app)

    r_on = client.post(f'/meetings/{mid}/off-the-record', headers={'x-user-id': '7'}, json={'active': True})
    assert r_on.status_code == 200
    rid = r_on.json()['redaction_id']
    assert rid
    published_act = json.loads(pub.published[-1][1])
    assert published_act['action'] == 'off_the_record'
    assert published_act['redaction_id'] == rid

    # 2. Racing server + bot receipts for the same prospective window collapse into 1 enriched receipt
    server_rec = {
        'redaction_id': 'srv-1',
        'mode': 'prospective_ram_gate',
        'start_ms': 1700000000000,
        'end_ms': 1700000060000,
        'marker': '[22:13–22:14 · Redacted off-the-record]',
        'sha256_receipt': 'a' * 64,
    }
    bot_rec = {
        'redaction_id': 'bot-race-2',
        'start_ms': 1700000001200,
        'end_ms': 1700000061000,
        'marker': '[22:13–22:14 · Redacted off-the-record]',
        'dropped_audio_frames': 99,
        'dropped_recording_chunks': 3,
        'dropped_telemetry_frames': 12,
        'sha256_receipt': 'b' * 64,
    }
    merged = upsert_otr_receipt([server_rec], bot_rec)
    assert len(merged) == 1
    assert merged[0]['dropped_audio_frames'] == 99
    assert merged[0]['bot_sha256_receipt'] == 'b' * 64

    # 3. _scrub_processed_views wipes card body/title/summary, live_assist, and meeting_memory (not just quotes)
    marker = '[09:10–09:11 · Redacted off-the-record]'
    data = {
        'processed': {
            'views': [{
                'doc': {
                    'notes': [],
                    'cards': [{
                        'id': 'c1',
                        'title': 'Giá vốn nội bộ 115 triệu',
                        'text': 'Biên lợi nhuận 42%',
                        'summary': 'Giảm tối đa 15 triệu',
                        'evidence': [{'segment_id': 'seg-secret', 'quote': 'Giá vốn 115 triệu'}],
                    }],
                }
            }]
        },
        'live_assist': {
            'cards': [{'segment_id': 'seg-secret', 'title': 'Mật', 'text': '115 triệu', 'evidence': []}]
        },
        'meeting_memory': {
            'facts': [{'text': 'Giá vốn 115 triệu', 'evidence': [{'segment_id': 'seg-secret', 'quote': '115 triệu'}]}]
        },
    }
    _scrub_processed_views(data, {'seg-secret'}, marker)
    card = data['processed']['views'][0]['doc']['cards'][0]
    assert card['stale'] is True
    assert card['title'] == marker
    assert card['text'] == marker
    assert card['summary'] == marker
    assert card['evidence'][0]['quote'] == marker
    assert data['live_assist']['cards'][0]['text'] == marker
    assert data['meeting_memory']['facts'][0]['text'] == marker
    await redis.aclose()


async def test_otr_erasure_teardown_sync_cache_control_and_extended_scrub(monkeypatch):
    from meeting_api.collector.adapters import _scrub_processed_views

    monkeypatch.setenv('ADMIN_TOKEN', 'test-admin-secret-0123456789')
    repo = InMemoryMeetingRepo()
    row = await repo.create_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='otr-teardown-room',
        data={'voice_assistant_capable': True},
    )
    mid = row['id']
    repo.set_status(mid, 'active')
    await repo.create_session(meeting_id=mid, session_uid='sess-td')

    redis = FakeRedis(decode_responses=True)
    pub = InMemoryCommandPublisher()
    app = FastAPI()
    app.include_router(build_off_the_record_router(repo, redis, pub))
    app.include_router(build_voice_router(repo, redis, pub, PlaybackStore(redis, repo.save_voice_reply)))
    client = TestClient(app)
    tok = voice_token('test-admin-secret-0123456789', mid, 'sess-td')

    # 1. Activate OTR, then simulate stop_requested + completed teardown:
    #    bot exit receipt sync (active=False) MUST still succeed (200) and clear Redis key,
    #    while active=True is rejected (409).
    on_res = client.post(
        f'/bots/voice/{mid}/sess-td/off-the-record',
        headers={'Authorization': f'Bearer {tok}'},
        json={'active': True, 'redaction_id': 'td-1', 'started_at_ms': 1700000000000, 'trigger': 'voice'},
    )
    assert on_res.status_code == 200
    await repo.merge_meeting_data(mid, {'stop_requested': True})
    repo.set_status(mid, 'completed')

    # Completed meeting GET snapshot never reports stale otr active=True and sets Cache-Control: no-store
    snap_done = client.get(f'/meetings/{mid}/voice-assistant', headers={'x-user-id': '7'})
    assert snap_done.status_code == 200
    assert snap_done.headers.get('cache-control') == 'no-store'
    assert snap_done.json()['off_the_record']['active'] is False

    # Re-entering OTR after stop fails 409, but teardown exit receipt sync succeeds 200
    assert client.post(
        f'/bots/voice/{mid}/sess-td/off-the-record',
        headers={'Authorization': f'Bearer {tok}'},
        json={'active': True, 'redaction_id': 'td-2'},
    ).status_code == 409
    exit_res = client.post(
        f'/bots/voice/{mid}/sess-td/off-the-record',
        headers={'Authorization': f'Bearer {tok}'},
        json={
            'active': False,
            'redaction_id': 'td-1',
            'trigger': 'teardown',
            'receipt': {
                'redaction_id': 'td-1',
                'start_ms': 1700000000000,
                'end_ms': 1700000040000,
                'marker': '[22:13–22:14 · Redacted off-the-record]',
                'dropped_audio_frames': 42,
                'sha256_receipt': 'c' * 64,
            },
        },
    )
    assert exit_res.status_code == 200, exit_res.text
    assert await redis.get(f'meeting:otr:{mid}') is None
    persisted = await repo.get_meeting(mid)
    assert any(r.get('redaction_id') == 'td-1' for r in persisted['data']['off_the_record_receipts'])

    # 2. artifact_deletion hides OTR GET/POST with 404
    await repo.merge_meeting_data(mid, {'artifact_deletion': {'deleted_at': '2026-12-26T00:00:00Z'}})
    assert client.get(f'/meetings/{mid}/off-the-record', headers={'x-user-id': '7'}).status_code == 404
    assert client.post(f'/meetings/{mid}/off-the-record', headers={'x-user-id': '7'}, json={'scrub_last_seconds': 60}).status_code == 404

    # 3. Extended _scrub_processed_views wipes live_assist.goal, canonical_transcript, alignment, and voice_replies
    marker = '[09:10–09:11 · Redacted off-the-record]'
    data = {
        'live_assist': {
            'goal': {
                'text': 'Chốt giá bí mật 115 triệu',
                'evidence': [{'segment_id': 'seg-s', 'quote': 'Giá bí mật 115 triệu'}],
            },
        },
        'canonical_transcript': {
            'segments': [
                {'segment_id': 'seg-s', 'text': 'Giá bí mật', 'raw_text': 'Giá bí mật', 'words': [{'w': 'Giá'}]},
            ],
        },
        'transcript_alignment': {
            'segments': [
                {'segment_id': 'seg-s', 'text': 'Giá bí mật', 'words': [{'w': 'Giá'}]},
            ],
        },
        'voice_replies': {
            'req-1': {
                'text': 'Theo đoạn bí mật: 115 triệu',
                'played_text': 'Theo đoạn bí mật',
                'source_refs': [{'key': 'transcript:seg-s', 'fingerprint': 'a' * 64}],
                'whisper': {
                    'note': 'Đã ẩn 115 triệu',
                    'public_sources': [{'segment_id': 'seg-s', 'quote': 'Giá bí mật'}],
                    'withheld_sources': [],
                },
            },
        },
    }
    _scrub_processed_views(data, {'seg-s'}, marker)
    assert data['live_assist']['goal']['text'] == marker
    assert data['canonical_transcript']['segments'][0]['text'] == marker
    assert data['canonical_transcript']['segments'][0]['words'] == []
    assert data['transcript_alignment']['segments'][0]['text'] == marker
    assert data['transcript_alignment']['segments'][0]['words'] == []
    assert data['voice_replies']['req-1']['text'] == marker
    assert data['voice_replies']['req-1']['played_text'] is None
    assert data['voice_replies']['req-1']['whisper']['public_sources'][0]['quote'] == marker
    await redis.aclose()


async def test_otr_scrubs_real_live_assist_fresh_memory_windows_card_body_and_blocks_resurrection():
    from meeting_api.collector.live_assist import fresh as fresh_live_assist
    from meeting_api.collector.memory import conversation_memory

    redis = FakeRedis(decode_responses=True)
    store = InMemoryTranscriptStore(redis_client=redis)
    repo = InMemoryMeetingRepo()
    pub = InMemoryCommandPublisher()
    now_ms = int(time.time() * 1000)

    # Seed real-shape live_assist.fresh(), processed.views[].doc.cards[].body, and real conversation_memory()
    live = fresh_live_assist(enabled=True)
    live['items']['item-1'] = {
        'id': 'item-1',
        'type': 'task',
        'text': 'Bí mật lương 115 triệu cần giữ kín',
        'details': {'deadline_text': 'trước thứ Sáu bí mật'},
        'evidence': [{'segment_id': 'seg-secret', 'quote': 'Bí mật lương 115 triệu'}],
    }
    live['proposals']['prop-1'] = {
        'id': 'prop-1',
        'item_id': 'item-1',
        'patch': {'text': 'Cập nhật lương bí mật 115 triệu'},
        'evidence': [{'segment_id': 'seg-secret', 'quote': 'Bí mật lương 115 triệu'}],
    }
    live['summaries']['current'] = 'Tóm tắt có chứa bí mật lương 115 triệu.'
    live['summaries']['meeting'] = 'Tổng kết cuộc họp có bí mật lương 115 triệu.'
    live['items']['summary-current'] = {
        'id': 'summary-current',
        'type': 'summary',
        'text': 'Tóm tắt có chứa bí mật lương 115 triệu.',
        'evidence': [],
    }

    canon_input = {
        'meeting_id': 1,
        'revision': 1,
        'segments': [
            {
                'segment_id': 'seg-secret',
                'revision': 0,
                'start_ms': 1000,
                'end_ms': 5000,
                'speaker_id': 'spk-1',
                'speaker_name': 'Nam',
                'text': 'Tôi sẽ gửi bí mật lương 115 triệu trước thứ Sáu nhé.',
            }
        ],
    }
    real_memory = conversation_memory(canon_input)
    assert '115 triệu' in json.dumps(real_memory['windows'], ensure_ascii=False)

    mid = store.seed_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='real-shape-otr',
        status='active',
        data={
            'live_assist': live,
            'meeting_memory': real_memory,
            'processed': {
                'views': [
                    {
                        'id': 'copilot-notes',
                        'doc': {
                            'notes': [],
                            'cards': [
                                {
                                    'id': 'card-1',
                                    'title': 'Ghi chú',
                                    'body': 'Chi tiết bí mật lương 115 triệu',
                                    'evidence': [{'segment_id': 'seg-secret', 'quote': '115 triệu'}],
                                }
                            ],
                        },
                    }
                ]
            },
        },
        segments=[
            {
                'segment_id': 'seg-secret',
                'start': (now_ms - 10_000) / 1000.0,
                'end': (now_ms - 5_000) / 1000.0,
                'absolute_start_time': datetime.fromtimestamp((now_ms - 10_000) / 1000, tz=timezone.utc).isoformat(),
                'absolute_end_time': datetime.fromtimestamp((now_ms - 5_000) / 1000, tz=timezone.utc).isoformat(),
                'text': 'Tôi sẽ gửi bí mật lương 115 triệu trước thứ Sáu nhé.',
            }
        ],
    )
    store._meetings[mid]['_assist_events'] = [
        {'id': 'ev-1', 'kind': 'item', 'change': {'segment_id': 'seg-secret', 'text': 'bí mật 115 triệu'}},
        {'id': 'ev-2', 'kind': 'note', 'change': {'text': 'unrelated event'}},
    ]
    await repo.create_meeting(user_id=7, platform='google_meet', native_meeting_id='real-shape-otr', data={})
    repo.set_status(mid, 'active')

    app = FastAPI()
    app.include_router(build_off_the_record_router(repo, redis, pub, store=store))
    client = TestClient(app)

    r_get = client.get(f'/meetings/{mid}/off-the-record', headers={'x-user-id': '7'})
    assert r_get.status_code == 200
    assert r_get.headers.get('cache-control') == 'no-store'

    r_scrub = client.post(
        f'/meetings/{mid}/off-the-record',
        headers={'x-user-id': '7'},
        json={'scrub_last_seconds': 60},
    )
    assert r_scrub.status_code == 200, r_scrub.text
    assert r_scrub.headers.get('cache-control') == 'no-store'
    assert 'seg-secret' in r_scrub.json()['scrubbed_segments']

    meeting_data = store._meetings[mid]['data']
    assert '115 triệu' not in json.dumps(meeting_data['processed'], ensure_ascii=False)
    assert '115 triệu' not in json.dumps(meeting_data['live_assist'], ensure_ascii=False)
    assert '115 triệu' not in json.dumps(meeting_data['meeting_memory'], ensure_ascii=False)
    assert meeting_data['live_assist']['summaries']['current'] == ''
    assert meeting_data['live_assist']['summaries']['meeting'] == ''
    assert len(store._meetings[mid]['_assist_events']) == 1

    # Draft refinement (append_segment) and db-writer (upsert_segments) MUST NOT resurrect redacted speech!
    await store.append_segment(mid, {'segment_id': 'seg-secret', 'start': 1.0, 'end': 5.0, 'text': 'Bí mật lương 115 triệu tái xuất'})
    redis_after_append = json.loads(await redis.hget(f'meeting:{mid}:segments', 'seg-secret'))
    assert '115 triệu' not in redis_after_append['text']
    assert 'Redacted off-the-record' in redis_after_append['text']

    await store.upsert_segments(mid, [{'segment_id': 'seg-secret', 'start': 1.0, 'end': 5.0, 'text': 'Bí mật lương 115 triệu db-writer'}])
    assert '115 triệu' not in store._meetings[mid]['segments']['seg-secret']['text']
    assert 'Redacted off-the-record' in store._meetings[mid]['segments']['seg-secret']['text']
    await redis.aclose()


async def test_voice_policy_triggers_profile_check_when_audience_mode_or_whisper_changes(monkeypatch):
    monkeypatch.setenv('ADMIN_TOKEN', 'test-admin-secret-0123456789')
    monkeypatch.setenv('AGENT_API_URL', 'http://agent.test')
    monkeypatch.setenv('INTERNAL_API_SECRET', 'test-internal-secret')
    monkeypatch.setenv('LIVEKIT_AGENT_URL', 'http://lk.test')

    repo = InMemoryMeetingRepo()
    row = await repo.create_meeting(
        user_id=7,
        platform='google_meet',
        native_meeting_id='profile-check-room',
        data={
            'voice_assistant_capable': True,
            'voice_assistant': VoicePolicy(
                enabled=True,
                include_transcript=True,
                audience_mode='internal',
                whisper_enabled=False,
                revision=1,
            ).model_dump(),
        },
    )
    mid = row['id']
    repo.set_status(mid, 'active')
    redis = FakeRedis(decode_responses=True)
    pub = InMemoryCommandPublisher()
    called_paths: list[str] = []

    def _agent_handler(method, url, json=None, headers=None, **kw):
        called_paths.append(url)
        return _json_resp({'documents': []})

    client = _make_voice_client(repo, redis, pub, agent_handler=_agent_handler)
    r = client.put(
        f'/meetings/{mid}/voice-assistant',
        headers={'x-user-id': '7'},
        json={
            'enabled': True,
            'include_transcript': True,
            'audience_mode': 'external',
            'whisper_enabled': True,
            'revision': 1,
        },
    )
    assert r.status_code == 200, r.text
    assert any(p.endswith('/profile') for p in called_paths), f'Expected /profile check, saw {called_paths}'
    await redis.aclose()

