"""Git-backed Cross-Platform Decision Registry & Drift API (Pillar 2B).

Persists canonical decisions as Markdown entities under ``kg/entities/decision/<id>.md`` inside
the user's workspace Git repository, records real Git commits on creation/resolution so
``git log -p`` preserves an auditable cross-platform decision trail across Google Meet,
Microsoft Teams, and Discord, and exposes drift detection against meeting transcripts.
"""
from __future__ import annotations

import contextlib
from datetime import datetime, timezone
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from shared.adapters import WorkspaceBusyError, workspace_write_lock
from shared.decision_drift import (
    CanonicalDecision,
    DecisionEvidenceRef,
    DriftResolutionRequest,
    PlatformName,
    audio_clip_url,
    detect_decision_drift,
    evidence_fingerprint,
    parse_decision_markdown,
    render_decision_markdown,
    slugify_decision_id,
)
from shared.gitenv import scrubbed_git_env
from shared.okf import append_verification, build_generated, format_rfc3339_utc, human_actor

DECISIONS_REL_DIR = 'kg/entities/decision'
_ID_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{0,119}$')
_ARROW_SPLIT_RE = re.compile(r'\s*(?:→|->)\s*')
_WINDOWS_LOCKS_GUARD = threading.Lock()
_WINDOWS_LOCKS: dict[str, threading.RLock] = {}


def _clean_updated_title(existing_title: str, new_title: str | None) -> str:
    """Update title only when explicitly provided and distinct; never chain ``→ ... → ...``."""
    if new_title is None:
        return existing_title
    candidate = new_title.strip()
    if not candidate or candidate == existing_title:
        return existing_title
    parts = [part.strip() for part in _ARROW_SPLIT_RE.split(candidate) if part.strip()]
    if len(parts) >= 3:
        candidate = f'{parts[0]} → {parts[-1]}'
    elif len(parts) == 2 and _ARROW_SPLIT_RE.search(existing_title):
        base = _ARROW_SPLIT_RE.split(existing_title)[0].strip()
        if base:
            candidate = f'{base} → {parts[-1]}'
    return candidate[:240]


@contextlib.contextmanager
def _portable_write_lock(base: Path):
    """Use POSIX ``workspace_write_lock`` where available; fall back to per-path RLock on Windows."""
    try:
        import fcntl  # noqa: F401
        has_fcntl = True
    except ImportError:
        has_fcntl = False
    if has_fcntl:
        with workspace_write_lock(base):
            yield
        return
    key = str(base.resolve())
    with _WINDOWS_LOCKS_GUARD:
        lock = _WINDOWS_LOCKS.setdefault(key, threading.RLock())
    with lock:
        yield


class CreateDecisionRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: str | None = Field(default=None, pattern=r'^[a-z0-9][a-z0-9_-]{0,119}$')
    title: str = Field(min_length=1, max_length=240)
    topic_key: str | None = Field(default=None, max_length=200)
    value: str | None = Field(default=None, max_length=240)
    status: str = Field(default='decided', pattern=r'^(proposed|decided|superseded|contested)$')
    platform: PlatformName = 'unknown'
    meeting_id: int = Field(gt=0)
    meeting_title: str = Field(default='', max_length=300)
    decided_at: str | None = None
    segment_id: str | None = Field(default=None, max_length=512)
    speaker: str = Field(default='', max_length=256)
    start_ms: float = Field(default=0.0, ge=0)
    end_ms: float = Field(default=0.0, ge=0)
    quote: str = Field(min_length=1, max_length=1200)


class DetectDriftRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    platform: PlatformName | None = None
    meeting_title: str | None = Field(default=None, max_length=300)
    segments: list[dict[str, Any]] | None = None


def _git_run(base: Path, *args: str) -> subprocess.CompletedProcess:
    env = scrubbed_git_env(
        GIT_ASKPASS='true',
        GIT_TERMINAL_PROMPT='0',
        GIT_AUTHOR_NAME='TINA Decision Ledger',
        GIT_AUTHOR_EMAIL='tina-ledger@local',
        GIT_COMMITTER_NAME='TINA Decision Ledger',
        GIT_COMMITTER_EMAIL='tina-ledger@local',
    )
    return subprocess.run(
        ['git', '-C', str(base), *args],
        capture_output=True,
        text=True,
        encoding='utf-8',
        errors='replace',
        env=env,
        timeout=15,
    )


