"""Git-backed Cross-Platform Decision Registry & Drift API (Pillar 2B).

Persists canonical decisions as Markdown entities under ``kg/entities/decision/<id>.md`` inside
the user's workspace Git repository, records real Git commits on creation/resolution so
``git log -p`` preserves an auditable cross-platform decision trail across Google Meet,
Microsoft Teams, and Discord, and exposes drift detection against meeting transcripts.
"""
from __future__ import annotations

import contextlib
from datetime import datetime, timedelta, timezone
import errno
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import threading
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, model_validator

from shared.adapters import WorkspaceBusyError, workspace_write_lock
from shared.decision_drift import (
    RESERVED_DECISION_IDS,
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
from shared.okf import (
    append_okf_log_entry,
    append_verification,
    build_generated,
    format_rfc3339_utc,
    human_actor,
    is_reserved_okf_path,
    parse_rfc3339,
)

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


def _is_reserved_decision_id(decision_id: str) -> bool:
    return decision_id.lower() in RESERVED_DECISION_IDS or is_reserved_okf_path(f'{decision_id}.md')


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

    @model_validator(mode='after')
    def _reject_reserved_id(self) -> 'CreateDecisionRequest':
        if self.id and _is_reserved_decision_id(self.id):
            raise ValueError('Decision ID cannot be a reserved OKF filename (index, log)')
        return self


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


def _ensure_git_commit(
    base: Path,
    rel_paths: str | list[str],
    message: str,
    *,
    optional_paths: list[str] | None = None,
) -> str | None:
    """Commit one or more updated workspace files when the workspace is a Git repository.

    Optional paths (such as ``kg/log.md``) that match ``.gitignore`` are omitted before staging so
    an ignored audit log never aborts committing canonical decision files or leaves a dirty index.
    """
    if not (base / '.git').exists():
        return None
    required = [rel_paths] if isinstance(rel_paths, str) else [p for p in rel_paths if p]
    if not required:
        return None
    included_optional: list[str] = []
    for opt in (optional_paths or []):
        if not opt or opt in required or opt in included_optional:
            continue
        ignored = _git_run(base, 'check-ignore', '-q', '--', opt)
        if ignored.returncode == 1:
            included_optional.append(opt)
    paths = [*required, *included_optional]
    add = _git_run(base, 'add', '--', *paths)
    if add.returncode != 0 and included_optional:
        paths = list(required)
        add = _git_run(base, 'add', '--', *paths)
    if add.returncode != 0:
        return None
    diff_cached = _git_run(base, 'diff', '--cached', '--quiet', '--', *paths)
    if diff_cached.returncode == 0:
        head = _git_run(base, 'rev-parse', '--short', 'HEAD')
        return head.stdout.strip() if head.returncode == 0 else None
    commit = _git_run(base, 'commit', '--only', '-m', message, '--', *paths)
    if commit.returncode != 0:
        return None
    head = _git_run(base, 'rev-parse', '--short', 'HEAD')
    return head.stdout.strip() if head.returncode == 0 else None


def _record_decision_okf_log(
    base: Path,
    *,
    action: str,
    target_path: str,
    actor: str,
    detail: str | None = None,
) -> bool:
    """Append an OKF v0.3 §8.2 audit entry to ``kg/log.md`` safely (symlink/FIFO-guarded, atomic)."""
    try:
        resolved_base = base.resolve()
        kg_dir = resolved_base / 'kg'
        if kg_dir.is_symlink():
            return False
        log_path = kg_dir / 'log.md'
        if log_path.is_symlink():
            return False
        existing_text: str | None = None
        if log_path.exists():
            fd = os.open(log_path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
            try:
                import stat as _stat
                if not _stat.S_ISREG(os.fstat(fd).st_mode):
                    os.close(fd)
                    return False
            except OSError:
                os.close(fd)
                return False
            with os.fdopen(fd, 'rb') as stream:
                raw = stream.read(500_001)
            if len(raw) > 500_000:
                return False
            existing_text = raw.decode('utf-8')
        updated_log = append_okf_log_entry(
            existing_text,
            action=action,
            target_path=target_path,
            actor=actor,
            detail=detail,
        )
        if len(updated_log.encode('utf-8')) > 500_000:
            return False
        _atomic_write(log_path, updated_log)
        return True
    except (OSError, UnicodeDecodeError, ValueError):
        return False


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
    if _is_reserved_decision_id(decision_id):
        raise HTTPException(422, 'Reserved OKF filename cannot be used as decision ID')
    directory = _safe_decisions_dir(base)
    rel_path = f'{DECISIONS_REL_DIR}/{decision_id}.md'
    target = directory / f'{decision_id}.md'
    if target.is_symlink():
        raise HTTPException(409, 'Invalid decision storage path')
    return rel_path, target


def _read_decision_nofollow(target: Path, *, max_bytes: int = 500_000) -> str:
    """Read a regular UTF-8 decision Markdown file without following symlinks or blocking on FIFOs."""
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    try:
        fd = os.open(target, flags)
    except FileNotFoundError:
        raise HTTPException(404, 'Decision not found') from None
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise HTTPException(409, 'Invalid decision storage path') from None
        raise HTTPException(503, 'Decision document could not be read') from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            os.close(fd)
            raise HTTPException(409, 'Invalid decision storage path')
    except HTTPException:
        raise
    except OSError:
        os.close(fd)
        raise HTTPException(503, 'Decision document could not be read') from None
    try:
        with os.fdopen(fd, 'rb') as stream:
            raw = stream.read(max_bytes + 1)
    except OSError:
        raise HTTPException(503, 'Decision document could not be read') from None
    if len(raw) > max_bytes:
        raise HTTPException(413, 'Decision document exceeds size limit')
    try:
        return raw.decode('utf-8')
    except UnicodeDecodeError:
        raise HTTPException(415, 'Decision document is not valid UTF-8 text') from None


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
    tmp: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, mode='w', encoding='utf-8', delete=False) as out:
            tmp = Path(out.name)
            out.write(text)
        os.replace(tmp, path)
        tmp = None
    finally:
        if tmp is not None:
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
        if path.is_symlink() or not path.is_file() or is_reserved_okf_path(path.name):
            continue
        try:
            text = _read_decision_nofollow(path)
        except HTTPException:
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
        if not _ID_RE.fullmatch(decision_id) or _is_reserved_decision_id(decision_id):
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
                try:
                    _atomic_write(target, content)
                except OSError:
                    raise HTTPException(503, 'Could not persist decision') from None
                log_updated = _record_decision_okf_log(
                    base,
                    action='Created',
                    target_path=rel_path,
                    actor=human_actor(subject),
                    detail=f'{body.platform}#{body.meeting_id}: {decision.title[:100]}',
                )
                commit_sha = _ensure_git_commit(
                    base,
                    [rel_path],
                    f'decision({body.platform}#{body.meeting_id}): {decision.title[:72]}',
                    optional_paths=['kg/log.md'] if log_updated else None,
                )
        except WorkspaceBusyError:
            raise HTTPException(409, 'Workspace busy; retry shortly') from None
        return {'decision': decision.model_dump(mode='json'), 'log_updated': log_updated, 'git_commit': commit_sha}

    @app.get('/api/workspace/decisions/{decision_id}/history')
    def get_decision_history(request: Request, decision_id: str, slug: str | None = None):
        if not _ID_RE.fullmatch(decision_id) or _is_reserved_decision_id(decision_id):
            raise HTTPException(422, 'Invalid decision ID')
        base = read_target(request, slug)
        rel_path, target = _safe_decision_file(base, decision_id)
        raw_text = _read_decision_nofollow(target)
        decision = parse_decision_markdown(raw_text, path=rel_path)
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
            'checked_decisions': len([
                d for d in decisions
                if d.status == 'decided' and not d.superseded_by and d.meeting_id != meeting_id
            ]),
            'alerts': [a.model_dump(mode='json') for a in alerts],
        }

    @app.post('/api/workspace/decisions/{decision_id}/resolve-drift')
    def resolve_decision_drift(
        request: Request,
        decision_id: str,
        body: DriftResolutionRequest,
        slug: str | None = None,
    ):
        if not _ID_RE.fullmatch(decision_id) or _is_reserved_decision_id(decision_id):
            raise HTTPException(422, 'Invalid decision ID')
        subject = str(subject_of(request))
        base = effective_write_target(request, slug)
        if body.current_evidence is not None:
            _assert_accessible_meeting(subject, body.current_evidence.meeting_id, slug=slug)

        now_dt = datetime.now(timezone.utc)
        now_iso = format_rfc3339_utc(now_dt)
        try:
            with _portable_write_lock(base):
                rel_path, target = _safe_decision_file(base, decision_id)
                raw_existing_text = _read_decision_nofollow(target)
                existing = parse_decision_markdown(raw_existing_text, path=rel_path)
                if existing is None:
                    raise HTTPException(409, 'Decision document is malformed')
                if existing.status == 'superseded' or existing.superseded_by:
                    raise HTTPException(409, 'Decision is already superseded')

                if body.action == 'keep_original':
                    fp = (body.alert_fingerprint or '').strip()
                    if not fp:
                        return {
                            'resolved': True,
                            'action': 'keep_original',
                            'decision': existing.model_dump(mode='json'),
                            'log_updated': False,
                            'git_commit': None,
                        }
                    dismissed = list(dict.fromkeys([*existing.dismissed_drift_fingerprints, fp]))[:200]
                    updated = existing.model_copy(
                        update={
                            'dismissed_drift_fingerprints': dismissed,
                            'generated': build_generated(human_actor(subject), at=now_iso),
                            'generated_raw': None,
                            'verified': append_verification(existing.verified, actor=human_actor(subject), at=now_iso),
                        }
                    )
                    note = body.note or f'Giữ nguyên quyết định gốc và ẩn cảnh báo vênh ({fp}).'
                    combined_notes = _append_update_note(raw_existing_text, note, now_iso)
                    content = render_decision_markdown(updated, extra_notes=combined_notes)
                    try:
                        _atomic_write(target, content)
                    except OSError:
                        raise HTTPException(503, 'Could not persist decision') from None
                    log_updated = _record_decision_okf_log(
                        base,
                        action='Verified',
                        target_path=rel_path,
                        actor=human_actor(subject),
                        detail=f'kept original decision, dismissed drift ({fp})',
                    )
                    commit_sha = _ensure_git_commit(
                        base,
                        [rel_path],
                        f'decision({existing.platform}#{existing.meeting_id}): keep_original dismiss {fp}',
                        optional_paths=['kg/log.md'] if log_updated else None,
                    )
                    return {
                        'resolved': True,
                        'action': 'keep_original',
                        'decision': updated.model_dump(mode='json'),
                        'log_updated': log_updated,
                        'git_commit': commit_sha,
                        'history': git_decision_history(base, rel_path, limit=5),
                    }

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
                updated_title = _clean_updated_title(existing.title, body.new_title)
                updated_value = (
                    body.new_value.strip()
                    if body.action in ('update_decision', 'supersede_decision') and body.new_value and body.new_value.strip()
                    else existing.value
                )

                if body.action == 'supersede_decision':
                    target_platform = normalized_current_evidence.platform if normalized_current_evidence else existing.platform
                    target_meeting_id = normalized_current_evidence.meeting_id if normalized_current_evidence else existing.meeting_id
                    target_meeting_title = (
                        normalized_current_evidence.meeting_title
                        if normalized_current_evidence and normalized_current_evidence.meeting_title
                        else existing.meeting_title
                    )
                    if body.new_decision_id:
                        new_id = body.new_decision_id
                        new_rel_path, new_target = _safe_decision_file(base, new_id)
                        if new_id == existing.id or new_target.exists():
                            raise HTTPException(409, 'Replacement decision ID already exists')
                    else:
                        base_slug = f'{slugify_decision_id(updated_title)[:80]}-m{target_meeting_id}'[:110].rstrip('-')
                        new_id = ''
                        new_rel_path = ''
                        new_target = target
                        for idx in range(1, 51):
                            cand = base_slug if idx == 1 else f'{base_slug}-{idx}'
                            cand_rel, cand_target = _safe_decision_file(base, cand)
                            if cand != existing.id and not cand_target.exists():
                                new_id, new_rel_path, new_target = cand, cand_rel, cand_target
                                break
                        if not new_id:
                            import hashlib as _hashlib
                            suffix = _hashlib.sha256(f'{existing.id}:{now_iso}'.encode('utf-8')).hexdigest()[:8]
                            new_id = f'{base_slug[:100]}-{suffix}'
                            new_rel_path, new_target = _safe_decision_file(base, new_id)
                            if new_id == existing.id or new_target.exists():
                                raise HTTPException(409, 'Could not allocate unique replacement decision ID')

                    new_evidence: list[DecisionEvidenceRef] = []
                    if normalized_current_evidence is not None:
                        new_evidence.append(normalized_current_evidence)
                    for prior_ev in existing.evidence[:3]:
                        if not any(ev.fingerprint == prior_ev.fingerprint for ev in new_evidence):
                            new_evidence.append(prior_ev)

                    new_dec = CanonicalDecision(
                        id=new_id,
                        title=updated_title,
                        topic_key=existing.topic_key,
                        value=updated_value,
                        status='decided',
                        platform=target_platform,
                        meeting_id=target_meeting_id,
                        meeting_title=target_meeting_title,
                        decided_at=now_iso,
                        owner=subject,
                        evidence=new_evidence[:8],
                        supersedes=f'{existing.id}.md',
                        generated=build_generated(human_actor(subject), at=now_iso),
                        verified=[{'by': human_actor(subject), 'at': now_iso}],
                        path=new_rel_path,
                    )
                    fp = (body.alert_fingerprint or '').strip()
                    dismissed = (
                        list(dict.fromkeys([*existing.dismissed_drift_fingerprints, fp]))[:200]
                        if fp
                        else list(existing.dismissed_drift_fingerprints)
                    )
                    # Preserve original provenance on the deprecated record (do not promote unverified docs).
                    old_updated = existing.model_copy(
                        update={
                            'status': 'superseded',
                            'superseded_by': f'{new_id}.md',
                            'dismissed_drift_fingerprints': dismissed,
                        }
                    )
                    old_note = body.note or (
                        f'Đã thay thế theo chuẩn OKF v0.3 bởi `{new_rel_path}` '
                        f'từ {target_platform}#{target_meeting_id}.'
                    )
                    new_note = f'Thay thế quyết định trước `{rel_path}` ({existing.platform}#{existing.meeting_id}).'
                    new_content = render_decision_markdown(new_dec, extra_notes=_append_update_note('', new_note, now_iso))
                    old_content = render_decision_markdown(
                        old_updated,
                        extra_notes=_append_update_note(raw_existing_text, old_note, now_iso),
                    )
                    # Write replacement first so superseded_by never points to a missing file on crash;
                    # roll back replacement if updating the original file fails.
                    try:
                        _atomic_write(new_target, new_content)
                    except OSError:
                        raise HTTPException(503, 'Could not persist replacement decision') from None
                    try:
                        _atomic_write(target, old_content)
                    except OSError:
                        new_target.unlink(missing_ok=True)
                        raise HTTPException(503, 'Could not update superseded decision') from None
                    log_updated = _record_decision_okf_log(
                        base,
                        action='Superseded',
                        target_path=rel_path,
                        actor=human_actor(subject),
                        detail=f'superseded by {new_rel_path} ({target_platform}#{target_meeting_id})',
                    )
                    commit_sha = _ensure_git_commit(
                        base,
                        [rel_path, new_rel_path],
                        f'decision({target_platform}#{target_meeting_id}): supersede {existing.id} -> {new_id}',
                        optional_paths=['kg/log.md'] if log_updated else None,
                    )
                    return {
                        'resolved': True,
                        'action': 'supersede_decision',
                        'decision': old_updated.model_dump(mode='json'),
                        'replacement_decision': new_dec.model_dump(mode='json'),
                        'replacement_path': new_rel_path,
                        'log_updated': log_updated,
                        'git_commit': commit_sha,
                        'history': git_decision_history(base, rel_path, limit=5),
                    }

                if body.action == 'mark_contested':
                    # Preserve original decision provenance & primary evidence; append conflicting quote.
                    evidence = list(existing.evidence)
                    if normalized_current_evidence is not None and not any(
                        ev.fingerprint == normalized_current_evidence.fingerprint for ev in evidence
                    ):
                        if len(evidence) >= 8:
                            evidence = [*evidence[:7], normalized_current_evidence]
                        else:
                            evidence.append(normalized_current_evidence)
                    latest_ver_dt: datetime | None = None
                    for ver_entry in existing.verified:
                        ver_dt = parse_rfc3339(ver_entry.get('at')) if isinstance(ver_entry, dict) else None
                        if ver_dt is not None and (latest_ver_dt is None or ver_dt > latest_ver_dt):
                            latest_ver_dt = ver_dt
                    contested_gen_dt = (
                        max(now_dt, latest_ver_dt + timedelta(seconds=1))
                        if latest_ver_dt is not None
                        else now_dt
                    )
                    contested_gen_iso = format_rfc3339_utc(
                        contested_gen_dt,
                        keep_microseconds=bool(contested_gen_dt.microsecond),
                    )
                    conflict_platform = (
                        normalized_current_evidence.platform if normalized_current_evidence else existing.platform
                    )
                    conflict_meeting_id = (
                        normalized_current_evidence.meeting_id if normalized_current_evidence else existing.meeting_id
                    )
                    updated = existing.model_copy(
                        update={
                            'status': 'contested',
                            'evidence': evidence,
                            'generated': build_generated(human_actor(subject), at=contested_gen_iso),
                            'generated_raw': None,
                            'verified': list(existing.verified),
                        }
                    )
                    note = body.note or (
                        f'Đánh dấu tranh chấp (contested) giữa {existing.platform}#{existing.meeting_id} '
                        f'và {conflict_platform}#{conflict_meeting_id}.'
                    )
                    combined_notes = _append_update_note(raw_existing_text, note, now_iso)
                    content = render_decision_markdown(updated, extra_notes=combined_notes)
                    try:
                        _atomic_write(target, content)
                    except OSError:
                        raise HTTPException(503, 'Could not persist decision') from None
                    log_updated = _record_decision_okf_log(
                        base,
                        action='Contested',
                        target_path=rel_path,
                        actor=human_actor(subject),
                        detail=f'flagged drift conflict with {conflict_platform}#{conflict_meeting_id}',
                    )
                    commit_sha = _ensure_git_commit(
                        base,
                        [rel_path],
                        f'decision({conflict_platform}#{conflict_meeting_id}): mark_contested {updated.title[:60]}',
                        optional_paths=['kg/log.md'] if log_updated else None,
                    )
                    return {
                        'resolved': True,
                        'action': 'mark_contested',
                        'decision': updated.model_dump(mode='json'),
                        'log_updated': log_updated,
                        'git_commit': commit_sha,
                        'history': git_decision_history(base, rel_path, limit=5),
                    }

                evidence = list(existing.evidence)
                if normalized_current_evidence is not None:
                    if not any(ev.fingerprint == normalized_current_evidence.fingerprint for ev in evidence):
                        evidence.insert(0, normalized_current_evidence)
                    evidence = evidence[:8]
                next_meeting_title = (
                    normalized_current_evidence.meeting_title
                    if normalized_current_evidence and normalized_current_evidence.meeting_title
                    else existing.meeting_title
                )
                updated = existing.model_copy(
                    update={
                        'title': updated_title,
                        'value': updated_value,
                        'status': 'decided',
                        'platform': normalized_current_evidence.platform if normalized_current_evidence else existing.platform,
                        'meeting_id': normalized_current_evidence.meeting_id if normalized_current_evidence else existing.meeting_id,
                        'meeting_title': next_meeting_title,
                        'decided_at': now_iso,
                        'supersedes': f'{existing.platform}#{existing.meeting_id}@{existing.decided_at}',
                        'evidence': evidence,
                        'generated': build_generated(human_actor(subject), at=now_iso),
                        'generated_raw': None,
                        'verified': append_verification(existing.verified, actor=human_actor(subject), at=now_iso),
                    }
                )
                note = body.note or (
                    f'Cập nhật từ {updated.platform}#{updated.meeting_id}, thay thế bản trước ở {existing.platform}#{existing.meeting_id}.'
                )
                combined_notes = _append_update_note(raw_existing_text, note, now_iso)
                content = render_decision_markdown(updated, extra_notes=combined_notes)
                try:
                    _atomic_write(target, content)
                except OSError:
                    raise HTTPException(503, 'Could not persist decision') from None
                log_updated = _record_decision_okf_log(
                    base,
                    action='Updated',
                    target_path=rel_path,
                    actor=human_actor(subject),
                    detail=f'resolved drift from {updated.platform}#{updated.meeting_id}',
                )
                commit_sha = _ensure_git_commit(
                    base,
                    [rel_path],
                    f'decision({updated.platform}#{updated.meeting_id}): update_decision {updated.title[:60]}',
                    optional_paths=['kg/log.md'] if log_updated else None,
                )
        except WorkspaceBusyError:
            raise HTTPException(409, 'Workspace busy; retry shortly') from None
        return {
            'resolved': True,
            'action': body.action,
            'decision': updated.model_dump(mode='json'),
            'log_updated': log_updated,
            'git_commit': commit_sha,
            'history': git_decision_history(base, rel_path, limit=5),
        }
