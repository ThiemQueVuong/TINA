"""Seamless 3-in-1 Capture Handoff: Bot-Free (Desktop/Extension) <-> Live Voice Bot (Pillar 2A).

Instead of requiring fragile OS-level virtual microphone drivers (which break AEC and impersonate
the human's own speaker avatar in the room), TINA keeps one continuous canonical ``meeting_id``
across capture modes:

  1. Default **Bot-Free** capture (Desktop Native Tauri / Extension) records segments onto
     ``meeting_id`` without a bot in the room (works on Meet, Teams, Zoom, Discord).
  2. One-click **Summon Voice** (``POST /meetings/{meeting_id}/summon-voice``) stamps the
     monotonic ``handoff_watermark_ms``, publishes Redis event ``capture.handoff``
     (``yield_local_capture: true``) for capture clients that subscribe to handoff notifications,
     and attaches a voice-capable bot session onto the EXACT SAME ``meeting_id`` inheriting all
     prior transcript context (with read-side overlap deduplication via
     ``deduplicate_handoff_segments``).
  3. One-click **Dismiss Voice** (``POST /meetings/{meeting_id}/dismiss-voice``) sends graceful
     ``leave`` to the bot, revokes the dismissed bot's voice session, and hands capture ownership
     cleanly back to the requested Bot-Free mode.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import ipaddress
import json
import os
import re
import time
import unicodedata
from urllib.parse import urlparse
import uuid
from typing import Any, Literal
from weakref import WeakValueDictionary

from fastapi import APIRouter, Header, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from ..bot_spawn.env_flags import env_flag
from ..bot_spawn.ports import (
    QuotaExceeded,
    SpawnFailed,
    parse_bot_userdata_pool,
)
from ..bot_spawn.router import _resolve_max_concurrent
from ..bot_spawn.service import (
    apply_join_passcode,
    build_meeting_bot_spec,
    construct_meeting_url,
    resolve_summon_bot_context,
    resolve_teams_base_host,
)
from ..collector.adapters import _iso_to_epoch_ms, _numeric_to_epoch_ms
from ..collector.meeting_link import parse_discord_channel_url
from ..service_authority import (
    ServiceAuthorityRequest,
    ServiceAuthorityUnavailable,
)
from .stop import leave_command_channel
from .stop_router import _resolve_user_id
from .voice import new_meeting_voice_policy

CaptureMode = Literal['bot_free_desktop', 'bot_free_extension', 'live_voice_bot']
_SUMMONABLE_PLATFORMS = frozenset({'google_meet', 'teams', 'discord'})
_SUMMONABLE_STATUSES = frozenset({'active', 'requested', 'joining', 'awaiting_admission', 'needs_help'})
_PREACTIVE_STATUSES = frozenset({'requested', 'joining', 'awaiting_admission'})
_TERMINAL_OR_STOPPING = frozenset({'stopping', 'completed', 'failed'})


def _validate_summon_meeting_url(platform: str, url: str) -> str:
    """Validate join URL against SSRF and platform host allowlists before navigating a bot browser."""
    raw = (url or '').strip()
    if not raw or any(ch in raw for ch in ('\r', '\n', '\x00')):
        raise HTTPException(422, 'meeting_url must be a valid HTTPS meeting link')
    try:
        parsed = urlparse(raw)
    except ValueError:
        raise HTTPException(422, 'meeting_url does not parse as a valid URL')
    if parsed.scheme != 'https':
        raise HTTPException(422, 'meeting_url must use https://')
    if parsed.username is not None or parsed.password is not None:
        raise HTTPException(422, 'meeting_url must not contain embedded credentials')
    try:
        host = (parsed.hostname or '').strip().lower()
    except ValueError:
        host = ''
    if not host or host == 'localhost' or host.endswith('.localhost'):
        raise HTTPException(422, 'meeting_url cannot target localhost or an empty host')
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        raise HTTPException(422, 'meeting_url cannot be an IP literal')

    if platform == 'google_meet':
        if host != 'meet.google.com':
            raise HTTPException(422, 'Google Meet summon URL must target meet.google.com')
    elif platform == 'teams':
        if resolve_teams_base_host(host) is None:
            raise HTTPException(422, 'Microsoft Teams summon URL must target an allowed Teams host')
    elif platform == 'discord':
        if parse_discord_channel_url(raw) is None:
            raise HTTPException(422, 'Discord summon URL must be a valid https://discord.com/channels/<guildId>/<channelId> link')
    return raw


class SummonVoiceRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    meeting_url: str | None = Field(default=None, max_length=2048)
    passcode: str | None = Field(default=None, max_length=128)
    bot_name: str | None = Field(default=None, max_length=120)
    audience_mode: Literal['internal', 'external'] | None = None
    whisper_enabled: StrictBool | None = None


class DismissVoiceRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    return_mode: Literal['bot_free_desktop', 'bot_free_extension'] = 'bot_free_desktop'


def _norm_text(text: str) -> str:
    nfd = unicodedata.normalize('NFD', unicodedata.normalize('NFKC', text or '').lower())
    stripped = ''.join(ch for ch in nfd if unicodedata.category(ch) != 'Mn').replace('đ', 'd')
    return ' '.join(re.findall(r'[a-z0-9]+', stripped))


def _seg_ms(seg: dict[str, Any], key: str) -> float:
    raw = seg.get(key)
    if raw is None:
        iso_key = 'absolute_start_time' if key == 'start_ms' else 'absolute_end_time'
        abs_ms = _iso_to_epoch_ms(seg.get(iso_key))
        if abs_ms is not None:
            return float(abs_ms)
    if raw is None and key == 'start_ms':
        raw = seg.get('start') if seg.get('start') is not None else seg.get('start_time')
    if raw is None and key == 'end_ms':
        raw = seg.get('end') if seg.get('end') is not None else seg.get('end_time')
    if raw is None:
        return 0.0
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return 0.0
    return val * 1000.0 if 0 < val < 1e11 else val


def _seg_epoch_ms(seg: dict[str, Any], *, anchor_ms: int | None = None) -> int | None:
    """Resolve a segment's end timestamp consistently as UTC epoch milliseconds."""
    for iso_key in ('absolute_end_time', 'absolute_start_time'):
        ms = _iso_to_epoch_ms(seg.get(iso_key))
        if ms is not None:
            return ms
    for num_key in ('end_ms', 'end', 'end_time', 'start_ms', 'start', 'start_time'):
        raw = seg.get(num_key)
        if raw is None:
            continue
        ms = _numeric_to_epoch_ms(raw, anchor_ms)
        if ms is not None and ms >= 1e11:
            return ms
    return None


