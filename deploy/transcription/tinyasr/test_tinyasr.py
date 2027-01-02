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
        data={'model': 'tinyasr', 'response_format': 'verbose_json', 'scope': 'u-test'},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body['language'] == 'en'
    assert body['text'] == 'Sprint planning.'
    assert len(body['segments']) == 1
    assert body['segments'][0]['words'][0]['word'] == 'Sprint'
    assert runtime.last_file_context is not None
    assert 'Zipformer' in (runtime.last_file_context.get('caption') or '')

    # Cross-tenant isolation: unscoped and another tenant's scope MUST NOT see u-test's custom words.
    resp_unscoped = client.post(
        '/v1/audio/transcriptions',
        headers=headers,
        files={'file': ('a.wav', wav, 'audio/wav')},
        data={'model': 'tinyasr', 'response_format': 'json'},
    )
    assert resp_unscoped.status_code == 200
    assert 'Zipformer' not in ((runtime.last_file_context or {}).get('caption') or '')

    resp_other = client.post(
        '/v1/audio/transcriptions',
        headers={**headers, 'X-TINA-ASR-Scope': 'u-other'},
        files={'file': ('a.wav', wav, 'audio/wav')},
        data={'model': 'tinyasr', 'response_format': 'json'},
    )
    assert resp_other.status_code == 200
    assert 'Zipformer' not in ((runtime.last_file_context or {}).get('caption') or '')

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


class _ConfigurableLidRuntime(FakeTinyAsrRuntime):
    def __init__(
        self,
        lid_results: list[tuple[str | None, float]],
        *,
        empty_en_finish: bool = False,
    ) -> None:
        super().__init__(detected_lang='vi', has_lid=True)
        self._lid_results = list(lid_results)
        self._empty_en_finish = empty_en_finish

    def detect_language(
        self,
        pcm: np.ndarray,
        candidates: Sequence[str] | None = None,
    ) -> tuple[str | None, float]:
        self.lid_calls += 1
        if len(self._lid_results) > 1:
            return self._lid_results.pop(0)
        return self._lid_results[0]

    def open_session(
        self,
        language: str,
        *,
        beam: int = 4,
        low_cpu: bool = False,
        context: dict[str, Any] | None = None,
    ) -> FakeTinyAsrSession:
        if self._empty_en_finish and language == 'en':
            sess = _EmptyPartialOnlySession(language, context=context)
            self.sessions.append(sess)
            return sess
        return super().open_session(language, beam=beam, low_cpu=low_cpu, context=context)


class _EmptyPartialOnlySession(FakeTinyAsrSession):
    """Simulates English decoder emitting unstable partials on Vietnamese speech and empty finish."""

    def push(self, pcm: np.ndarray) -> list[dict[str, Any]]:
        self.pushed_samples += int(pcm.size)
        return [{'type': 'partial', 'open': [{'text': 'phantom', 'start': 0.1, 'end': 0.4}], 'tail': []}]

    def finish(self) -> list[dict[str, Any]]:
        self.finished = True
        return []


def test_low_confidence_lid_waits_and_falls_back_to_default_language():
    # Mirrors Meeting #127 opening: tinyLID guesses ('en', 0.017..0.128) across 1.2..2.0s.
    rt = _ConfigurableLidRuntime([('en', 0.017), ('en', 0.037), ('en', 0.128)])
    eng = tinyasr_engine.TinyAsrEngine(rt, default_language='vi', lid_min_confidence=0.50)
    turn = eng.create_turn('ch-0:1', origin_ms=1_700_000_000_000, language='auto')

    # Feed 1.5s: below MAX_LID_SAMPLES (2.0s), low-confidence 'en' must NOT open an 'en' session.
    chunk = np.full(8000, 0.05, dtype=np.float32)  # 0.5s
    assert turn.push(chunk) == []
    assert turn.push(chunk) == []
    assert turn.push(chunk) == []  # 1.5s -> lid #1 ('en', 0.017) rejected
    assert rt.sessions == []

    # Feed to 2.0s (>= MAX_LID_SAMPLES): still below 0.50 -> falls back cleanly to default 'vi'.
    events = turn.push(chunk)
    assert len(rt.sessions) == 1
    assert rt.sessions[0].language == 'vi'
    assert any(ev['type'] == 'commit' and ev['language'] == 'vi' for ev in events)

    final_ev = [ev for ev in turn.end() if ev['type'] == 'final'][0]
    assert final_ev['language'] == 'vi'
    assert 'Xin chào' in final_ev['text']

    # HTTP transcribe() applies the same confidence floor (low-conf 'en' -> falls back to 'vi').
    res = eng.transcribe(_make_wav(1.5), language='auto')
    assert res['language'] == 'vi'
    assert 'Bắt đầu họp.' in res['text']


