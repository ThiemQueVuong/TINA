"""TinyASR CPU-only true-streaming WebSocket + OpenAI-compatible HTTP ASR service."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import secrets
import struct
import sys
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Callable, Sequence
from uuid import UUID, uuid4

import numpy as np
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, PlainTextResponse

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from asr_telemetry import AsrMetrics, duration
from engine import MODEL_ID, AudioInputError, StreamingTurn, TinyAsrEngine, normalize_language

logger = logging.getLogger('tina.asr.tinyasr')

HOST = os.getenv('TINA_TINYASR_HOST', '127.0.0.1')
PORT = int(os.getenv('TINA_TINYASR_PORT', '18008'))
DEFAULT_MODEL_DIR = Path(__file__).resolve().parent.parent / 'models/tinyasr'

STREAM_PROTOCOL = 'tinyasr-ws-v1'
STREAM_PATH = '/v1/audio/stream'
MAX_HTTP_BYTES = 25 * 1024 * 1024
MAX_WS_CONNECTIONS = max(1, min(64, int(os.getenv('TINA_TINYASR_MAX_CONNECTIONS', '16'))))
MAX_STREAMS_PER_CONN = 32
MAX_BINARY_FRAME_BYTES = 160_000 + 256  # <= 5s of 16 kHz PCM16LE + header
MAX_TEXT_FRAME_BYTES = 16 * 1024
IDLE_STREAM_TTL_S = 60.0
HTTP_CAPACITY = max(2, min(32, int(os.getenv('TINA_TINYASR_CAPACITY', '8'))))
HTTP_WAIT_SECONDS = 15.0

FRAME_VERSION = 1
FLAG_PCM16 = 0
FLAG_FLOAT32 = 1
HEADER_STRUCT = struct.Struct('<BBQB')  # version(u8), flags(u8), ts_ms(u64), stream_id_len(u8)


def _bearer_authorized(header_value: str | None, expected_token: str) -> bool:
    if not expected_token or not header_value:
        return False
    return secrets.compare_digest(header_value.encode('utf-8'), ('Bearer ' + expected_token).encode('utf-8'))


def _ws_authorized(websocket: WebSocket, expected_token: str) -> tuple[bool, str | None]:
    """Authenticate WS via Authorization: Bearer <tok> OR subprotocol `bearer.<tok>` (no URL query tokens)."""
    if not expected_token:
        return False, None
    protocols = [p.strip() for p in websocket.scope.get('subprotocols', []) if isinstance(p, str)]
    chosen_proto = STREAM_PROTOCOL if STREAM_PROTOCOL in protocols else None
    if _bearer_authorized(websocket.headers.get('authorization'), expected_token):
        return True, chosen_proto
    for proto in protocols:
        if proto.startswith('bearer.') and len(proto) > 7:
            candidate = proto[7:]
            if secrets.compare_digest(candidate.encode('utf-8'), expected_token.encode('utf-8')):
                return True, chosen_proto
    return False, None


def decode_audio_frame(payload: bytes) -> tuple[str, int, np.ndarray]:
    if len(payload) > MAX_BINARY_FRAME_BYTES:
        raise ValueError('Audio frame exceeds size limit')
    if len(payload) < HEADER_STRUCT.size:
        raise ValueError('Audio frame header truncated')
    version, flags, ts_ms, sid_len = HEADER_STRUCT.unpack_from(payload, 0)
    if version != FRAME_VERSION:
        raise ValueError(f'Unsupported audio frame version: {version}')
    if sid_len < 1 or sid_len > 128:
        raise ValueError('Invalid stream id length')
    header_end = HEADER_STRUCT.size + sid_len
    if len(payload) < header_end:
        raise ValueError('Audio frame stream id truncated')
    stream_id = payload[HEADER_STRUCT.size:header_end].decode('utf-8')
    if not stream_id or any(ord(ch) < 32 for ch in stream_id):
        raise ValueError('Invalid stream id')
    audio_bytes = payload[header_end:]
    if not audio_bytes:
        return stream_id, int(ts_ms), np.empty(0, dtype=np.float32)
    if flags == FLAG_PCM16:
        if len(audio_bytes) % 2 != 0:
            raise ValueError('PCM16 audio payload must be 2-byte aligned')
        pcm_i16 = np.frombuffer(audio_bytes, dtype='<i2')
        pcm_f32 = (pcm_i16.astype(np.float32) / 32768.0).clip(-1.0, 1.0)
        return stream_id, int(ts_ms), np.ascontiguousarray(pcm_f32, dtype=np.float32)
    if flags == FLAG_FLOAT32:
        if len(audio_bytes) % 4 != 0:
            raise ValueError('Float32 audio payload must be 4-byte aligned')
        pcm_f32 = np.frombuffer(audio_bytes, dtype='<f4').astype(np.float32, copy=True)
        if not np.isfinite(pcm_f32).all():
            raise ValueError('Audio frame contains non-finite samples')
        return stream_id, int(ts_ms), np.ascontiguousarray(pcm_f32, dtype=np.float32)
    raise ValueError(f'Unsupported audio format flags: {flags}')


def encode_audio_frame(stream_id: str, pcm_bytes: bytes, *, ts_ms: int = 0, is_float32: bool = False) -> bytes:
    sid = stream_id.encode('utf-8')
    if not (1 <= len(sid) <= 128):
        raise ValueError('stream_id must be 1..128 UTF-8 bytes')
    flags = FLAG_FLOAT32 if is_float32 else FLAG_PCM16
    return HEADER_STRUCT.pack(FRAME_VERSION, flags, max(0, int(ts_ms)), len(sid)) + sid + pcm_bytes


def create_app(
    *,
    load_engine: Callable[[Path], TinyAsrEngine] = TinyAsrEngine.load,
    default_directory: Path = DEFAULT_MODEL_DIR,
    max_connections: int = MAX_WS_CONNECTIONS,
    capacity: int = HTTP_CAPACITY,
) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        token = os.getenv('TINA_TINYASR_TOKEN', '')
        if len(token) < 32:
            raise RuntimeError('Set a private TINA_TINYASR_TOKEN of at least 32 characters')
        app.state.token = token
        directory = Path(os.getenv('TINA_TINYASR_MODEL_DIR', str(default_directory)))
        app.state.engine = await asyncio.to_thread(load_engine, directory)
        app.state.http_lock = asyncio.Semaphore(1)
        app.state.http_requests = 0
        app.state.ws_connections = 0
        app.state.ws_active_streams = 0
        app.state.ws_last_activity_ms = 0
        app.state.draining = False
        app.state.metrics = AsrMetrics()
        logger.info('TinyASR streaming worker ready languages=%s', ','.join(app.state.engine.languages))
        try:
            yield
        finally:
            engine = getattr(app.state, 'engine', None)
            app.state.engine = None
            if engine is not None:
                await asyncio.to_thread(engine.close)

    app = FastAPI(title='TINA TinyASR Streaming Worker', lifespan=lifespan)
    app.state.max_bytes = MAX_HTTP_BYTES
    app.state.max_connections = max(1, int(max_connections))
    app.state.capacity = max(1, int(capacity))
    app.state.wait_seconds = HTTP_WAIT_SECONDS

    def _active_total() -> int:
        return int(getattr(app.state, 'http_requests', 0)) + int(getattr(app.state, 'ws_connections', 0))

    @app.get('/health')
    async def health():
        engine: TinyAsrEngine | None = getattr(app.state, 'engine', None)
        if engine is None:
            raise HTTPException(503, 'ASR engine is not ready')
        return {
            'status': 'ok',
            'device': 'cpu',
            'models_loaded': [MODEL_ID],
            'vad_model': 'silero-vad',
            'languages': list(engine.languages),
            'streaming': True,
        }

    @app.get('/status')
    async def status():
        engine: TinyAsrEngine | None = getattr(app.state, 'engine', None)
        http_active = int(getattr(app.state, 'http_lock', None).locked()) if getattr(app.state, 'http_lock', None) else 0
        return {
            'version': 'asr-status.v1',
            'model': {
                'asr_model': MODEL_ID,
                'alias': 'tinyasr',
                'vad_model': 'silero-vad',
                'device': 'cpu',
                'requested_device': 'cpu',
                'languages': list(engine.languages) if engine is not None else ['vi', 'en'],
            },
            'draining': bool(getattr(app.state, 'draining', False)),
            'streaming': {
                'protocol': STREAM_PROTOCOL,
                'path': STREAM_PATH,
                'connections': int(getattr(app.state, 'ws_connections', 0)),
                'max_connections': int(getattr(app.state, 'max_connections', MAX_WS_CONNECTIONS)),
                'active_streams': int(getattr(app.state, 'ws_active_streams', 0)),
                'last_activity_ms': int(getattr(app.state, 'ws_last_activity_ms', 0)),
            },
            'queue': {
                'active': http_active,
                'waiting': max(0, int(getattr(app.state, 'http_requests', 0)) - http_active),
                'capacity': int(getattr(app.state, 'capacity', HTTP_CAPACITY)),
                'wait_limit_ms': float(getattr(app.state, 'wait_seconds', HTTP_WAIT_SECONDS)) * 1000.0,
            },
            **app.state.metrics.snapshot(),
        }

    @app.get('/capabilities')
    async def capabilities():
        engine: TinyAsrEngine | None = getattr(app.state, 'engine', None)
        if engine is None:
            raise HTTPException(503, 'ASR engine is not ready')
        return {
            'model': MODEL_ID,
            'runtime': 'tinyasr-rust-int4',
            'vad_runtime': 'silero-vad',
            'languages': list(engine.languages),
            'language_detection': bool(engine.runtime.has_lid),
            'prompt': True,
            'word_timestamps': True,
            'streaming': True,
            'streaming_protocol': STREAM_PROTOCOL,
            'streaming_path': STREAM_PATH,
            'timestamp_kind': 'word-aligned',
            'max_audio_seconds': 90,
            'max_stream_seconds': 300,
        }

    @app.get('/v1/models')
    async def models():
        return {
            'object': 'list',
            'data': [
                {'id': 'tinyasr', 'object': 'model'},
                {'id': 'custom', 'object': 'model'},
                {'id': MODEL_ID, 'object': 'model'},
            ],
        }

    @app.post('/internal/drain')
    async def drain(request: Request):
        key = os.getenv('TINA_TINYASR_DRAIN_KEY', '')
        if not key or not secrets.compare_digest(
            request.headers.get('X-ASR-Control-Key', '').encode('utf-8'),
            key.encode('utf-8'),
        ):
            raise HTTPException(401, 'Unauthorized')
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > 128:
                raise HTTPException(413, 'Request too large')
        try:
            payload = json.loads(body)
        except ValueError:
            raise HTTPException(422, 'Invalid drain request') from None
        if not isinstance(payload, dict) or set(payload) != {'draining'} or type(payload['draining']) is not bool:
            raise HTTPException(422, 'Invalid drain request')
        if payload['draining'] and _active_total() > 0:
            raise HTTPException(409, 'ASR still has active requests or streaming connections')
        app.state.draining = payload['draining']
        return {'draining': app.state.draining}

    @app.post('/warmup')
    async def warmup(request: Request):
        if not _bearer_authorized(request.headers.get('authorization'), getattr(app.state, 'token', '')):
            raise HTTPException(401, 'Unauthorized')
        if getattr(app.state, 'draining', False):
            raise HTTPException(503, 'ASR is stopping', headers={'Retry-After': '1'})
        engine: TinyAsrEngine | None = getattr(app.state, 'engine', None)
        if engine is None:
            raise HTTPException(503, 'ASR engine is not ready')
        started = time.perf_counter()
        await asyncio.to_thread(engine.warmup)
        warmup_ms = round((time.perf_counter() - started) * 1000.0, 3)
        logger.info(json.dumps({'event': 'tinyasr_warmup', 'warmup_ms': warmup_ms}))
        return {'status': 'warm', 'warmup_ms': warmup_ms}

    def _parse_scope(raw_scope: object) -> str | None:
        if raw_scope is None:
            return None
        if not isinstance(raw_scope, str):
            raise ValueError('Invalid custom words scope')
        val = raw_scope.strip()
        if not val:
            return None
        if not (1 <= len(val) <= 64) or not all(c.isascii() and (c.isalnum() or c in '_.:-') for c in val):
            raise ValueError('Invalid custom words scope')
        return val

    @app.post('/custom-words')
    async def update_custom_words(request: Request):
        if not _bearer_authorized(request.headers.get('authorization'), getattr(app.state, 'token', '')):
            raise HTTPException(401, 'Unauthorized')
        if getattr(app.state, 'draining', False):
            raise HTTPException(503, 'ASR is stopping', headers={'Retry-After': '1'})
        engine: TinyAsrEngine | None = getattr(app.state, 'engine', None)
        if engine is None:
            raise HTTPException(503, 'ASR engine is not ready')
        max_custom_bytes = 64 * 1024
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > max_custom_bytes:
                raise HTTPException(413, 'Custom words payload too large')
        try:
            payload = json.loads(bytes(body).decode('utf-8')) if body else {}
        except (ValueError, UnicodeDecodeError):
            raise HTTPException(400, 'Invalid JSON payload') from None
        if not isinstance(payload, dict) or not isinstance(payload.get('words'), list):
            raise HTTPException(422, 'Expected JSON object with a "words" list')
        raw_words = payload['words']
        if len(raw_words) > 256 or any(not isinstance(item, str) or len(item) > 128 for item in raw_words):
            raise HTTPException(422, 'Custom words must be <=256 strings of <=128 characters')
        try:
            parsed_scope = _parse_scope(payload.get('scope'))
        except ValueError:
            raise HTTPException(422, 'Invalid custom words scope') from None
        scope = parsed_scope or 'default'
        return engine.set_extra_custom_words(raw_words, scope=scope)

    @app.post('/v1/audio/transcriptions')
    async def transcribe(
        request: Request,
        file: UploadFile = File(...),
        model: str = Form('tinyasr'),
        language: str | None = Form(None),
        prompt: str | None = Form(None),
        scope: str | None = Form(None),
        response_format: str = Form('json'),
    ):
        if not _bearer_authorized(request.headers.get('authorization'), getattr(app.state, 'token', '')):
            raise HTTPException(401, 'Unauthorized')
        if getattr(app.state, 'draining', False):
            raise HTTPException(503, 'ASR is stopping', headers={'Retry-After': '1'})
        engine: TinyAsrEngine | None = getattr(app.state, 'engine', None)
        if engine is None:
            raise HTTPException(503, 'ASR engine is not ready')
        if model not in ('tinyasr', 'custom', 'whisper-1', MODEL_ID):
            raise HTTPException(400, f'This endpoint serves {MODEL_ID}')
        if response_format not in ('json', 'verbose_json', 'text'):
            raise HTTPException(422, 'Unsupported response format')
        raw_scope = scope if scope is not None else request.headers.get('x-tina-asr-scope')
        try:
            resolved_scope = _parse_scope(raw_scope)
        except ValueError:
            raise HTTPException(422, 'Invalid custom words scope') from None
        try:
            normalize_language(language, engine.runtime.languages)
        except ValueError:
            raise HTTPException(422, 'TinyASR does not support the requested language') from None
        try:
            content = await file.read(app.state.max_bytes + 1)
        finally:
            await file.close()
        if not content:
            raise HTTPException(400, 'Empty recording')
        if len(content) > app.state.max_bytes:
            raise HTTPException(413, 'Recording too large')
        if app.state.http_requests >= app.state.capacity:
            raise HTTPException(429, 'ASR queue is full', headers={'Retry-After': '1'})

        try:
            request_id = str(UUID(request.headers.get('x-asr-request-id', '')))
        except ValueError:
            request_id = str(uuid4())
        started = time.perf_counter()
        sample: dict[str, Any] = {
            'request_id': request_id,
            'at_ms': int(time.time() * 1000),
            'source': request.headers.get('x-asr-source', 'unknown'),
            'capture_ms': duration(request.headers.get('x-asr-capture-ms')),
        }
        app.state.http_requests += 1
        http_status = 500
        try:
            queued_at = time.perf_counter()
            try:
                await asyncio.wait_for(app.state.http_lock.acquire(), timeout=app.state.wait_seconds)
            except asyncio.TimeoutError:
                raise HTTPException(503, 'ASR queue wait expired', headers={'Retry-After': '1'}) from None
            try:
                sample['queue_ms'] = (time.perf_counter() - queued_at) * 1000.0
                inf_started = time.perf_counter()
                result = await asyncio.to_thread(
                    engine.transcribe,
                    content,
                    language=language,
                    prompt=prompt,
                    scope=resolved_scope,
                )
                sample['inference_ms'] = (time.perf_counter() - inf_started) * 1000.0
                sample['audio_ms'] = float(result['duration']) * 1000.0
            finally:
                app.state.http_lock.release()
            http_status = 200
            headers = {
                'X-ASR-Request-ID': request_id,
                'Server-Timing': (
                    f"asr_queue;dur={sample.get('queue_ms', 0.0):.3f}, "
                    f"asr_inference;dur={sample.get('inference_ms', 0.0):.3f}, "
                    f"asr_total;dur={(time.perf_counter() - started) * 1000.0:.3f}"
                ),
            }
            if response_format == 'text':
                return PlainTextResponse(result['text'], headers=headers)
            if response_format == 'verbose_json':
                return JSONResponse(
                    {
                        'task': 'transcribe',
                        'language': result['language'],
                        'duration': result['duration'],
                        'text': result['text'],
                        'segments': result['segments'],
                    },
                    headers=headers,
                )
            return JSONResponse({'text': result['text']}, headers=headers)
        except AudioInputError:
            http_status = 400
            raise HTTPException(400, 'Unsupported or malformed audio') from None
        except HTTPException as exc:
            http_status = exc.status_code
            raise
        except Exception as exc:
            http_status = 502
            logger.error('TinyASR file inference failed error=%s', type(exc).__name__)
            raise HTTPException(502, 'TinyASR inference failed') from None
        finally:
            app.state.http_requests -= 1
            sample['http_status'] = http_status
            sample['total_ms'] = (time.perf_counter() - started) * 1000.0
            app.state.metrics.record(sample)
            logger.info(json.dumps({'event': 'tinyasr_http_request', **app.state.metrics.recent[-1]}))

    @app.websocket(STREAM_PATH)
    async def audio_stream(websocket: WebSocket):
        authorized, chosen_proto = _ws_authorized(websocket, getattr(app.state, 'token', ''))
        if not authorized:
            await websocket.close(code=4401, reason='Unauthorized')
            return
        if getattr(app.state, 'draining', False):
            await websocket.close(code=1013, reason='ASR is stopping')
            return
        engine: TinyAsrEngine | None = getattr(app.state, 'engine', None)
        if engine is None:
            await websocket.close(code=1013, reason='ASR engine is not ready')
            return
        if app.state.ws_connections >= app.state.max_connections:
            await websocket.close(code=1013, reason='Too many streaming connections')
            return

        try:
            default_scope: str | None = _parse_scope(websocket.query_params.get('scope'))
        except ValueError:
            await websocket.accept(subprotocol=chosen_proto)
            await websocket.close(code=1008)
            return
        await websocket.accept(subprotocol=chosen_proto)
        app.state.ws_connections += 1
        app.state.ws_last_activity_ms = int(time.time() * 1000)
        turns: dict[str, StreamingTurn] = {}
        default_language = 'auto'
        sticky_language: str | None = None
        default_context: dict[str, Any] | None = None
        started_mono = time.monotonic()
        chunks_received = 0

        def _maybe_update_sticky(turn: StreamingTurn, events: Sequence[dict[str, Any]]) -> None:
            nonlocal sticky_language
            cand = turn.sticky_candidate_language
            if cand is None:
                return
            if any(
                ev.get('type') in ('commit', 'final') and isinstance(ev.get('text'), str) and ev['text'].strip()
                for ev in events
            ):
                sticky_language = cand

        def _drop_turn(stream_id: str) -> bool:
            turn = turns.pop(stream_id, None)
            if turn is None:
                return False
            turn.discard()
            app.state.ws_active_streams = max(0, app.state.ws_active_streams - 1)
            return True

        def _evict_idle_turns() -> None:
            now = time.monotonic()
            stale = [sid for sid, turn in turns.items() if now - turn.last_activity_mono > IDLE_STREAM_TTL_S]
            for sid in stale:
                _drop_turn(sid)

        try:
            await websocket.send_json({
                'type': 'ready',
                'protocol': STREAM_PROTOCOL,
                'model': MODEL_ID,
                'languages': list(engine.languages),
                'auto_language': bool(engine.runtime.has_lid),
                'chunk_ms': engine.runtime.chunk_ms,
            })

            while True:
                msg = await websocket.receive()
                msg_type = msg.get('type')
                if msg_type == 'websocket.disconnect':
                    break
                app.state.ws_last_activity_ms = int(time.time() * 1000)
                _evict_idle_turns()

                raw_bytes = msg.get('bytes')
                if raw_bytes is not None:
                    chunks_received += 1
                    try:
                        stream_id, ts_ms, pcm_f32 = decode_audio_frame(raw_bytes)
                    except ValueError as exc:
                        await websocket.send_json({'type': 'error', 'code': 'bad_frame', 'detail': str(exc)})
                        continue
                    turn = turns.get(stream_id)
                    if turn is None:
                        if len(turns) >= MAX_STREAMS_PER_CONN:
                            await websocket.send_json({
                                'type': 'error',
                                'stream': stream_id,
                                'code': 'too_many_streams',
                                'detail': f'Maximum {MAX_STREAMS_PER_CONN} active streams per connection',
                            })
                            continue
                        origin_ms = ts_ms if ts_ms > 0 else int(time.time() * 1000)
                        try:
                            turn = engine.create_turn(
                                stream_id,
                                origin_ms=origin_ms,
                                language=default_language,
                                fallback_language=sticky_language,
                                sticky_established=sticky_language is not None,
                                context=default_context,
                                scope=default_scope,
                            )
                        except Exception as exc:
                            await websocket.send_json({
                                'type': 'error',
                                'stream': stream_id,
                                'code': 'session_error',
                                'detail': type(exc).__name__,
                            })
                            continue
                        turns[stream_id] = turn
                        app.state.ws_active_streams += 1

                    try:
                        events = await asyncio.to_thread(turn.push, pcm_f32)
                    except ValueError:
                        # Auto-finalize if max turn duration is reached so speech is not silently lost;
                        # mark the final event as rotated instead of emitting a fault error.
                        final_events = await asyncio.to_thread(turn.end)
                        turns.pop(stream_id, None)
                        app.state.ws_active_streams = max(0, app.state.ws_active_streams - 1)
                        _maybe_update_sticky(turn, final_events)
                        for ev in final_events:
                            if ev.get('type') == 'final':
                                ev = {**ev, 'rotated': True, 'reason': 'turn_limit'}
                            await websocket.send_json(ev)
                        continue
                    except Exception as exc:
                        logger.error('TinyASR stream push failed error=%s', type(exc).__name__)
                        await websocket.send_json({
                            'type': 'error',
                            'stream': stream_id,
                            'code': 'inference_error',
                            'detail': type(exc).__name__,
                        })
                        continue

                    _maybe_update_sticky(turn, events)
                    for ev in events:
                        await websocket.send_json(ev)
                    continue

                raw_text = msg.get('text')
                if raw_text is not None:
                    if len(raw_text.encode('utf-8')) > MAX_TEXT_FRAME_BYTES:
                        await websocket.send_json({'type': 'error', 'code': 'frame_too_large', 'detail': 'Control frame too large'})
                        continue
                    try:
                        ctrl = json.loads(raw_text)
                    except ValueError:
                        await websocket.send_json({'type': 'error', 'code': 'bad_json', 'detail': 'Invalid JSON control frame'})
                        continue
                    if not isinstance(ctrl, dict):
                        await websocket.send_json({'type': 'error', 'code': 'bad_json', 'detail': 'Control frame must be a JSON object'})
                        continue

                    cmd = ctrl.get('type')
                    if cmd == 'ping':
                        await websocket.send_json({'type': 'pong', 'ts': ctrl.get('ts', int(time.time() * 1000))})
                    elif cmd == 'config':
                        next_language = default_language
                        reset_sticky = False
                        lang_val = ctrl.get('language')
                        if isinstance(lang_val, str):
                            try:
                                next_language = normalize_language(lang_val, engine.runtime.languages)
                                reset_sticky = True
                            except ValueError as exc:
                                await websocket.send_json({'type': 'error', 'code': 'bad_language', 'detail': str(exc)})
                                continue
                        next_scope = default_scope
                        if 'scope' in ctrl:
                            try:
                                next_scope = _parse_scope(ctrl.get('scope'))
                            except ValueError as exc:
                                await websocket.send_json({'type': 'error', 'code': 'bad_scope', 'detail': str(exc)})
                                continue
                        default_language = next_language
                        if reset_sticky:
                            sticky_language = None
                        default_scope = next_scope
                        ctx_val = ctrl.get('context')
                        if isinstance(ctx_val, dict):
                            default_context = ctx_val
                        reply = {'type': 'configured', 'language': default_language}
                        if default_scope is not None:
                            reply['scope'] = default_scope
                        await websocket.send_json(reply)
                    elif cmd == 'start':
                        stream_id = ctrl.get('stream')
                        if not isinstance(stream_id, str) or not (1 <= len(stream_id) <= 128):
                            await websocket.send_json({'type': 'error', 'code': 'bad_stream', 'detail': 'Invalid stream id'})
                            continue
                        raw_origin = ctrl.get('origin_ms')
                        if raw_origin is None:
                            origin_ms = int(time.time() * 1000)
                        elif type(raw_origin) in (int, float) and np.isfinite(raw_origin) and 0 <= raw_origin <= 9_999_999_999_999:
                            origin_ms = int(round(raw_origin))
                        else:
                            await websocket.send_json({
                                'type': 'error',
                                'stream': stream_id,
                                'code': 'bad_origin_ms',
                                'detail': 'origin_ms must be a finite non-negative epoch millisecond number',
                            })
                            continue
                        lang_val = ctrl.get('language') if isinstance(ctrl.get('language'), str) else default_language
                        ctx_val = ctrl.get('context') if isinstance(ctrl.get('context'), dict) else default_context
                        if 'scope' in ctrl:
                            try:
                                scope_val = _parse_scope(ctrl.get('scope'))
                            except ValueError as exc:
                                await websocket.send_json({'type': 'error', 'stream': stream_id, 'code': 'bad_scope', 'detail': str(exc)})
                                continue
                        else:
                            scope_val = default_scope
                        if stream_id not in turns and len(turns) >= MAX_STREAMS_PER_CONN:
                            await websocket.send_json({
                                'type': 'error',
                                'stream': stream_id,
                                'code': 'too_many_streams',
                                'detail': f'Maximum {MAX_STREAMS_PER_CONN} active streams per connection',
                            })
                            continue
                        try:
                            turn = engine.create_turn(
                                stream_id,
                                origin_ms=origin_ms,
                                language=lang_val,
                                fallback_language=sticky_language,
                                sticky_established=sticky_language is not None,
                                context=ctx_val,
                                scope=scope_val,
                            )
                        except ValueError as exc:
                            await websocket.send_json({'type': 'error', 'stream': stream_id, 'code': 'bad_language', 'detail': str(exc)})
                            continue
                        if stream_id in turns:
                            _drop_turn(stream_id)
                        turns[stream_id] = turn
                        app.state.ws_active_streams += 1
                    elif cmd == 'end':
                        stream_id = ctrl.get('stream')
                        if not isinstance(stream_id, str):
                            continue
                        turn = turns.pop(stream_id, None)
                        if turn is None:
                            await websocket.send_json({
                                'type': 'final',
                                'stream': stream_id,
                                'language': engine.default_language,
                                'text': '',
                                'words': [],
                                'origin_ms': int(time.time() * 1000),
                                'end_ms': int(time.time() * 1000),
                                'replaced': False,
                                'unknown_stream': True,
                            })
                            continue
                        app.state.ws_active_streams = max(0, app.state.ws_active_streams - 1)
                        try:
                            events = await asyncio.to_thread(turn.end)
                        except Exception as exc:
                            turn.discard()
                            logger.error('TinyASR stream finish failed error=%s', type(exc).__name__)
                            await websocket.send_json({
                                'type': 'error',
                                'stream': stream_id,
                                'code': 'inference_error',
                                'detail': type(exc).__name__,
                            })
                            continue
                        _maybe_update_sticky(turn, events)
                        for ev in events:
                            await websocket.send_json(ev)
                    elif cmd == 'discard':
                        stream_id = ctrl.get('stream')
                        if stream_id == '*':
                            sticky_language = None
                            for sid in list(turns.keys()):
                                _drop_turn(sid)
                            await websocket.send_json({'type': 'discarded', 'stream': '*'})
                        elif isinstance(stream_id, str):
                            _drop_turn(stream_id)
                            await websocket.send_json({'type': 'discarded', 'stream': stream_id})
                    else:
                        await websocket.send_json({'type': 'error', 'code': 'unknown_command', 'detail': 'Unknown control type'})
        except WebSocketDisconnect:
            pass
        finally:
            for sid in list(turns.keys()):
                _drop_turn(sid)
            app.state.ws_connections = max(0, app.state.ws_connections - 1)
            app.state.ws_last_activity_ms = int(time.time() * 1000)
            logger.info(json.dumps({
                'event': 'tinyasr_ws_closed',
                'duration_ms': round((time.monotonic() - started_mono) * 1000.0, 1),
                'chunks': chunks_received,
            }))

    return app


app = create_app()

if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO)
    uvicorn.run(app, host=HOST, port=PORT, access_log=False)
