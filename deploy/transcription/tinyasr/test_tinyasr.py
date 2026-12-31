"""Unit tests for the TinyASR true-streaming WebSocket + HTTP ASR worker."""
from __future__ import annotations

import gzip
import hashlib
import io
import json
import sys
import wave
from pathlib import Path
from typing import Any, Sequence

import numpy as np
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))

import engine as tinyasr_engine  # noqa: E402
import server as tinyasr_server  # noqa: E402

TOKEN = 'test-tinyasr-token-0123456789abcdef0123456789'
DRAIN_KEY = 'test-tinyasr-drain-key-0123456789'


class FakeTinyAsrSession:
    def __init__(self, language: str, context: dict[str, Any] | None = None) -> None:
        self.language = language
        self.context = context
        self.pushed_samples = 0
        self.finished = False
        self.discarded = False
        self._emitted_commit = False

    def set_context(self, **kwargs: Any) -> None:
        self.context = kwargs

    def push(self, pcm: np.ndarray) -> list[dict[str, Any]]:
        self.pushed_samples += int(pcm.size)
        events: list[dict[str, Any]] = []
        if not self._emitted_commit and self.pushed_samples >= 16000:
            self._emitted_commit = True
            word = 'Xin' if self.language == 'vi' else 'Hello'
            events.append({'type': 'commit', 'words': [{'text': word, 'start': 0.1, 'end': 0.5}]})
            events.append({'type': 'eou', 'at': 0.9, 'p': 0.88})
        tail_word = 'chào' if self.language == 'vi' else 'world'
        events.append({
            'type': 'partial',
            'open': [{'text': tail_word, 'start': 0.55, 'end': 0.9}],
            'tail': [],
        })
        return events

    def finish(self) -> list[dict[str, Any]]:
        self.finished = True
        if self.language == 'vi':
            return [{
                'type': 'replace',
                'words': [
                    {'text': 'Xin', 'start': 0.1, 'end': 0.5},
                    {'text': 'chào', 'start': 0.55, 'end': 0.9},
                    {'text': 'mọi', 'start': 0.92, 'end': 1.1},
                    {'text': 'người.', 'start': 1.12, 'end': 1.4},
                ],
            }]
        return [{
            'type': 'replace',
            'words': [
                {'text': 'Hello', 'start': 0.1, 'end': 0.5},
                {'text': 'world.', 'start': 0.55, 'end': 0.95},
            ],
        }]

    def discard(self) -> None:
        self.discarded = True


class FakeTinyAsrRuntime:
    def __init__(self, detected_lang: str | None = 'vi', has_lid: bool = True) -> None:
        self._detected_lang = detected_lang
        self._has_lid = has_lid
        self.sessions: list[FakeTinyAsrSession] = []
        self.lid_calls = 0
        self.last_file_context: dict[str, Any] | None = None
        self.warmed = False
        self.closed = False

    @property
    def languages(self) -> tuple[str, ...]:
        return ('vi', 'en')

    @property
    def has_lid(self) -> bool:
        return self._has_lid

    @property
    def has_para(self) -> bool:
        return True

    @property
    def chunk_ms(self) -> int:
        return 320

    def detect_language(
        self,
        pcm: np.ndarray,
        candidates: Sequence[str] | None = None,
    ) -> tuple[str | None, float]:
        self.lid_calls += 1
        if self._detected_lang is None:
            return None, 0.0
        return self._detected_lang, 0.96

    def open_session(
        self,
        language: str,
        *,
        beam: int = 4,
        low_cpu: bool = False,
        context: dict[str, Any] | None = None,
    ) -> FakeTinyAsrSession:
        sess = FakeTinyAsrSession(language, context=context)
        self.sessions.append(sess)
        return sess

    def transcribe_file(
        self,
        pcm: np.ndarray,
        *,
        language: str = 'auto',
        beam: int = 4,
        context: dict[str, Any] | None = None,
        default_language: str = 'vi',
        candidates: Sequence[str] | None = None,
    ) -> tuple[str, list[dict[str, Any]]]:
        self.last_file_context = context
        lang = language if language != 'auto' else (self._detected_lang or default_language)
        if lang == 'en':
            return 'en', [
                {'text': 'Sprint', 'start': 0.05, 'end': 0.4},
                {'text': 'planning.', 'start': 0.45, 'end': 0.9},
            ]
        return 'vi', [
            {'text': 'Bắt', 'start': 0.05, 'end': 0.3},
            {'text': 'đầu', 'start': 0.32, 'end': 0.6},
            {'text': 'họp.', 'start': 0.65, 'end': 0.95},
        ]

    def warmup(self) -> None:
        self.warmed = True

    def close(self) -> None:
        self.closed = True