def test_ws_session_stickiness_preserves_confident_language_across_low_conf_turns(monkeypatch: pytest.MonkeyPatch):
    # Turn 1: confident English (0.88) -> sets sticky='en'.
    # Turn 2: weak LID ('vi', 0.12) -> falls back to sticky 'en' instead of default 'vi'.
    # After OTR discard '*', stickiness resets -> Turn 3 weak LID falls back to default 'vi'.
    monkeypatch.setenv('TINA_TINYASR_TOKEN', TOKEN)
    monkeypatch.setenv('TINA_TINYASR_DRAIN_KEY', DRAIN_KEY)
    rt = _ConfigurableLidRuntime([('en', 0.88), ('vi', 0.12)])
    eng = tinyasr_engine.TinyAsrEngine(rt, default_language='vi', lid_min_confidence=0.50)
    app = tinyasr_server.create_app(load_engine=lambda _dir: eng, max_connections=2)
    headers = {'Authorization': f'Bearer {TOKEN}'}

    with TestClient(app) as client:
        with client.websocket_connect('/v1/audio/stream', headers=headers) as ws:
            assert ws.receive_json()['type'] == 'ready'

            # Turn 1: confident 'en'
            ws.send_json({'type': 'start', 'stream': 'ch-0:1', 'language': 'auto', 'origin_ms': 1_700_000_000_000})
            for i in range(3):
                ws.send_bytes(tinyasr_server.encode_audio_frame('ch-0:1', _pcm16_chunk(8000), ts_ms=1_700_000_000_000 + i * 500))
            ws.send_json({'type': 'end', 'stream': 'ch-0:1'})
            t1_final = None
            while t1_final is None:
                ev = ws.receive_json()
                if ev['type'] == 'final':
                    t1_final = ev
            assert t1_final['language'] == 'en'
            assert 'Hello world.' in t1_final['text']

            # Turn 2: short turn (<1.2s) with low-conf LID -> uses sticky 'en'
            ws.send_json({'type': 'start', 'stream': 'ch-0:2', 'language': 'auto', 'origin_ms': 1_700_000_010_000})
            ws.send_bytes(tinyasr_server.encode_audio_frame('ch-0:2', _pcm16_chunk(8000), ts_ms=1_700_000_010_000))
            ws.send_json({'type': 'end', 'stream': 'ch-0:2'})
            t2_final = None
            while t2_final is None:
                ev = ws.receive_json()
                if ev['type'] == 'final':
                    t2_final = ev
            assert t2_final['language'] == 'en'

            # OTR discard '*' clears sticky language
            ws.send_json({'type': 'discard', 'stream': '*'})
            assert ws.receive_json() == {'type': 'discarded', 'stream': '*'}

            # Turn 3: weak LID now falls back to engine default 'vi'
            ws.send_json({'type': 'start', 'stream': 'ch-0:3', 'language': 'auto', 'origin_ms': 1_700_000_020_000})
            ws.send_bytes(tinyasr_server.encode_audio_frame('ch-0:3', _pcm16_chunk(8000), ts_ms=1_700_000_020_000))
            ws.send_json({'type': 'end', 'stream': 'ch-0:3'})
            t3_final = None
            while t3_final is None:
                ev = ws.receive_json()
                if ev['type'] == 'final':
                    t3_final = ev
            assert t3_final['language'] == 'vi'


