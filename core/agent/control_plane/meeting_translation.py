"""Owner-authorized, durable English translations; raw/canonical transcripts are read-only.

Clients advance ready phrases per POST while a translated view is open. SQLite
leases deduplicate concurrent web/extension requests, including separate API processes.
Phrase failures back off independently; service failures cool down the owner's translations.
GET never invokes inference.
"""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime
import json
import logging
import math
import re
import sqlite3
import threading
import time
import unicodedata
import uuid
from pathlib import Path
from typing import Annotated

from fastapi import HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from control_plane.meeting_knowledge import meeting_get
from shared.translation_prompt import (
    MAX_USER_GLOSSARY_TERMS,
    extract_meeting_context,
    normalize_glossary_terms,
)
from shared.translation_text import TRANSLATION_FAILURE_STATUS, visible_translation
from shared.translation_groups import TAIL_QUIET_SECONDS, phrases, source_fingerprint, tail_fingerprint


class Advance(BaseModel):
    model_config = ConfigDict(extra='forbid')
    retry: bool = False
    segment_ids: list[str] = Field(default_factory=list, max_length=128)


class GlossaryUpdate(BaseModel):
    model_config = ConfigDict(extra='forbid')
    terms: list[Annotated[str, Field(max_length=128)]] | None = Field(default=None, max_length=128)
    text: str | None = Field(default=None, max_length=4096)


MAX_PHRASE_FAILURES = 3
MAX_BATCH_PHRASES = 4
BATCH_SEPARATOR = '\n<<<TINA_PHRASE_BOUNDARY>>>\n'
SERVICE_FAILURES = {'auth', 'configuration', 'rate_limit', 'unavailable'}
DRAFT_TTL_SECONDS = 90.0
MAX_EPHEMERAL_DRAFTS = 512
MIN_DRAFT_SOURCE_CHARS = 4
LIVE_PARTIAL_GROUP_PREFIX = 'live:'
MAX_LIVE_PARTIAL_GROUPS = 16
MAX_DRAFTS_PER_ADVANCE = 6
STREAM_KEEPALIVE_SECONDS = 15.0
STREAM_MAX_LIFETIME_SECONDS = 600.0
STREAM_DEBOUNCE_SECONDS = 0.25
STREAM_POLL_CHECK_SECONDS = 1.0
_FAST_LANE_MAX_STREAK = 1
_STORE_ONLY_LOAD_TTL_SECONDS = 5.0
_WORD_TOKEN_RE = re.compile(r'\w+', re.UNICODE)
logger = logging.getLogger('agent_api.meeting_translation')


def _strip_accents(value: str) -> str:
    decomposed = unicodedata.normalize('NFKD', value)
    return ''.join(ch for ch in decomposed if not unicodedata.combining(ch))


def _norm_tokens(value: str) -> list[str]:
    return _WORD_TOKEN_RE.findall(_strip_accents(value.lower()))


def _draft_source_matches(stored_source: str, current_source: str) -> bool:
    """True when ``current_source`` is a continuation or minor ASR revision of ``stored_source``."""
    stored = stored_source.strip()
    current = current_source.strip()
    if not stored or not current:
        return False
    if current.startswith(stored):
        return True
    stored_tokens = _norm_tokens(stored)
    curr_tokens = _norm_tokens(current)
    if not stored_tokens or not curr_tokens:
        return False
    if curr_tokens[:len(stored_tokens)] == stored_tokens:
        return True
    if len(curr_tokens) < max(1, len(stored_tokens) - 1):
        return False
    # Tolerate mid-turn TinyASR punctuation/casing/diacritic/single-word self-corrections
    # while still rejecting unrelated utterances.
    window = curr_tokens[:len(stored_tokens) + 3]
    remaining: dict[str, int] = {}
    for tok in window:
        remaining[tok] = remaining.get(tok, 0) + 1
    matched = 0
    for tok in stored_tokens:
        cnt = remaining.get(tok, 0)
        if cnt > 0:
            matched += 1
            remaining[tok] = cnt - 1
    return (matched / len(stored_tokens)) >= 0.75


class _RedisMeetingHub:
    """Multiplexes one shared Redis pub/sub connection across SSE streams for this app instance."""

    def __init__(self, redis_url: str):
        self._redis_url = redis_url
        self._loop: asyncio.AbstractEventLoop | None = None
        self._lock: asyncio.Lock | None = None
        self._redis = None
        self._pubsub = None
        self._pump_task: asyncio.Task | None = None
        self._subs: dict[int, dict[asyncio.Event, dict[str, object]]] = {}

    def _ensure_loop_lock(self, loop: asyncio.AbstractEventLoop) -> asyncio.Lock:
        if self._loop is not loop or self._lock is None:
            self._loop = loop
            self._lock = asyncio.Lock()
            self._redis = None
            self._pubsub = None
            self._pump_task = None
            self._subs = {}
        return self._lock

    async def _teardown_locked(self) -> None:
        task = self._pump_task
        self._pump_task = None
        pubsub = self._pubsub
        self._pubsub = None
        redis_client = self._redis
        self._redis = None
        if task is not None and task is not asyncio.current_task():
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        if pubsub is not None:
            try:
                await pubsub.aclose()
            except Exception:  # noqa: BLE001
                pass
        if redis_client is not None:
            try:
                await redis_client.aclose()
            except Exception:  # noqa: BLE001
                pass

    async def _pump(self, pubsub) -> None:
        try:
            async for msg in pubsub.listen():
                if not isinstance(msg, dict) or msg.get('type') != 'message':
                    continue
                ch = str(msg.get('channel') or '')
                if ch.startswith('tc:meeting:') and ch.endswith(':mutable'):
                    raw_mid = ch[len('tc:meeting:'):-len(':mutable')]
                    if raw_mid.isdigit():
                        for wake, pending in list((self._subs.get(int(raw_mid)) or {}).items()):
                            pending['transcript'] = True
                            wake.set()
                elif ch.startswith('bm:meeting:') and ch.endswith(':status'):
                    raw_mid = ch[len('bm:meeting:'):-len(':status')]
                    if raw_mid.isdigit():
                        try:
                            frame = json.loads(msg.get('data') or '{}')
                            st = (frame.get('payload') or {}).get('status') if isinstance(frame, dict) else None
                        except ValueError:
                            st = None
                        for wake, pending in list((self._subs.get(int(raw_mid)) or {}).items()):
                            if isinstance(st, str) and st:
                                pending['status'] = st
                            pending['transcript'] = True
                            wake.set()
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            pass
        # EOF or connection error from pubsub.listen(): only tear down and notify if this pump
        # still owns the active pubsub under _lock so a dying pump never kills a reconnected stream.
        lock = self._lock
        if lock is not None:
            async with lock:
                if self._pubsub is pubsub:
                    for bucket in list(self._subs.values()):
                        for wake, pending in list(bucket.items()):
                            pending['redis_broken'] = True
                            wake.set()
                    self._subs.clear()
                    await self._teardown_locked()

    async def subscribe(self, meeting_id: int, wake: asyncio.Event, pending: dict[str, object]) -> bool:
        loop = asyncio.get_running_loop()
        lock = self._ensure_loop_lock(loop)
        async with lock:
            if self._pubsub is None or self._pump_task is None or self._pump_task.done():
                await self._teardown_locked()
                try:
                    import redis.asyncio as aioredis
                    redis_client = aioredis.from_url(
                        self._redis_url,
                        decode_responses=True,
                        socket_connect_timeout=2,
                        health_check_interval=30,
                    )
                    pubsub = redis_client.pubsub(ignore_subscribe_messages=True)
                    channels: list[str] = []
                    for mid in set(self._subs.keys()) | {meeting_id}:
                        channels.append(f'tc:meeting:{mid}:mutable')
                        channels.append(f'bm:meeting:{mid}:status')
                    await pubsub.subscribe(*channels)
                except Exception:  # noqa: BLE001
                    if 'pubsub' in locals() and pubsub is not None:
                        try:
                            await pubsub.aclose()
                        except Exception:  # noqa: BLE001
                            pass
                    if 'redis_client' in locals() and redis_client is not None:
                        try:
                            await redis_client.aclose()
                        except Exception:  # noqa: BLE001
                            pass
                    if self._subs:
                        for existing_bucket in list(self._subs.values()):
                            for existing_wake, existing_pending in list(existing_bucket.items()):
                                existing_pending['redis_broken'] = True
                                existing_wake.set()
                        self._subs.clear()
                    return False
                self._redis = redis_client
                self._pubsub = pubsub
                self._subs.setdefault(meeting_id, {})[wake] = pending
                self._pump_task = asyncio.create_task(self._pump(pubsub))
                return True
            bucket = self._subs.get(meeting_id)
            if not bucket:
                try:
                    await self._pubsub.subscribe(f'tc:meeting:{meeting_id}:mutable', f'bm:meeting:{meeting_id}:status')
                except Exception:  # noqa: BLE001
                    for existing_bucket in list(self._subs.values()):
                        for existing_wake, existing_pending in list(existing_bucket.items()):
                            existing_pending['redis_broken'] = True
                            existing_wake.set()
                    self._subs.clear()
                    await self._teardown_locked()
                    return False
                self._subs[meeting_id] = {wake: pending}
            else:
                bucket[wake] = pending
            return True

    async def unsubscribe(self, meeting_id: int, wake: asyncio.Event, pending: dict[str, object]) -> None:
        loop = asyncio.get_running_loop()
        if self._loop is not loop or self._lock is None:
            return
        async with self._lock:
            try:
                bucket = self._subs.get(meeting_id)
                if bucket is not None:
                    bucket.pop(wake, None)
                    if not bucket:
                        self._subs.pop(meeting_id, None)
                        if self._pubsub is not None and hasattr(self._pubsub, 'unsubscribe'):
                            try:
                                await self._pubsub.unsubscribe(
                                    f'tc:meeting:{meeting_id}:mutable', f'bm:meeting:{meeting_id}:status',
                                )
                            except Exception:  # noqa: BLE001
                                pass
            finally:
                if not self._subs:
                    await self._teardown_locked()


def _snapshot_digest(snap: dict) -> str:
    return json.dumps({
        'status': snap.get('status'),
        'completed': snap.get('completed'),
        'total': snap.get('total'),
        'can_advance': snap.get('can_advance'),
        'retry_after': snap.get('retry_after'),
        'service_error': snap.get('service_error'),
        'groups': [
            [g.get('group_id'), g.get('status'), g.get('ready'), g.get('source_text'), g.get('translated_text')]
            for g in (snap.get('groups') or [])
        ],
    }, ensure_ascii=False, separators=(',', ':'))


