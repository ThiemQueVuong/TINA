import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from meeting_api.lifecycle.audio import issue_audio_capability, build_audio_router
from meeting_api.bot_spawn import request_bot, TranscriptionNotConfigured
from meeting_api.bot_spawn.fakes import InMemoryMeetingRepo, FakeRuntimeClient


async def test_spawn_pins_backend_in_capability_and_routes_both_consumers(monkeypatch):
    monkeypatch.setenv('INTERNAL_API_SECRET','synthetic-internal-key')
    monkeypatch.setenv('TINA_LIVEKIT_AUDIO','1');monkeypatch.setenv('LIVEKIT_AGENT_URL','http://agents:8090')
    monkeypatch.setenv('TINA_LIVEKIT_VAD_SHADOW','1')
    monkeypatch.setenv('TRANSCRIPTION_MODEL','TelegramMessenger/TinyASR')
    repo,runtime=InMemoryMeetingRepo(),FakeRuntimeClient()
    await request_bot(repo,runtime,user_id=7,platform='google_meet',native_meeting_id='audio',
        transcribe_enabled=True,voice_agent_enabled=False,token_secret='synthetic-meeting-key')
    env=runtime.specs[0]['env'];inv=json.loads(env['BOT_CONFIG'])
    assert env['TINA_LIVEKIT_VAD_SHADOW']=='1'
    assert inv['transcriptionServiceUrl']==env['TINA_AUDIO_BRIDGE_URL']
    assert inv['transcriptionServiceToken']==env['TINA_AUDIO_BRIDGE_TOKEN']
    assert inv['transcriptionModel']=='TelegramMessenger/TinyASR'
    repo._meetings[1]['status']='active'
    app=FastAPI();app.include_router(build_audio_router(repo))
    url=f"/bots/audio/1/{inv['connectionId']}/permit"
    headers={'Authorization':'Bearer '+env['TINA_AUDIO_BRIDGE_TOKEN']}
    with TestClient(app) as client:
        assert client.get(url,headers=headers).json()=={'current':True,'noise_suppression':True,'voice_enabled':False}
        assert client.get(url,headers={'Authorization':headers['Authorization']+'x'}).status_code==403
        repo._meetings[1]['data']['voice_assistant']={'noise_suppression':False}
        assert client.get(url,headers=headers).json()=={'current':True,'noise_suppression':False,'voice_enabled':False}
        repo._meetings[1]['data'].update(voice_assistant_capable=True,voice_assistant={'enabled':True})
        assert client.get(url,headers=headers).json()['voice_enabled'] is True
        repo._meetings[1]['status']='joining'
        assert client.get(url,headers=headers).status_code==503
        repo._meetings[1]['status']='active'
        repo._meetings[1]['data']['stop_requested']=True
        assert client.get(url,headers=headers).status_code==409
        repo._meetings[1]['data'].pop('stop_requested')
        repo.sessions.append({'meeting_id':1,'session_uid':'new-session'})
        assert client.get(url,headers=headers).status_code==409


async def test_bridge_config_failure_never_inserts_or_spawns(monkeypatch):
    monkeypatch.setenv('TINA_LIVEKIT_AUDIO','1');monkeypatch.delenv('LIVEKIT_AGENT_URL',raising=False)
    repo,runtime=InMemoryMeetingRepo(),FakeRuntimeClient()
    with pytest.raises(TranscriptionNotConfigured):
        await request_bot(repo,runtime,user_id=7,platform='google_meet',native_meeting_id='audio',token_secret='test')
    assert not repo._meetings and not runtime.specs


def test_audio_key_prefers_explicit_livekit_secret(monkeypatch):
    import hmac
    from meeting_api.lifecycle.audio import audio_key

    monkeypatch.setenv('INTERNAL_API_SECRET', 'internal-only')
    monkeypatch.setenv('LIVEKIT_API_SECRET', 'shared-livekit-secret')
    assert audio_key() == b'shared-livekit-secret'
    token = issue_audio_capability(42, 'sess-1', 'http://asr.test', 'tok', 'TelegramMessenger/TinyASR')
    payload, sig = token.rsplit('.', 1)
    expected = hmac.new(b'shared-livekit-secret', b'tina-audio.v1:' + payload.encode(), 'sha256').hexdigest()
    assert sig == expected