def test_self_heal_recovers_empty_non_fallback_auto_turn_and_otr_discard_never_recovers():
    # Turn 1: LID falsely crosses 0.50 as 'en' (0.55), 'en' session emits only partial & empty finish ->
    # self-heal re-runs in fallback 'vi' and recovers full transcript.
    rt = _ConfigurableLidRuntime([('en', 0.55)], empty_en_finish=True)
    eng = tinyasr_engine.TinyAsrEngine(rt, default_language='vi', lid_min_confidence=0.50)
    turn = eng.create_turn('ch-0:1', origin_ms=1_700_000_000_000, language='auto')

    voiced = np.full(8000, 0.05, dtype=np.float32)  # 0.5s voiced
    for _ in range(4):  # 2.0s total -> opens 'en' at 1.5s
        turn.push(voiced)
    assert rt.sessions[0].language == 'en'

    end_events = turn.end()
    final_ev = [ev for ev in end_events if ev['type'] == 'final'][0]
    assert final_ev['language'] == 'vi'
    assert final_ev['recovered_language'] is True
    assert final_ev['replaced'] is True
    assert 'Xin chào' in final_ev['text']
    assert turn._heal_chunks == []

    # Turn 2: OTR discard scrubs heal buffer and NEVER opens recovery session.
    rt2 = _ConfigurableLidRuntime([('en', 0.55)], empty_en_finish=True)
    eng2 = tinyasr_engine.TinyAsrEngine(rt2, default_language='vi', lid_min_confidence=0.50)
    turn2 = eng2.create_turn('ch-0:2', origin_ms=1_700_000_005_000, language='auto')
    for _ in range(4):
        turn2.push(voiced)
    assert len(rt2.sessions) == 1
    assert turn2._heal_samples > 0
    turn2.discard()
    assert turn2._heal_chunks == []
    assert turn2._heal_samples == 0
    assert turn2.end() == []
    assert len(rt2.sessions) == 1


def test_real_english_commit_clears_heal_buffer_immediately():
    rt = _ConfigurableLidRuntime([('en', 0.92)], empty_en_finish=False)
    eng = tinyasr_engine.TinyAsrEngine(rt, default_language='vi', lid_min_confidence=0.50)
    turn = eng.create_turn('ch-0:1', origin_ms=1_700_000_000_000, language='auto')
    voiced = np.full(8000, 0.05, dtype=np.float32)
    for _ in range(3):  # 1.5s -> opens 'en', FakeTinyAsrSession emits commit at >=16000 samples
        turn.push(voiced)
    assert rt.sessions[0].language == 'en'
    assert turn._heal_active is False
    assert turn._heal_chunks == []
    final_ev = [ev for ev in turn.end() if ev['type'] == 'final'][0]
    assert final_ev['language'] == 'en'
    assert 'recovered_language' not in final_ev