def _token_jaccard(a: str, b: str) -> float:
    sa, sb = set(a.split()), set(b.split())
    if not sa or not sb:
        return 0.0
    return len(sa & sb) / len(sa | sb)


def deduplicate_handoff_segments(
    bot_free_segments: list[dict[str, Any]],
    bot_segments: list[dict[str, Any]],
    *,
    overlap_window_ms: int = 4000,
) -> list[dict[str, Any]]:
    """Stitch Bot-Free and Live-Voice-Bot timelines without duplicating overlap-window utterances.

    Any bot segment starting within ``overlap_window_ms`` of an already-captured Bot-Free segment
    whose normalized text has >= 0.72 Jaccard similarity (or exact substring containment for
    short utterances) is dropped in favor of the earlier canonical segment.
    """
    stitched = list(bot_free_segments)
    indexed = [(_seg_ms(s, 'start_ms'), _seg_ms(s, 'end_ms'), _norm_text(str(s.get('text', '')))) for s in stitched]

    for seg in bot_segments:
        b_start = _seg_ms(seg, 'start_ms')
        b_end = _seg_ms(seg, 'end_ms') or b_start
        b_norm = _norm_text(str(seg.get('text', '')))
        duplicate = False
        if b_norm:
            for f_start, f_end, f_norm in indexed:
                if not f_norm:
                    continue
                if abs(b_start - f_start) <= overlap_window_ms or (
                    f_start - overlap_window_ms <= b_start <= f_end + overlap_window_ms
                ):
                    if (
                        b_norm == f_norm
                        or _token_jaccard(b_norm, f_norm) >= 0.72
                        or (min(len(b_norm), len(f_norm)) >= 12 and (b_norm in f_norm or f_norm in b_norm))
                    ):
                        duplicate = True
                        break
        if not duplicate:
            stitched.append(seg)
            indexed.append((b_start, b_end, b_norm))

    stitched.sort(key=lambda s: (_seg_ms(s, 'start_ms'), _seg_ms(s, 'end_ms'), str(s.get('segment_id', ''))))
    return stitched