def _make_wav(seconds: float = 0.5, rate: int = 16000) -> bytes:
    buf = io.BytesIO()
    n = int(seconds * rate)
    samples = (np.sin(np.linspace(0, 20 * np.pi, n)) * 8000).astype('<i2').tobytes()
    with wave.open(buf, 'wb') as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(samples)
    return buf.getvalue()


def _pcm16_chunk(samples: int = 8000) -> bytes:
    return (np.ones(samples, dtype='<i2') * 1200).tobytes()


@pytest.fixture
def client_and_runtime(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv('TINA_TINYASR_TOKEN', TOKEN)
    monkeypatch.setenv('TINA_TINYASR_DRAIN_KEY', DRAIN_KEY)
    runtime = FakeTinyAsrRuntime(detected_lang='en')

    def _loader(_directory: Path) -> tinyasr_engine.TinyAsrEngine:
        return tinyasr_engine.TinyAsrEngine(runtime)

    app = tinyasr_server.create_app(load_engine=_loader, max_connections=2)
    with TestClient(app) as client:
        yield client, runtime


def test_discovery_endpoints(client_and_runtime):
    client, _ = client_and_runtime
    caps = client.get('/capabilities').json()
    assert caps['streaming'] is True
    assert caps['streaming_protocol'] == 'tinyasr-ws-v1'
    assert caps['streaming_path'] == '/v1/audio/stream'
    assert caps['word_timestamps'] is True
    assert caps['languages'] == ['vi', 'en']
    assert caps['language_detection'] is True
    assert caps['max_audio_seconds'] == 90
    assert caps['max_stream_seconds'] == 300

    health = client.get('/health').json()
    assert health['status'] == 'ok'
    assert health['streaming'] is True
    assert health['device'] == 'cpu'

    status = client.get('/status').json()
    assert status['model']['asr_model'] == tinyasr_engine.MODEL_ID
    assert status['streaming']['connections'] == 0
    assert status['streaming']['active_streams'] == 0

    models = client.get('/v1/models').json()
    ids = [row['id'] for row in models['data']]
    assert 'tinyasr' in ids
    assert tinyasr_engine.MODEL_ID in ids


def test_http_auth_and_transcribe_verbose_json(client_and_runtime):
    client, runtime = client_and_runtime
    wav = _make_wav(1.0)

    unauth = client.post('/v1/audio/transcriptions', files={'file': ('a.wav', wav, 'audio/wav')})
    assert unauth.status_code == 401

    headers = {'Authorization': f'Bearer {TOKEN}'}
    cw = client.post('/custom-words', headers=headers, json={'scope': 'u-test', 'words': ['TINA', 'Zipformer']})
    assert cw.status_code == 200
    assert cw.json()['total_custom_words'] == 2

    resp = client.post(
        '/v1/audio/transcriptions',
        headers=headers,
        files={'file': ('a.wav', wav, 'audio/wav')},
        data={'model': 'tinyasr', 'response_format': 'verbose_json'},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body['language'] == 'en'
    assert body['text'] == 'Sprint planning.'
    assert len(body['segments']) == 1
    assert body['segments'][0]['words'][0]['word'] == 'Sprint'
    assert runtime.last_file_context is not None
    assert 'Zipformer' in (runtime.last_file_context.get('caption') or '')

    warm = client.post('/warmup', headers=headers)
    assert warm.status_code == 200
    assert runtime.warmed is True


def test_ws_rejects_missing_or_wrong_token(client_and_runtime):
    client, _ = client_and_runtime
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect('/v1/audio/stream'):
            pass
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect('/v1/audio/stream', headers={'Authorization': 'Bearer wrong'}):
            pass
    # Direct browser/Node subprotocol auth (`bearer.<token>`) succeeds and negotiates `tinyasr-ws-v1`.
    with client.websocket_connect('/v1/audio/stream', subprotocols=['tinyasr-ws-v1', f'bearer.{TOKEN}']) as ws:
        ready = ws.receive_json()
        assert ready['type'] == 'ready'
        assert ready['protocol'] == 'tinyasr-ws-v1'


def test_ws_true_streaming_explicit_language_and_multiplex(client_and_runtime):
    client, runtime = client_and_runtime
    headers = {'Authorization': f'Bearer {TOKEN}'}
    origin_ms = 1_700_000_000_000

    with client.websocket_connect('/v1/audio/stream', headers=headers) as ws:
        ready = ws.receive_json()
        assert ready['type'] == 'ready'
        assert ready['protocol'] == 'tinyasr-ws-v1'

        ws.send_json({'type': 'start', 'stream': 'ch-0:1', 'language': 'vi', 'origin_ms': origin_ms})
        ws.send_json({'type': 'start', 'stream': 'ch-1:1', 'language': 'en', 'origin_ms': origin_ms + 500})

        # Send 0.5s then 0.5s to ch-0:1 -> triggers partial, then commit + eou + partial
        ws.send_bytes(tinyasr_server.encode_audio_frame('ch-0:1', _pcm16_chunk(8000), ts_ms=origin_ms))
        ev1 = ws.receive_json()
        assert ev1['type'] == 'partial'
        assert ev1['stream'] == 'ch-0:1'
        assert ev1['language'] == 'vi'
        assert ev1['words'][0]['start_ms'] == origin_ms + 550

        ws.send_bytes(tinyasr_server.encode_audio_frame('ch-0:1', _pcm16_chunk(8000), ts_ms=origin_ms + 500))
        ev_commit = ws.receive_json()
        ev_eou = ws.receive_json()
        ev_partial2 = ws.receive_json()
        assert ev_commit['type'] == 'commit'
        assert ev_commit['text'] == 'Xin'
        assert ev_commit['words'][0]['start_ms'] == origin_ms + 100
        assert ev_eou['type'] == 'eou'
        assert ev_eou['at_ms'] == origin_ms + 900
        assert ev_partial2['type'] == 'partial'
        assert ev_partial2['text'] == 'Xin chào'

        # Interleave ch-1:1 in English on the same WebSocket
        ws.send_bytes(tinyasr_server.encode_audio_frame('ch-1:1', _pcm16_chunk(16000), ts_ms=origin_ms + 500))
        en_commit = ws.receive_json()
        en_eou = ws.receive_json()
        en_partial = ws.receive_json()
        assert en_commit['stream'] == 'ch-1:1'
        assert en_commit['language'] == 'en'
        assert en_commit['text'] == 'Hello'
        assert en_eou['stream'] == 'ch-1:1'
        assert en_partial['text'] == 'Hello world'

        # End ch-0:1 -> runs beam=4 second-pass replace and emits final
        ws.send_json({'type': 'end', 'stream': 'ch-0:1'})
        final_vi = ws.receive_json()
        assert final_vi['type'] == 'final'
        assert final_vi['stream'] == 'ch-0:1'
        assert final_vi['replaced'] is True
        assert final_vi['text'] == 'Xin chào mọi người.'
        assert len(final_vi['words']) == 4

        # Drain must return 409 while WS is active
        drain_busy = client.post('/internal/drain', headers={'X-ASR-Control-Key': DRAIN_KEY}, json={'draining': True})
        assert drain_busy.status_code == 409

    assert runtime.sessions[0].finished is True
    # ch-1:1 was never ended before disconnect -> discarded cleanly without finish()
    assert runtime.sessions[1].discarded is True
    assert runtime.sessions[1].finished is False

    status = client.get('/status').json()
    assert status['streaming']['connections'] == 0
    assert status['streaming']['active_streams'] == 0


def test_ws_auto_language_detection_replays_buffered_audio(client_and_runtime):
    client, runtime = client_and_runtime
    headers = {'Authorization': f'Bearer {TOKEN}'}
    origin_ms = 1_700_000_010_000

    with client.websocket_connect('/v1/audio/stream', headers=headers) as ws:
        assert ws.receive_json()['type'] == 'ready'
        # Auto-start stream on first binary frame (default language='auto')
        # First 0.6s -> still buffering for LID (< 1.2s)
        ws.send_bytes(tinyasr_server.encode_audio_frame('csrc-7:1', _pcm16_chunk(9600), ts_ms=origin_ms))
        ws.send_json({'type': 'ping', 'ts': 42})
        assert ws.receive_json() == {'type': 'pong', 'ts': 42}
        assert runtime.lid_calls == 0

        # Next 0.8s (total 1.4s >= 1.2s) -> runs tinylid, opens 'en', replays all 1.4s!
        ws.send_bytes(tinyasr_server.encode_audio_frame('csrc-7:1', _pcm16_chunk(12800), ts_ms=origin_ms + 600))
        received = [ws.receive_json()]
        # Drain until we see commit + partial from replay
        ws.send_json({'type': 'end', 'stream': 'csrc-7:1'})
        while received[-1]['type'] != 'final':
            received.append(ws.receive_json())

        assert runtime.lid_calls == 1
        assert runtime.sessions[0].language == 'en'
        assert runtime.sessions[0].pushed_samples == 9600 + 12800
        assert received[-1]['type'] == 'final'
        assert received[-1]['language'] == 'en'
        assert received[-1]['text'] == 'Hello world.'


def test_ws_otr_discard_never_runs_finish_or_emits_transcript(client_and_runtime):
    client, runtime = client_and_runtime
    headers = {'Authorization': f'Bearer {TOKEN}'}

    with client.websocket_connect('/v1/audio/stream', headers=headers) as ws:
        assert ws.receive_json()['type'] == 'ready'
        ws.send_json({'type': 'start', 'stream': 'ch-0:9', 'language': 'vi', 'origin_ms': 1_700_000_000_000})
        ws.send_bytes(tinyasr_server.encode_audio_frame('ch-0:9', _pcm16_chunk(4000), ts_ms=1_700_000_000_000))
        assert ws.receive_json()['type'] == 'partial'

        # OTR engaged -> discard everything immediately
        ws.send_json({'type': 'discard', 'stream': '*'})
        ack = ws.receive_json()
        assert ack == {'type': 'discarded', 'stream': '*'}
        assert runtime.sessions[0].discarded is True
        assert runtime.sessions[0].finished is False


def test_install_models_checksum_and_gzip_bound(tmp_path: Path):
    import importlib.util

    spec = importlib.util.spec_from_file_location('install_models', HERE / 'install-models.py')
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    raw_payload = b'TINYASR_MODEL_BYTES' * 100
    gz_path = tmp_path / 'sample.tzf.gz'
    with gzip.open(gz_path, 'wb') as gz:
        gz.write(raw_payload)
    gz_sha = hashlib.sha256(gz_path.read_bytes()).hexdigest()

    manifest = {
        'models': {
            'repo': 'TelegramMessenger/TinyASR',
            'revision': 'main',
            'files': {
                'models/sample.tzf.gz': {
                    'output': 'sample.tzf',
                    'sha256': gz_sha,
                    'size': gz_path.stat().st_size,
                    'max_uncompressed_bytes': len(raw_payload) + 64,
                }
            },
        }
    }
    out = mod.install_assets(tmp_path, manifest=manifest)
    assert (tmp_path / 'sample.tzf').read_bytes() == raw_payload
    assert not gz_path.exists()
    assert 'sample.tzf' in out

    # Oversized decompression bomb is rejected cleanly
    big_gz = tmp_path / 'bomb.tzf.gz'
    with gzip.open(big_gz, 'wb') as gz:
        gz.write(b'A' * 4096)
    with pytest.raises(ValueError, match='exceeds bound'):
        mod._decompress_bounded(big_gz, tmp_path / 'bomb.tzf', max_uncompressed_bytes=512)

    # Path traversal / non-HTTPS scheme rejected
    with pytest.raises(ValueError, match='Invalid remote_rel'):
        mod.install_assets(
            tmp_path,
            manifest={
                'models': {
                    'repo': 'TelegramMessenger/TinyASR',
                    'revision': 'main',
                    'files': {'../escape.gz': {'output': 'x.tzf', 'sha256': '0' * 64, 'size': 10, 'max_uncompressed_bytes': 100}},
                }
            },
        )
    with pytest.raises(ValueError, match='https://'):
        mod._download_verified_gz('file:///etc/passwd', tmp_path / 'x.gz', '0' * 64, 1024)


def test_ws_bad_origin_ms_does_not_kill_socket_and_context_score_sanitized(client_and_runtime):
    client, _ = client_and_runtime
    headers = {'Authorization': f'Bearer {TOKEN}'}

    # NaN / bool context scores sanitize to default 1.5
    ctx_nan = tinyasr_engine._merge_context(None, {'title': 'Standup', 'score': float('nan')})
    ctx_bool = tinyasr_engine._merge_context(None, {'title': 'Standup', 'score': True})
    assert ctx_nan is not None and ctx_nan['score'] == 1.5
    assert ctx_bool is not None and ctx_bool['score'] == 1.5

    with client.websocket_connect('/v1/audio/stream', headers=headers) as ws:
        assert ws.receive_json()['type'] == 'ready'
        ws.send_json({'type': 'start', 'stream': 'ch-0:1', 'origin_ms': 'not-a-number'})
        err1 = ws.receive_json()
        assert err1['type'] == 'error' and err1['code'] == 'bad_origin_ms'

        ws.send_json({'type': 'start', 'stream': 'ch-0:1', 'origin_ms': -5})
        err2 = ws.receive_json()
        assert err2['type'] == 'error' and err2['code'] == 'bad_origin_ms'

        # Socket stays alive and serves subsequent valid requests
        ws.send_json({'type': 'ping', 'ts': 99})
        assert ws.receive_json() == {'type': 'pong', 'ts': 99}

        # BCP-47 locale codes normalize to base language cleanly
        assert tinyasr_engine.normalize_language('vi-VN', ('vi', 'en')) == 'vi'
        assert tinyasr_engine.normalize_language('en_US', ('vi', 'en')) == 'en'
        ws.send_json({'type': 'config', 'language': 'vi-VN'})
        assert ws.receive_json() == {'type': 'configured', 'language': 'vi'}

        # Unknown stream `end` carries unknown_stream=True so client preserves its streamed draft
        ws.send_json({'type': 'end', 'stream': 'never-started'})
        unk = ws.receive_json()
        assert unk['type'] == 'final' and unk['unknown_stream'] is True


def test_ws_tracks_last_activity_ms_and_turn_limit_rotates_without_error(client_and_runtime, monkeypatch):
    client, _ = client_and_runtime
    headers = {'Authorization': f'Bearer {TOKEN}'}
    monkeypatch.setattr(tinyasr_engine, 'MAX_STREAM_SAMPLES', 8000)

    with client.websocket_connect('/v1/audio/stream', headers=headers) as ws:
        assert ws.receive_json()['type'] == 'ready'
        ws.send_json({'type': 'start', 'stream': 'ch-0:1', 'language': 'vi', 'origin_ms': 1_700_000_000_000})
        ws.send_bytes(tinyasr_server.encode_audio_frame('ch-0:1', _pcm16_chunk(8000), ts_ms=1_700_000_000_000))
        assert ws.receive_json()['type'] == 'partial'

        # Next frame exceeds MAX_STREAM_SAMPLES -> auto-finalizes with rotated=True and emits NO error frame
        ws.send_bytes(tinyasr_server.encode_audio_frame('ch-0:1', _pcm16_chunk(4000), ts_ms=1_700_000_000_500))
        rot = ws.receive_json()
        assert rot['type'] == 'final'
        assert rot['rotated'] is True
        assert rot['reason'] == 'turn_limit'

        # Verify no trailing error frame was queued by sending a ping immediately
        ws.send_json({'type': 'ping', 'ts': 7})
        assert ws.receive_json() == {'type': 'pong', 'ts': 7}

    status = client.get('/status').json()
    assert status['streaming']['connections'] == 0
    assert status['streaming']['last_activity_ms'] > 0

    # Round-4 P2-2: /health returns 503 when engine is unavailable (e.g. during shutdown)
    saved_engine = client.app.state.engine
    client.app.state.engine = None
    try:
        assert client.get('/health').status_code == 503
    finally:
        client.app.state.engine = saved_engine


def test_format_words_text_preserves_space_after_paragraph_break_with_join():
    words = [
        {'text': '\n\n', 'join': True},
        {'text': 'tố'},
        {'text': 'cáo.'},
        {'text': '\n\n', 'join': True},
        {'text': 'Vậy', 'join': True},
        {'text': 'mà'},
        {'text': 'anti'},
        {'text': '-gravity', 'join': True},
        {'text': '\n', 'join': True},
        {'text': 'bà'},
        {'text': 'ta.'},
        {'text': '\n\n', 'join': True},
        {'text': 'Theo', 'join': True},
        {'text': '\n\n', 'join': True},
        {'text': '...', 'join': True},
        {'text': '\n\n', 'join': True},
    ]
    assert tinyasr_engine.format_words_text(words) == 'tố cáo. Vậy mà anti-gravity bà ta. Theo...'
