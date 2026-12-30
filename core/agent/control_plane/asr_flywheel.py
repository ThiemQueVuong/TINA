"""Owner-scoped Closed-Loop Domain ASR Flywheel store and FastAPI endpoints.

Persists harvested correction candidates, Replay-verified promoted domain rules, and SHA-256
evaluation audit runs in SQLite WAL alongside ``.meeting-translations/`` (inside the existing
persisted agent workspace volume, outside workspace Git repositories).
"""
from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import sqlite3
import threading
import time
from typing import Any, Callable
import uuid

from fastapi import FastAPI, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from shared.asr_flywheel import (
    DEFAULT_NEGATIVE_HOLDOUTS,
    evaluate_flywheel_candidates,
    extract_canonical_kenlm_tokens,
    extract_correction_candidates,
    normalize_rule_key,
    validate_flywheel_rule,
)
from shared.voice_asr_repair import parse_glossary_mapping

MAX_PROMOTED_RULES_PER_OWNER = 128
MAX_CANDIDATE_RULES_PER_OWNER = 256
MAX_AUDIT_RUNS_PER_OWNER = 100


class HarvestRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    meeting_id: int | None = Field(default=None, ge=1)
    meeting_ids: list[int] | None = Field(default=None, max_length=10)


class FlywheelSampleInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    meeting_id: int = Field(default=0, ge=0)
    segment_id: str = Field(default='', max_length=256)
    raw_text: str = Field(default='', max_length=500)
    corrected_text: str = Field(default='', max_length=500)


class FlywheelUtteranceInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    raw_text: str = Field(default='', max_length=500)
    corrected_text: str = Field(default='', max_length=500)
    reference: str = Field(default='', max_length=500)


class ManualRuleInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    heard: str = Field(min_length=2, max_length=48)
    canonical: str = Field(min_length=2, max_length=48)
    samples: list[FlywheelSampleInput] = Field(default_factory=list, max_length=8)


class EvaluateRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    rule_ids: list[str] = Field(default_factory=list, max_length=32)
    extra_rules: list[ManualRuleInput] = Field(default_factory=list, max_length=16)
    utterances: list[FlywheelUtteranceInput] = Field(default_factory=list, max_length=64)


class PromoteRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    rule_ids: list[str] = Field(default_factory=list, max_length=32)
    heard: str | None = Field(default=None, min_length=2, max_length=48)
    canonical: str | None = Field(default=None, min_length=2, max_length=48)
    samples: list[FlywheelSampleInput] = Field(default_factory=list, max_length=8)


def _clean_sample_dict(raw: Any) -> dict[str, Any] | None:
    if isinstance(raw, FlywheelSampleInput):
        raw = raw.model_dump()
    if not isinstance(raw, dict):
        return None
    raw_t = str(raw.get('raw_text') or '').strip()[:300]
    cor_t = str(raw.get('corrected_text') or '').strip()[:300]
    if not raw_t or not cor_t:
        return None
    try:
        mid = max(0, int(raw.get('meeting_id') or 0))
    except (TypeError, ValueError):
        mid = 0
    return {
        'meeting_id': mid,
        'segment_id': str(raw.get('segment_id') or '')[:256],
        'raw_text': raw_t,
        'corrected_text': cor_t,
    }


def _rule_id(owner: str, heard_norm: str) -> str:
    return 'asr-' + hashlib.sha256(f'{owner}|{heard_norm}'.encode('utf-8')).hexdigest()[:16]


def _json_loads_safe(raw: str | None, default: Any) -> Any:
    if not raw:
        return default
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, type(default)) else default
    except (TypeError, ValueError):
        return default


def _row_to_rule(row: sqlite3.Row) -> dict[str, Any]:
    return {
        'id': str(row['id']),
        'heard': str(row['heard']),
        'canonical': str(row['canonical']),
        'heard_norm': str(row['heard_norm']),
        'status': str(row['status']),
        'occurrences': int(row['occurrences'] or 0),
        'meeting_ids': _json_loads_safe(row['meeting_ids_json'], []),
        'samples': _json_loads_safe(row['samples_json'], []),
        'kenlm_tokens': _json_loads_safe(row['kenlm_tokens_json'], []),
        'last_eval': _json_loads_safe(row['last_eval_json'], {}),
        'created_at': float(row['created_at'] or 0.0),
        'updated_at': float(row['updated_at'] or 0.0),
        'promoted_at': float(row['promoted_at']) if row['promoted_at'] is not None else None,
    }


def _row_to_run(row: sqlite3.Row) -> dict[str, Any]:
    return {
        'run_id': str(row['run_id']),
        'action': str(row['action']),
        'meeting_id': int(row['meeting_id']) if row['meeting_id'] is not None else None,
        'rule_ids': _json_loads_safe(row['rule_ids_json'], []),
        'metrics': _json_loads_safe(row['metrics_json'], {}),
        'sha256_receipt': str(row['sha256_receipt'] or ''),
        'created_at': float(row['created_at'] or 0.0),
    }


