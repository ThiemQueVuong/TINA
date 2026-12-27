"""Owner-authenticated Off-the-Record control + verifiable redaction receipts (Pillar 1).

Supports two complementary privacy mechanisms:
1. **Prospective RAM/Audio Gate** (``active: true | false``): persists active state in Redis,
   publishes ``acts.v1`` ``{"action": "off_the_record", ...}`` directly to the live bot container
   so audio/recording/signal-tape sinks drop frames in RAM before any persistence, and records an
   auditable receipt when closed.
2. **Retroactive Window Scrub** (``scrub_last_seconds``): replaces recent canonical transcript
   segments within the requested window with the transparent marker
   ``[HH:MM–HH:MM · Redacted off-the-record]``, purges queued note projections for those segments,
   and appends a SHA-256 redaction receipt to ``meeting.data['off_the_record_receipts']``.
"""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import time
from typing import Any, Literal
from uuid import uuid4

from fastapi import APIRouter, Header, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool, model_validator

from ..collector.adapters import _iso_to_epoch_ms, _segment_matches_window
from ..collector.processed_notes import purge_queued
from .stop import leave_command_channel
from .stop_router import _resolve_user_id

DEFAULT_MAX_DURATION_MS = 300_000
MAX_DURATION_MS = 1_800_000


class OffTheRecordRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    active: StrictBool | None = None
    max_duration_ms: int = Field(default=DEFAULT_MAX_DURATION_MS, ge=10_000, le=MAX_DURATION_MS, strict=True)
    trigger: Literal['button', 'voice'] = 'button'
    reason: str | None = Field(default=None, max_length=200)
    scrub_last_seconds: int | None = Field(default=None, ge=5, le=300, strict=True)

    @model_validator(mode='after')
    def require_operation(self):
        if self.active is None and self.scrub_last_seconds is None:
            raise ValueError('Specify active (true/false) or scrub_last_seconds')
        return self


def format_redaction_marker(start_ms: int, end_ms: int) -> str:
    def _hm(ms: int) -> str:
        dt = datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc)
        return dt.strftime('%H:%M')
    return f'[{_hm(start_ms)}–{_hm(end_ms)} · Redacted off-the-record]'


def _receipt_sha(payload: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False).encode('utf-8')).hexdigest()


def upsert_otr_receipt(
    existing_receipts: list[Any],
    incoming: dict[str, Any],
    *,
    cap: int = 50,
) -> list[dict[str, Any]]:
    """Idempotently merge or append an Off-the-Record receipt across server & bot sync paths.

    Matches by exact ``redaction_id`` first, then collapses racing server/bot prospective receipts
    for the same window (within 5 s of ``start_ms``) so concurrent UI + bot sync never duplicates.
    """
    receipts: list[dict[str, Any]] = [dict(r) for r in existing_receipts if isinstance(r, dict)]
    rid = str(incoming.get('redaction_id') or '').strip()
    incoming_mode = incoming.get('mode') or ('prospective_ram_gate' if 'dropped_audio_frames' in incoming else None)
    incoming_start = incoming.get('start_ms')

    match_idx: int | None = None
    if rid:
        match_idx = next((idx for idx, r in enumerate(receipts) if str(r.get('redaction_id') or '') == rid), None)
    if match_idx is None and incoming_mode == 'prospective_ram_gate' and isinstance(incoming_start, (int, float)):
        for idx in range(len(receipts) - 1, -1, -1):
            cand = receipts[idx]
            cand_mode = cand.get('mode') or ('prospective_ram_gate' if 'dropped_audio_frames' in cand else None)
            cand_start = cand.get('start_ms')
            if cand_mode == 'prospective_ram_gate' and isinstance(cand_start, (int, float)):
                if abs(int(cand_start) - int(incoming_start)) <= 5000:
                    match_idx = idx
                    break

    if match_idx is None:
        entry = dict(incoming)
        if incoming_mode and 'mode' not in entry:
            entry['mode'] = incoming_mode
        receipts.append(entry)
    else:
        enriched = dict(receipts[match_idx])
        for field in ('dropped_audio_frames', 'dropped_recording_chunks', 'dropped_telemetry_frames'):
            if field in incoming:
                enriched[field] = incoming[field]
        if incoming.get('sha256_receipt') and incoming.get('sha256_receipt') != enriched.get('sha256_receipt'):
            enriched['bot_sha256_receipt'] = incoming['sha256_receipt']
        if incoming.get('end_ms') and (not enriched.get('end_ms') or int(incoming['end_ms']) > int(enriched['end_ms'])):
            enriched['end_ms'] = incoming['end_ms']
        if incoming.get('marker') and not enriched.get('marker'):
            enriched['marker'] = incoming['marker']
        receipts[match_idx] = enriched

    return receipts[-cap:]