def _parse_epoch_ms(value, fallback_seconds=None) -> float:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        return float(value * 1000.0 if 0 < value < 100_000_000_000 else value)
    if isinstance(value, str) and value.strip():
        try:
            parsed = datetime.fromisoformat(value.strip().replace('Z', '+00:00'))
            return float(parsed.timestamp() * 1000.0)
        except ValueError:
            pass
    if isinstance(fallback_seconds, (int, float)) and not isinstance(fallback_seconds, bool) and math.isfinite(fallback_seconds):
        return float(fallback_seconds * 1000.0 if 0 <= fallback_seconds < 100_000_000_000 else fallback_seconds)
    return 0.0


def _live_partial_groups(raw_segments, canonical_ids: set[str]) -> list[dict]:
    """Build ephemeral waiting groups for live Redis segments not yet flushed into canonical Postgres.

    Covers BOTH in-flight (`completed=False`) partial ASR AND newly finalized (`completed=True`)
    segments sitting inside db_writer's immutability window so live translation has zero 30s gap.
    """
    if not isinstance(raw_segments, list):
        return []
    partials = []
    for row in raw_segments:
        if not isinstance(row, dict):
            continue
        sid = row.get('segment_id')
        if not isinstance(sid, str) or not sid or len(sid) > 512 or sid in canonical_ids:
            continue
        raw_text = row.get('canonical_text') if isinstance(row.get('canonical_text'), str) else row.get('text')
        if not isinstance(raw_text, str):
            continue
        clean = raw_text.strip()
        if len(clean) < MIN_DRAFT_SOURCE_CHARS or len(raw_text) > 10000:
            continue
        raw_rev = row.get('revision')
        revision = raw_rev if isinstance(raw_rev, int) and not isinstance(raw_rev, bool) and raw_rev >= 0 else 0
        start_ms = _parse_epoch_ms(row.get('start_ms') if row.get('start_ms') is not None else row.get('absolute_start_time'), row.get('start'))
        end_ms = _parse_epoch_ms(row.get('end_ms') if row.get('end_ms') is not None else row.get('absolute_end_time'), row.get('end', row.get('start')))
        if end_ms < start_ms:
            end_ms = start_ms
        partials.append({
            'group_id': f'{LIVE_PARTIAL_GROUP_PREFIX}{sid}',
            'members': [{'segment_id': sid, 'source_text': raw_text, 'revision': revision}],
            'source_text': clean,
            'speaker_id': str(row.get('speaker_id') or ''),
            'speaker_name': str(row.get('speaker_name') or row.get('speaker') or ''),
            'start_ms': start_ms,
            'end_ms': end_ms,
            'ready': False,
        })
    partials.sort(key=lambda g: g['start_ms'])
    return partials[-MAX_LIVE_PARTIAL_GROUPS:]


def retry_delay(failures):
    return (15, 60, 300)[min(failures, 3) - 1]


def cached_text(saved, group):
    if not group['ready'] or not saved:
        return None
    fingerprints = {source_fingerprint(group)}
    if all(member.get('revision', 0) == 0 for member in group['members']):
        # Existing unedited phrase results predate revision-bearing source members.
        legacy = {**group, 'members': [{'segment_id': m['segment_id'], 'source_text': m['source_text']}
                                     for m in group['members']]}
        fingerprints.add(source_fingerprint(legacy))
    if saved['source_hash'] not in fingerprints:
        return None
    try:
        return visible_translation(saved['translated'])
    except ValueError:
        return None


def failure_code(exc):
    if isinstance(exc, HTTPException):
        return {401: 'auth', 403: 'auth', 404: 'configuration', 429: 'rate_limit',
                422: 'invalid_translation', 400: 'request_rejected', 408: 'timeout',
                504: 'timeout'}.get(exc.status_code, 'unavailable')
    return 'invalid_translation' if isinstance(exc, ValueError) else 'unavailable'