def build_capture_handoff_router(
    repo,
    runtime,
    redis,
    publisher,
    store=None,
    service_authority=None,
) -> APIRouter:
    router = APIRouter()
    summon_locks: WeakValueDictionary[int, asyncio.Lock] = WeakValueDictionary()

    def _meeting_lock(mid: int) -> asyncio.Lock:
        lock = summon_locks.get(mid)
        if lock is None:
            lock = asyncio.Lock()
            summon_locks[mid] = lock
        return lock

    async def _owned_meeting(mid: int, user_id: int) -> dict[str, Any]:
        row = await repo.get_meeting(mid)
        if not row or str(row.get('user_id')) != str(user_id):
            raise HTTPException(404, 'Meeting not found')
        if (row.get('data') or {}).get('artifact_deletion'):
            raise HTTPException(404, 'Meeting not found')
        return row

    async def _publish_handoff_event(mid: int, user_id: int, event: dict[str, Any]) -> None:
        if redis is None or not hasattr(redis, 'publish'):
            return
        body = json.dumps(event, ensure_ascii=False)
        try:
            await redis.publish(f'tc:meeting:{mid}:mutable', body)
            await redis.publish(f'u:{user_id}:meetings', body)
        except Exception:
            pass

    async def _release_redis_lock(lock_key: str, lock_token: str) -> None:
        if redis is None:
            return
        try:
            if hasattr(redis, 'pipeline'):
                async with redis.pipeline(transaction=True) as pipe:
                    await pipe.watch(lock_key)
                    held = await pipe.get(lock_key)
                    if isinstance(held, bytes):
                        held = held.decode()
                    if held == lock_token:
                        pipe.multi()
                        pipe.delete(lock_key)
                        await pipe.execute()
                    else:
                        await pipe.unwatch()
            else:
                held = await redis.get(lock_key)
                if isinstance(held, bytes):
                    held = held.decode()
                if held == lock_token:
                    await redis.delete(lock_key)
        except Exception:
            pass

    @router.get('/meetings/{meeting_id}/capture-mode')
    async def get_capture_mode(
        meeting_id: int,
        response: Response,
        x_user_id: str | None = Header(default=None),
    ):
        response.headers['Cache-Control'] = 'no-store'
        user_id = _resolve_user_id(x_user_id)
        row = await _owned_meeting(meeting_id, user_id)
        data = dict(row.get('data') or {})
        default_mode: CaptureMode = 'live_voice_bot' if row.get('bot_container_id') else 'bot_free_desktop'
        mode: CaptureMode = data.get('capture_mode') or default_mode
        sessions = await repo.list_sessions(meeting_id=meeting_id) if hasattr(repo, 'list_sessions') else []
        dismissed = set(data.get('dismissed_bot_sessions') or ())
        active_session_uid = sessions[-1] if (sessions and sessions[-1] not in dismissed) else None
        return {
            'meeting_id': meeting_id,
            'platform': row.get('platform'),
            'capture_mode': mode,
            'voice_assistant_capable': bool(data.get('voice_assistant_capable')),
            'active_session_uid': active_session_uid,
            'handoff_watermark_ms': data.get('handoff_watermark_ms'),
            'handoffs': list(data.get('capture_handoffs') or []),
        }

    @router.post('/meetings/{meeting_id}/summon-voice')
    async def summon_voice_bot(
        meeting_id: int,
        body: SummonVoiceRequest,
        x_user_id: str | None = Header(default=None),
        x_user_limits: str | None = Header(default=None),
    ):
        user_id = _resolve_user_id(x_user_id)
        # Validate ownership before touching lock state for an unknown meeting_id.
        await _owned_meeting(meeting_id, user_id)

        in_proc_lock = _meeting_lock(meeting_id)
        redis_lock_key = f'meeting:capture:{meeting_id}:summon-lock'
        redis_lock_token = str(uuid.uuid4())
        acquired_redis_lock = False

        async with in_proc_lock:
            if redis is not None and hasattr(redis, 'set'):
                acquired_redis_lock = bool(await redis.set(redis_lock_key, redis_lock_token, nx=True, ex=60))
                if not acquired_redis_lock:
                    raise HTTPException(409, 'Voice bot handoff is already in progress for this meeting')
            try:
                # Re-read under lock so concurrent callers observe an already-summoned bot idempotently.
                row = await _owned_meeting(meeting_id, user_id)
                platform = str(row.get('platform') or '')
                if platform not in _SUMMONABLE_PLATFORMS:
                    raise HTTPException(
                        422,
                        f"Live Voice Bot summon currently supports Google Meet, Microsoft Teams, and Discord (got '{platform}'); "
                        'continue using Bot-Free capture for this platform.',
                    )
                data = dict(row.get('data') or {})
                if row.get('status') in _TERMINAL_OR_STOPPING or data.get('stop_requested'):
                    raise HTTPException(409, 'Meeting is stopping or has already ended; start a new meeting instead')
                if row.get('status') not in _SUMMONABLE_STATUSES:
                    raise HTTPException(409, 'Start the meeting before summoning a live voice bot')

                prior_mode: CaptureMode = data.get('capture_mode') or (
                    'live_voice_bot' if row.get('bot_container_id') else 'bot_free_desktop'
                )
                if prior_mode == 'live_voice_bot' and row.get('bot_container_id'):
                    return {
                        'meeting_id': meeting_id,
                        'capture_mode': 'live_voice_bot',
                        'already_active': True,
                        'workload_id': row.get('bot_container_id'),
                        'handoff_watermark_ms': data.get('handoff_watermark_ms'),
                    }

                native_id = str(row.get('native_meeting_id') or '')
                meeting_url = (
                    body.meeting_url
                    or data.get('meeting_url')
                    or data.get('constructed_meeting_url')
                    or construct_meeting_url(platform, native_id)
                )
                if not meeting_url:
                    raise HTTPException(422, 'meeting_url is required to summon a live voice bot into this room')
                meeting_url = _validate_summon_meeting_url(platform, meeting_url)
                join_url = apply_join_passcode(platform, meeting_url, body.passcode)

                now_ms = int(time.time() * 1000)
                inherited_segments = 0
                watermark_ms = now_ms
                if store is not None:
                    doc = None
                    if hasattr(store, 'get_transcript_by_id'):
                        doc = await store.get_transcript_by_id(user_id, meeting_id)
                    if doc is None and hasattr(store, 'get_transcript'):
                        doc = await store.get_transcript(user_id, platform, native_id)
                    segs = (doc or {}).get('segments') or []
                    inherited_segments = len(segs)
                    if segs:
                        anchor_ms = _iso_to_epoch_ms(
                            (doc or {}).get('start_time') or row.get('start_time') or row.get('created_at')
                        )
                        epoch_candidates = [
                            ts
                            for ts in (_seg_epoch_ms(s, anchor_ms=anchor_ms) for s in segs)
                            if ts is not None and ts >= 1e11
                        ]
                        if epoch_candidates:
                            watermark_ms = max(epoch_candidates)

                connection_id = str(uuid.uuid4())
                workload_id: str | None = None
                authority_record: dict[str, Any] | None = None
                leased_userdata_path: str | None = None
                leased_fresh = False
                default_audience_mode = 'internal'
                default_whisper_enabled = False
                if runtime is not None:
                    transcribe_enabled = data.get('transcribe_enabled', True) is not False
                    ctx = await resolve_summon_bot_context(
                        user_id,
                        platform,
                        transcribe_enabled=transcribe_enabled,
                    )
                    default_audience_mode = 'external' if ctx.get('default_audience_mode') == 'external' else 'internal'
                    default_whisper_enabled = bool(ctx.get('default_whisper_enabled'))

                    max_concurrent = _resolve_max_concurrent(x_user_limits)
                    active_concurrency = 0
                    if hasattr(repo, 'count_active_bots'):
                        active_concurrency = await repo.count_active_bots(
                            user_id=user_id,
                            exclude_meeting_id=meeting_id,
                        )
                    if max_concurrent is not None and (max_concurrent <= 0 or active_concurrency >= max_concurrent):
                        raise HTTPException(429, f'Bot concurrency limit reached ({max_concurrent})')

                    if service_authority is not None:
                        service_identity = f'meeting-session:{connection_id}'
                        raw_provider = data.get('transcription_provider')
                        transcription_provider = (
                            raw_provider
                            if raw_provider in ('tina', 'customer', 'none')
                            else ('customer' if ctx.get('transcription_service_url') else 'none')
                        )
                        authority_request = ServiceAuthorityRequest.admit(
                            user_id=user_id,
                            request_id=f'{service_identity}:admit',
                            service_identity=service_identity,
                            transcription_provider=str(transcription_provider),
                            active_concurrency=active_concurrency,
                        )
                        try:
                            decision = await service_authority.decide(authority_request)
                        except ServiceAuthorityUnavailable as exc:
                            raise HTTPException(503, str(exc) or 'Service authority unavailable') from exc
                        if decision.enforced and not decision.allow:
                            raise HTTPException(
                                403,
                                decision.message or f'Service authority denied summon ({decision.reason})',
                            )
                        authority_record = {
                            **decision.to_record(),
                            'mode': getattr(service_authority, 'mode', 'allow_all'),
                            'service_mode': 'bot',
                            'transcription_provider': authority_request.transcription_provider,
                            'lifecycle_contract_version': authority_request.lifecycle_contract_version,
                            'last_boundary_at': None,
                            'last_decision_id': decision.decision_id,
                            'teardown_confirmed': False,
                        }

                    authenticated = platform == 'google_meet' and env_flag('BOT_AUTHENTICATED', False)
                    auth_s3: dict[str, str | None] | None = None
                    if authenticated:
                        try:
                            auth_userdata_pool = parse_bot_userdata_pool(os.getenv('BOT_USERDATA_S3_PATH'))
                        except ValueError as exc:
                            raise HTTPException(503, f'BOT_USERDATA_S3_PATH is invalid: {exc}') from exc
                        auth_s3 = {
                            's3_endpoint': os.getenv('BOT_S3_ENDPOINT') or None,
                            's3_bucket': os.getenv('BOT_S3_BUCKET') or None,
                            's3_access_key': os.getenv('BOT_S3_ACCESS_KEY') or None,
                            's3_secret_key': os.getenv('BOT_S3_SECRET_KEY') or None,
                        }
                        if not (auth_userdata_pool and auth_s3['s3_endpoint'] and auth_s3['s3_bucket']):
                            raise HTTPException(
                                503,
                                'BOT_AUTHENTICATED is set but userdata storage is incomplete',
                            )
                        leased_userdata_path = data.get('auth_userdata_path')
                        if not leased_userdata_path:
                            if hasattr(repo, 'find_active_by_userdata'):
                                for candidate in auth_userdata_pool:
                                    busy = await repo.find_active_by_userdata(candidate)
                                    if not busy or busy.get('id') == meeting_id:
                                        leased_userdata_path = candidate
                                        break
                                if not leased_userdata_path:
                                    raise HTTPException(409, 'All authenticated bot browser profiles are currently busy')
                            else:
                                leased_userdata_path = auth_userdata_pool[0]
                            leased_fresh = True
                            # Reserve the profile slot in DB BEFORE spawning so concurrent POST /bots
                            # cannot lease the same authenticated Google profile while create_workload runs.
                            await repo.merge_meeting_data(meeting_id, {'auth_userdata_path': leased_userdata_path})

                    bot_name = body.bot_name or data.get('bot_name') or ctx.get('bot_name') or 'TINA'
                    spec = build_meeting_bot_spec(
                        meeting_id=meeting_id,
                        user_id=user_id,
                        platform=platform,
                        native_meeting_id=native_id,
                        join_url=join_url,
                        connection_id=connection_id,
                        bot_name=bot_name,
                        passcode=body.passcode,
                        transcribe_enabled=transcribe_enabled,
                        transcription_service_url=ctx.get('transcription_service_url'),
                        transcription_service_token=ctx.get('transcription_service_token'),
                        transcription_model=ctx.get('transcription_model'),
                        transcription_backend=ctx.get('transcription_backend'),
                        audio_bridge=bool(ctx.get('audio_bridge')),
                        voice_agent_enabled=True,
                        voice_assistant_capable=True,
                        recording_enabled=bool(data.get('recording_enabled')),
                        capture_signal_enabled=ctx.get('capture_signal_enabled'),
                        authenticated=authenticated,
                        userdata_s3_path=leased_userdata_path,
                        auth_s3=auth_s3,
                    )
                    try:
                        created = await runtime.create_workload(spec)
                    except QuotaExceeded as exc:
                        if leased_fresh:
                            await repo.merge_meeting_data(meeting_id, {'auth_userdata_path': None})
                        raise HTTPException(429, str(exc) or 'Bot concurrency limit reached') from exc
                    except SpawnFailed as exc:
                        if leased_fresh:
                            await repo.merge_meeting_data(meeting_id, {'auth_userdata_path': None})
                        raise HTTPException(502, str(exc) or 'Bot workload failed to start') from exc
                    except Exception:
                        if leased_fresh:
                            await repo.merge_meeting_data(meeting_id, {'auth_userdata_path': None})
                        raise
                    if isinstance(created, dict) and created.get('state') in ('stopped', 'destroyed'):
                        if leased_fresh:
                            await repo.merge_meeting_data(meeting_id, {'auth_userdata_path': None})
                        raise HTTPException(
                            502,
                            f"Bot workload dead on spawn: {created.get('stopReason') or created.get('state')}",
                        )
                    workload_id = (
                        created.get('workloadId')
                        or created.get('workload_id')
                        or created.get('name')
                        or created.get('id')
                        if isinstance(created, dict)
                        else str(created or spec['workloadId'])
                    )

                existing_voice = data.get('voice_assistant')
                if isinstance(existing_voice, dict) and existing_voice:
                    voice_policy = dict(existing_voice)
                    voice_policy.setdefault('include_transcript', True)
                else:
                    voice_policy = new_meeting_voice_policy(
                        audience_mode=default_audience_mode,
                        whisper_enabled=default_whisper_enabled,
                    )
                voice_policy['enabled'] = True
                if body.audience_mode is not None:
                    voice_policy['audience_mode'] = body.audience_mode
                if body.whisper_enabled is not None:
                    voice_policy['whisper_enabled'] = body.whisper_enabled
                voice_policy['revision'] = int(voice_policy.get('revision', 0)) + 1

                handoff_record = {
                    'handoff_id': str(uuid.uuid4()),
                    'from_mode': prior_mode,
                    'to_mode': 'live_voice_bot',
                    'session_uid': connection_id,
                    'workload_id': workload_id,
                    'watermark_ms': watermark_ms,
                    'inherited_segments': inherited_segments,
                    'at': datetime.now(timezone.utc).isoformat(),
                }
                handoffs = [*list(data.get('capture_handoffs') or []), handoff_record][-20:]
                merge_patch: dict[str, Any] = {
                    'capture_mode': 'live_voice_bot',
                    'voice_assistant_capable': True,
                    'voice_assistant': voice_policy,
                    'handoff_watermark_ms': watermark_ms,
                    'capture_handoffs': handoffs,
                }
                if prior_mode in ('bot_free_desktop', 'bot_free_extension') and row.get('status') == 'active':
                    prior_summoned = data.get('summoned_bot_sessions')
                    summoned_map = dict(prior_summoned) if isinstance(prior_summoned, dict) else {}
                    summoned_map[connection_id] = prior_mode
                    if len(summoned_map) > 20:
                        for old_key in list(summoned_map.keys())[:-20]:
                            summoned_map.pop(old_key, None)
                    merge_patch['summoned_bot_sessions'] = summoned_map
                if authority_record is not None:
                    merge_patch['service_authority'] = authority_record
                if leased_userdata_path:
                    merge_patch['auth_userdata_path'] = leased_userdata_path
                container_written = False
                try:
                    if runtime is not None:
                        await repo.create_session(meeting_id=meeting_id, session_uid=connection_id)
                        if workload_id:
                            await repo.set_bot_container(meeting_id=meeting_id, bot_container_id=workload_id)
                            container_written = True
                    await repo.merge_meeting_data(meeting_id, merge_patch)
                except Exception:
                    if container_written:
                        try:
                            await repo.set_bot_container(meeting_id=meeting_id, bot_container_id=None)
                        except Exception:
                            pass
                    if leased_fresh:
                        try:
                            await repo.merge_meeting_data(meeting_id, {'auth_userdata_path': None})
                        except Exception:
                            pass
                    if runtime is not None and workload_id:
                        try:
                            await runtime.delete_workload(str(workload_id))
                        except Exception:
                            pass
                    raise

                if redis is not None:
                    await redis.set(f'meeting:capture:{meeting_id}:owner', connection_id, ex=14400)
                await _publish_handoff_event(
                    meeting_id,
                    user_id,
                    {
                        'type': 'capture.handoff',
                        'meeting_id': meeting_id,
                        'from_mode': prior_mode,
                        'to_mode': 'live_voice_bot',
                        'active_session_uid': connection_id,
                        'watermark_ms': watermark_ms,
                        'inherited_segments': inherited_segments,
                        'yield_local_capture': True,
                    },
                )
                return {
                    'meeting_id': meeting_id,
                    'capture_mode': 'live_voice_bot',
                    'session_uid': connection_id,
                    'workload_id': workload_id,
                    'handoff_watermark_ms': watermark_ms,
                    'inherited_segments': inherited_segments,
                    'handoff': handoff_record,
                }
            finally:
                if acquired_redis_lock:
                    await _release_redis_lock(redis_lock_key, redis_lock_token)

    @router.post('/meetings/{meeting_id}/dismiss-voice')
    async def dismiss_voice_bot(
        meeting_id: int,
        body: DismissVoiceRequest,
        x_user_id: str | None = Header(default=None),
    ):
        user_id = _resolve_user_id(x_user_id)
        await _owned_meeting(meeting_id, user_id)
        in_proc_lock = _meeting_lock(meeting_id)
        redis_lock_key = f'meeting:capture:{meeting_id}:summon-lock'
        redis_lock_token = str(uuid.uuid4())
        acquired_redis_lock = False
        async with in_proc_lock:
            if redis is not None and hasattr(redis, 'set'):
                acquired_redis_lock = bool(await redis.set(redis_lock_key, redis_lock_token, nx=True, ex=60))
                if not acquired_redis_lock:
                    raise HTTPException(409, 'Voice bot handoff is already in progress for this meeting')
            try:
                row = await _owned_meeting(meeting_id, user_id)
                data = dict(row.get('data') or {})
                now_ms = int(time.time() * 1000)
                workload_id = row.get('bot_container_id')
                prior_status = row.get('status')

                sessions = await repo.list_sessions(meeting_id=meeting_id) if hasattr(repo, 'list_sessions') else []
                prior_handoffs = list(data.get('capture_handoffs') or [])
                dismissed_sessions = list(data.get('dismissed_bot_sessions') or [])
                latest_live_session = (
                    str(sessions[-1])
                    if sessions and str(sessions[-1]) not in dismissed_sessions
                    else None
                )
                dismissed_session_uid = latest_live_session or next(
                    (
                        str(h['session_uid'])
                        for h in reversed(prior_handoffs)
                        if isinstance(h, dict) and h.get('to_mode') == 'live_voice_bot' and h.get('session_uid')
                    ),
                    str(sessions[-1]) if sessions else None,
                )
                if dismissed_session_uid and dismissed_session_uid not in dismissed_sessions:
                    dismissed_sessions.append(dismissed_session_uid)
                dismissed_sessions = dismissed_sessions[-20:]

                dismissed_workloads = list(data.get('dismissed_bot_workloads') or [])
                if workload_id:
                    dismissed_workloads.append({
                        'workload_id': str(workload_id),
                        'session_uid': dismissed_session_uid,
                        'dismissed_at_ms': now_ms,
                    })
                    dismissed_workloads = dismissed_workloads[-20:]

                prior_summoned = data.get('summoned_bot_sessions')
                remaining_summoned = (
                    {k: v for k, v in prior_summoned.items() if k != dismissed_session_uid}
                    if isinstance(prior_summoned, dict)
                    else None
                )

                handoff_record = {
                    'handoff_id': str(uuid.uuid4()),
                    'from_mode': data.get('capture_mode', 'live_voice_bot'),
                    'to_mode': body.return_mode,
                    'watermark_ms': now_ms,
                    **({'session_uid': dismissed_session_uid} if dismissed_session_uid else {}),
                    'at': datetime.now(timezone.utc).isoformat(),
                }
                handoffs = [*prior_handoffs, handoff_record][-20:]
                # Persist the dismissed session BEFORE sending `leave` so both the bot's voice token is
                # revoked immediately and its terminal lifecycle callback never closes the Bot-Free meeting.
                dismiss_patch: dict[str, Any] = {
                    'capture_mode': body.return_mode,
                    'handoff_watermark_ms': now_ms,
                    'capture_handoffs': handoffs,
                    'dismissed_bot_sessions': dismissed_sessions,
                    'dismissed_bot_workloads': dismissed_workloads,
                }
                if isinstance(prior_summoned, dict):
                    dismiss_patch['summoned_bot_sessions'] = remaining_summoned or None
                await repo.merge_meeting_data(meeting_id, dismiss_patch)
                await repo.set_bot_container(meeting_id=meeting_id, bot_container_id=None)

                leave_failed = False
                if publisher is not None:
                    try:
                        await publisher.publish(leave_command_channel(meeting_id), json.dumps({'action': 'leave'}))
                    except Exception:
                        leave_failed = True

                if runtime is not None and workload_id and (prior_status in _PREACTIVE_STATUSES or leave_failed):
                    deleted_sync = False
                    try:
                        await runtime.delete_workload(str(workload_id))
                        deleted_sync = True
                    except Exception:
                        pass
                    if deleted_sync:
                        remaining_workloads = [
                            w for w in dismissed_workloads
                            if isinstance(w, dict) and str(w.get('workload_id') or '') != str(workload_id)
                        ]
                        cleanup_patch: dict[str, Any] = {
                            'dismissed_bot_workloads': remaining_workloads if remaining_workloads else None,
                        }
                        if not remaining_workloads:
                            cleanup_patch['auth_userdata_path'] = None
                        await repo.merge_meeting_data(meeting_id, cleanup_patch)
                elif not workload_id and not dismissed_workloads and data.get('auth_userdata_path'):
                    await repo.merge_meeting_data(meeting_id, {'auth_userdata_path': None})

                if redis is not None:
                    await redis.delete(
                        f'meeting:capture:{meeting_id}:owner',
                        f'meeting:voice:{meeting_id}:state',
                        f'meeting:voice:{meeting_id}:progress',
                        f'meeting:voice:{meeting_id}:lock',
                    )
                await _publish_handoff_event(
                    meeting_id,
                    user_id,
                    {
                        'type': 'capture.handoff',
                        'meeting_id': meeting_id,
                        'from_mode': 'live_voice_bot',
                        'to_mode': body.return_mode,
                        'watermark_ms': now_ms,
                        'yield_local_capture': False,
                    },
                )
                return {
                    'meeting_id': meeting_id,
                    'capture_mode': body.return_mode,
                    'handoff_watermark_ms': now_ms,
                    'handoff': handoff_record,
                }
            finally:
                if acquired_redis_lock:
                    await _release_redis_lock(redis_lock_key, redis_lock_token)

    return router