def test_vietnamese_diacritics_verify_sticky_and_speed_up_next_turn_lid(monkeypatch: pytest.MonkeyPatch):
    # Turn 1: weak LID ('en', 0.08) -> falls back to 'vi', finishes with Vietnamese diacritics
    # ("Xin chào mọi người.") -> verifies sticky='vi' even though LID prob was <0.60!
    # Turn 2: opens 'vi' immediately at 1.5s (<= 1.2s threshold) and resists weak 'en' (0.55 < 0.60).
    monkeypatch.setenv('TINA_TINYASR_TOKEN', TOKEN)
    monkeypatch.setenv('TINA_TINYASR_DRAIN_KEY', DRAIN_KEY)
    rt = _ConfigurableLidRuntime([('en', 0.08), ('en', 0.09), ('en', 0.55)])
    eng = tinyasr_engine.TinyAsrEngine(rt, default_language='vi', lid_min_confidence=0.50)
    app = tinyasr_server.create_app(load_engine=lambda _dir: eng, max_connections=2)
    headers = {'Authorization': f'Bearer {TOKEN}'}

    with TestClient(app) as client:
        with client.websocket_connect('/v1/audio/stream', headers=headers) as ws:
            assert ws.receive_json()['type'] == 'ready'

            # Turn 1 (2.0s) -> falls back to 'vi', final has 4 Vietnamese diacritics -> sets sticky='vi'
            ws.send_json({'type': 'start', 'stream': 'ch-0:1', 'language': 'auto', 'origin_ms': 1_700_000_000_000})
            for i in range(4):
                ws.send_bytes(tinyasr_server.encode_audio_frame('ch-0:1', _pcm16_chunk(8000), ts_ms=1_700_000_000_000 + i * 500))
            ws.send_json({'type': 'end', 'stream': 'ch-0:1'})
            t1_final = None
            while t1_final is None:
                ev = ws.receive_json()
                if ev['type'] == 'final':
                    t1_final = ev
            assert t1_final['language'] == 'vi'

            # Turn 2: only 1.5s fed -> sticky_established cuts max LID wait to 1.2s AND rejects ('en', 0.55)
            ws.send_json({'type': 'start', 'stream': 'ch-0:2', 'language': 'auto', 'origin_ms': 1_700_000_010_000})
            for i in range(3):
                ws.send_bytes(tinyasr_server.encode_audio_frame('ch-0:2', _pcm16_chunk(8000), ts_ms=1_700_000_010_000 + i * 500))
            # Must ALREADY emit live partial/commit at 1.5s without waiting for 2.0s or end!
            ev2 = ws.receive_json()
            assert ev2['type'] in ('commit', 'partial')
            assert ev2['language'] == 'vi'
            ws.send_json({'type': 'end', 'stream': 'ch-0:2'})
            t2_final = None
            while t2_final is None:
                ev = ws.receive_json()
                if ev['type'] == 'final':
                    t2_final = ev
            assert t2_final['language'] == 'vi'


def test_midturn_hotswap_switches_silent_en_to_vi_at_6s_and_replace_emits_commit():
    # LID initially picks ('en', 0.55), then at 6s re-check sees ('vi', 0.72) while 'en' had 0 commits ->
    # hot-swaps live mid-turn to 'vi' and emits 'vi' commits before end().
    rt = _ConfigurableLidRuntime([('en', 0.55), ('vi', 0.72)], empty_en_finish=True)
    eng = tinyasr_engine.TinyAsrEngine(rt, default_language='vi', lid_min_confidence=0.50)
    turn = eng.create_turn('ch-0:1', origin_ms=1_700_000_000_000, language='auto')

    voiced = np.full(8000, 0.05, dtype=np.float32)  # 0.5s
    hotswap_events: list[dict[str, Any]] = []
    for i in range(12):  # 6.0s total
        evs = turn.push(voiced)
        if i == 11:
            hotswap_events = evs
    assert len(rt.sessions) == 2
    assert rt.sessions[0].language == 'en' and rt.sessions[0].discarded is True
    assert rt.sessions[1].language == 'vi'
    assert turn.language == 'vi'
    assert turn._heal_active is False and turn._heal_chunks == []
    assert any(ev['type'] == 'commit' and ev['language'] == 'vi' for ev in hotswap_events)

    # Mid-turn replace emits a commit event with replaced=True immediately
    replace_out = turn._translate_events_locked([{'type': 'replace', 'words': [{'text': 'Xin'}, {'text': 'chào.'}]}])
    assert len(replace_out) == 1
    assert replace_out[0]['type'] == 'commit'
    assert replace_out[0]['replaced'] is True
    assert replace_out[0]['text'] == 'Xin chào.'