class TranslationStore:
    def __init__(self, path: Path, *, service_store: TranslationStore | None = None, lang: str = 'en', s3_store=None):
        self.path = path
        self._service_store = service_store
        self._peer_stores: list[TranslationStore] = []
        if service_store is not None:
            service_store._peer_stores.append(self)
        self._lang = lang if lang in ('en', 'vi') else 'en'
        self._s3_store = s3_store
        self._init_lock = threading.Lock()
        self._initialized = False
        self._last_observed: dict[tuple[str, int], str] = {}
        self._draft_lock = threading.Lock()
        self._drafts: dict[tuple[str, int, str], tuple[str, str, str, float]] = {}
        self._draft_attempted: dict[tuple[str, int, str], tuple[str, float]] = {}
        self._draft_latest_claim: dict[tuple[str, int, str], tuple[str, int, float]] = {}
        self._draft_inflight: dict[tuple[str, int, str, str], tuple[int, int, float]] = {}
        self._draft_owner_gen: dict[str, int] = {}
        self._draft_seq = 0
        self._watch_lock = threading.Lock()
        self._watchers: dict[tuple[str, int], set[tuple[asyncio.AbstractEventLoop, asyncio.Event]]] = {}

    def _hydrate_meeting_from_s3(self, owner: str, meeting: int) -> None:
        loader = getattr(self._s3_store, 'load_meeting_translations', None)
        if not callable(loader):
            return
        entries = loader(owner, meeting, self._lang)
        if not isinstance(entries, dict) or not entries:
            return
        rows = []
        for phrase_id, item in entries.items():
            if not (isinstance(item, dict) and item.get('source_hash') and item.get('translated')):
                continue
            raw_ts = item.get('updated_at')
            try:
                ts = float(raw_ts) if raw_ts is not None else 0.0
            except (TypeError, ValueError):
                ts = 0.0
            rows.append((owner, meeting, str(phrase_id), str(item['source_hash']), str(item['translated']), ts))
        if not rows:
            return
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.executemany(
                '''INSERT INTO phrase_translations(owner, meeting, phrase, source_hash, translated, updated_at)
                   VALUES (?,?,?,?,?,?)
                   ON CONFLICT(owner, meeting, phrase) DO UPDATE SET
                       source_hash=excluded.source_hash,
                       translated=excluded.translated,
                       updated_at=excluded.updated_at
                   WHERE excluded.updated_at >= phrase_translations.updated_at
                     AND (excluded.source_hash != phrase_translations.source_hash
                          OR excluded.translated != phrase_translations.translated)''',
                rows,
            )
            db.commit()

    def _persist_meeting_to_s3(self, owner: str, meeting: int, *, updated_phrases: set[str] | None = None) -> None:
        saver = getattr(self._s3_store, 'save_meeting_translations', None)
        if not callable(saver):
            return
        with self.connect() as db:
            rows = db.execute(
                'SELECT phrase, source_hash, translated, updated_at FROM phrase_translations WHERE owner=? AND meeting=?',
                (owner, meeting),
            ).fetchall()
        if not rows:
            return
        # Always persist the full local phrase map (each carrying its own `updated_at`) so an
        # uncontested S3 IfMatch PUT never overwrites the meeting object with only the latest batch.
        # Concurrent cross-task edits merge per-phrase by `updated_at` inside save_meeting_translations.
        _ = updated_phrases
        entries = {
            str(r['phrase']): {
                'source_hash': str(r['source_hash']),
                'translated': str(r['translated']),
                'updated_at': float(r['updated_at'] or 0.0),
            }
            for r in rows
            if r['phrase'] and r['source_hash'] and r['translated']
        }
        if entries:
            saver(owner, meeting, self._lang, entries)

    def _hydrate_glossary_from_s3(self, owner: str, *, force: bool = False) -> None:
        loader = getattr(self._s3_store, 'load_translation_glossary', None)
        if not callable(loader):
            return
        try:
            doc = loader(owner, force=force) if force else loader(owner)
        except TypeError:
            doc = loader(owner)
        if not isinstance(doc, dict):
            return
        raw_terms = doc.get('terms')
        terms = normalize_glossary_terms(raw_terms if isinstance(raw_terms, list) else [], max_terms=MAX_USER_GLOSSARY_TERMS)
        remote_ts = float(doc.get('updated_at') or 0.0)
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            local = db.execute(
                'SELECT terms_json, updated_at FROM translation_glossary WHERE owner=?',
                (owner,),
            ).fetchone()
            local_ts = float(local['updated_at']) if local and local['updated_at'] else 0.0
            local_json = str(local['terms_json']) if local and local['terms_json'] else ''
            remote_json = json.dumps(terms, ensure_ascii=False)
            # Only fetched when S3 returned a new ETag (304 returns None): trust the new S3
            # snapshot when content differs instead of letting NTP clock skew suppress updates.
            if local is None or remote_json != local_json or remote_ts > local_ts:
                db.execute(
                    'INSERT OR REPLACE INTO translation_glossary(owner, terms_json, updated_at) VALUES (?,?,?)',
                    (owner, remote_json, max(remote_ts, local_ts) or time.time()),
                )
            db.commit()

    def _persist_glossary_to_s3(
        self, owner: str, terms: list[str], updated_at: float, *, merge_terms: list[str] | None = None,
    ) -> list[str]:
        saver = getattr(self._s3_store, 'save_translation_glossary', None)
        if not callable(saver):
            return list(terms)
        try:
            res = saver(owner, terms, updated_at, merge_terms=merge_terms) if merge_terms is not None else saver(owner, terms, updated_at)
        except TypeError:
            res = saver(owner, terms, updated_at)
        if isinstance(res, list):
            return normalize_glossary_terms(res, max_terms=MAX_USER_GLOSSARY_TERMS)
        return list(terms)

    def add_watcher(self, owner: str, meeting: int, loop: asyncio.AbstractEventLoop, event: asyncio.Event) -> None:
        key = (owner, meeting)
        with self._watch_lock:
            self._watchers.setdefault(key, set()).add((loop, event))

    def remove_watcher(self, owner: str, meeting: int, loop: asyncio.AbstractEventLoop, event: asyncio.Event) -> None:
        key = (owner, meeting)
        with self._watch_lock:
            bucket = self._watchers.get(key)
            if bucket is not None:
                bucket.discard((loop, event))
                if not bucket:
                    self._watchers.pop(key, None)

    def notify(self, owner: str, meeting: int) -> None:
        with self._watch_lock:
            targets = list(self._watchers.get((owner, meeting), ()))
        for loop, event in targets:
            try:
                if not loop.is_closed():
                    loop.call_soon_threadsafe(event.set)
            except RuntimeError:
                pass

    def notify_owner(self, owner: str) -> None:
        with self._watch_lock:
            targets = [item for (o, _m), bucket in self._watchers.items() if o == owner for item in bucket]
        for loop, event in targets:
            try:
                if not loop.is_closed():
                    loop.call_soon_threadsafe(event.set)
            except RuntimeError:
                pass

    def _evict_dict_locked(self, table: dict, now: float) -> None:
        if len(table) < MAX_EPHEMERAL_DRAFTS:
            return
        cutoff = now - DRAFT_TTL_SECONDS
        expired = [k for k, v in table.items() if v[-1] < cutoff]
        for k in expired:
            table.pop(k, None)
        if len(table) >= MAX_EPHEMERAL_DRAFTS:
            oldest = min(table.items(), key=lambda item: item[1][-1])[0]
            table.pop(oldest, None)

    def store_draft(self, owner: str, meeting: int, phrase: str, source_hash: str, translated: str, *, source_text: str = '') -> None:
        """Store an ephemeral live-tail draft translation in memory (never written to SQLite cache)."""
        try:
            clean = visible_translation(translated)
        except ValueError:
            return
        now = time.time()
        key = (owner, meeting, phrase)
        with self._draft_lock:
            if key not in self._drafts:
                self._evict_dict_locked(self._drafts, now)
            self._drafts[key] = (source_hash, source_text.strip(), clean, now)
        self.notify(owner, meeting)

    def get_draft(self, owner: str, meeting: int, phrase: str, source_hash: str) -> str | None:
        now = time.time()
        key = (owner, meeting, phrase)
        with self._draft_lock:
            entry = self._drafts.get(key)
            if entry is None:
                return None
            stored_hash, _stored_source, translated, stored_at = entry
            if now - stored_at > DRAFT_TTL_SECONDS:
                self._drafts.pop(key, None)
                return None
            if stored_hash != source_hash:
                return None
            return translated

    def get_display_draft(self, owner: str, meeting: int, phrase: str, source_hash: str, current_source_text: str) -> str | None:
        """Return exact draft or, for a growing/revised live partial, the previous matching draft to avoid blank flicker."""
        now = time.time()
        key = (owner, meeting, phrase)
        with self._draft_lock:
            entry = self._drafts.get(key)
            if entry is None:
                return None
            stored_hash, stored_source, translated, stored_at = entry
            if now - stored_at > DRAFT_TTL_SECONDS:
                self._drafts.pop(key, None)
                return None
            if stored_hash == source_hash:
                return translated
            if phrase.startswith(LIVE_PARTIAL_GROUP_PREFIX) and stored_source and _draft_source_matches(stored_source, current_source_text):
                return translated
            return None

    def get_inherited_live_draft(self, owner: str, meeting: int, group: dict) -> tuple[str | None, bool]:
        """Carry over an unexpired ``live:<sid>`` draft onto a freshly flushed canonical phrase to avoid blank flicker & duplicate drafts."""
        members = group.get('members') or []
        if not members:
            return None, False
        now = time.time()
        with self._draft_lock:
            if len(members) == 1:
                sid = members[0].get('segment_id')
                if not isinstance(sid, str) or not sid:
                    return None, False
                key = (owner, meeting, f'{LIVE_PARTIAL_GROUP_PREFIX}{sid}')
                entry = self._drafts.get(key)
                if entry is None:
                    return None, False
                _stored_hash, stored_source, translated, stored_at = entry
                if now - stored_at > DRAFT_TTL_SECONDS:
                    self._drafts.pop(key, None)
                    return None, False
                group_src = str(group.get('source_text') or '').strip()
                if stored_source and stored_source == group_src:
                    return translated, True
                if stored_source and _draft_source_matches(stored_source, group_src):
                    return translated, False
                return None, False
            parts: list[str] = []
            all_exact = True
            for member in members:
                sid = member.get('segment_id')
                if not isinstance(sid, str) or not sid:
                    return None, False
                key = (owner, meeting, f'{LIVE_PARTIAL_GROUP_PREFIX}{sid}')
                entry = self._drafts.get(key)
                if entry is None:
                    return None, False
                _stored_hash, stored_source, translated, stored_at = entry
                if now - stored_at > DRAFT_TTL_SECONDS:
                    self._drafts.pop(key, None)
                    return None, False
                member_src = str(member.get('source_text') or '').strip()
                if stored_source == member_src:
                    parts.append(translated)
                elif stored_source and _draft_source_matches(stored_source, member_src):
                    parts.append(translated)
                    all_exact = False
                else:
                    return None, False
            return ' '.join(parts), all_exact

    def needs_draft(self, owner: str, meeting: int, phrase: str, source_hash: str) -> bool:
        """True only if no draft exists, is in-flight, or was already attempted for this exact source_hash."""
        now = time.time()
        key = (owner, meeting, phrase)
        with self._draft_lock:
            inflight = self._draft_inflight.get((owner, meeting, phrase, source_hash))
            if inflight is not None:
                if now - inflight[2] <= DRAFT_TTL_SECONDS:
                    return False
                self._draft_inflight.pop((owner, meeting, phrase, source_hash), None)
            cached = self._drafts.get(key)
            if cached is not None and cached[0] == source_hash and now - cached[-1] <= DRAFT_TTL_SECONDS:
                return False
            attempted = self._draft_attempted.get(key)
            if attempted is not None:
                if now - attempted[1] > DRAFT_TTL_SECONDS:
                    self._draft_attempted.pop(key, None)
                elif attempted[0] == source_hash:
                    return False
            return True

    def claim_draft_token(self, owner: str, meeting: int, phrase: str, source_hash: str) -> tuple[int, int] | None:
        """Atomically claim one ephemeral draft attempt and return its caller-held fence token ``(owner_gen, seq)``."""
        now = time.time()
        key = (owner, meeting, phrase)
        inflight_key = (owner, meeting, phrase, source_hash)
        with self._draft_lock:
            inflight = self._draft_inflight.get(inflight_key)
            if inflight is not None and now - inflight[2] <= DRAFT_TTL_SECONDS:
                return None
            cached = self._drafts.get(key)
            if cached is not None and cached[0] == source_hash and now - cached[-1] <= DRAFT_TTL_SECONDS:
                return None
            attempted = self._draft_attempted.get(key)
            if attempted is not None and attempted[0] == source_hash and now - attempted[1] <= DRAFT_TTL_SECONDS:
                return None
            if key not in self._draft_attempted:
                self._evict_dict_locked(self._draft_attempted, now)
            if key not in self._draft_latest_claim:
                self._evict_dict_locked(self._draft_latest_claim, now)
            self._draft_seq += 1
            seq = self._draft_seq
            owner_gen = self._draft_owner_gen.get(owner, 0)
            self._draft_attempted[key] = (source_hash, now)
            self._draft_latest_claim[key] = (source_hash, seq, now)
            self._draft_inflight[inflight_key] = (owner_gen, seq, now)
            return (owner_gen, seq)

    def claim_draft(self, owner: str, meeting: int, phrase: str, source_hash: str) -> bool:
        """Atomically claim one ephemeral draft attempt for ``source_hash`` (dedups concurrent tabs & failures)."""
        return self.claim_draft_token(owner, meeting, phrase, source_hash) is not None

    def finish_draft(
        self,
        owner: str,
        meeting: int,
        phrase: str,
        source_hash: str,
        translated: str | None,
        *,
        source_text: str = '',
        claim_token: tuple[int, int] | None = None,
    ) -> bool:
        """Commit a claimed draft only if neither a newer claim nor a glossary/final clear superseded it."""
        clean = None
        if isinstance(translated, str) and translated.strip():
            try:
                clean = visible_translation(translated)
            except ValueError:
                clean = None
        now = time.time()
        key = (owner, meeting, phrase)
        inflight_key = (owner, meeting, phrase, source_hash)
        stored = False
        with self._draft_lock:
            inflight = self._draft_inflight.get(inflight_key)
            if inflight is None:
                return False
            if claim_token is not None and inflight[:2] != claim_token:
                # Stale caller from before clear_owner_drafts()/TTL reclaim must NEVER pop a newer claim!
                return False
            self._draft_inflight.pop(inflight_key, None)
            if clean is not None:
                claim_owner_gen, claim_seq, _started = inflight
                current_owner_gen = self._draft_owner_gen.get(owner, 0)
                latest = self._draft_latest_claim.get(key)
                if (
                    claim_owner_gen == current_owner_gen
                    and latest is not None
                    and latest[0] == source_hash
                    and latest[1] == claim_seq
                ):
                    if key not in self._drafts:
                        self._evict_dict_locked(self._drafts, now)
                    self._drafts[key] = (source_hash, source_text.strip(), clean, now)
                    stored = True
        if stored:
            self.notify(owner, meeting)
        return stored

    def release_draft(
        self,
        owner: str,
        meeting: int,
        phrase: str,
        source_hash: str,
        *,
        claim_token: tuple[int, int] | None = None,
    ) -> None:
        """Undo an unclaimed batch-draft slot so a fallback single-draft pass can pick it up."""
        key = (owner, meeting, phrase)
        inflight_key = (owner, meeting, phrase, source_hash)
        with self._draft_lock:
            inflight = self._draft_inflight.get(inflight_key)
            if claim_token is not None and (inflight is None or inflight[:2] != claim_token):
                return
            self._draft_inflight.pop(inflight_key, None)
            attempted = self._draft_attempted.get(key)
            if attempted is not None and attempted[0] == source_hash:
                self._draft_attempted.pop(key, None)
            latest = self._draft_latest_claim.get(key)
            if latest is not None and latest[0] == source_hash and (claim_token is None or latest[1] == claim_token[1]):
                self._draft_latest_claim.pop(key, None)

    def clear_draft(self, owner: str, meeting: int, phrase: str) -> None:
        key = (owner, meeting, phrase)
        with self._draft_lock:
            self._drafts.pop(key, None)
            self._draft_attempted.pop(key, None)
            self._draft_latest_claim.pop(key, None)
            for ik in [ik for ik in self._draft_inflight if ik[:3] == key]:
                self._draft_inflight.pop(ik, None)

    def clear_owner_drafts(self, owner: str) -> None:
        """Drop all in-memory ephemeral drafts for ``owner`` (e.g. after updating Word List mid-meeting)."""
        with self._draft_lock:
            self._draft_owner_gen[owner] = self._draft_owner_gen.get(owner, 0) + 1
            for k in [k for k in self._drafts if k[0] == owner]:
                self._drafts.pop(k, None)
            for k in [k for k in self._draft_attempted if k[0] == owner]:
                self._draft_attempted.pop(k, None)
            for k in [k for k in self._draft_latest_claim if k[0] == owner]:
                self._draft_latest_claim.pop(k, None)
            for k in [k for k in self._draft_inflight if k[0] == owner]:
                self._draft_inflight.pop(k, None)
        self.notify_owner(owner)

    def _ensure_initialized(self) -> None:
        if self._initialized and self.path.exists():
            return
        with self._init_lock:
            if self._initialized and self.path.exists():
                return
            self.path.parent.mkdir(parents=True, exist_ok=True)
            connection = sqlite3.connect(self.path, timeout=5, isolation_level=None)
            connection.row_factory = sqlite3.Row
            try:
                connection.execute('PRAGMA journal_mode=WAL')
                connection.execute('PRAGMA synchronous=NORMAL')
                connection.execute('PRAGMA busy_timeout=5000')
                connection.executescript('''
                    CREATE TABLE IF NOT EXISTS phrase_translations (
                        owner TEXT, meeting INTEGER, phrase TEXT, source_hash TEXT, translated TEXT,
                        updated_at REAL NOT NULL DEFAULT 0,
                        PRIMARY KEY(owner, meeting, phrase));
                    CREATE TABLE IF NOT EXISTS translation_tails (
                        owner TEXT, meeting INTEGER, source_hash TEXT, observed_at REAL,
                        PRIMARY KEY(owner, meeting));
                    CREATE TABLE IF NOT EXISTS translation_jobs (
                        owner TEXT, meeting INTEGER, token TEXT DEFAULT '', lease REAL DEFAULT 0,
                        failures INTEGER DEFAULT 0, retry_at REAL DEFAULT 0,
                        PRIMARY KEY(owner, meeting));
                    CREATE TABLE IF NOT EXISTS translation_phrase_attempts (
                        owner TEXT, meeting INTEGER, phrase TEXT, source_hash TEXT,
                        attempts INTEGER DEFAULT 0, failures INTEGER DEFAULT 0,
                        retry_at REAL DEFAULT 0, error_code TEXT DEFAULT '',
                        PRIMARY KEY(owner, meeting, phrase));
                    CREATE TABLE IF NOT EXISTS translation_services (
                        owner TEXT PRIMARY KEY, failures INTEGER DEFAULT 0, retry_at REAL DEFAULT 0,
                        error_code TEXT DEFAULT '', generation INTEGER DEFAULT 0);
                    CREATE TABLE IF NOT EXISTS translation_glossary (
                        owner TEXT PRIMARY KEY,
                        terms_json TEXT NOT NULL DEFAULT '[]',
                        updated_at REAL NOT NULL DEFAULT 0);
                ''')
                if connection.execute('PRAGMA user_version').fetchone()[0] < 1:
                    connection.execute('BEGIN IMMEDIATE')
                    # Another API process may have migrated while this connection waited.
                    if connection.execute('PRAGMA user_version').fetchone()[0] < 1:
                        columns = {row['name'] for row in connection.execute('PRAGMA table_info(translation_jobs)')}
                        for name, definition in (('phrase', "TEXT DEFAULT ''"), ('source_hash', "TEXT DEFAULT ''"),
                                                 ('service_generation', 'INTEGER DEFAULT 0')):
                            if name not in columns:
                                connection.execute(f'ALTER TABLE translation_jobs ADD COLUMN {name} {definition}')
                        # Legacy errors have no phrase identity/type. Preserve their remaining
                        # cooldown as a conservative owner service failure, and preserve leases.
                        for row in connection.execute('SELECT owner, MAX(retry_at) AS retry_at, MAX(failures) AS failures FROM translation_jobs WHERE retry_at > 0 GROUP BY owner').fetchall():
                            connection.execute('INSERT OR IGNORE INTO translation_services(owner, failures, retry_at, error_code) VALUES (?,?,?,?)',
                                               (row['owner'], row['failures'], row['retry_at'], 'unavailable'))
                        connection.execute('UPDATE translation_jobs SET failures=0, retry_at=0')
                        connection.execute('PRAGMA user_version=1')
                    connection.commit()
                if connection.execute('PRAGMA user_version').fetchone()[0] < 2:
                    connection.execute('BEGIN IMMEDIATE')
                    if connection.execute('PRAGMA user_version').fetchone()[0] < 2:
                        pt_cols = {row['name'] for row in connection.execute('PRAGMA table_info(phrase_translations)')}
                        if 'updated_at' not in pt_cols:
                            connection.execute('ALTER TABLE phrase_translations ADD COLUMN updated_at REAL NOT NULL DEFAULT 0')
                        connection.execute('PRAGMA user_version=2')
                    connection.commit()
                self._last_observed.clear()
                self._initialized = True
            finally:
                connection.close()

    @contextmanager
    def connect(self):
        self._ensure_initialized()
        connection = sqlite3.connect(self.path, timeout=5, isolation_level=None)
        connection.row_factory = sqlite3.Row
        try:
            connection.execute('PRAGMA busy_timeout=5000')
            yield connection
        finally:
            connection.close()

    def observe(self, owner, meeting, segments):
        """Use observed stability, not capture wall time: delayed ASR must still be buffered."""
        digest = tail_fingerprint(segments)
        obs_key = (owner, meeting)
        if self._initialized and self.path.exists() and self._last_observed.get(obs_key) == digest:
            return
        now = time.time()
        with self.connect() as db:
            db.execute('''INSERT INTO translation_tails VALUES (?,?,?,?)
                          ON CONFLICT(owner, meeting) DO UPDATE SET
                          source_hash=excluded.source_hash, observed_at=excluded.observed_at
                          WHERE translation_tails.source_hash != excluded.source_hash''',
                       (owner, meeting, digest, now))
        if len(self._last_observed) >= 2048:
            self._last_observed.clear()
        self._last_observed[obs_key] = digest

    def _read_shared_service(self, owner: str, *, ensure_row: bool = False) -> dict:
        target = self._service_store or self
        with target.connect() as db:
            if ensure_row:
                db.execute('BEGIN IMMEDIATE')
                db.execute('INSERT OR IGNORE INTO translation_services(owner) VALUES (?)', (owner,))
                row = db.execute('SELECT * FROM translation_services WHERE owner=?', (owner,)).fetchone()
                db.commit()
            else:
                row = db.execute('SELECT * FROM translation_services WHERE owner=?', (owner,)).fetchone()
        return dict(row) if row else {'owner': owner, 'failures': 0, 'retry_at': 0.0, 'error_code': '', 'generation': 0}

    def _record_shared_service_failure(self, owner: str, error_code: str) -> None:
        target = self._service_store or self
        with target.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('INSERT OR IGNORE INTO translation_services(owner) VALUES (?)', (owner,))
            service = db.execute('SELECT * FROM translation_services WHERE owner=?', (owner,)).fetchone()
            failures = service['failures'] + 1
            db.execute(
                'UPDATE translation_services SET failures=?, retry_at=?, error_code=?, generation=generation+1 WHERE owner=?',
                (failures, time.time() + retry_delay(failures), error_code, owner),
            )
            db.commit()

    def _clear_shared_service_if_generation(self, owner: str, generation: int) -> None:
        target = self._service_store or self
        with target.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute(
                'UPDATE translation_services SET failures=0, retry_at=0, error_code=? WHERE owner=? AND generation=?',
                ('', owner, generation),
            )
            db.commit()

    def snapshot(self, owner, meeting, segments, live=False, *, draft_enabled=False, live_partials=None, draft_independent=False, target_language='en'):
        self._hydrate_meeting_from_s3(owner, meeting)
        with self.connect() as db:
            db.execute('BEGIN')
            cached = {row['phrase']: row for row in db.execute(
                'SELECT * FROM phrase_translations WHERE owner=? AND meeting=?', (owner, meeting))}
            attempts = {row['phrase']: row for row in db.execute(
                'SELECT * FROM translation_phrase_attempts WHERE owner=? AND meeting=?', (owner, meeting))}
            job = db.execute('SELECT * FROM translation_jobs WHERE owner=? AND meeting=?', (owner, meeting)).fetchone()
            tail = db.execute('SELECT * FROM translation_tails WHERE owner=? AND meeting=?', (owner, meeting)).fetchone()
            service = None if self._service_store is not None else db.execute(
                'SELECT * FROM translation_services WHERE owner=?', (owner,)).fetchone()
            db.commit()
        if self._service_store is not None:
            service = self._read_shared_service(owner)
        now = time.time()
        tail_ready = not live or bool(tail and tail['source_hash'] == tail_fingerprint(segments)
                                      and now - tail['observed_at'] >= TAIL_QUIET_SECONDS)
        rows = []
        running = bool(job and job['lease'] > now)
        running_phrases = set()
        if running and job['phrase']:
            try:
                parsed_running = json.loads(job['phrase']) if job['phrase'].startswith('{') else None
            except ValueError:
                parsed_running = None
            if isinstance(parsed_running, dict):
                running_phrases = {(pid, shash) for pid, shash in parsed_running.items()}
            else:
                running_phrases = {(job['phrase'], job['source_hash'])}
        inherited_exact_ids: set[str] = set()
        grouped = phrases(segments, tail_ready=tail_ready)
        if len(grouped) > 2000:
            grouped = grouped[-2000:]
        for group in grouped:
            digest = source_fingerprint(group)
            attempt = attempts.get(group['group_id'])
            if attempt and attempt['source_hash'] != digest:
                attempt = None
            translated = cached_text(cached.get(group['group_id']), group)
            status = 'pending'
            if translated:
                status = 'complete'
                if live and (self._drafts or self._draft_attempted or self._draft_inflight):
                    self.clear_draft(owner, meeting, group['group_id'])
                    for member in group.get('members') or ():
                        sid = member.get('segment_id')
                        if isinstance(sid, str) and sid:
                            self.clear_draft(owner, meeting, f'{LIVE_PARTIAL_GROUP_PREFIX}{sid}')
            elif not group['ready']:
                status = 'waiting'
            elif (group['group_id'], digest) in running_phrases:
                status = 'running'
            elif attempt and attempt['failures'] >= MAX_PHRASE_FAILURES:
                status = 'failed'
            elif attempt and attempt['retry_at'] > now:
                status = 'retrying'
            display_translated = translated
            if display_translated is None and live and status in ('waiting', 'pending', 'running'):
                # Surface matching ephemeral live-tail draft without counting it as finalized/complete.
                display_translated = self.get_draft(owner, meeting, group['group_id'], digest)
                if display_translated is None:
                    inherited, inherited_exact = self.get_inherited_live_draft(owner, meeting, group)
                    if inherited is not None:
                        display_translated = inherited
                        if inherited_exact:
                            inherited_exact_ids.add(group['group_id'])
            row = {**group, 'translated_text': display_translated, 'status': status,
                   'attempts': attempt['attempts'] if attempt else 0,
                   'retry_after': max(0, int(attempt['retry_at'] - now) + 1) if status == 'retrying' else 0}
            if attempt and attempt['error_code'] and status in ('pending', 'retrying', 'failed'):
                row['error_code'] = attempt['error_code']
            rows.append(row)
        if live and draft_enabled and live_partials:
            for partial in live_partials:
                if len(rows) >= 2000:
                    break
                digest = source_fingerprint(partial)
                display_translated = self.get_display_draft(
                    owner, meeting, partial['group_id'], digest, partial['source_text'],
                )
                rows.append({
                    **partial,
                    'translated_text': display_translated,
                    'status': 'waiting',
                    'attempts': 0,
                    'retry_after': 0,
                })
        pending = sum(row['status'] != 'complete' for row in rows)
        service_paused = bool(service and service['retry_at'] > now)
        has_undrafted_tail = bool(
            live
            and draft_enabled
            and any(
                row['status'] == 'waiting'
                and row['group_id'] not in inherited_exact_ids
                and len(row['source_text'].strip()) >= MIN_DRAFT_SOURCE_CHARS
                and self.needs_draft(owner, meeting, row['group_id'], source_fingerprint(row))
                for row in rows
            )
        )
        has_pending_final = any(row['status'] == 'pending' for row in rows)
        eligible = has_pending_final or has_undrafted_tail
        blocked = [row for row in rows if row['status'] in ('retrying', 'failed')]
        paused = service_paused or (not eligible and bool(blocked))
        wait = max(0, int(service['retry_at'] - now) + 1) if service_paused else min(
            (row['retry_after'] or 300 for row in blocked), default=0)
        can_advance = bool(
            (has_pending_final and not running and not service_paused)
            or (has_undrafted_tail and (draft_independent or (not running and not service_paused)))
        )
        return {'version': 'meeting-translation.v2', 'meeting_id': meeting, 'target_language': target_language,
                'status': 'complete' if not pending else 'running' if running else 'paused' if paused else 'pending',
                'retry_after': wait if paused and pending else 0,
                'can_advance': can_advance,
                **({'service_error': service['error_code']} if service_paused and pending else {}),
                'total': len(rows), 'completed': len(rows) - pending, 'groups': rows}

    def claim_batch(self, owner, meeting, groups, retry=False, limit=MAX_BATCH_PHRASES):
        now, token = time.time(), uuid.uuid4().hex
        shared_service = self._read_shared_service(owner) if self._service_store is not None else None
        if shared_service is not None and shared_service['retry_at'] > now and not retry:
            return None
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('INSERT OR IGNORE INTO translation_jobs(owner, meeting) VALUES (?,?)', (owner, meeting))
            row = db.execute('SELECT * FROM translation_jobs WHERE owner=? AND meeting=?', (owner, meeting)).fetchone()
            if shared_service is not None:
                service = shared_service
            else:
                db.execute('INSERT OR IGNORE INTO translation_services(owner) VALUES (?)', (owner,))
                service = db.execute('SELECT * FROM translation_services WHERE owner=?', (owner,)).fetchone()
            if row['lease'] > now or (service['retry_at'] > now and not retry):
                db.commit()
                return None
            cached = {item['phrase']: item for item in db.execute(
                'SELECT * FROM phrase_translations WHERE owner=? AND meeting=?', (owner, meeting))}
            attempts = {item['phrase']: item for item in db.execute(
                'SELECT * FROM translation_phrase_attempts WHERE owner=? AND meeting=?', (owner, meeting))}
            candidates = []
            for index, group in enumerate(groups):
                if not group['ready'] or cached_text(cached.get(group['group_id']), group):
                    continue
                attempt = attempts.get(group['group_id'])
                if attempt and attempt['source_hash'] != source_fingerprint(group):
                    attempt = None
                if not retry and attempt and (attempt['retry_at'] > now or attempt['failures'] >= MAX_PHRASE_FAILURES):
                    continue
                candidates.append((0 if retry and attempt and attempt['error_code'] else 1, index, group, attempt))
            if not candidates:
                db.commit()
                return None
            candidates.sort(key=lambda item: item[:2])
            selected = candidates[:max(1, limit)]
            # If the top candidate previously had an error (e.g., retry or recovering from failure),
            # isolate it in a single-phrase claim so a poison phrase cannot fail healthy siblings.
            if len(selected) > 1 and any(item[3] and item[3]['error_code'] for item in selected):
                if selected[0][3] and selected[0][3]['error_code']:
                    selected = [selected[0]]
                else:
                    selected = [item for item in selected if not (item[3] and item[3]['error_code'])]
            claimed_groups = []
            phrase_map = {}
            for _, _, group, attempt in selected:
                digest = source_fingerprint(group)
                claimed_groups.append(group)
                phrase_map[group['group_id']] = digest
                db.execute('INSERT OR REPLACE INTO translation_phrase_attempts VALUES (?,?,?,?,?,?,?,?)',
                           (owner, meeting, group['group_id'], digest, (attempt['attempts'] if attempt else 0) + 1,
                            attempt['failures'] if attempt else 0, 0, 'interrupted'))
            if len(claimed_groups) == 1:
                job_phrase = claimed_groups[0]['group_id']
                job_hash = phrase_map[job_phrase]
            else:
                job_phrase = json.dumps(phrase_map, sort_keys=True)
                job_hash = 'batch'
            db.execute('UPDATE translation_jobs SET token=?, lease=?, phrase=?, source_hash=?, service_generation=? WHERE owner=? AND meeting=?',
                       (token, now + 120, job_phrase, job_hash, service['generation'], owner, meeting))
            db.commit()
        return token, claimed_groups

    def claim(self, owner, meeting, groups, retry=False):
        claimed = self.claim_batch(owner, meeting, groups, retry=retry, limit=1)
        if not claimed:
            return None
        token, claimed_groups = claimed
        return token, claimed_groups[0]

    def finish_batch(self, owner, meeting, token, results):
        """Finalize a single-phrase or multi-phrase translation lease atomically.
        `results` is a list of `(group, translated, error_code, current)` tuples.
        """
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            job = db.execute('SELECT * FROM translation_jobs WHERE owner=? AND meeting=?', (owner, meeting)).fetchone()
            if not job or job['token'] != token or job['lease'] <= time.time():
                db.commit()
                return
            if job['phrase'].startswith('{'):
                try:
                    leased_map = json.loads(job['phrase'])
                except ValueError:
                    leased_map = {}
            else:
                leased_map = {job['phrase']: job['source_hash']}
            service = None if self._service_store is not None else db.execute(
                'SELECT * FROM translation_services WHERE owner=?', (owner,)).fetchone()
            service_failed = False
            service_error_code = ''
            any_succeeded = False
            succeeded_phrases: set[str] = set()
            now_commit = time.time()
            job_generation = job['service_generation']
            for group, translated, error_code, current in results:
                digest = source_fingerprint(group)
                if leased_map.get(group['group_id']) != digest:
                    continue
                attempt = db.execute('SELECT * FROM translation_phrase_attempts WHERE owner=? AND meeting=? AND phrase=?',
                                     (owner, meeting, group['group_id'])).fetchone()
                if error_code in SERVICE_FAILURES:
                    if not service_failed:
                        service_failed = True
                        service_error_code = error_code
                        if self._service_store is None:
                            failures = service['failures'] + 1
                            db.execute('UPDATE translation_services SET failures=?, retry_at=?, error_code=?, generation=generation+1 WHERE owner=?',
                                       (failures, time.time() + retry_delay(failures), error_code, owner))
                    db.execute('UPDATE translation_phrase_attempts SET error_code=? WHERE owner=? AND meeting=? AND phrase=?',
                               (error_code, owner, meeting, group['group_id']))
                elif current and translated:
                    any_succeeded = True
                    succeeded_phrases.add(group['group_id'])
                    db.execute(
                        'INSERT OR REPLACE INTO phrase_translations(owner, meeting, phrase, source_hash, translated, updated_at) VALUES (?,?,?,?,?,?)',
                        (owner, meeting, group['group_id'], digest, translated, now_commit),
                    )
                    db.execute('UPDATE translation_phrase_attempts SET failures=0, retry_at=0, error_code=? WHERE owner=? AND meeting=? AND phrase=?',
                               ('', owner, meeting, group['group_id']))
                elif current:
                    failures = (attempt['failures'] if attempt else 0) + 1
                    code = error_code if error_code in TRANSLATION_FAILURE_STATUS else 'invalid_translation'
                    db.execute('UPDATE translation_phrase_attempts SET failures=?, retry_at=?, error_code=? WHERE owner=? AND meeting=? AND phrase=?',
                               (failures, time.time() + retry_delay(failures), code, owner, meeting, group['group_id']))
            if any_succeeded and not service_failed and self._service_store is None:
                # An older in-flight success must not undo a newer failure from another meeting.
                db.execute('UPDATE translation_services SET failures=0, retry_at=0, error_code=? WHERE owner=? AND generation=?',
                           ('', owner, job_generation))
            defer_lease_release = bool(service_failed and self._service_store is not None)
            if not defer_lease_release:
                db.execute('UPDATE translation_jobs SET token=?, lease=0, phrase=?, source_hash=? WHERE owner=? AND meeting=?',
                           ('', '', '', owner, meeting))
            db.commit()
        if self._service_store is not None:
            if service_failed:
                # Commit the shared owner-wide service pause BEFORE releasing this lane's lease
                # so another concurrent request cannot sneak in during the cross-DB TOCTOU gap.
                try:
                    self._record_shared_service_failure(owner, service_error_code)
                finally:
                    with self.connect() as db:
                        db.execute('BEGIN IMMEDIATE')
                        db.execute(
                            'UPDATE translation_jobs SET token=?, lease=0, phrase=?, source_hash=? WHERE owner=? AND meeting=? AND token=?',
                            ('', '', '', owner, meeting, token),
                        )
                        db.commit()
            elif any_succeeded:
                self._clear_shared_service_if_generation(owner, job_generation)
        if any_succeeded:
            self._persist_meeting_to_s3(owner, meeting, updated_phrases=succeeded_phrases)
        if service_failed:
            self.notify_owner(owner)
            if self._service_store is not None:
                self._service_store.notify_owner(owner)
            for peer in list(self._peer_stores):
                peer.notify_owner(owner)
        elif any_succeeded or results:
            self.notify(owner, meeting)

    def finish(self, owner, meeting, token, group, translated, error_code=None, *, current=True):
        self.finish_batch(owner, meeting, token, [(group, translated, error_code, current)])

    def list_glossaries(self) -> list[tuple[str, list[str]]]:
        with self.connect() as db:
            rows = db.execute('SELECT owner, terms_json FROM translation_glossary').fetchall()
        out: list[tuple[str, list[str]]] = []
        for row in rows:
            try:
                parsed = json.loads(row['terms_json'])
            except (TypeError, ValueError):
                parsed = []
            terms = normalize_glossary_terms(parsed if isinstance(parsed, list) else [])
            if terms:
                out.append((str(row['owner']), terms))
        return out

    def get_glossary(self, owner: str) -> tuple[list[str], float | None]:
        self._hydrate_glossary_from_s3(owner)
        with self.connect() as db:
            row = db.execute(
                'SELECT terms_json, updated_at FROM translation_glossary WHERE owner=?',
                (owner,),
            ).fetchone()
        if not row:
            return [], None
        try:
            parsed = json.loads(row['terms_json'])
        except (TypeError, ValueError):
            parsed = []
        terms = normalize_glossary_terms(parsed if isinstance(parsed, list) else [])
        updated_at = float(row['updated_at']) if row['updated_at'] else None
        return terms, updated_at

    def save_glossary(self, owner: str, raw: list[str] | str | None) -> tuple[list[str], float]:
        terms = normalize_glossary_terms(raw, max_terms=MAX_USER_GLOSSARY_TERMS)
        now = time.time()
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute(
                'INSERT OR REPLACE INTO translation_glossary(owner, terms_json, updated_at) VALUES (?,?,?)',
                (owner, json.dumps(terms, ensure_ascii=False), now),
            )
            db.commit()
        self._persist_glossary_to_s3(owner, terms, now)
        return terms, now

    def add_glossary_terms(self, owner: str, raw: list[str] | str | None) -> tuple[list[str], float, int]:
        self._hydrate_glossary_from_s3(owner, force=True)
        incoming = normalize_glossary_terms(raw, max_terms=MAX_USER_GLOSSARY_TERMS)
        now = time.time()
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute(
                'SELECT terms_json, updated_at FROM translation_glossary WHERE owner=?',
                (owner,),
            ).fetchone()
            existing: list[str] = []
            prev_ts = float(row['updated_at']) if row and row['updated_at'] else None
            if row:
                try:
                    parsed = json.loads(row['terms_json'])
                    if isinstance(parsed, list):
                        existing = normalize_glossary_terms(parsed, max_terms=MAX_USER_GLOSSARY_TERMS)
                except (TypeError, ValueError):
                    existing = []
            merged = normalize_glossary_terms(existing + incoming, max_terms=MAX_USER_GLOSSARY_TERMS)
            added = max(0, len(merged) - len(existing))
            if added > 0 or row is None:
                db.execute(
                    'INSERT OR REPLACE INTO translation_glossary(owner, terms_json, updated_at) VALUES (?,?,?)',
                    (owner, json.dumps(merged, ensure_ascii=False), now),
                )
                db.commit()
                persisted = self._persist_glossary_to_s3(owner, merged, now, merge_terms=incoming)
                if persisted != merged:
                    with self.connect() as db2:
                        db2.execute('BEGIN IMMEDIATE')
                        db2.execute(
                            'INSERT OR REPLACE INTO translation_glossary(owner, terms_json, updated_at) VALUES (?,?,?)',
                            (owner, json.dumps(persisted, ensure_ascii=False), now),
                        )
                        db2.commit()
                    merged = persisted
                return merged, now, added
            db.commit()
            return merged, (prev_ts or now), 0