class AsrFlywheelStore:
    """Owner-scoped SQLite store for ASR Flywheel rules and Replay evaluation audit runs."""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self._init_lock = threading.Lock()
        self._initialized = False

    def _ensure_initialized(self) -> None:
        if self._initialized:
            return
        with self._init_lock:
            if self._initialized:
                return
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self._init_schema()
            self._initialized = True

    @contextmanager
    def _open_conn(self):
        conn = sqlite3.connect(str(self.path), timeout=15.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute('PRAGMA busy_timeout=10000')
            yield conn
        finally:
            conn.close()

    @contextmanager
    def connect(self):
        self._ensure_initialized()
        with self._open_conn() as conn:
            yield conn

    def _init_schema(self) -> None:
        with self._open_conn() as db:
            db.execute('PRAGMA journal_mode=WAL')
            db.execute('BEGIN IMMEDIATE')
            db.execute(
                """
                CREATE TABLE IF NOT EXISTS asr_flywheel_rules (
                    id TEXT PRIMARY KEY,
                    owner TEXT NOT NULL,
                    heard TEXT NOT NULL,
                    canonical TEXT NOT NULL,
                    heard_norm TEXT NOT NULL,
                    status TEXT NOT NULL,
                    occurrences INTEGER NOT NULL DEFAULT 1,
                    meeting_ids_json TEXT NOT NULL DEFAULT '[]',
                    samples_json TEXT NOT NULL DEFAULT '[]',
                    kenlm_tokens_json TEXT NOT NULL DEFAULT '[]',
                    last_eval_json TEXT NOT NULL DEFAULT '{}',
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    promoted_at REAL,
                    UNIQUE(owner, heard_norm)
                )
                """
            )
            db.execute(
                'CREATE INDEX IF NOT EXISTS ix_asr_flywheel_owner_status ON asr_flywheel_rules(owner, status)'
            )
            db.execute(
                """
                CREATE TABLE IF NOT EXISTS asr_flywheel_runs (
                    run_id TEXT PRIMARY KEY,
                    owner TEXT NOT NULL,
                    action TEXT NOT NULL,
                    meeting_id INTEGER,
                    rule_ids_json TEXT NOT NULL DEFAULT '[]',
                    metrics_json TEXT NOT NULL DEFAULT '{}',
                    sha256_receipt TEXT NOT NULL DEFAULT '',
                    created_at REAL NOT NULL
                )
                """
            )
            db.execute(
                'CREATE INDEX IF NOT EXISTS ix_asr_flywheel_runs_owner ON asr_flywheel_runs(owner, created_at DESC)'
            )
            db.execute(
                """
                CREATE TABLE IF NOT EXISTS asr_flywheel_versions (
                    owner TEXT PRIMARY KEY,
                    version INTEGER NOT NULL DEFAULT 0,
                    updated_at REAL NOT NULL
                )
                """
            )
            db.commit()

    def _bump_version(self, db: sqlite3.Connection, owner: str, now: float) -> int:
        row = db.execute('SELECT version FROM asr_flywheel_versions WHERE owner=?', (owner,)).fetchone()
        next_ver = (int(row['version']) if row else 0) + 1
        db.execute(
            'INSERT OR REPLACE INTO asr_flywheel_versions(owner, version, updated_at) VALUES (?,?,?)',
            (owner, next_ver, now),
        )
        return next_ver

    def _record_run(
        self,
        db: sqlite3.Connection,
        *,
        owner: str,
        action: str,
        meeting_id: int | None,
        rule_ids: list[str],
        metrics: dict[str, Any],
        sha256_receipt: str,
        now: float,
    ) -> dict[str, Any]:
        run_id = 'run-' + uuid.uuid4().hex[:12]
        db.execute(
            """
            INSERT INTO asr_flywheel_runs(
                run_id, owner, action, meeting_id, rule_ids_json, metrics_json, sha256_receipt, created_at
            ) VALUES (?,?,?,?,?,?,?,?)
            """,
            (
                run_id,
                owner,
                action,
                meeting_id,
                json.dumps(rule_ids, ensure_ascii=False),
                json.dumps(metrics, ensure_ascii=False),
                sha256_receipt,
                now,
            ),
        )
        # Keep audit history bounded per owner.
        db.execute(
            """
            DELETE FROM asr_flywheel_runs
            WHERE owner = ? AND run_id NOT IN (
                SELECT run_id FROM asr_flywheel_runs
                WHERE owner = ?
                ORDER BY created_at DESC
                LIMIT ?
            )
            """,
            (owner, owner, MAX_AUDIT_RUNS_PER_OWNER),
        )
        return {
            'run_id': run_id,
            'action': action,
            'meeting_id': meeting_id,
            'rule_ids': rule_ids,
            'metrics': metrics,
            'sha256_receipt': sha256_receipt,
            'created_at': now,
        }

    def get_version(self, owner: str) -> int:
        with self.connect() as db:
            row = db.execute('SELECT version FROM asr_flywheel_versions WHERE owner=?', (owner,)).fetchone()
            return int(row['version']) if row else 0

    def active_lexicon(self, owner: str) -> tuple[list[dict[str, str]], int]:
        """Fast read of promoted ``(heard -> canonical)`` rules + monotonic version for cache keying."""
        with self.connect() as db:
            ver_row = db.execute('SELECT version FROM asr_flywheel_versions WHERE owner=?', (owner,)).fetchone()
            version = int(ver_row['version']) if ver_row else 0
            rows = db.execute(
                """
                SELECT heard, canonical FROM asr_flywheel_rules
                WHERE owner = ? AND status = 'promoted'
                ORDER BY promoted_at DESC, updated_at DESC
                LIMIT ?
                """,
                (owner, MAX_PROMOTED_RULES_PER_OWNER),
            ).fetchall()
        return ([{'heard': str(r['heard']), 'canonical': str(r['canonical'])} for r in rows], version)

    def list_all_promoted_by_owner(self) -> list[tuple[str, list[str]]]:
        with self.connect() as db:
            rows = db.execute(
                "SELECT owner, canonical FROM asr_flywheel_rules WHERE status = 'promoted'"
            ).fetchall()
        grouped: dict[str, list[str]] = {}
        for r in rows:
            grouped.setdefault(str(r['owner']), []).append(str(r['canonical']))
        return [(owner, sorted(set(terms))) for owner, terms in grouped.items() if terms]

    def list_rules(self, owner: str) -> dict[str, Any]:
        with self.connect() as db:
            rows = db.execute(
                """
                SELECT * FROM asr_flywheel_rules
                WHERE owner = ?
                ORDER BY
                    CASE status WHEN 'promoted' THEN 0 WHEN 'candidate' THEN 1 WHEN 'rolled_back' THEN 2 ELSE 3 END,
                    occurrences DESC,
                    updated_at DESC
                """,
                (owner,),
            ).fetchall()
            ver_row = db.execute('SELECT version FROM asr_flywheel_versions WHERE owner=?', (owner,)).fetchone()
            version = int(ver_row['version']) if ver_row else 0
        all_rules = [_row_to_rule(r) for r in rows]
        return {
            'version': version,
            'all': all_rules,
            'candidates': [r for r in all_rules if r['status'] == 'candidate'],
            'promoted': [r for r in all_rules if r['status'] == 'promoted'],
            'rejected': [r for r in all_rules if r['status'] == 'rejected'],
            'rolled_back': [r for r in all_rules if r['status'] == 'rolled_back'],
        }

    def get_rules_by_ids(self, owner: str, rule_ids: list[str]) -> list[dict[str, Any]]:
        clean_ids = list(dict.fromkeys(str(rid).strip() for rid in rule_ids if isinstance(rid, str) and rid.strip()))
        if not clean_ids:
            return []
        placeholders = ','.join('?' for _ in clean_ids)
        with self.connect() as db:
            rows = db.execute(
                f'SELECT * FROM asr_flywheel_rules WHERE owner = ? AND id IN ({placeholders})',
                (owner, *clean_ids),
            ).fetchall()
        by_id = {str(r['id']): _row_to_rule(r) for r in rows}
        return [by_id[rid] for rid in clean_ids if rid in by_id]

    def list_recent_runs(self, owner: str, *, limit: int = 20) -> list[dict[str, Any]]:
        cap = max(1, min(100, int(limit)))
        with self.connect() as db:
            rows = db.execute(
                'SELECT * FROM asr_flywheel_runs WHERE owner = ? ORDER BY created_at DESC LIMIT ?',
                (owner, cap),
            ).fetchall()
        return [_row_to_run(r) for r in rows]

    def upsert_harvested_candidates(
        self,
        owner: str,
        candidates: list[dict[str, Any]],
        *,
        meeting_id: int | None = None,
        eval_by_heard: dict[str, dict[str, Any]] | None = None,
        harvest_metrics: dict[str, Any] | None = None,
        harvest_receipt: str = '',
    ) -> list[dict[str, Any]]:
        now = time.time()
        saved: list[dict[str, Any]] = []
        touched_ids: list[str] = []
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            for cand in candidates[:MAX_CANDIDATE_RULES_PER_OWNER]:
                ok, _, clean_h, clean_c = validate_flywheel_rule(
                    str(cand.get('heard') or ''), str(cand.get('canonical') or '')
                )
                if not ok:
                    continue
                h_norm = normalize_rule_key(clean_h)
                rid = _rule_id(owner, h_norm)
                existing = db.execute(
                    'SELECT * FROM asr_flywheel_rules WHERE owner = ? AND heard_norm = ?',
                    (owner, h_norm),
                ).fetchone()

                inc_occ = max(1, int(cand.get('occurrences') or 1))
                inc_mids = [int(m) for m in (cand.get('meeting_ids') or []) if isinstance(m, int) and m > 0]
                inc_samples = [
                    cs for s in (cand.get('samples') or [])
                    if (cs := _clean_sample_dict(s)) is not None
                ][:8]
                kenlm = extract_canonical_kenlm_tokens([clean_c])
                eval_snapshot = (eval_by_heard or {}).get(h_norm)

                if existing is not None:
                    prev = _row_to_rule(existing)
                    status = prev['status']
                    canonical = prev['canonical']
                    canonical_matches = normalize_rule_key(clean_c) == normalize_rule_key(canonical)
                    merged_mids = sorted(set(prev['meeting_ids']) | set(inc_mids))[:50]
                    merged_samples = list(prev['samples'])
                    allow_sample_merge = status in ('candidate', 'rolled_back') or canonical_matches
                    new_unique_samples = 0
                    if allow_sample_merge:
                        for s in inc_samples:
                            if s not in merged_samples and len(merged_samples) < 8:
                                merged_samples.append(s)
                        new_unique_samples = sum(1 for s in inc_samples if s not in prev['samples'])
                    occurrences = max(prev['occurrences'] + new_unique_samples, len(merged_samples), inc_occ if allow_sample_merge else prev['occurrences'])
                    if status == 'candidate':
                        canonical = clean_c
                        kenlm = extract_canonical_kenlm_tokens([canonical])
                        last_eval = eval_snapshot if eval_snapshot is not None else prev['last_eval']
                    elif status == 'rolled_back' and new_unique_samples > 0:
                        status = 'candidate'
                        canonical = clean_c
                        kenlm = extract_canonical_kenlm_tokens([canonical])
                        last_eval = eval_snapshot if eval_snapshot is not None else prev['last_eval']
                    else:
                        # Keep promoted/rejected canonical, kenlm, and verified eval intact when
                        # a later harvest proposes a conflicting canonical.
                        kenlm = prev['kenlm_tokens']
                        last_eval = (
                            eval_snapshot
                            if (eval_snapshot is not None and canonical_matches and status != 'promoted')
                            else prev['last_eval']
                        )
                    db.execute(
                        """
                        UPDATE asr_flywheel_rules
                        SET heard = ?, canonical = ?, status = ?, occurrences = ?,
                            meeting_ids_json = ?, samples_json = ?, kenlm_tokens_json = ?,
                            last_eval_json = ?, updated_at = ?
                        WHERE id = ? AND owner = ?
                        """,
                        (
                            clean_h,
                            canonical,
                            status,
                            occurrences,
                            json.dumps(merged_mids, ensure_ascii=False),
                            json.dumps(merged_samples, ensure_ascii=False),
                            json.dumps(kenlm, ensure_ascii=False),
                            json.dumps(last_eval, ensure_ascii=False),
                            now,
                            prev['id'],
                            owner,
                        ),
                    )
                    row = db.execute('SELECT * FROM asr_flywheel_rules WHERE id = ?', (prev['id'],)).fetchone()
                else:
                    last_eval = eval_snapshot or {}
                    db.execute(
                        """
                        INSERT INTO asr_flywheel_rules(
                            id, owner, heard, canonical, heard_norm, status, occurrences,
                            meeting_ids_json, samples_json, kenlm_tokens_json, last_eval_json,
                            created_at, updated_at, promoted_at
                        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)
                        """,
                        (
                            rid,
                            owner,
                            clean_h,
                            clean_c,
                            h_norm,
                            'candidate',
                            inc_occ,
                            json.dumps(sorted(set(inc_mids))[:50], ensure_ascii=False),
                            json.dumps(inc_samples[:8], ensure_ascii=False),
                            json.dumps(kenlm, ensure_ascii=False),
                            json.dumps(last_eval, ensure_ascii=False),
                            now,
                            now,
                        ),
                    )
                    row = db.execute('SELECT * FROM asr_flywheel_rules WHERE id = ?', (rid,)).fetchone()
                if row is not None:
                    rule_obj = _row_to_rule(row)
                    saved.append(rule_obj)
                    touched_ids.append(rule_obj['id'])

            # Enforce bounded candidate table size per owner (keep highest-signal / newest candidates).
            db.execute(
                """
                DELETE FROM asr_flywheel_rules
                WHERE owner = ? AND status = 'candidate' AND id NOT IN (
                    SELECT id FROM asr_flywheel_rules
                    WHERE owner = ? AND status = 'candidate'
                    ORDER BY occurrences DESC, updated_at DESC
                    LIMIT ?
                )
                """,
                (owner, owner, MAX_CANDIDATE_RULES_PER_OWNER),
            )
            if harvest_metrics is not None:
                self._record_run(
                    db,
                    owner=owner,
                    action='harvest',
                    meeting_id=meeting_id,
                    rule_ids=touched_ids,
                    metrics=harvest_metrics,
                    sha256_receipt=harvest_receipt,
                    now=now,
                )
            db.commit()
        return saved

    def promote_rules(
        self,
        owner: str,
        rules_to_promote: list[dict[str, Any]],
        eval_result: dict[str, Any],
    ) -> tuple[list[dict[str, Any]], int, dict[str, Any]]:
        now = time.time()
        promoted: list[dict[str, Any]] = []
        promoted_ids: list[str] = []
        per_rule_by_heard = {
            normalize_rule_key(str(item.get('heard') or '')): item
            for item in (eval_result.get('per_rule') or [])
            if isinstance(item, dict)
        }
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            active_count = int(
                db.execute(
                    "SELECT COUNT(*) FROM asr_flywheel_rules WHERE owner = ? AND status = 'promoted'",
                    (owner,),
                ).fetchone()[0]
            )
            for item in rules_to_promote:
                ok, reason, clean_h, clean_c = validate_flywheel_rule(
                    str(item.get('heard') or ''), str(item.get('canonical') or '')
                )
                if not ok:
                    raise HTTPException(422, f'Invalid ASR rule ({reason})')
                h_norm = normalize_rule_key(clean_h)
                existing = db.execute(
                    'SELECT * FROM asr_flywheel_rules WHERE owner = ? AND heard_norm = ?',
                    (owner, h_norm),
                ).fetchone()
                is_already_promoted = existing is not None and str(existing['status']) == 'promoted'
                if not is_already_promoted and active_count >= MAX_PROMOTED_RULES_PER_OWNER:
                    raise HTTPException(409, f'Promoted ASR lexicon limit reached ({MAX_PROMOTED_RULES_PER_OWNER})')
                rid = str(existing['id']) if existing is not None else _rule_id(owner, h_norm)
                kenlm = extract_canonical_kenlm_tokens([clean_c])
                eval_snapshot = {
                    'passed': bool(eval_result.get('passed')),
                    'metrics': eval_result.get('metrics') or {},
                    'per_rule': per_rule_by_heard.get(h_norm) or {},
                    'sha256_receipt': eval_result.get('sha256_receipt') or '',
                    'verified_at': now,
                }
                if existing is not None:
                    prev = _row_to_rule(existing)
                    merged_samples = list(prev['samples'])
                    for s in (item.get('samples') or []):
                        clean_s = _clean_sample_dict(s)
                        if clean_s is not None and clean_s not in merged_samples and len(merged_samples) < 8:
                            merged_samples.append(clean_s)
                    db.execute(
                        """
                        UPDATE asr_flywheel_rules
                        SET heard = ?, canonical = ?, status = 'promoted',
                            samples_json = ?, kenlm_tokens_json = ?, last_eval_json = ?,
                            updated_at = ?, promoted_at = ?
                        WHERE id = ? AND owner = ?
                        """,
                        (
                            clean_h,
                            clean_c,
                            json.dumps(merged_samples, ensure_ascii=False),
                            json.dumps(kenlm, ensure_ascii=False),
                            json.dumps(eval_snapshot, ensure_ascii=False),
                            now,
                            now,
                            rid,
                            owner,
                        ),
                    )
                else:
                    clean_samples = [
                        cs for s in (item.get('samples') or [])
                        if (cs := _clean_sample_dict(s)) is not None
                    ][:8]
                    db.execute(
                        """
                        INSERT INTO asr_flywheel_rules(
                            id, owner, heard, canonical, heard_norm, status, occurrences,
                            meeting_ids_json, samples_json, kenlm_tokens_json, last_eval_json,
                            created_at, updated_at, promoted_at
                        ) VALUES (?,?,?,?,?,'promoted',1,'[]',?,?,?,?,?,?)
                        """,
                        (
                            rid,
                            owner,
                            clean_h,
                            clean_c,
                            h_norm,
                            json.dumps(clean_samples, ensure_ascii=False),
                            json.dumps(kenlm, ensure_ascii=False),
                            json.dumps(eval_snapshot, ensure_ascii=False),
                            now,
                            now,
                            now,
                        ),
                    )
                if not is_already_promoted:
                    active_count += 1
                row = db.execute('SELECT * FROM asr_flywheel_rules WHERE id = ?', (rid,)).fetchone()
                if row is not None:
                    promoted.append(_row_to_rule(row))
                    promoted_ids.append(rid)

            version = self._bump_version(db, owner, now)
            run = self._record_run(
                db,
                owner=owner,
                action='promote',
                meeting_id=None,
                rule_ids=promoted_ids,
                metrics=eval_result.get('metrics') or {},
                sha256_receipt=str(eval_result.get('sha256_receipt') or ''),
                now=now,
            )
            db.commit()
        return promoted, version, run

    def reject_rule(self, owner: str, rule_id: str) -> dict[str, Any]:
        now = time.time()
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute(
                'SELECT * FROM asr_flywheel_rules WHERE id = ? AND owner = ?',
                (rule_id, owner),
            ).fetchone()
            if row is None:
                raise HTTPException(404, 'ASR flywheel rule not found')
            if str(row['status']) == 'promoted':
                raise HTTPException(409, 'Use rollback to demote an active promoted rule')
            db.execute(
                "UPDATE asr_flywheel_rules SET status = 'rejected', updated_at = ? WHERE id = ? AND owner = ?",
                (now, rule_id, owner),
            )
            self._record_run(
                db,
                owner=owner,
                action='reject',
                meeting_id=None,
                rule_ids=[rule_id],
                metrics={'heard': str(row['heard']), 'canonical': str(row['canonical'])},
                sha256_receipt='',
                now=now,
            )
            updated = db.execute('SELECT * FROM asr_flywheel_rules WHERE id = ?', (rule_id,)).fetchone()
            db.commit()
        return _row_to_rule(updated)

    def rollback_rule(self, owner: str, rule_id: str) -> tuple[dict[str, Any], int]:
        now = time.time()
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute(
                'SELECT * FROM asr_flywheel_rules WHERE id = ? AND owner = ?',
                (rule_id, owner),
            ).fetchone()
            if row is None:
                raise HTTPException(404, 'ASR flywheel rule not found')
            if str(row['status']) != 'promoted':
                raise HTTPException(409, 'Rule is not currently promoted')
            db.execute(
                "UPDATE asr_flywheel_rules SET status = 'rolled_back', updated_at = ? WHERE id = ? AND owner = ?",
                (now, rule_id, owner),
            )
            version = self._bump_version(db, owner, now)
            self._record_run(
                db,
                owner=owner,
                action='rollback',
                meeting_id=None,
                rule_ids=[rule_id],
                metrics={'heard': str(row['heard']), 'canonical': str(row['canonical'])},
                sha256_receipt='',
                now=now,
            )
            updated = db.execute('SELECT * FROM asr_flywheel_rules WHERE id = ?', (rule_id,)).fetchone()
            db.commit()
        return _row_to_rule(updated), version


def register_asr_flywheel(
    app: FastAPI,
    subject_of: Callable[[Request], str],
    root: Path,
    meeting_api_url: str,
    *,
    translation_store: Any = None,
    on_lexicon_change: Callable[[str], None] | None = None,
    last_viegem_sync_lookup: Callable[[str], float | None] | None = None,
    canonical_fetcher: Callable[[str, int], dict[str, Any]] | None = None,
) -> AsrFlywheelStore:
    """Mount Closed-Loop Domain ASR Flywheel endpoints onto ``agent-api``."""
    store = AsrFlywheelStore(root / '.meeting-translations' / 'asr-flywheel.sqlite3')

    def _fetch_canonical(subject: str, mid: int) -> dict[str, Any]:
        if canonical_fetcher is not None:
            return canonical_fetcher(subject, mid)
        from control_plane.meeting_knowledge import meeting_get
        # Owner review document (transcript-document.v1) preserves raw_text and full edit history
        # (manual / refinement / restore / off_the_record), unlike /canonical which strips them.
        return meeting_get(meeting_api_url, subject, mid, f'/transcripts/by-id/{mid}/document')

    def _notify_sync(subject: str) -> bool:
        if on_lexicon_change is None:
            return False
        try:
            on_lexicon_change(subject)
            return True
        except Exception:  # noqa: BLE001 — fail-open; never break rule persistence
            return False

    def _sync_promoted_to_glossary(subject: str, promoted_rules: list[dict[str, Any]]) -> bool:
        if translation_store is None or not promoted_rules:
            return False
        entries: list[str] = []
        replaced_heards: set[str] = set()
        for rule in promoted_rules:
            h = str(rule.get('heard') or '').strip()
            c = str(rule.get('canonical') or '').strip()
            if h:
                replaced_heards.add(normalize_rule_key(h))
            mapping = f'{h} -> {c}'
            entries.append(mapping if len(mapping) <= 64 else c[:64])
        try:
            # Replace stale mappings with the same heard_norm before adding so re-promotion
            # never leaves two conflicting rules in the Word List.
            if hasattr(translation_store, 'get_glossary') and hasattr(translation_store, 'save_glossary'):
                existing, _ = translation_store.get_glossary(subject)
                entry_keys = {e.casefold() for e in entries}
                cleaned = [
                    e for e in existing
                    if not (
                        (eh := parse_glossary_mapping(e)[0]) is not None
                        and normalize_rule_key(eh) in replaced_heards
                        and e.casefold() not in entry_keys
                    )
                ]
                if len(cleaned) != len(existing):
                    translation_store.save_glossary(subject, cleaned)
            saved_terms, _, added = translation_store.add_glossary_terms(subject, entries)
            if added > 0 and hasattr(translation_store, 'clear_owner_drafts'):
                translation_store.clear_owner_drafts(subject)
            saved_keys = {str(t).casefold() for t in (saved_terms or ())}
            return added > 0 or all(e.casefold() in saved_keys for e in entries)
        except Exception:  # noqa: BLE001
            return False

    def _remove_rolled_back_from_glossary(subject: str, rule: dict[str, Any]) -> bool:
        if translation_store is None:
            return False
        h_raw = str(rule.get('heard') or '').strip()
        c_raw = str(rule.get('canonical') or '').strip()
        h_key = normalize_rule_key(h_raw)
        c_key = normalize_rule_key(c_raw)
        long_fallback = len(f'{h_raw} -> {c_raw}') > 64
        c_fallback_key = normalize_rule_key(c_raw[:64])
        try:
            existing, _ = translation_store.get_glossary(subject)
            kept = []
            removed = False
            for entry in existing:
                eh, ec = parse_glossary_mapping(entry)
                if eh is not None and normalize_rule_key(eh) == h_key and normalize_rule_key(ec) == c_key:
                    removed = True
                    continue
                if eh is None and long_fallback and normalize_rule_key(ec) == c_fallback_key:
                    removed = True
                    continue
                kept.append(entry)
            if removed:
                translation_store.save_glossary(subject, kept)
                if hasattr(translation_store, 'clear_owner_drafts'):
                    translation_store.clear_owner_drafts(subject)
            return removed
        except Exception:  # noqa: BLE001
            return False

    def _collect_owner_utterances(owner: str, extra_rules: list[dict[str, Any]] = ()) -> list[dict[str, Any]]:
        state = store.list_rules(owner)
        utts: list[dict[str, Any]] = []
        seen: set[tuple[str, str]] = set()
        for r in [*state['promoted'], *state['candidates'], *extra_rules]:
            for s in r.get('samples') or []:
                if not isinstance(s, dict):
                    continue
                raw_t = str(s.get('raw_text') or '').strip()
                cor_t = str(s.get('corrected_text') or '').strip()
                if raw_t and cor_t and (raw_t, cor_t) not in seen:
                    seen.add((raw_t, cor_t))
                    utts.append({'raw_text': raw_t, 'corrected_text': cor_t})
        return utts

    @app.get('/api/asr-flywheel/status')
    def flywheel_status(request: Request, response: Response):
        response.headers['Cache-Control'] = 'no-store'
        subject = str(subject_of(request))
        state = store.list_rules(subject)
        runs = store.list_recent_runs(subject, limit=20)
        promoted = state['promoted']
        kenlm_tokens = extract_canonical_kenlm_tokens([r['canonical'] for r in promoted])
        last_promote = next((r for r in runs if r['action'] == 'promote'), None)
        last_metrics = (last_promote or {}).get('metrics') or {}
        last_sync_at = last_viegem_sync_lookup(subject) if last_viegem_sync_lookup else None
        return {
            'version': state['version'],
            'candidates': state['candidates'],
            'promoted': promoted,
            'rejected': state['rejected'][:20],
            'rolled_back': state['rolled_back'][:20],
            'recent_runs': runs,
            'summary': {
                'promoted_count': len(promoted),
                'candidate_count': len(state['candidates']),
                'kenlm_tokens': kenlm_tokens,
                'kenlm_token_count': len(kenlm_tokens),
                'last_wer_before_pct': last_metrics.get('wer_before_pct'),
                'last_wer_after_pct': last_metrics.get('wer_after_pct'),
                'last_wer_delta_pct': last_metrics.get('wer_delta_pct'),
                'last_viegem_sync_at': last_sync_at,
                'max_promoted_rules': MAX_PROMOTED_RULES_PER_OWNER,
            },
        }

    @app.post('/api/asr-flywheel/harvest')
    def flywheel_harvest(request: Request, response: Response, body: HarvestRequest):
        response.headers['Cache-Control'] = 'no-store'
        subject = str(subject_of(request))
        ids: list[int] = []
        if body.meeting_id is not None:
            ids.append(body.meeting_id)
        for mid in (body.meeting_ids or []):
            if isinstance(mid, int) and mid >= 1 and mid not in ids:
                ids.append(mid)
        if not ids:
            raise HTTPException(422, 'Specify meeting_id or meeting_ids')

        merged_by_key: dict[tuple[str, str], dict[str, Any]] = {}
        all_utterances: list[dict[str, Any]] = []
        total_inspected = 0
        total_skipped_otr = 0
        for mid in ids:
            canonical_doc = _fetch_canonical(subject, mid)
            harvested = extract_correction_candidates(canonical_doc, meeting_id=mid)
            total_inspected += harvested['inspected_edits']
            total_skipped_otr += harvested['skipped_otr_segments']
            all_utterances.extend(harvested['paired_utterances'])
            for cand in harvested['candidates']:
                key = (cand['heard_norm'], normalize_rule_key(cand['canonical']))
                existing = merged_by_key.get(key)
                if existing is None:
                    merged_by_key[key] = dict(cand)
                else:
                    existing['occurrences'] += cand['occurrences']
                    existing['meeting_ids'] = sorted(set(existing['meeting_ids']) | set(cand['meeting_ids']))
                    for s in cand['samples']:
                        if s not in existing['samples'] and len(existing['samples']) < 8:
                            existing['samples'].append(s)

        # Collapse competing canonicals for the same heard_norm to the strongest majority winner
        # so multi-meeting harvests never self-conflict on duplicate_heard_in_batch.
        best_by_heard: dict[str, dict[str, Any]] = {}
        for cand in sorted(
            merged_by_key.values(),
            key=lambda item: (-item['occurrences'], -len(item['meeting_ids']), -len(item['canonical']), item['canonical'].casefold()),
        ):
            best_by_heard.setdefault(cand['heard_norm'], cand)
        candidates = list(best_by_heard.values())
        active_rules, _ = store.active_lexicon(subject)
        eval_by_heard: dict[str, dict[str, Any]] = {}
        batch_eval = None
        if candidates:
            batch_eval = evaluate_flywheel_candidates(
                candidates,
                active_rules=active_rules,
                utterances=all_utterances,
                holdout_sentences=DEFAULT_NEGATIVE_HOLDOUTS,
            )
            for cand in candidates:
                single_eval = evaluate_flywheel_candidates(
                    [cand],
                    active_rules=active_rules,
                    utterances=all_utterances,
                    holdout_sentences=DEFAULT_NEGATIVE_HOLDOUTS,
                )
                eval_by_heard[cand['heard_norm']] = {
                    'passed': single_eval['passed'],
                    'block_reasons': single_eval['block_reasons'],
                    'metrics': single_eval['metrics'],
                    'sha256_receipt': single_eval['sha256_receipt'],
                }

        harvest_metrics = {
            'meetings_scanned': len(ids),
            'inspected_edits': total_inspected,
            'skipped_otr_segments': total_skipped_otr,
            'candidates_extracted': len(candidates),
            **((batch_eval or {}).get('metrics') or {}),
        }
        saved = store.upsert_harvested_candidates(
            subject,
            candidates,
            meeting_id=ids[0] if len(ids) == 1 else None,
            eval_by_heard=eval_by_heard,
            harvest_metrics=harvest_metrics,
            harvest_receipt=(batch_eval or {}).get('sha256_receipt', ''),
        )
        return {
            'meeting_ids': ids,
            'inspected_edits': total_inspected,
            'skipped_otr_segments': total_skipped_otr,
            'candidates': saved,
            'evaluation': batch_eval,
        }

    @app.post('/api/asr-flywheel/evaluate')
    def flywheel_evaluate(request: Request, response: Response, body: EvaluateRequest):
        response.headers['Cache-Control'] = 'no-store'
        subject = str(subject_of(request))
        unique_ids = list(dict.fromkeys(str(rid).strip() for rid in body.rule_ids if isinstance(rid, str) and rid.strip()))
        target_rules = store.get_rules_by_ids(subject, unique_ids) if unique_ids else []
        if unique_ids and len(target_rules) != len(unique_ids):
            raise HTTPException(404, 'One or more ASR flywheel rules were not found')
        for manual in body.extra_rules:
            target_rules.append({
                'heard': manual.heard,
                'canonical': manual.canonical,
                'samples': [s.model_dump() for s in manual.samples],
            })
        if not target_rules:
            state = store.list_rules(subject)
            target_rules = state['candidates'][:64]
        active_rules, _ = store.active_lexicon(subject)
        utterances = [u.model_dump() for u in body.utterances] + _collect_owner_utterances(subject, target_rules)
        return evaluate_flywheel_candidates(
            target_rules,
            active_rules=active_rules,
            utterances=utterances,
            holdout_sentences=DEFAULT_NEGATIVE_HOLDOUTS,
        )

    @app.post('/api/asr-flywheel/promote')
    def flywheel_promote(request: Request, response: Response, body: PromoteRequest):
        response.headers['Cache-Control'] = 'no-store'
        subject = str(subject_of(request))
        targets: list[dict[str, Any]] = []
        if body.rule_ids:
            unique_ids = list(dict.fromkeys(str(rid).strip() for rid in body.rule_ids if isinstance(rid, str) and rid.strip()))
            targets = store.get_rules_by_ids(subject, unique_ids)
            if len(targets) != len(unique_ids):
                raise HTTPException(404, 'One or more ASR flywheel rules were not found')
        if body.heard is not None or body.canonical is not None:
            if not body.heard or not body.canonical:
                raise HTTPException(422, 'Specify both heard and canonical when promoting a manual rule')
            targets.append({
                'heard': body.heard,
                'canonical': body.canonical,
                'samples': [s.model_dump() for s in body.samples],
            })
        if not targets:
            raise HTTPException(422, 'Specify rule_ids or heard/canonical to promote')

        active_rules, _ = store.active_lexicon(subject)
        utterances = _collect_owner_utterances(subject, targets)
        evaluation = evaluate_flywheel_candidates(
            targets,
            active_rules=active_rules,
            utterances=utterances,
            holdout_sentences=DEFAULT_NEGATIVE_HOLDOUTS,
        )
        if not evaluation['passed']:
            raise HTTPException(
                422,
                detail={
                    'message': 'Replay Verification Gate blocked promotion due to safety or regression checks.',
                    'block_reasons': evaluation['block_reasons'],
                    'evaluation': evaluation,
                },
            )

        promoted, version, run = store.promote_rules(subject, targets, evaluation)
        glossary_synced = _sync_promoted_to_glossary(subject, promoted)
        viegem_sync_enqueued = _notify_sync(subject)
        return {
            'version': version,
            'promoted': promoted,
            'evaluation': evaluation,
            'run': run,
            'glossary_synced': glossary_synced,
            'viegem_sync_enqueued': viegem_sync_enqueued,
        }

    @app.post('/api/asr-flywheel/rules/{rule_id}/reject')
    def flywheel_reject(request: Request, response: Response, rule_id: str):
        response.headers['Cache-Control'] = 'no-store'
        subject = str(subject_of(request))
        rule = store.reject_rule(subject, rule_id)
        return {'rule': rule}

    @app.post('/api/asr-flywheel/rules/{rule_id}/rollback')
    def flywheel_rollback(request: Request, response: Response, rule_id: str):
        response.headers['Cache-Control'] = 'no-store'
        subject = str(subject_of(request))
        rule, version = store.rollback_rule(subject, rule_id)
        glossary_updated = _remove_rolled_back_from_glossary(subject, rule)
        viegem_sync_enqueued = _notify_sync(subject)
        return {
            'version': version,
            'rule': rule,
            'glossary_updated': glossary_updated,
            'viegem_sync_enqueued': viegem_sync_enqueued,
        }

    return store