def test_curated_custom_words_loaded_and_merged_with_turn_context():
    base_words = tinyasr_engine.load_custom_words()
    assert 'Claude' in base_words
    assert 'Codex' in base_words
    assert 'Antigravity' in base_words
    assert 'TINA' in base_words
    # Excludes 2-letter acronyms and Vietnamese-homophone words
    for forbidden in ('PR', 'CI', 'CD', 'S3', 'Meet', 'Teams', 'Zoom', 'Slack'):
        assert forbidden not in base_words

    rt = FakeTinyAsrRuntime(detected_lang='vi')
    eng = tinyasr_engine.TinyAsrEngine(rt, base_custom_words=base_words, context_score=1.5)
    eng.set_extra_custom_words(['Guland', 'BYD'], scope='user-2')
    turn = eng.create_turn(
        'ch-0:1',
        origin_ms=1_700_000_000_000,
        language='vi',
        context={'title': 'Sprint Planning', 'caption': 'Khách hàng Acme'},
        scope='user-2',
    )
    ctx = rt.sessions[0].context
    assert ctx is not None
    assert ctx['title'] == 'Sprint Planning'
    assert ctx['score'] == 1.5
    # Turn caption takes top priority, followed by dynamic custom words, then base curated words
    cap = ctx['caption']
    assert cap.startswith('Khách hàng Acme, Guland, BYD,')
    assert 'Claude' in cap and len(cap) <= 2048

    # Over-2048 caption truncates cleanly at comma boundary (never mid-word)
    long_terms = ', '.join(f'LongTermName{i:03d}' for i in range(200))
    merged = tinyasr_engine._merge_context(long_terms, None)
    assert merged is not None
    assert len(merged['caption']) <= 2048
    assert merged['caption'].split(', ')[-1].startswith('LongTermName')
    assert len(merged['caption'].split(', ')[-1]) == len('LongTermName000')


def test_quiet_6s_still_retries_hotswap_when_voiced_audio_arrives():
    # First 6s is quiet (rms < 0.005) so hot-swap defers instead of permanently disabling;
    # at 8s voiced speech arrives and hot-swap switches live from silent 'en' to 'vi'.
    rt = _ConfigurableLidRuntime([('en', 0.55), ('vi', 0.75)], empty_en_finish=True)
    eng = tinyasr_engine.TinyAsrEngine(rt, default_language='vi', lid_min_confidence=0.50)
    turn = eng.create_turn('ch-0:1', origin_ms=1_700_000_000_000, language='auto')

    quiet = np.full(8000, 0.001, dtype=np.float32)  # 0.5s quiet
    voiced = np.full(8000, 0.08, dtype=np.float32)  # 0.5s loud
    for _ in range(12):  # 6.0s quiet -> defers hot-swap
        turn.push(quiet)
    assert len(rt.sessions) == 1 and rt.sessions[0].language == 'en'
    assert turn._heal_hotswap_checked is False

    hotswap_evs: list[dict[str, Any]] = []
    for _ in range(4):  # +2.0s voiced -> reaches 8.0s retry and hot-swaps to 'vi'
        hotswap_evs = turn.push(voiced)
    assert len(rt.sessions) == 2 and rt.sessions[1].language == 'vi'
    assert turn.language == 'vi'
    assert any(ev['type'] == 'commit' and ev['language'] == 'vi' for ev in hotswap_evs)