def register(
    app,
    subject_of,
    root: Path,
    meeting_api_url: str,
    complete,
    *,
    draft_complete=None,
    draft_batch_complete=None,
    draft_enabled_check=None,
    draft_independent_check=None,
    clean_complete=None,
    clean_draft_complete=None,
    clean_draft_enabled_check=None,
    on_glossary_change=None,
    on_glossary_loaded=None,
    s3_store=None,
    redis_url: str | None = None,
    stream_keepalive_s: float = STREAM_KEEPALIVE_SECONDS,
    stream_max_lifetime_s: float = STREAM_MAX_LIFETIME_SECONDS,
):
    # Outside workspace Git trees; persisted by the existing agent workspace volume (and S3 when enabled).
    store = TranslationStore(root / '.meeting-translations' / 'translations.sqlite3', lang='en', s3_store=s3_store)
    clean_store = TranslationStore(
        root / '.meeting-translations' / 'clean-vi.sqlite3', service_store=store, lang='vi', s3_store=s3_store,
    )
    _fetch_pool = ThreadPoolExecutor(max_workers=6, thread_name_prefix='tina-trans-load')
    _known_live_lock = threading.Lock()
    _known_live_meetings: set[int] = set()
    redis_hub = _RedisMeetingHub(redis_url) if redis_url else None
    fast_lane_lock = threading.Lock()
    fast_lane_streak: dict[tuple[str, int, str], int] = {}

    def _resolve_lang(raw: str | None) -> str:
        lang = (raw or 'en').strip().lower()
        if lang not in {'en', 'vi'}:
            raise HTTPException(422, 'Unsupported translation target language')
        return lang

    def _lane(lang: str):
        if lang == 'vi':
            if clean_complete is None:
                raise HTTPException(404, 'Clean Vietnamese overlay is not configured')
            return (
                clean_store,
                clean_complete,
                clean_draft_complete,
                None,
                clean_draft_enabled_check if clean_draft_enabled_check is not None else draft_enabled_check,
                None,
            )
        return (
            store,
            complete,
            draft_complete,
            draft_batch_complete,
            draft_enabled_check,
            draft_independent_check,
        )

    def is_draft_enabled(lang: str = 'en') -> bool:
        _, _, d_complete, _, d_enabled_check, _ = _lane(lang)
        if d_complete is None:
            return False
        if d_enabled_check is not None:
            try:
                return bool(d_enabled_check())
            except Exception:  # noqa: BLE001
                return False
        return True

    def is_draft_independent(lang: str = 'en') -> bool:
        _, _, _, _, _, d_indep_check = _lane(lang)
        if not is_draft_enabled(lang) or d_indep_check is None:
            return False
        try:
            return bool(d_indep_check())
        except Exception:  # noqa: BLE001
            return False

    _tail_limited_meetings: set[int] = set()

    def load(request, meeting_id, *, include_context: bool = True, include_partials: bool = False, target_store: TranslationStore | None = None):
        if meeting_id < 1:
            raise HTTPException(422, 'Invalid meeting')
        subject = subject_of(request)
        def _fetch_canonical():
            with _known_live_lock:
                use_tail = meeting_id in _tail_limited_meetings
            if use_tail:
                return meeting_get(
                    meeting_api_url, subject, meeting_id, f'/transcripts/by-id/{meeting_id}/canonical?tail_limit=2000',
                )
            try:
                return meeting_get(meeting_api_url, subject, meeting_id, f'/transcripts/by-id/{meeting_id}/canonical')
            except HTTPException as exc:
                if exc.status_code != 413:
                    raise
                with _known_live_lock:
                    if len(_tail_limited_meetings) > 512:
                        _tail_limited_meetings.clear()
                    _tail_limited_meetings.add(meeting_id)
                return meeting_get(
                    meeting_api_url, subject, meeting_id, f'/transcripts/by-id/{meeting_id}/canonical?tail_limit=2000',
                )

        with _known_live_lock:
            speculate_live = include_partials and meeting_id in _known_live_meetings
        if meeting_api_url:
            f_canonical = _fetch_pool.submit(_fetch_canonical)
            f_meeting = _fetch_pool.submit(
                meeting_get, meeting_api_url, subject, meeting_id, f'/meetings/{meeting_id}',
            )
            f_live = (
                _fetch_pool.submit(
                    meeting_get, meeting_api_url, subject, meeting_id, f'/transcripts/by-id/{meeting_id}',
                )
                if speculate_live
                else None
            )
            canonical = f_canonical.result()
            meeting = f_meeting.result()
        else:
            canonical = _fetch_canonical()
            meeting = meeting_get(meeting_api_url, subject, meeting_id, f'/meetings/{meeting_id}')
            f_live = None
        segments = [row for row in canonical.get('segments', [])
                    if row.get('segment_id') and row.get('completed') is not False and row.get('text', '').strip()]
        def _sort_start_ms(row):
            raw = row.get('start_ms')
            return raw if isinstance(raw, (int, float)) and not isinstance(raw, bool) and math.isfinite(raw) else 0
        segments.sort(key=_sort_start_ms)
        if any(len(row['text']) > 10000 for row in segments):
            raise HTTPException(413, 'Transcript exceeds translation limits')
        live = meeting.get('status') not in {'completed', 'stopped', 'failed', 'past', 'cancelled'}
        with _known_live_lock:
            if live:
                if len(_known_live_meetings) > 512:
                    _known_live_meetings.clear()
                _known_live_meetings.add(meeting_id)
            else:
                _known_live_meetings.discard(meeting_id)
        (target_store or store).observe(subject, meeting_id, segments)
        live_partials = []
        if live and include_partials:
            canonical_ids = {row['segment_id'] for row in segments}
            try:
                live_doc = (
                    f_live.result()
                    if f_live is not None
                    else meeting_get(meeting_api_url, subject, meeting_id, f'/transcripts/by-id/{meeting_id}')
                )
            except Exception:  # noqa: BLE001 — partial ASR lookup must never block canonical translation
                live_doc = None
            if isinstance(live_doc, dict):
                live_partials = _live_partial_groups(live_doc.get('segments', []), canonical_ids)
        elif f_live is not None:
            f_live.cancel()
        meeting_ctx = None
        if include_context:
            user_terms, _ = store.get_glossary(subject)
            if user_terms and on_glossary_loaded is not None:
                try:
                    on_glossary_loaded(subject, list(user_terms))
                except Exception:  # noqa: BLE001 — fail-open; never block translation
                    pass
            meeting_ctx = extract_meeting_context(meeting, segments, user_glossary=user_terms)
        return subject, segments, live, meeting_ctx, live_partials

    @app.get('/api/translation-glossary')
    def read_glossary(request: Request):
        subject = subject_of(request)
        terms, updated_at = store.get_glossary(subject)
        return {'terms': terms, 'max_terms': MAX_USER_GLOSSARY_TERMS, 'updated_at': updated_at}

    def _notify_glossary_change(subject: str, terms: list[str]) -> None:
        if on_glossary_change is None:
            return
        try:
            on_glossary_change(subject, list(terms))
        except Exception:  # noqa: BLE001 — fail-open; never break glossary persistence
            pass

    @app.put('/api/translation-glossary')
    def write_glossary(request: Request, body: GlossaryUpdate):
        subject = subject_of(request)
        raw = body.terms if body.terms is not None else (body.text or '')
        terms, updated_at = store.save_glossary(subject, raw)
        store.clear_owner_drafts(subject)
        clean_store.clear_owner_drafts(subject)
        _notify_glossary_change(subject, terms)
        return {'terms': terms, 'max_terms': MAX_USER_GLOSSARY_TERMS, 'updated_at': updated_at}

    @app.post('/api/translation-glossary/terms')
    def append_glossary_terms(request: Request, body: GlossaryUpdate):
        subject = subject_of(request)
        raw = body.terms if body.terms is not None else (body.text or '')
        terms, updated_at, added = store.add_glossary_terms(subject, raw)
        if added > 0:
            store.clear_owner_drafts(subject)
            clean_store.clear_owner_drafts(subject)
            _notify_glossary_change(subject, terms)
        return {'terms': terms, 'max_terms': MAX_USER_GLOSSARY_TERMS, 'updated_at': updated_at, 'added': added}

    @app.get('/api/meeting-translations/{meeting_id}')
    def read(request: Request, meeting_id: int, lang: str = 'en'):
        target_lang = _resolve_lang(lang)
        lane_store, _, _, _, _, _ = _lane(target_lang)
        draft_on = is_draft_enabled(target_lang)
        draft_indep = is_draft_independent(target_lang)
        subject, segments, live, _, live_partials = load(
            request, meeting_id, include_context=False, include_partials=draft_on, target_store=lane_store,
        )  # Reauthorize without reading glossary on GET poll.
        return lane_store.snapshot(
            subject, meeting_id, segments, live,
            draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
            target_language=target_lang,
        )

    @app.get('/api/meeting-translations/{meeting_id}/stream')
    async def stream(request: Request, meeting_id: int, lang: str = 'en'):
        """SSE push feed combining Redis live transcript pub/sub + TranslationStore updates.

        Authorizes strictly before opening the stream so 401/403/404/422 statuses propagate verbatim.
        GET never invokes inference; clients still POST /api/meeting-translations/{meeting_id} to advance.
        """
        target_lang = _resolve_lang(lang)
        lane_store, _, _, _, _, _ = _lane(target_lang)
        draft_on = is_draft_enabled(target_lang)
        draft_indep = is_draft_independent(target_lang)
        subject, segments, live, _, live_partials = await run_in_threadpool(
            load, request, meeting_id, include_context=False, include_partials=draft_on, target_store=lane_store,
        )
        initial = await run_in_threadpool(
            lambda: lane_store.snapshot(
                subject, meeting_id, segments, live,
                draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
                target_language=target_lang,
            )
        )

        async def _events():
            yield f"data: {json.dumps({'type': 'translation', 'snapshot': initial}, ensure_ascii=False)}\n\n"
            if not live:
                yield f"data: {json.dumps({'type': 'done', 'reason': 'terminal'})}\n\n"
                return

            loop = asyncio.get_running_loop()
            wake = asyncio.Event()
            pending: dict[str, object] = {'transcript': False, 'status': None, 'redis_broken': False}
            lane_store.add_watcher(subject, meeting_id, loop, wake)
            subscribed_redis = False
            try:
                if redis_hub is not None:
                    subscribed_redis = await redis_hub.subscribe(meeting_id, wake, pending)
                    if not subscribed_redis:
                        yield f"data: {json.dumps({'type': 'reconnect', 'reason': 'redis_unavailable'})}\n\n"
                        return

                started_at = loop.time()
                last_byte_at = started_at
                last_refresh_at = started_at
                last_load_at = started_at
                last_snap_at = started_at
                last_segs = segments
                last_live = live
                last_partials = live_partials
                last_snap = initial
                last_digest = _snapshot_digest(initial)
                keepalive_s = max(0.05, float(stream_keepalive_s))
                max_life_s = max(0.1, float(stream_max_lifetime_s))
                wait_step = min(STREAM_POLL_CHECK_SECONDS, keepalive_s, max_life_s)

                def _next_retry_after(snap: dict) -> int:
                    waits: list[int] = []
                    top_wait = snap.get('retry_after')
                    if isinstance(top_wait, int) and top_wait > 0:
                        waits.append(top_wait)
                    for row in (snap.get('groups') or ()):
                        if row.get('status') == 'retrying':
                            rw = row.get('retry_after')
                            if isinstance(rw, int) and rw > 0:
                                waits.append(rw)
                    return min(waits) if waits else 0

                while True:
                    if await request.is_disconnected():
                        break
                    now_mono = loop.time()
                    if now_mono - started_at >= max_life_s:
                        yield f"data: {json.dumps({'type': 'reconnect'})}\n\n"
                        break
                    try:
                        await asyncio.wait_for(wake.wait(), timeout=wait_step)
                    except asyncio.TimeoutError:
                        pass
                    if await request.is_disconnected():
                        break
                    now_mono = loop.time()
                    woke = wake.is_set()
                    if woke:
                        await asyncio.sleep(min(STREAM_DEBOUNCE_SECONDS, max_life_s / 4.0))
                        wake.clear()
                    has_canonical_waiting = any(
                        row.get('status') == 'waiting' and not str(row.get('group_id') or '').startswith(LIVE_PARTIAL_GROUP_PREFIX)
                        for row in (last_snap.get('groups') or [])
                    )
                    tail_check_due = has_canonical_waiting and (now_mono - last_refresh_at) >= 1.0
                    min_retry_wait = _next_retry_after(last_snap)
                    retry_check_due = min_retry_wait > 0 and (now_mono - last_snap_at) >= float(min_retry_wait)
                    if pending['redis_broken']:
                        yield f"data: {json.dumps({'type': 'reconnect', 'reason': 'redis_disconnected'})}\n\n"
                        break
                    had_transcript = bool(pending['transcript'])
                    pending['transcript'] = False
                    next_status = pending['status']
                    pending['status'] = None

                    if isinstance(next_status, str) and next_status:
                        yield f"data: {json.dumps({'type': 'status', 'status': next_status}, ensure_ascii=False)}\n\n"
                        last_byte_at = loop.time()
                    if had_transcript:
                        yield f"data: {json.dumps({'type': 'transcript'})}\n\n"
                        last_byte_at = loop.time()

                    if woke or tail_check_due or retry_check_due:
                        last_refresh_at = loop.time()
                        d_on = is_draft_enabled(target_lang)
                        d_indep = is_draft_independent(target_lang)
                        store_only_wake = (
                            woke
                            and not had_transcript
                            and not next_status
                            and not tail_check_due
                            and not retry_check_due
                            and (last_refresh_at - last_load_at) < _STORE_ONLY_LOAD_TTL_SECONDS
                        )
                        try:
                            if store_only_wake:
                                subj_now, segs_now, live_now, partials_now = subject, last_segs, last_live, last_partials
                            else:
                                subj_now, segs_now, live_now, _, partials_now = await run_in_threadpool(
                                    load, request, meeting_id, include_context=False, include_partials=d_on, target_store=lane_store,
                                )
                                last_load_at = loop.time()
                                last_segs, last_live, last_partials = segs_now, live_now, partials_now
                            snap_now = await run_in_threadpool(
                                lambda: lane_store.snapshot(
                                    subj_now, meeting_id, segs_now, live_now,
                                    draft_enabled=d_on, live_partials=partials_now, draft_independent=d_indep,
                                    target_language=target_lang,
                                )
                            )
                        except HTTPException as exc:
                            if exc.status_code in (401, 403, 404, 410):
                                break
                            continue
                        except Exception as exc:  # noqa: BLE001
                            logger.warning(
                                'meeting translation stream refresh failed meeting_id=%s lang=%s error=%s',
                                meeting_id, target_lang, type(exc).__name__,
                            )
                            continue
                        last_snap = snap_now
                        last_snap_at = loop.time()
                        digest_now = _snapshot_digest(snap_now)
                        if digest_now != last_digest:
                            last_digest = digest_now
                            yield f"data: {json.dumps({'type': 'translation', 'snapshot': snap_now}, ensure_ascii=False)}\n\n"
                            last_byte_at = loop.time()
                        if not live_now:
                            yield f"data: {json.dumps({'type': 'done', 'reason': 'terminal'})}\n\n"
                            break
                    elif loop.time() - last_byte_at >= keepalive_s:
                        yield ': keepalive\n\n'
                        last_byte_at = loop.time()
            finally:
                lane_store.remove_watcher(subject, meeting_id, loop, wake)
                if subscribed_redis and redis_hub is not None:
                    try:
                        import anyio
                        with anyio.CancelScope(shield=True):
                            await redis_hub.unsubscribe(meeting_id, wake, pending)
                    except ImportError:
                        await asyncio.shield(redis_hub.unsubscribe(meeting_id, wake, pending))

        return StreamingResponse(
            _events(),
            media_type='text/event-stream',
            headers={
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
                'X-Accel-Buffering': 'no',
            },
        )

    def _undrafted_waiting_targets(lane_store, subject, meeting_id, state):
        """Return undrafted waiting groups, prioritizing newest live Redis segments ahead of finalized waiting tail."""
        live_rows = []
        tail_rows = []
        for row in state['groups']:
            if row['status'] != 'waiting' or len(row['source_text'].strip()) < MIN_DRAFT_SOURCE_CHARS:
                continue
            digest = source_fingerprint(row)
            if not lane_store.needs_draft(subject, meeting_id, row['group_id'], digest):
                continue
            if row['group_id'].startswith(LIVE_PARTIAL_GROUP_PREFIX):
                live_rows.append(row)
            else:
                _inherited, inherited_exact = lane_store.get_inherited_live_draft(subject, meeting_id, row)
                if inherited_exact:
                    continue
                tail_rows.append(row)
        targets = list(reversed(live_rows))[:MAX_DRAFTS_PER_ADVANCE]
        if tail_rows and len(targets) < MAX_DRAFTS_PER_ADVANCE:
            targets.append(tail_rows[-1])
        return targets

    def _maybe_draft_waiting_tail(request, target_lang, subject, meeting_id, state, live, meeting_ctx, *, allow_multi: bool = False) -> bool:
        lane_store, _, lane_draft_complete, lane_draft_batch_complete, _, _ = _lane(target_lang)
        if not (live and is_draft_enabled(target_lang)) or lane_draft_complete is None:
            return False
        targets = _undrafted_waiting_targets(lane_store, subject, meeting_id, state)
        if not targets:
            return False
        cap = MAX_DRAFTS_PER_ADVANCE if (allow_multi or lane_draft_batch_complete is not None) else 1
        claimed_jobs = []
        for tail in targets[:cap]:
            digest = source_fingerprint(tail)
            claim_tok = lane_store.claim_draft_token(subject, meeting_id, tail['group_id'], digest)
            if claim_tok is not None:
                claimed_jobs.append((tail, digest, claim_tok))
        if not claimed_jobs:
            return False

        def _run_one(tail, digest, claim_tok) -> bool:
            draft_text = None
            try:
                draft_text = lane_draft_complete(
                    request,
                    tail['source_text'],
                    speaker=tail.get('speaker_name') or tail.get('speaker_id') or '',
                    meeting_context=meeting_ctx,
                )
            except Exception:  # noqa: BLE001 — ephemeral draft failures stay silent and never pause durable translation
                draft_text = None
            return lane_store.finish_draft(
                subject, meeting_id, tail['group_id'], digest, draft_text,
                source_text=tail['source_text'], claim_token=claim_tok,
            )

        if lane_draft_batch_complete is not None and len(claimed_jobs) > 1:
            batch_out = None
            try:
                batch_out = lane_draft_batch_complete(request, [tail['source_text'] for tail, _, _ in claimed_jobs])
            except Exception:  # noqa: BLE001 — ephemeral draft failures stay silent and never pause durable translation
                batch_out = None
            if isinstance(batch_out, list) and len(batch_out) == len(claimed_jobs):
                stored_any = False
                for (tail, digest, claim_tok), translated in zip(claimed_jobs, batch_out):
                    if lane_store.finish_draft(
                        subject, meeting_id, tail['group_id'], digest,
                        translated if isinstance(translated, str) else None,
                        source_text=tail['source_text'], claim_token=claim_tok,
                    ):
                        stored_any = True
                return stored_any
            # Batch returned None (e.g. 429 cooldown or rare newline mismatch): release older
            # claims so subsequent ticks can translate them individually, and run the newest live turn now.
            for tail, digest, claim_tok in claimed_jobs[1:]:
                lane_store.release_draft(subject, meeting_id, tail['group_id'], digest, claim_token=claim_tok)
            return _run_one(*claimed_jobs[0])

        stored_any = False
        for tail, digest, claim_tok in claimed_jobs:
            if _run_one(tail, digest, claim_tok):
                stored_any = True
        return stored_any

    @app.post('/api/meeting-translations/{meeting_id}')
    def advance(request: Request, meeting_id: int, body: Advance, lang: str = 'en'):
        target_lang = _resolve_lang(lang)
        lane_store, lane_complete, _, _, _, _ = _lane(target_lang)
        draft_on = is_draft_enabled(target_lang)
        draft_indep = is_draft_independent(target_lang)
        subject, segments, live, meeting_ctx, live_partials = load(
            request, meeting_id, include_partials=draft_on, target_store=lane_store,
        )
        state = lane_store.snapshot(
            subject, meeting_id, segments, live,
            draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
            target_language=target_lang,
        )
        priority = {sid: index for index, sid in enumerate(body.segment_ids) if len(sid) <= 512}
        pending = [row for row in state['groups'] if row['ready'] and row['status'] != 'complete']
        # Fast-lane: an independent draft provider (Google gtx) serves live Redis ASR & waiting tail
        # concurrently without waiting behind slow durable LLM batches or LLM rate-limit cooldowns.
        # Guard against starving durable finals during continuous TinyASR speech and never hijack retry=True.
        has_claimable_pending = bool(pending) and state['status'] != 'running' and not state.get('service_error')
        fast_lane_key = (subject, meeting_id, target_lang)
        with fast_lane_lock:
            current_streak = fast_lane_streak.get(fast_lane_key, 0)
        allow_fast_lane = (
            live
            and draft_on
            and draft_indep
            and not body.retry
            and (not has_claimable_pending or current_streak < _FAST_LANE_MAX_STREAK)
        )
        if allow_fast_lane and _undrafted_waiting_targets(lane_store, subject, meeting_id, state):
            if _maybe_draft_waiting_tail(request, target_lang, subject, meeting_id, state, live, meeting_ctx, allow_multi=True):
                with fast_lane_lock:
                    if has_claimable_pending:
                        fast_lane_streak[fast_lane_key] = fast_lane_streak.get(fast_lane_key, 0) + 1
                    else:
                        fast_lane_streak.pop(fast_lane_key, None)
                return lane_store.snapshot(
                    subject, meeting_id, segments, live,
                    draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
                    target_language=target_lang,
                )
        if not pending:
            if live and draft_on:
                _maybe_draft_waiting_tail(request, target_lang, subject, meeting_id, state, live, meeting_ctx, allow_multi=draft_indep)
                return lane_store.snapshot(
                    subject, meeting_id, segments, live,
                    draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
                    target_language=target_lang,
                )
            return state
        # Rendered live turns may be a tail of the archive. Show their translations before backfill.
        has_priority = bool(priority) and any(
            any(member['segment_id'] in priority for member in row['members']) for row in pending
        )
        pending.sort(key=lambda row: min((priority.get(member['segment_id'], len(priority)) for member in row['members']), default=len(priority)))
        if getattr(lane_complete, 'supports_batch', False):
            if has_priority:
                in_view = sum(1 for row in pending if any(member['segment_id'] in priority for member in row['members']))
                batch_limit = min(MAX_BATCH_PHRASES, max(1, in_view))
            else:
                batch_limit = MAX_BATCH_PHRASES
        else:
            batch_limit = 1
        claimed = lane_store.claim_batch(subject, meeting_id, pending, body.retry, limit=batch_limit)
        if not claimed:
            if live and draft_on and draft_indep:
                _maybe_draft_waiting_tail(request, target_lang, subject, meeting_id, state, live, meeting_ctx, allow_multi=True)
            return lane_store.snapshot(
                subject, meeting_id, segments, live,
                draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
                target_language=target_lang,
            )
        with fast_lane_lock:
            fast_lane_streak.pop(fast_lane_key, None)
        token, claimed_groups = claimed
        results_by_id = {}
        current_by_id = {}
        fallback_done: dict[str, str] = {}
        try:
            group_index_by_id = {row['group_id']: idx for idx, row in enumerate(state['groups'])}
            def _context_for(target_group):
                idx = group_index_by_id.get(target_group['group_id'], 0)
                ctx = []
                for prev in state['groups'][max(0, idx - 2):idx]:
                    fresh = fallback_done.get(prev['group_id'])
                    if fresh is not None:
                        raw_translated = fresh
                    elif prev.get('status') == 'complete':
                        raw_translated = prev.get('translated_text')
                    else:
                        continue
                    if not raw_translated:
                        continue
                    try:
                        clean_translated = visible_translation(raw_translated)
                    except ValueError:
                        continue
                    ctx.append({
                        'speaker': prev.get('speaker_name') or prev.get('speaker_id') or '',
                        'source': prev['source_text'],
                        'translated': clean_translated,
                    })
                return ctx
            def _following_for(last_group):
                idx = group_index_by_id.get(last_group['group_id'], -1)
                if idx < 0 or idx + 1 >= len(state['groups']):
                    return None
                nxt = state['groups'][idx + 1]
                src = (nxt.get('source_text') or '').strip()
                return [src[:400]] if src else None
            def _call_complete(text_payload, *, context=None, speaker='', speakers=None, following=None, is_batch=False):
                kwargs = {}
                if speakers is not None and getattr(lane_complete, 'supports_batch_speakers', False):
                    kwargs['speakers'] = speakers
                if getattr(lane_complete, 'supports_is_batch', False):
                    kwargs['is_batch'] = is_batch
                if getattr(lane_complete, 'supports_meeting_context', False):
                    return lane_complete(
                        request, text_payload, context=context, speaker=speaker,
                        meeting_context=meeting_ctx, following=following, **kwargs,
                    )
                if getattr(lane_complete, 'supports_context', False):
                    return lane_complete(request, text_payload, context=context, speaker=speaker, **kwargs)
                return lane_complete(request, text_payload)
            claimed_indices = [group_index_by_id.get(row['group_id'], -1) for row in claimed_groups]
            contiguous_chronological = (
                all(idx >= 0 for idx in claimed_indices)
                and all(
                    claimed_indices[i] == claimed_indices[i - 1] + 1
                    for i in range(1, len(claimed_indices))
                )
            )
            can_join_batch = (
                getattr(lane_complete, 'supports_batch', False)
                and len(claimed_groups) > 1
                and contiguous_chronological
                and all(BATCH_SEPARATOR not in row['source_text'] for row in claimed_groups)
            )
            if can_join_batch:
                joined_source = BATCH_SEPARATOR.join(row['source_text'] for row in claimed_groups)
                group_speakers = [row.get('speaker_name') or row.get('speaker_id') or '' for row in claimed_groups]
                distinct_speakers = {s for s in group_speakers if s}
                batch_speaker = next(iter(distinct_speakers)) if len(distinct_speakers) == 1 else ''
                try:
                    candidate = _call_complete(
                        joined_source,
                        context=_context_for(claimed_groups[0]),
                        speaker=batch_speaker,
                        speakers=group_speakers,
                        following=_following_for(claimed_groups[-1]),
                        is_batch=True,
                    )
                    if not isinstance(candidate, str):
                        raise ValueError('Invalid translation')
                    parts = candidate.split(BATCH_SEPARATOR)
                    if len(parts) != len(claimed_groups):
                        raise ValueError('Invalid batch translation count')
                    for missing, part in zip(claimed_groups, parts):
                        results_by_id[missing['group_id']] = (visible_translation(part), None)
                except Exception as exc:
                    code = failure_code(exc)
                    if code in SERVICE_FAILURES:
                        for missing in claimed_groups:
                            results_by_id[missing['group_id']] = (None, code)
                    else:
                        can_join_batch = False
                        results_by_id.clear()
            if not can_join_batch:
                for idx, missing in enumerate(claimed_groups):
                    translated, error = None, None
                    try:
                        candidate = _call_complete(
                            missing['source_text'],
                            context=_context_for(missing),
                            speaker=missing.get('speaker_name') or missing.get('speaker_id') or '',
                            following=_following_for(missing),
                            is_batch=False,
                        )
                        if not isinstance(candidate, str):
                            raise ValueError('Invalid translation')
                        translated = visible_translation(candidate)
                        fallback_done[missing['group_id']] = translated
                    except Exception as exc:  # Provider details, credentials and transcript stay private.
                        error = failure_code(exc)
                    results_by_id[missing['group_id']] = (translated, error)
                    if error in SERVICE_FAILURES:
                        for remaining in claimed_groups[idx + 1:]:
                            results_by_id[remaining['group_id']] = (None, error)
                        break
            # Reauthorize and reread after inference: edits, deletion or regrouping
            # while a model was running must not publish an old response.
            _, segments, live, meeting_ctx, live_partials = load(
                request, meeting_id, include_context=live and draft_on, include_partials=live and draft_on,
                target_store=lane_store,
            )
            latest = lane_store.snapshot(
                subject, meeting_id, segments, live,
                draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
                target_language=target_lang,
            )
            latest_ready = {row['group_id']: source_fingerprint(row) for row in latest['groups'] if row['ready']}
            for missing in claimed_groups:
                if missing['group_id'] in results_by_id:
                    current_by_id[missing['group_id']] = latest_ready.get(missing['group_id']) == source_fingerprint(missing)
        finally:
            batch_outcomes = [
                (missing, *results_by_id[missing['group_id']], current_by_id.get(missing['group_id'], False))
                for missing in claimed_groups if missing['group_id'] in results_by_id
            ]
            lane_store.finish_batch(subject, meeting_id, token, batch_outcomes)
        updated = lane_store.snapshot(
            subject, meeting_id, segments, live,
            draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
            target_language=target_lang,
        )
        if live and draft_on and not any(row['status'] == 'pending' for row in updated['groups']):
            _maybe_draft_waiting_tail(request, target_lang, subject, meeting_id, updated, live, meeting_ctx, allow_multi=draft_indep)
            updated = lane_store.snapshot(
                subject, meeting_id, segments, live,
                draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
                target_language=target_lang,
            )
        return updated

    return store