async def test_r2_p0_2_audio_capability_binds_asr_scope_for_tinyasr_and_omits_for_external_stt(monkeypatch):
    import base64
    import hashlib

    monkeypatch.setenv('INTERNAL_API_SECRET', 'synthetic-internal-key')
    monkeypatch.setenv('TINA_LIVEKIT_AUDIO', '1')
    monkeypatch.setenv('LIVEKIT_AGENT_URL', 'http://agents:8090')
    monkeypatch.setenv('TRANSCRIPTION_MODEL', 'TelegramMessenger/TinyASR')
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()
    await request_bot(
        repo, runtime, user_id=7, platform='google_meet', native_meeting_id='scope-tiny',
        transcribe_enabled=True, voice_agent_enabled=False, token_secret='synthetic-meeting-key',
    )
    tok = runtime.specs[0]['env']['TINA_AUDIO_BRIDGE_TOKEN']
    payload = tok.rsplit('.', 1)[0]
    body = json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))
    expected_scope = 'u-' + hashlib.sha256(b'7').hexdigest()[:16]
    assert body['asr_scope'] == expected_scope

    # External third-party STT must NOT receive tenant asr_scope in the signed capability.
    monkeypatch.setenv('TRANSCRIPTION_SERVICE_URL', 'https://api.openai.com/v1/audio/transcriptions')
    monkeypatch.setenv('TRANSCRIPTION_SERVICE_TOKEN', 'sk-external')
    monkeypatch.setenv('TRANSCRIPTION_MODEL', 'whisper-1')
    repo2, runtime2 = InMemoryMeetingRepo(), FakeRuntimeClient()
    await request_bot(
        repo2, runtime2, user_id=7, platform='google_meet', native_meeting_id='scope-ext',
        transcribe_enabled=True, voice_agent_enabled=False, token_secret='synthetic-meeting-key',
    )
    tok2 = runtime2.specs[0]['env']['TINA_AUDIO_BRIDGE_TOKEN']
    payload2 = tok2.rsplit('.', 1)[0]
    body2 = json.loads(base64.urlsafe_b64decode(payload2 + '=' * (-len(payload2) % 4)))
    assert 'asr_scope' not in body2


async def test_audit_dismissed_voice_session_revoked_and_capability_bounds_enforced(monkeypatch):
    from meeting_api.bot_spawn.service import _should_bind_asr_scope

    monkeypatch.setenv('INTERNAL_API_SECRET', 'synthetic-internal-key')
    monkeypatch.setenv('TINA_LIVEKIT_AUDIO', '1')
    monkeypatch.setenv('LIVEKIT_AGENT_URL', 'http://agents:8090')
    monkeypatch.setenv('TRANSCRIPTION_SERVICE_URL', 'http://tinyasr:8000/v1/audio/transcriptions')
    monkeypatch.setenv('TRANSCRIPTION_MODEL', 'whisper-1')

    # External-domain TinyASR binds asr_scope when backend='tinyasr'
    assert _should_bind_asr_scope('https://asr.example.com/v1/audio/transcriptions', 'whisper-1', backend='tinyasr') is True
    assert _should_bind_asr_scope('https://api.openai.com/v1/audio/transcriptions', 'whisper-1', backend='custom') is False

    # issue_audio_capability enforces charset/URL/length bounds matching LiveKit verifier
    with pytest.raises(ValueError):
        issue_audio_capability(1, 's1', 'https://asr.example.com/v1?foo=bar', 'tok', 'whisper-1')
    with pytest.raises(ValueError):
        issue_audio_capability(1, 's1', 'https://asr.example.com/v1', 'tok', 'whisper-1', asr_scope='bad!!scope')

    # Dismissed voice bot session is revoked (409) by /permit even while meeting remains active
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()
    await request_bot(
        repo, runtime, user_id=7, platform='google_meet', native_meeting_id='dismiss-rev',
        transcribe_enabled=True, voice_agent_enabled=False, token_secret='synthetic-meeting-key',
    )
    env = runtime.specs[0]['env']
    inv = json.loads(env['BOT_CONFIG'])
    repo._meetings[1]['status'] = 'active'
    app = FastAPI()
    app.include_router(build_audio_router(repo))
    url = f"/bots/audio/1/{inv['connectionId']}/permit"
    headers = {'Authorization': 'Bearer ' + env['TINA_AUDIO_BRIDGE_TOKEN']}
    with TestClient(app) as client:
        assert client.get(url, headers=headers).status_code == 200
        repo._meetings[1]['data']['dismissed_bot_sessions'] = [inv['connectionId']]
        assert client.get(url, headers=headers).status_code == 409