def test_ws_custom_words_strictly_isolated_per_scope_and_lru_bounded(client_and_runtime):
    client, runtime = client_and_runtime
    headers = {'Authorization': f'Bearer {TOKEN}'}
    assert client.post('/custom-words', headers=headers, json={'scope': 'u-alpha', 'words': ['SecretAlpha']}).status_code == 200
    assert client.post('/custom-words', headers=headers, json={'scope': 'u-beta', 'words': ['SecretBeta']}).status_code == 200

    with client.websocket_connect('/v1/audio/stream', subprotocols=['tinyasr-ws-v1', f'bearer.{TOKEN}']) as ws:
        assert ws.receive_json()['type'] == 'ready'
        ws.send_json({'type': 'config', 'language': 'vi', 'scope': 'u-alpha'})
        cfg = ws.receive_json()
        assert cfg['type'] == 'configured' and cfg['scope'] == 'u-alpha'
        ws.send_json({'type': 'start', 'stream': 's-alpha', 'origin_ms': 1_700_000_000_000})
        ws.send_json({'type': 'start', 'stream': 's-beta', 'origin_ms': 1_700_000_000_000, 'scope': 'u-beta'})
        ws.send_json({'type': 'start', 'stream': 's-none', 'origin_ms': 1_700_000_000_000, 'scope': None})
        ws.send_json({'type': 'end', 'stream': 's-alpha'})
        ws.receive_json()
        ws.send_json({'type': 'end', 'stream': 's-beta'})
        ws.receive_json()
        ws.send_json({'type': 'end', 'stream': 's-none'})
        ws.receive_json()

    captions = [((s.context or {}).get('caption') or '') for s in runtime.sessions[-3:]]
    assert 'SecretAlpha' in captions[0] and 'SecretBeta' not in captions[0]
    assert 'SecretBeta' in captions[1] and 'SecretAlpha' not in captions[1]
    assert 'SecretAlpha' not in captions[2] and 'SecretBeta' not in captions[2]

    # LRU eviction bounds _custom_words_by_scope to MAX_CUSTOM_WORD_SCOPES.
    eng = tinyasr_engine.TinyAsrEngine(FakeTinyAsrRuntime(), base_custom_words=[])
    for i in range(tinyasr_engine.MAX_CUSTOM_WORD_SCOPES + 10):
        eng.set_extra_custom_words([f'Term{i}'], scope=f'u-{i}')
    assert len(eng._custom_words_by_scope) == tinyasr_engine.MAX_CUSTOM_WORD_SCOPES
    assert 'u-0' not in eng._custom_words_by_scope
    assert f'u-{tinyasr_engine.MAX_CUSTOM_WORD_SCOPES + 9}' in eng._custom_words_by_scope


def test_r2_p2_2_ws_scope_validation_and_atomic_control_frames(client_and_runtime):
    from starlette.websockets import WebSocketDisconnect

    client, runtime = client_and_runtime
    headers = {'Authorization': f'Bearer {TOKEN}'}
    assert client.post('/custom-words', headers=headers, json={'scope': 'u-alpha', 'words': ['AlphaToken']}).status_code == 200

    # Non-ASCII scope is rejected cleanly.
    assert client.post('/custom-words', headers=headers, json={'scope': 'u-việt', 'words': ['Bad']}).status_code == 422

    # Invalid ?scope= query param closes WS with 1008 before emitting ready and must NOT leak a WS slot.
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect('/v1/audio/stream?scope=bad!!', subprotocols=['tinyasr-ws-v1', f'bearer.{TOKEN}']) as ws:
            ws.receive_json()
    assert exc_info.value.code == 1008
    assert client.get('/status').json()['streaming']['connections'] == 0

    # Partially invalid config frame must NOT mutate existing conn_lang / conn_scope.
    with client.websocket_connect('/v1/audio/stream?scope=u-alpha', subprotocols=['tinyasr-ws-v1', f'bearer.{TOKEN}']) as ws:
        assert ws.receive_json()['type'] == 'ready'
        ws.send_json({'type': 'config', 'language': 'vi', 'scope': 'u-alpha'})
        cfg = ws.receive_json()
        assert cfg['type'] == 'configured' and cfg['language'] == 'vi' and cfg['scope'] == 'u-alpha'

        # Bad scope alongside valid language must leave conn_lang and conn_scope untouched.
        ws.send_json({'type': 'config', 'language': 'en', 'scope': 'u-việt'})
        err = ws.receive_json()
        assert err['type'] == 'error' and err['code'] == 'bad_scope'

        # Start turn without overrides inherits untouched (vi, u-alpha).
        ws.send_json({'type': 'start', 'stream': 's-keep', 'origin_ms': 1_700_000_000_000})
        ws.send_json({'type': 'end', 'stream': 's-keep'})
        fin = ws.receive_json()
        assert fin['type'] == 'final' and fin['stream'] == 's-keep'
    last_sess = runtime.sessions[-1]
    assert last_sess.language == 'vi'
    assert 'AlphaToken' in ((last_sess.context or {}).get('caption') or '')