def _ensure_git_commit(base: Path, rel_path: str, message: str) -> str | None:
    """Commit the updated decision Markdown file when the workspace is a Git repository."""
    if not (base / '.git').exists():
        return None
    add = _git_run(base, 'add', '--', rel_path)
    if add.returncode != 0:
        return None
    diff_cached = _git_run(base, 'diff', '--cached', '--quiet', '--', rel_path)
    if diff_cached.returncode == 0:
        head = _git_run(base, 'rev-parse', '--short', 'HEAD')
        return head.stdout.strip() if head.returncode == 0 else None
    commit = _git_run(base, 'commit', '-m', message, '--', rel_path)
    if commit.returncode != 0:
        return None
    head = _git_run(base, 'rev-parse', '--short', 'HEAD')
    return head.stdout.strip() if head.returncode == 0 else None


def _safe_decisions_dir(base: Path) -> Path:
    """Validate that no ancestor segment of ``kg/entities/decision`` is a symlink or escapes ``base``."""
    cur = base
    resolved_base = base.resolve()
    for part in Path(DECISIONS_REL_DIR).parts:
        cur = cur / part
        if cur.is_symlink():
            raise HTTPException(409, 'Invalid decision storage path')
    try:
        cur.resolve().relative_to(resolved_base)
    except ValueError:
        raise HTTPException(409, 'Invalid decision storage path') from None
    return cur


def _safe_decision_file(base: Path, decision_id: str) -> tuple[str, Path]:
    directory = _safe_decisions_dir(base)
    rel_path = f'{DECISIONS_REL_DIR}/{decision_id}.md'
    target = directory / f'{decision_id}.md'
    if target.is_symlink():
        raise HTTPException(409, 'Invalid decision storage path')
    return rel_path, target


def _extract_existing_notes(markdown_text: str) -> str:
    """Extract existing lines under ``## Ghi chú cập nhật`` so subsequent resolutions append cleanly."""
    marker = '\n## Ghi chú cập nhật\n'
    normalized = markdown_text.replace('\r\n', '\n')
    idx = normalized.find(marker)
    if idx == -1:
        return ''
    tail = normalized[idx + len(marker):].strip()
    next_heading = re.search(r'^##\s+', tail, re.M)
    if next_heading:
        tail = tail[:next_heading.start()].strip()
    return tail


def _append_update_note(existing_markdown: str, new_note: str, timestamp_iso: str) -> str:
    prev = _extract_existing_notes(existing_markdown)
    entry = f'- [{timestamp_iso[:19]}Z] {new_note.strip()}'
    if not prev:
        return entry
    return f'{prev}\n{entry}'


def git_decision_history(base: Path, rel_path: str, *, limit: int = 20) -> list[dict[str, Any]]:
    """Return structured Git commit + diff entries for one canonical decision file in one subprocess."""
    if not (base / '.git').exists():
        return []
    sentinel = '\x1eTINA_GIT_COMMIT\x1e'
    log_proc = _git_run(
        base,
        'log',
        f'-n{limit}',
        '-p',
        '--unified=2',
        '--format=%x1eTINA_GIT_COMMIT%x1e%H%x1f%h%x1f%aI%x1f%s',
        '--',
        rel_path,
    )
    if log_proc.returncode != 0 or not log_proc.stdout.strip():
        return []
    entries: list[dict[str, Any]] = []
    for block in log_proc.stdout.split(sentinel):
        if not block.strip():
            continue
        header, _, diff_part = block.partition('\n')
        parts = header.strip().split('\x1f')
        if len(parts) != 4:
            continue
        full_sha, short_sha, authored_at, subject = parts
        entries.append({
            'sha': short_sha,
            'full_sha': full_sha,
            'at': authored_at,
            'subject': subject,
            'diff': diff_part.lstrip('\n')[:8000],
        })
    return entries


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, mode='w', encoding='utf-8', delete=False) as out:
        tmp = Path(out.name)
        out.write(text)
    try:
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def list_workspace_decisions(base: Path) -> list[CanonicalDecision]:
    try:
        directory = _safe_decisions_dir(base)
    except HTTPException:
        return []
    if not directory.is_dir():
        return []
    items: list[CanonicalDecision] = []
    for path in sorted(directory.glob('*.md')):
        if path.is_symlink() or not path.is_file():
            continue
        try:
            text = path.read_text(encoding='utf-8')
        except OSError:
            continue
        parsed = parse_decision_markdown(text, path=f'{DECISIONS_REL_DIR}/{path.name}')
        if parsed is not None:
            items.append(parsed)
    return items