def _normalize_segment_ms(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if value <= 0:
        return None
    return int(value * 1000) if value < 1e11 else int(value)


def build_off_the_record_router(repo, redis, publisher, store=None) -> APIRouter:
    router = APIRouter()

    def _state_key(mid: int) -> str:
        return f'meeting:otr:{mid}'

    async def _owned_meeting(mid: int, user_id: int) -> dict[str, Any]:
        row = await repo.get_meeting(mid)
        if not row or str(row.get('user_id')) != str(user_id):
            raise HTTPException(404, 'Meeting not found')
        if (row.get('data') or {}).get('artifact_deletion'):
            raise HTTPException(404, 'Meeting not found')
        return row

    async def _persist_receipt(mid: int, user_id: int, receipt: dict[str, Any]) -> list[dict[str, Any]]:
        row = await _owned_meeting(mid, user_id)
        updated = upsert_otr_receipt(list((row.get('data') or {}).get('off_the_record_receipts') or []), receipt)
        await repo.merge_meeting_data(mid, {'off_the_record_receipts': updated})
        return updated

    async def _scrub_redis_cache(
        mid: int,
        matched_sids: list[str],
        *,
        anchor_ms: int | None,
        window_start_ms: int,
        window_end_ms: int,
        marker: str,
    ) -> list[str]:
        if redis is None:
            return matched_sids
        seg_key = f'meeting:{mid}:segments'
        matched_set = set(matched_sids)
        try:
            raw_map = await redis.hgetall(seg_key)
            for field_key, raw_val in (raw_map.items() if isinstance(raw_map, dict) else []):
                try:
                    parsed = json.loads(raw_val.decode() if isinstance(raw_val, (bytes, bytearray)) else raw_val)
                except Exception:
                    continue
                if not isinstance(parsed, dict):
                    continue
                key_str = field_key.decode() if isinstance(field_key, (bytes, bytearray)) else str(field_key)
                sid = str(parsed.get('segment_id') or key_str)
                if sid in matched_set or _segment_matches_window(
                    parsed,
                    anchor_ms=anchor_ms,
                    window_start_ms=window_start_ms,
                    window_end_ms=window_end_ms,
                ):
                    parsed['text'] = marker
                    if 'canonical_text' in parsed:
                        parsed['canonical_text'] = marker
                    await redis.hset(seg_key, key_str, json.dumps(parsed, ensure_ascii=False))
                    if sid and sid not in matched_set:
                        matched_set.add(sid)
                        matched_sids.append(sid)
        except Exception:
            pass
        await purge_queued(redis, mid)
        return matched_sids

    async def _read_otr_state(mid: int, now_ms: int) -> dict[str, Any]:
        raw = await redis.get(_state_key(mid)) if redis is not None else None
        if isinstance(raw, bytes):
            raw = raw.decode()
        state = json.loads(raw) if raw else {'active': False}
        if state.get('active') and int(state.get('expires_at_ms') or 0) <= now_ms:
            state = {'active': False}
            if redis is not None:
                await redis.delete(_state_key(mid))
        return state

    @router.get('/meetings/{meeting_id}/off-the-record')
    async def get_off_the_record(
        meeting_id: int,
        response: Response,
        x_user_id: str | None = Header(default=None),
    ):
        response.headers['Cache-Control'] = 'no-store'
        user_id = _resolve_user_id(x_user_id)
        row = await _owned_meeting(meeting_id, user_id)
        now_ms = int(time.time() * 1000)
        state = await _read_otr_state(meeting_id, now_ms)
        is_terminal = row.get('status') in ('completed', 'failed')
        active = bool(state.get('active')) and not is_terminal
        receipts = list((row.get('data') or {}).get('off_the_record_receipts') or [])
        return {
            'meeting_id': meeting_id,
            'active': active,
            'redaction_id': state.get('redaction_id') if active else None,
            'started_at_ms': state.get('started_at_ms') if active else None,
            'expires_at_ms': state.get('expires_at_ms') if active else None,
            'trigger': state.get('trigger') if active else None,
            'receipts': receipts,
        }

    @router.post('/meetings/{meeting_id}/off-the-record')
    async def set_off_the_record(
        meeting_id: int,
        body: OffTheRecordRequest,
        response: Response,
        x_user_id: str | None = Header(default=None),
    ):
        response.headers['Cache-Control'] = 'no-store'
        user_id = _resolve_user_id(x_user_id)
        row = await _owned_meeting(meeting_id, user_id)
        now_ms = int(time.time() * 1000)
        receipts = list((row.get('data') or {}).get('off_the_record_receipts') or [])
        new_receipt: dict[str, Any] | None = None
        scrubbed_segments: list[str] = []

        # 1. Optional retroactive scrub over recent transcript segments
        if body.scrub_last_seconds is not None:
            window_start_ms = now_ms - body.scrub_last_seconds * 1000
            marker = format_redaction_marker(window_start_ms, now_ms)
            anchor_ms = _iso_to_epoch_ms(row.get('start_time') or row.get('created_at'))
            if store is not None and hasattr(store, 'redact_recent_segments'):
                scrubbed_segments = list(
                    await store.redact_recent_segments(
                        user_id,
                        meeting_id,
                        window_start_ms=window_start_ms,
                        window_end_ms=now_ms,
                        marker=marker,
                    )
                )
                if redis is not None and getattr(store, '_redis', None) is None:
                    scrubbed_segments = await _scrub_redis_cache(
                        meeting_id,
                        scrubbed_segments,
                        anchor_ms=anchor_ms,
                        window_start_ms=window_start_ms,
                        window_end_ms=now_ms,
                        marker=marker,
                    )
            elif store is not None and hasattr(store, 'get_transcript'):
                doc = await store.get_transcript(
                    user_id,
                    row.get('platform', 'google_meet'),
                    row.get('native_meeting_id', ''),
                )
                segments = (doc or {}).get('segments') or []
                doc_anchor = _iso_to_epoch_ms((doc or {}).get('start_time')) or anchor_ms
                data = dict(row.get('data') or {})
                edits = dict(data.get('transcript_edits') or {})
                now_iso = datetime.now(timezone.utc).isoformat()
                for seg in segments:
                    sid = seg.get('segment_id')
                    if not sid or not _segment_matches_window(
                        seg,
                        anchor_ms=doc_anchor,
                        window_start_ms=window_start_ms,
                        window_end_ms=now_ms,
                    ):
                        continue
                    prev = edits.get(sid) or {'raw_text': marker, 'history': []}
                    prior_history = list(prev.get('history') or [])
                    sanitized = [{**h, 'text': marker} for h in prior_history if isinstance(h, dict)]
                    sanitized.append({
                        'revision': len(prior_history) + 1,
                        'text': marker,
                        'kind': 'off_the_record',
                        'at': now_iso,
                        'actor_id': user_id,
                    })
                    edits[sid] = {'raw_text': marker, 'history': sanitized}
                    scrubbed_segments.append(sid)
                await repo.merge_meeting_data(meeting_id, {'transcript_edits': edits})
                if redis is not None:
                    scrubbed_segments = await _scrub_redis_cache(
                        meeting_id,
                        scrubbed_segments,
                        anchor_ms=doc_anchor,
                        window_start_ms=window_start_ms,
                        window_end_ms=now_ms,
                        marker=marker,
                    )
            elif redis is not None:
                scrubbed_segments = await _scrub_redis_cache(
                    meeting_id,
                    scrubbed_segments,
                    anchor_ms=anchor_ms,
                    window_start_ms=window_start_ms,
                    window_end_ms=now_ms,
                    marker=marker,
                )

            scrub_body = {
                'redaction_id': str(uuid4()),
                'mode': 'retroactive_scrub',
                'start_ms': window_start_ms,
                'end_ms': now_ms,
                'trigger': body.trigger,
                'marker': marker,
                'scrubbed_segment_count': len(scrubbed_segments),
                'scrubbed_segment_ids': scrubbed_segments,
            }
            new_receipt = scrub_body | {'sha256_receipt': _receipt_sha(scrub_body)}
            receipts = await _persist_receipt(meeting_id, user_id, new_receipt)
            if scrubbed_segments and redis is not None and hasattr(redis, 'publish'):
                redacted_frame = json.dumps(
                    {
                        'type': 'transcript.redacted',
                        'meeting_id': meeting_id,
                        'marker': marker,
                        'segment_ids': scrubbed_segments,
                        'redaction_id': scrub_body['redaction_id'],
                    },
                    ensure_ascii=False,
                )
                try:
                    await redis.publish(f'tc:meeting:{meeting_id}:mutable', redacted_frame)
                    await redis.publish(f'u:{user_id}:meetings', redacted_frame)
                except Exception:
                    pass

        # 2. Prospective RAM/audio capture gate toggle via Redis + acts.v1 command bus
        active_state: dict[str, Any] = await _read_otr_state(meeting_id, now_ms)
        if body.active is not None:
            if body.active and row.get('status') in ('completed', 'failed'):
                raise HTTPException(409, 'Meeting has already ended')
            prev = active_state
            if body.active:
                redaction_id = prev.get('redaction_id') if prev.get('active') else str(uuid4())
                started_at_ms = prev.get('started_at_ms') if prev.get('active') else now_ms
                expires_at_ms = now_ms + body.max_duration_ms
                active_state = {
                    'active': True,
                    'redaction_id': redaction_id,
                    'started_at_ms': started_at_ms,
                    'expires_at_ms': expires_at_ms,
                    'trigger': body.trigger,
                }
                if redis is not None:
                    await redis.set(
                        _state_key(meeting_id),
                        json.dumps(active_state),
                        ex=max(10, int(body.max_duration_ms / 1000) + 30),
                    )
                act = {
                    'action': 'off_the_record',
                    'active': True,
                    'redaction_id': redaction_id,
                    'max_duration_ms': body.max_duration_ms,
                    **({'reason': body.reason} if body.reason else {}),
                }
            else:
                if prev.get('active') and prev.get('started_at_ms'):
                    started_at_ms = int(prev['started_at_ms'])
                    marker = format_redaction_marker(started_at_ms, now_ms)
                    rec_body = {
                        'redaction_id': str(prev.get('redaction_id') or uuid4()),
                        'mode': 'prospective_ram_gate',
                        'start_ms': started_at_ms,
                        'end_ms': now_ms,
                        'trigger': prev.get('trigger', body.trigger),
                        'resume_trigger': body.trigger,
                        'marker': marker,
                    }
                    new_receipt = rec_body | {'sha256_receipt': _receipt_sha(rec_body)}
                    receipts = await _persist_receipt(meeting_id, user_id, new_receipt)
                if redis is not None:
                    await redis.delete(_state_key(meeting_id))
                active_state = {'active': False}
                act = {'action': 'off_the_record', 'active': False}

            if publisher is not None:
                await publisher.publish(leave_command_channel(meeting_id), json.dumps(act))

        return {
            'meeting_id': meeting_id,
            'active': bool(active_state.get('active')),
            'redaction_id': active_state.get('redaction_id') if active_state.get('active') else None,
            'started_at_ms': active_state.get('started_at_ms') if active_state.get('active') else None,
            'expires_at_ms': active_state.get('expires_at_ms') if active_state.get('active') else None,
            'receipt': new_receipt,
            'receipts': receipts,
            'scrubbed_segments': scrubbed_segments,
        }

    return router