def register_decision_memory(
    app: FastAPI,
    subject_of,
    read_target,
    meeting_api_url: str,
    *,
    write_target=None,
    meeting_fetcher=None,
) -> None:
    """Mount Git-backed Cross-Platform Decision Registry & Drift endpoints onto ``agent-api``."""
    effective_write_target = write_target or read_target

    def _fetch_meeting(subject: str, mid: int, suffix: str, *, workspace_ids: tuple[str, ...] = ()) -> dict[str, Any]:
        if meeting_fetcher is not None:
            try:
                return meeting_fetcher(subject, mid, suffix, workspace_ids=workspace_ids)
            except TypeError:
                return meeting_fetcher(subject, mid, suffix)
        from control_plane.meeting_knowledge import meeting_get
        return meeting_get(meeting_api_url, subject, mid, suffix, workspace_ids=workspace_ids)

    def _assert_accessible_meeting(subject: str, mid: int, *, slug: str | None = None) -> dict[str, Any]:
        clean_slug = (slug or '').strip() or None
        ws_ids = (clean_slug,) if clean_slug else ()
        row = _fetch_meeting(subject, mid, f'/meetings/{mid}', workspace_ids=ws_ids)
        if str(row.get('user_id')) == subject:
            return row
        bound_ws = str((row.get('data') or {}).get('workspace_id') or row.get('workspace_id') or '').strip()
        if clean_slug and bound_ws == clean_slug:
            return row
        raise HTTPException(404, 'Meeting unavailable')

    @app.get('/api/workspace/decisions')
    def get_decisions(request: Request, slug: str | None = None):
        base = read_target(request, slug)
        items = list_workspace_decisions(base)
        return {'decisions': [d.model_dump(mode='json') for d in items]}

    @app.post('/api/workspace/decisions', status_code=201)
    def create_decision(request: Request, body: CreateDecisionRequest, slug: str | None = None):
        subject = str(subject_of(request))
        base = effective_write_target(request, slug)
        _assert_accessible_meeting(subject, body.meeting_id, slug=slug)
        explicit_id = body.id is not None
        decision_id = body.id or slugify_decision_id(body.title)
        if not _ID_RE.fullmatch(decision_id):
            raise HTTPException(422, 'Invalid decision ID')
        decided_at = body.decided_at or format_rfc3339_utc()
        clean_seg = (body.segment_id or '').strip() or None
        ev = DecisionEvidenceRef(
            meeting_id=body.meeting_id,
            platform=body.platform,
            meeting_title=body.meeting_title,
            segment_id=clean_seg,
            speaker=body.speaker,
            start_ms=body.start_ms,
            end_ms=body.end_ms,
            quote=body.quote,
            fingerprint=evidence_fingerprint(body.meeting_id, clean_seg, body.quote),
            audio_url=audio_clip_url(body.meeting_id, clean_seg),
        )
        try:
            with _portable_write_lock(base):
                rel_path, target = _safe_decision_file(base, decision_id)
                if target.exists():
                    if explicit_id:
                        raise HTTPException(409, f'Decision {decision_id} already exists')
                    base_slug = decision_id[:110]
                    for suffix in range(2, 1000):
                        candidate_id = f'{base_slug}-{suffix}'
                        rel_path, target = _safe_decision_file(base, candidate_id)
                        if not target.exists():
                            decision_id = candidate_id
                            break
                    else:
                        raise HTTPException(409, 'Could not allocate a unique decision ID')
                decision = CanonicalDecision(
                    id=decision_id,
                    title=body.title.strip(),
                    topic_key=(body.topic_key or body.title).strip(),
                    value=body.value.strip() if body.value and body.value.strip() else None,
                    status=body.status,  # type: ignore[arg-type]
                    platform=body.platform,
                    meeting_id=body.meeting_id,
                    meeting_title=body.meeting_title,
                    decided_at=decided_at,
                    owner=subject,
                    evidence=[ev],
                    generated=build_generated(human_actor(subject), at=decided_at),
                    verified=append_verification([], actor=human_actor(subject), at=decided_at),
                    path=rel_path,
                )
                content = render_decision_markdown(decision)
                _atomic_write(target, content)
                commit_sha = _ensure_git_commit(
                    base,
                    rel_path,
                    f'decision({body.platform}#{body.meeting_id}): {decision.title[:72]}',
                )
        except WorkspaceBusyError:
            raise HTTPException(409, 'Workspace busy; retry shortly') from None
        return {'decision': decision.model_dump(mode='json'), 'git_commit': commit_sha}

    @app.get('/api/workspace/decisions/{decision_id}/history')
    def get_decision_history(request: Request, decision_id: str, slug: str | None = None):
        if not _ID_RE.fullmatch(decision_id):
            raise HTTPException(422, 'Invalid decision ID')
        base = read_target(request, slug)
        rel_path, target = _safe_decision_file(base, decision_id)
        if not target.is_file():
            raise HTTPException(404, 'Decision not found')
        decision = parse_decision_markdown(target.read_text(encoding='utf-8'), path=rel_path)
        return {
            'decision': decision.model_dump(mode='json') if decision else None,
            'history': git_decision_history(base, rel_path),
        }

    @app.post('/api/workspace/meeting-knowledge/{meeting_id}/detect-drift')
    def detect_meeting_drift(
        request: Request,
        meeting_id: int,
        body: DetectDriftRequest | None = None,
        slug: str | None = None,
    ):
        subject = str(subject_of(request))
        base = read_target(request, slug)
        decisions = list_workspace_decisions(base)
        req = body or DetectDriftRequest()

        row = _assert_accessible_meeting(subject, meeting_id, slug=slug)
        raw_platform = req.platform or row.get('platform')
        platform: PlatformName = raw_platform if raw_platform in ('google_meet', 'teams', 'discord', 'zoom', 'local') else 'unknown'
        meeting_title = req.meeting_title or str((row.get('data') or {}).get('title') or row.get('title') or f'Cuộc họp {meeting_id}')
        segments = req.segments
        if segments is None:
            clean_slug = (slug or '').strip() or None
            ws_ids = (clean_slug,) if clean_slug else ()
            # Keep /canonical strictly owner-only (it mutates cached meeting memory); for teammate
            # meetings in a shared workspace, read the workspace-authorized read-only transcript.
            transcript_suffix = (
                f'/transcripts/by-id/{meeting_id}/canonical'
                if str(row.get('user_id')) == subject
                else f'/transcripts/by-id/{meeting_id}'
            )
            canonical = _fetch_meeting(subject, meeting_id, transcript_suffix, workspace_ids=ws_ids)
            segments = list(canonical.get('segments') or [])

        dismissed = {fp for d in decisions for fp in d.dismissed_drift_fingerprints}
        alerts = detect_decision_drift(
            decisions,
            current_meeting_id=meeting_id,
            current_platform=platform,
            current_meeting_title=meeting_title,
            transcript_segments=segments,
            dismissed_fingerprints=dismissed,
        )
        return {
            'meeting_id': meeting_id,
            'platform': platform,
            'checked_decisions': len([d for d in decisions if d.status == 'decided' and d.meeting_id != meeting_id]),
            'alerts': [a.model_dump(mode='json') for a in alerts],
        }

    @app.post('/api/workspace/decisions/{decision_id}/resolve-drift')
    def resolve_decision_drift(
        request: Request,
        decision_id: str,
        body: DriftResolutionRequest,
        slug: str | None = None,
    ):
        if not _ID_RE.fullmatch(decision_id):
            raise HTTPException(422, 'Invalid decision ID')
        subject = str(subject_of(request))
        base = effective_write_target(request, slug)
        rel_path, target = _safe_decision_file(base, decision_id)
        if body.current_evidence is not None:
            _assert_accessible_meeting(subject, body.current_evidence.meeting_id, slug=slug)

        now_iso = format_rfc3339_utc()
        try:
            with _portable_write_lock(base):
                if not target.is_file():
                    raise HTTPException(404, 'Decision not found')
                raw_existing_text = target.read_text(encoding='utf-8')
                existing = parse_decision_markdown(raw_existing_text, path=rel_path)
                if existing is None:
                    raise HTTPException(409, 'Decision document is malformed')

                if body.action == 'keep_original':
                    fp = (body.alert_fingerprint or '').strip()
                    if not fp:
                        return {
                            'resolved': True,
                            'action': 'keep_original',
                            'decision': existing.model_dump(mode='json'),
                            'git_commit': None,
                        }
                    dismissed = list(dict.fromkeys([*existing.dismissed_drift_fingerprints, fp]))[:200]
                    updated = existing.model_copy(
                        update={
                            'dismissed_drift_fingerprints': dismissed,
                            'generated': build_generated(human_actor(subject), at=now_iso),
                            'verified': append_verification(existing.verified, actor=human_actor(subject), at=now_iso),
                        }
                    )
                    note = body.note or f'Giữ nguyên quyết định gốc và ẩn cảnh báo vênh ({fp}).'
                    combined_notes = _append_update_note(raw_existing_text, note, now_iso)
                    content = render_decision_markdown(updated, extra_notes=combined_notes)
                    _atomic_write(target, content)
                    commit_sha = _ensure_git_commit(
                        base,
                        rel_path,
                        f'decision({existing.platform}#{existing.meeting_id}): keep_original dismiss {fp}',
                    )
                    return {
                        'resolved': True,
                        'action': 'keep_original',
                        'decision': updated.model_dump(mode='json'),
                        'git_commit': commit_sha,
                        'history': git_decision_history(base, rel_path, limit=5),
                    }

                evidence = list(existing.evidence)
                normalized_current_evidence: DecisionEvidenceRef | None = None
                if body.current_evidence is not None:
                    raw_ev = body.current_evidence
                    clean_seg = (raw_ev.segment_id or '').strip() or None
                    normalized_current_evidence = raw_ev.model_copy(
                        update={
                            'segment_id': clean_seg,
                            'fingerprint': evidence_fingerprint(raw_ev.meeting_id, clean_seg, raw_ev.quote),
                            'audio_url': audio_clip_url(raw_ev.meeting_id, clean_seg),
                        }
                    )
                    if not any(ev.fingerprint == normalized_current_evidence.fingerprint for ev in evidence):
                        evidence.insert(0, normalized_current_evidence)
                    evidence = evidence[:8]
                updated_title = _clean_updated_title(existing.title, body.new_title)
                updated_value = (
                    body.new_value.strip()
                    if body.action == 'update_decision' and body.new_value and body.new_value.strip()
                    else existing.value
                )
                updated = existing.model_copy(
                    update={
                        'title': updated_title,
                        'value': updated_value,
                        'status': 'contested' if body.action == 'mark_contested' else 'decided',
                        'platform': normalized_current_evidence.platform if normalized_current_evidence else existing.platform,
                        'meeting_id': normalized_current_evidence.meeting_id if normalized_current_evidence else existing.meeting_id,
                        'meeting_title': normalized_current_evidence.meeting_title if normalized_current_evidence else existing.meeting_title,
                        'decided_at': now_iso,
                        'supersedes': f'{existing.platform}#{existing.meeting_id}@{existing.decided_at}',
                        'evidence': evidence,
                        'generated': build_generated(human_actor(subject), at=now_iso),
                        'verified': append_verification(existing.verified, actor=human_actor(subject), at=now_iso),
                    }
                )
                note = body.note or (
                    f'Cập nhật từ {updated.platform}#{updated.meeting_id}, thay thế bản trước ở {existing.platform}#{existing.meeting_id}.'
                    if body.action == 'update_decision'
                    else f'Đánh dấu tranh chấp (contested) giữa {existing.platform}#{existing.meeting_id} và {updated.platform}#{updated.meeting_id}.'
                )
                combined_notes = _append_update_note(raw_existing_text, note, now_iso)
                content = render_decision_markdown(updated, extra_notes=combined_notes)
                _atomic_write(target, content)
                commit_sha = _ensure_git_commit(
                    base,
                    rel_path,
                    f'decision({updated.platform}#{updated.meeting_id}): {body.action} {updated.title[:60]}',
                )
        except WorkspaceBusyError:
            raise HTTPException(409, 'Workspace busy; retry shortly') from None
        return {
            'resolved': True,
            'action': body.action,
            'decision': updated.model_dump(mode='json'),
            'git_commit': commit_sha,
            'history': git_decision_history(base, rel_path, limit=5),
        }
