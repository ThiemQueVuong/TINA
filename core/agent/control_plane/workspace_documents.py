"""Explicit owner Markdown edits with content preconditions and path-only local commits."""
import errno
import hashlib
import io
import os
import re
import stat
import tempfile
import json
import difflib
import zipfile
import zlib
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Callable, Literal
from urllib.parse import urlsplit, urlunsplit

from fastapi import HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile as StarletteUploadFile

from shared.adapters import WorkspaceBusyError, parse_entity, workspace_write_lock
from shared.document_links import rewrite_links
from shared.okf import (
    OKF_VERSION,
    append_okf_log_entry,
    deprecate_document_content,
    extract_okf_metadata,
    human_actor,
    is_okf_version_at_least,
    is_reserved_okf_path,
    okf_rank_key,
    parse_frontmatter as okf_parse_frontmatter,
    plan_okf_import_mapping,
    project_okf_sources,
    read_bundle_okf_version,
    stamp_human_verification,
    upgrade_bundle_index_content,
    validate_okf_document,
)

_VERIFIABLE_ROOTS = frozenset({'kg', 'wiki', 'notes', 'sources', 'concepts', 'docs'})
_CLOSING_FM_BYTES_RE = re.compile(rb'\n---[ \t]*\n')
_ENTITY_SLUG_RE = re.compile(r'^[a-z][a-z0-9_-]{0,31}$')
_CTRL_WS_RE = re.compile(r'[\x00-\x1f\x7f]+')
_ISO_DATE_PREFIX_RE = re.compile(r'^\d{4}-\d{2}-\d{2}(?:$|[T\s])')
_CREDENTIAL_TOKEN_RE = re.compile(
    r'(?:\b(?:sk-(?:proj-|ant-|live-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|'
    r'AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{12,}|'
    r'AIza[0-9A-Za-z_-]{35,}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,})\b|'
    r'\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*)',
)
_OBJECT_PROPERTY_KEYS = (
    'domain',
    'website',
    'logo',
    'industry',
    'company',
    'organization',
    'role',
    'email',
    'owner',
    'assignee',
    'priority',
    'due',
    'due_date',
    'date',
    'phase',
    'stage',
    'platform',
    'meeting_url',
    'meeting_id',
    'x-tina-decision-status',
    'task_status',
    'status',
    'participants',
    'summary',
)


def _sanitize_source_resource_preview(raw_resource: str) -> str | None:
    """Project one OKF source resource into a compact, secret-free preview URI for table brand marks."""
    val = _clean_ui_scalar(raw_resource, max_len=300)
    if not val:
        return None
    lower = val.lower()
    if lower.startswith(('http://', 'https://')):
        try:
            parts = urlsplit(val)
            port = parts.port
        except ValueError:
            return None
        host = parts.hostname or ''
        if not host:
            return None
        host_fmt = f'[{host}]' if ':' in host else host
        netloc = f'{host_fmt}:{port}' if port else host_fmt
        rebuilt = urlunsplit((parts.scheme.lower(), netloc, parts.path, '', ''))
        return rebuilt[:200]
    if '://' in val:
        try:
            parts = urlsplit(val)
            port = parts.port
        except ValueError:
            return None
        host = parts.hostname or ''
        if host:
            host_fmt = f'[{host}]' if ':' in host else host
            netloc = f'{host_fmt}:{port}' if port else host_fmt
            rebuilt = urlunsplit((parts.scheme.lower(), netloc, parts.path, '', ''))
            return rebuilt[:200] if rebuilt else None
    # Strip query/fragment on non-authority schemes too (e.g. mailto:a@b?subject=x -> mailto:a@b)
    base = val.split('#', 1)[0].split('?', 1)[0].strip()
    return base[:200] if base else None


def _clean_ui_scalar(raw: Any, *, max_len: int = 120) -> str | None:
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, datetime):
        return raw.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ') if raw.tzinfo else raw.strftime('%Y-%m-%dT%H:%M:%SZ')
    if isinstance(raw, date):
        return raw.isoformat()
    if isinstance(raw, (int, float)):
        return str(raw)
    if isinstance(raw, str):
        cleaned = _CTRL_WS_RE.sub(' ', raw).strip()
        cleaned = re.sub(r'\s+', ' ', cleaned)
        return cleaned[:max_len] if cleaned else None
    return None


def _clean_iso_timestamp(raw: Any) -> str | None:
    val = _clean_ui_scalar(raw, max_len=40)
    if not val or not _ISO_DATE_PREFIX_RE.match(val):
        return None
    return val


def _scrub_memory_secrets(text: str) -> str:
    """Scrub active runtime env secrets AND common credential token patterns from memory text."""
    from llm.http_client import redact_secrets, runtime_env_secrets

    if not text:
        return ''
    cleaned = redact_secrets(text, runtime_env_secrets())
    return _CREDENTIAL_TOKEN_RE.sub('[redacted]', cleaned)


def _unlink_regular_nofollow(store_dir: Path, fname: str) -> None:
    """Unlink a regular non-symlink file inside ``store_dir`` via ``dir_fd`` with ``O_NOFOLLOW``."""
    dir_fd = os.open(store_dir, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0))
    try:
        try:
            st = os.lstat(fname, dir_fd=dir_fd)
        except FileNotFoundError:
            return
        if not stat.S_ISREG(st.st_mode):
            raise HTTPException(400, 'Invalid memory topic file.')
        os.unlink(fname, dir_fd=dir_fd)
    finally:
        os.close(dir_fd)


def _extract_object_item_fields(
    fm: dict[str, Any],
    *,
    rel_posix: str,
    meta: Any,
    mtime_iso: str,
) -> dict[str, Any]:
    """Extract compact, bounded Twenty-style Object table fields from already-parsed OKF frontmatter."""
    parts = Path(rel_posix).parts
    entity_type = 'note'
    if rel_posix.startswith('kg/entities/') and len(parts) >= 4:
        cand = parts[2].strip().lower()
        entity_type = cand if _ENTITY_SLUG_RE.fullmatch(cand) else 'entity'
    elif isinstance(fm.get('type'), str) and _ENTITY_SLUG_RE.fullmatch(fm['type'].strip().lower()):
        entity_type = fm['type'].strip().lower()
    elif rel_posix.startswith('kg/concepts/'):
        entity_type = 'concept'

    title = _clean_ui_scalar(fm.get('title'), max_len=160) or _clean_ui_scalar(fm.get('name'), max_len=160)

    updated_at = (
        _clean_iso_timestamp(fm.get('updated'))
        or _clean_iso_timestamp(fm.get('updated_at'))
        or _clean_iso_timestamp(meta.generated_at)
        or mtime_iso
    )

    verified_by: str | None = None
    if getattr(meta, 'current_verifications', None):
        last_v = meta.current_verifications[-1]
        if isinstance(last_v, dict):
            verified_by = _clean_ui_scalar(last_v.get('by'), max_len=80)

    raw_tags = fm.get('tags')
    tags: list[str] = []
    if isinstance(raw_tags, list):
        for t in raw_tags:
            val = _clean_ui_scalar(t, max_len=40)
            if val and val not in tags:
                tags.append(val)
            if len(tags) >= 5:
                break
    elif isinstance(raw_tags, str) and raw_tags.strip():
        for chunk in raw_tags.split(','):
            val = _clean_ui_scalar(chunk, max_len=40)
            if val and val not in tags:
                tags.append(val)
            if len(tags) >= 5:
                break

    props: dict[str, str] = {}
    for key in _OBJECT_PROPERTY_KEYS:
        if key not in fm:
            continue
        raw_val = fm.get(key)
        if key == 'participants' and isinstance(raw_val, list):
            names = [v for v in (_clean_ui_scalar(x, max_len=40) for x in raw_val) if v]
            if names:
                preview = ', '.join(names[:3])
                if len(names) > 3:
                    preview = f'{preview} +{len(names) - 3}'
                props[key] = preview[:120]
            continue
        val = _clean_ui_scalar(raw_val, max_len=240 if key in ('summary', 'meeting_url') else 120)
        if val is not None:
            if key == 'meeting_url':
                if val.lower().startswith(('http://', 'https://')):
                    safe_url = _sanitize_source_resource_preview(val)
                    if safe_url:
                        props[key] = safe_url
            else:
                props[key] = val

    source_resources: list[str] = []
    for src_entry in project_okf_sources(meta.sources, max_items=4):
        preview = _sanitize_source_resource_preview(src_entry.get('resource', ''))
        if preview and preview not in source_resources:
            source_resources.append(preview)

    return {
        'title': title,
        'entity_type': entity_type,
        'stale_after': meta.stale_after,
        'updated_at': updated_at,
        'sources_count': len(meta.sources),
        'source_resources': source_resources,
        'verified_by': verified_by,
        'generated_by': _clean_ui_scalar(meta.generated_by, max_len=80),
        'tags': tags,
        'properties': props,
    }


def _read_regular_nofollow(base: Path, rel_path: str, *, max_bytes: int) -> tuple[str, bytes | None]:
    """Read a regular file under ``base`` segment-by-segment with ``O_NOFOLLOW`` and ``O_NONBLOCK``.

    Never resolves symlinks before opening, closing intra-workspace symlink bypasses (`README.md -> .git/config`)
    and FIFO blocking hangs while capping bytes read in memory to ``max_bytes + 1``.
    Returns ``(status, data)`` where status is ``'ok' | 'invalid' | 'symlink' | 'not_found' | 'not_regular' | 'too_large'``.
    """
    if not isinstance(rel_path, str) or not rel_path or '\\' in rel_path or '\x00' in rel_path:
        return 'invalid', None
    raw_parts = rel_path.split('/')
    if any(p in ('', '.', '..') for p in raw_parts):
        return 'invalid', None
    try:
        root_fd = os.open(base, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
    except OSError:
        return 'not_found', None
    cur_fd = root_fd
    try:
        for seg in raw_parts[:-1]:
            try:
                next_fd = os.open(
                    seg,
                    os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0),
                    dir_fd=cur_fd,
                )
            except OSError as exc:
                if exc.errno == errno.ELOOP:
                    return 'symlink', None
                if exc.errno in (errno.ENOENT, errno.ENOTDIR):
                    return 'not_found', None
                return 'invalid', None
            os.close(cur_fd)
            cur_fd = next_fd
        try:
            leaf_fd = os.open(
                raw_parts[-1],
                os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0),
                dir_fd=cur_fd,
            )
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                return 'symlink', None
            if exc.errno in (errno.ENOENT, errno.ENOTDIR):
                return 'not_found', None
            return 'invalid', None
        try:
            st = os.fstat(leaf_fd)
            if not stat.S_ISREG(st.st_mode):
                os.close(leaf_fd)
                return 'not_regular', None
        except OSError:
            os.close(leaf_fd)
            return 'invalid', None
        try:
            with os.fdopen(leaf_fd, 'rb') as stream:
                data = stream.read(max_bytes + 1)
        except OSError:
            return 'invalid', None
        if len(data) > max_bytes:
            return 'too_large', None
        return 'ok', data
    finally:
        os.close(cur_fd)


def sha(content):
    return hashlib.sha256(content).hexdigest() if content is not None else None


class DocumentWrite(BaseModel):
    model_config = {'extra': 'forbid'}
    path: str = Field(min_length=1, max_length=500)
    content: str = Field(max_length=500000)
    expected_sha256: str | None = Field(pattern=r'^[0-9a-f]{64}$', default=None)
    slug: str | None = None
    commit: bool = False
    commit_message: str = Field(default='Review Markdown document', min_length=1, max_length=200)


class DocumentChange(BaseModel):
    model_config = {'extra': 'forbid'}
    path: str = Field(min_length=1, max_length=500)
    expected_sha256: str = Field(pattern=r'^[0-9a-f]{64}$')
    slug: str | None = None


class DocumentVerify(DocumentChange):
    commit: bool = True
    commit_message: str | None = Field(default=None, min_length=1, max_length=200, pattern=r'^[^\x00-\x1f\x7f]+$')
    clear_stale_after: bool = False


class DocumentSupersede(DocumentChange):
    superseded_by: str | None = Field(default=None, min_length=1, max_length=500, pattern=r'^[^\x00-\x1f\x7f]+$')
    commit: bool = True
    commit_message: str | None = Field(default=None, min_length=1, max_length=200, pattern=r'^[^\x00-\x1f\x7f]+$')


class OkfBundleUpgrade(BaseModel):
    model_config = {'extra': 'forbid'}
    slug: str | None = None
    commit: bool = True


class OkfMemoryPromote(BaseModel):
    model_config = {'extra': 'forbid'}
    topic: str = Field(min_length=1, max_length=80, pattern=r'^[^\x00-\x1f\x7f/\\]+$')
    slug: str | None = Field(default=None, max_length=80)
    path: str | None = Field(default=None, max_length=500, pattern=r'^[^\x00-\x1f\x7f]+$')
    title: str | None = Field(default=None, max_length=160)
    concept_type: str = Field(default='concept', pattern=r'^[a-z][a-z0-9_-]{0,31}$')
    fact_filter: str | None = Field(default=None, max_length=200)
    bullets: list[str] | None = Field(default=None, max_length=100)
    stale_after_days: int = Field(default=90, ge=1, le=365)
    archive_from_memory: bool = False
    commit: bool = True


class OkfMemoryDelete(BaseModel):
    model_config = {'extra': 'forbid'}
    topic: str = Field(min_length=1, max_length=80, pattern=r'^[^\x00-\x1f\x7f/\\]+$')
    bullets: list[str] | None = Field(default=None, max_length=100)


class DocumentMove(DocumentChange):
    destination: str = Field(min_length=1, max_length=500, pattern=r'^[^\x00-\x1f\x7f]+$')
    update_links: bool = False
    expected_plan: str | None = Field(default=None, pattern=r'^[0-9a-f]{64}$')


def editable(path):
    p = Path(path)
    return (not p.is_absolute() and p.suffix == '.md' and all(not part.startswith('.') for part in p.parts)
            and (path == 'README.md' or p.parts[0] in {'wiki', 'kg', 'notes', 'sources', 'concepts', 'docs'}))


def atomic_write(path, content, *, create=False):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        temporary = Path(out.name)
        out.write(content)
    try:
        if create:
            os.link(temporary, path)
        else:
            os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def validate_content(path, content):
    norm = Path(path).as_posix().lstrip('/')
    if norm.startswith('kg/entities/') and Path(norm).name.lower() not in ('index.md', 'log.md'):
        import contracts
        try:
            frontmatter, _ = parse_entity(content.decode('utf-8'))
            contracts.validate_entity_frontmatter(frontmatter)
        except Exception as exc:
            raise HTTPException(422, 'Invalid Wiki entity frontmatter; existing files were kept') from exc


def register(
    app,
    subject_of,
    read_target,
    private_write_target,
    reader,
    *,
    is_shared_target: Callable[[Request, str | None], bool] | None = None,
):
    def target_for(base, path):
        raw = base / path
        target = reader._workspace_child(base, path)
        if not editable(path):
            raise HTTPException(403, 'Only content Markdown documents can be changed here')
        if target is None or any(p.is_symlink() for p in [raw, *raw.parents] if base in p.parents):
            raise HTTPException(400, 'Invalid document path')
        return target

    def record_okf_log(
        resolved_base: Path,
        *,
        action: str,
        target_path: str,
        actor: str,
        detail: str | None = None,
    ) -> bool:
        """Best-effort OKF v0.3 §8.2 append to `kg/log.md` when `kg/` is a real bundle directory."""
        kg_dir = resolved_base / 'kg'
        if kg_dir.is_symlink() or not kg_dir.is_dir():
            return False
        log_target = reader._workspace_child(resolved_base, 'kg/log.md')
        if log_target is None or log_target.is_symlink():
            return False
        existing_text: str | None = None
        try:
            try:
                fd = os.open(log_target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            except FileNotFoundError:
                fd = None
            if fd is not None:
                with os.fdopen(fd, 'rb') as stream:
                    if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                        return False
                    raw = stream.read(500001)
                if len(raw) > 500000:
                    return False
                existing_text = raw.decode('utf-8')
            updated_log = append_okf_log_entry(
                existing_text,
                action=action,
                target_path=target_path,
                actor=actor,
                detail=detail,
            )
            log_bytes = updated_log.encode('utf-8')
            if len(log_bytes) > 500000:
                return False
            atomic_write(log_target, log_bytes)
            return True
        except (OSError, UnicodeDecodeError, ValueError):
            return False

    def move_plan(base, body):
        source, destination = target_for(base, body.path), target_for(base, body.destination)
        if not source.is_file() or sha(source.read_bytes()) != body.expected_sha256:
            raise HTTPException(409, 'Document changed. Reload before moving.')
        if destination.exists() or destination.is_symlink():
            raise HTTPException(409, 'Destination already exists; existing files were kept')
        source_path, destination_path = (path.relative_to(base).as_posix() for path in (source, destination))
        documents, size = {}, 0
        def unreadable(error):
            raise error
        for directory, folders, files in os.walk(base, onerror=unreadable):
            folders[:] = sorted(name for name in folders if not name.startswith('.') and not (Path(directory) / name).is_symlink())
            for name in sorted(files):
                path = Path(directory) / name
                if path.suffix != '.md' or name.startswith('.') or path.is_symlink():
                    continue
                if len(documents) >= 1000 or size >= 10_000_000:
                    raise HTTPException(413, 'Workspace is too large for a complete link preview. No files were changed.')
                safe = reader._workspace_child(base, path.relative_to(base))
                if safe is None:
                    continue
                with safe.open('rb') as stream:
                    raw = stream.read(500001)
                if len(raw) > 500000:
                    raise HTTPException(413, 'A Markdown document exceeds the link-preview size limit. No files were changed.')
                try:
                    raw.decode('utf-8')
                except UnicodeDecodeError as exc:
                    raise HTTPException(415, 'Link preview requires UTF-8 Markdown documents. No files were changed.') from exc
                documents[path.relative_to(base).as_posix()] = raw
                size += len(raw)
        original = documents.get(source_path)
        if original is None or sha(original) != body.expected_sha256:
            raise HTTPException(409, 'Document changed. Reload before moving.')
        updates, changes, warnings = {}, [], []
        moved = original
        for path, raw in sorted(documents.items()):
            text = raw.decode('utf-8')
            updated, count, notices = rewrite_links(text, source_path, destination_path, path, documents, str(base))
            warnings.extend(notices)
            if updated == text:
                continue
            if not editable(path):
                warnings.append(f'{path}: read-only content; {count} link(s) require manual review')
                continue
            content = updated.encode('utf-8')
            validate_content(destination_path if path == source_path else path, content)
            if path == source_path:
                moved = content
            else:
                updates[path] = (raw, content)
            changes.append({'path': path, 'sha256': sha(raw), 'replacements': count,
                            'diff': ''.join(difflib.unified_diff(text.splitlines(keepends=True), updated.splitlines(keepends=True), fromfile=path, tofile=destination_path if path == source_path else path))})
        validate_content(destination_path, moved)
        fingerprint = sha(json.dumps([str(base), source_path, destination_path, sha(original), sha(moved),
                                     [(path, sha(old), sha(new)) for path, (old, new) in sorted(updates.items())], sorted(warnings)], ensure_ascii=False).encode())
        preview = {'path': source_path, 'destination': destination_path, 'fingerprint': fingerprint,
                   'changes': changes, 'warnings': sorted(set(warnings))}
        return source, destination, moved, updates, preview

    @app.post('/api/workspace/document/move/preview')
    def preview_move(request: Request, body: DocumentMove):
        base = private_write_target(request, body.slug)
        try:
            with workspace_write_lock(base):
                return move_plan(base, body)[-1]
        except WorkspaceBusyError as exc:
            raise HTTPException(409, 'Workspace is busy. Retry shortly.') from exc
        except OSError as exc:
            raise HTTPException(503, 'Could not read all linked documents. No files were changed.') from exc

    @app.get('/api/workspace/search')
    def search(request: Request, q: str = Query(min_length=1, max_length=200), slug: str | None = None):
        if not q.strip():
            raise HTTPException(422, 'Enter search text')
        try:
            return reader.search_at(read_target(request, slug), q.strip())
        except OSError as exc:
            raise HTTPException(503, 'Could not read workspace content; retry shortly') from exc

    @app.post('/api/workspace/document/move')
    def move(request: Request, body: DocumentMove):
        base = private_write_target(request, body.slug)
        try:
            with workspace_write_lock(base):
                if body.update_links:
                    if not body.expected_plan:
                        raise HTTPException(422, 'Preview the link changes before confirming this move')
                    source, destination, content, updates, preview = move_plan(base, body)
                    if body.expected_plan != preview['fingerprint']:
                        raise HTTPException(409, 'Linked documents changed. Preview the move again. No files were changed.')
                    # Publish the new target first and remove the old one last, so either path
                    # remains usable even if the process stops between individual atomic writes.
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    try:
                        atomic_write(destination, content, create=True)
                    except FileExistsError as exc:
                        raise HTTPException(409, 'Destination already exists; existing files were kept') from exc
                    touched = []
                    try:
                        for path, (old, new) in updates.items():
                            target = target_for(base, path)
                            if sha(target.read_bytes()) != sha(old):
                                raise HTTPException(409, 'A linked document changed. Preview the move again.')
                            touched.append((target, old, new))
                            atomic_write(target, new)
                        if sha(target_for(base, body.path).read_bytes()) != body.expected_sha256:
                            raise HTTPException(409, 'The source changed during the move. Existing content was kept.')
                        if target_for(base, body.destination).read_bytes() != content:
                            raise HTTPException(409, 'The destination changed during the move. Existing content was kept.')
                        source.unlink()
                    except Exception as exc:
                        restored = True
                        for target, old, new in reversed(touched):
                            try:
                                current = target.read_bytes()
                                if current == new:
                                    atomic_write(target, old)
                                elif current != old:
                                    restored = False
                            except OSError:
                                restored = False
                        try:
                            if restored and destination.read_bytes() == content:
                                destination.unlink()
                            else:
                                restored = False
                        except OSError:
                            restored = False
                        if not restored:
                            raise HTTPException(503, 'Move needs recovery. Both paths were kept; reload and review the linked documents.') from exc
                        raise
                    return {'path': preview['destination'], 'updated_links': sum(change['replacements'] for change in preview['changes']),
                            'updated_documents': len(preview['changes']), 'warnings': preview['warnings']}
                source, destination = target_for(base, body.path), target_for(base, body.destination)
                if not source.is_file() or sha(source.read_bytes()) != body.expected_sha256:
                    raise HTTPException(409, 'Document changed. Reload before moving.')
                validate_content(body.destination, source.read_bytes())
                destination.parent.mkdir(parents=True, exist_ok=True)
                try:
                    os.link(source, destination)
                except FileExistsError as exc:
                    raise HTTPException(409, 'Destination already exists; existing files were kept') from exc
                try:
                    source.unlink()
                except OSError:
                    destination.unlink()
                    raise
                return {'path': body.destination}
        except WorkspaceBusyError as exc:
            raise HTTPException(409, 'Workspace is busy. Retry shortly.') from exc
        except OSError as exc:
            raise HTTPException(503, 'Could not move document; reload before retrying') from exc

    @app.post('/api/workspace/document/delete')
    def delete(request: Request, body: DocumentChange):
        base = private_write_target(request, body.slug)
        try:
            with workspace_write_lock(base):
                target = target_for(base, body.path)
                if not target.is_file():
                    raise HTTPException(409, 'Document changed. Reload before deleting.')
                raw = target.read_bytes()
                if sha(raw) != body.expected_sha256:
                    raise HTTPException(409, 'Document changed. Reload before deleting.')
                if body.path.startswith('kg/entities/task/') and Path(body.path).name not in ('index.md', 'log.md'):
                    try:
                        fm, _ = parse_entity(raw.decode('utf-8'))
                        if isinstance(fm, dict):
                            from control_plane.meeting_task_sync import record_dismissed_meeting_task
                            record_dismissed_meeting_task(base, fm)
                    except Exception:  # noqa: BLE001
                        pass
                target.unlink()
                return {'deleted': body.path}
        except WorkspaceBusyError as exc:
            raise HTTPException(409, 'Workspace is busy. Retry shortly.') from exc
        except OSError as exc:
            raise HTTPException(503, 'Could not delete document; reload before retrying') from exc
    @app.get('/api/workspace/document')
    def read(request: Request, path: str, slug: str | None = None):
        raw_base = read_target(request, slug)
        try:
            base = reader._guard_under_root(raw_base)
        except ValueError:
            base = raw_base.resolve()
        status, content = _read_regular_nofollow(base, path, max_bytes=500000)
        if status in ('invalid', 'symlink'):
            raise HTTPException(400, 'Invalid document path')
        if status in ('not_found', 'not_regular') or content is None:
            raise HTTPException(404, 'Document not found')
        if status == 'too_large':
            raise HTTPException(413, 'Document is too large')
        try:
            private_write_target(request, slug)
            writable = editable(path)
        except HTTPException:
            writable = False
        try:
            text = content.decode('utf-8')
        except UnicodeDecodeError as exc:
            raise HTTPException(415, 'This viewer supports UTF-8 text documents only') from exc
        resp_payload = {'content': text, 'sha256': sha(content), 'writable': writable}
        try:
            if path.lower().endswith('.md') and not is_reserved_okf_path(path):
                bundle_ver = read_bundle_okf_version(base)
                fm, _ = okf_parse_frontmatter(text)
                meta = extract_okf_metadata(
                    fm,
                    rel_path=path,
                    okf_version=bundle_ver,
                    workspace_root=base,
                )
                okf_dict = meta.to_summary_dict()
                safe_sources = project_okf_sources(meta.sources, max_items=20)
                if safe_sources:
                    okf_dict['sources'] = safe_sources
                resp_payload['okf'] = okf_dict
        except Exception:  # noqa: BLE001 — metadata enrichment must never block document reads
            pass
        return resp_payload

    @app.put('/api/workspace/document')
    def write(request: Request, body: DocumentWrite):
        base = private_write_target(request, body.slug)
        target = target_for(base, body.path)
        content = body.content.encode('utf-8')
        if len(content) > 500000:
            raise HTTPException(413, 'Document is too large')
        validate_content(body.path, content)
        try:
            with workspace_write_lock(base):
                current = target.read_bytes() if target.exists() else None
                if sha(current) != body.expected_sha256:
                    raise HTTPException(409, 'Document changed. Your draft was kept; reload before saving.')
                target.parent.mkdir(parents=True, exist_ok=True)
                atomic_write(target, content)
                commit_sha, commit_error = None, None
                if body.commit:
                    from llm.ports import commit_workspace_paths
                    try:
                        commit_sha = commit_workspace_paths(base, [body.path], message=body.commit_message.strip() or 'Review Markdown document',
                            author=(request.headers.get('x-user-email') or subject_of(request), f'{subject_of(request)}@tina.local'))
                    except Exception:
                        commit_error = 'Document saved, but local Git commit failed. No remote was changed.'
                return {'sha256': sha(content), 'commit': commit_sha, 'commit_error': commit_error}
        except WorkspaceBusyError as exc:
            raise HTTPException(409, 'Workspace is busy. Your draft was kept; retry shortly.') from exc

    @app.post('/api/workspace/document/verify')
    def verify_document(request: Request, body: DocumentVerify):
        """Stamp an authenticated `human:<subject>` OKF v0.3 verification event on a concept."""
        base = private_write_target(request, body.slug)
        subject = str(subject_of(request))
        try:
            with workspace_write_lock(base):
                resolved_base = base.resolve()
                target = target_for(resolved_base, body.path)
                rel_posix = target.relative_to(resolved_base).as_posix()
                if is_reserved_okf_path(rel_posix):
                    raise HTTPException(422, 'Reserved index.md/log.md files cannot be verified as concepts')
                if rel_posix.split('/', 1)[0] not in _VERIFIABLE_ROOTS:
                    raise HTTPException(
                        422,
                        'Only knowledge documents under kg/, wiki/, notes/, sources/, concepts/, or docs/ can be verified',
                    )
                if not target.is_file():
                    raise HTTPException(404, 'Document not found')
                raw = target.read_bytes()
                if len(raw) > 500000:
                    raise HTTPException(413, 'Document is too large')
                if sha(raw) != body.expected_sha256:
                    raise HTTPException(409, 'Document changed. Reload before verifying.')
                try:
                    text = raw.decode('utf-8')
                except UnicodeDecodeError as exc:
                    raise HTTPException(415, 'Verification requires a UTF-8 Markdown document') from exc
                try:
                    updated_text, meta = stamp_human_verification(
                        text,
                        actor=subject,
                        rel_path=rel_posix,
                        clear_stale_after=body.clear_stale_after,
                    )
                except ValueError as exc:
                    raise HTTPException(422, str(exc)) from exc
                updated_bytes = updated_text.encode('utf-8')
                if len(updated_bytes) > 500000:
                    raise HTTPException(413, 'Document is too large')
                validate_content(rel_posix, updated_bytes)
                atomic_write(target, updated_bytes)
                log_updated = record_okf_log(
                    resolved_base,
                    action='Verified',
                    target_path=rel_posix,
                    actor=human_actor(subject),
                    detail='cleared expired review date' if body.clear_stale_after and not meta.is_stale else None,
                )
                commit_sha, commit_error = None, None
                if body.commit:
                    from llm.ports import commit_workspace_paths
                    msg = (body.commit_message or '').strip() or f'Verify {rel_posix} (OKF v{OKF_VERSION})'
                    author_name = (request.headers.get('x-user-email') or '').strip() or subject
                    commit_paths = [rel_posix, 'kg/log.md'] if log_updated else [rel_posix]
                    try:
                        commit_sha = commit_workspace_paths(
                            resolved_base,
                            commit_paths,
                            message=msg[:200],
                            author=(author_name, f'{subject}@tina.local'),
                        )
                    except Exception:
                        commit_error = 'Verification saved, but local Git commit failed. No remote was changed.'
                return {
                    'path': rel_posix,
                    'content': updated_text,
                    'sha256': sha(updated_bytes),
                    'okf': meta.to_summary_dict(),
                    'log_updated': log_updated,
                    'commit': commit_sha,
                    'commit_error': commit_error,
                }
        except WorkspaceBusyError as exc:
            raise HTTPException(409, 'Workspace is busy. Retry shortly.') from exc
        except OSError as exc:
            raise HTTPException(503, 'Could not verify document; reload before retrying') from exc

    def _has_supersession_cycle(
        resolved_base: Path,
        *,
        source_rel: str,
        target_rel: str,
        bundle_version: str | None,
    ) -> bool:
        """Walk up to 64 hops of `superseded_by` safely (O_NOFOLLOW/S_ISREG); fail closed if depth exceeded."""
        visited: set[str] = {source_rel}
        cur = target_rel
        for _ in range(64):
            if cur in visited:
                return True
            visited.add(cur)
            safe = reader._workspace_child(resolved_base, cur)
            if safe is None:
                return False
            try:
                fd = os.open(safe, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            except OSError:
                return False
            try:
                with os.fdopen(fd, 'rb') as stream:
                    if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                        return False
                    raw = stream.read(4096)
                    if (
                        len(raw) == 4096
                        and raw.startswith(b'---')
                        and _CLOSING_FM_BYTES_RE.search(raw.replace(b'\r\n', b'\n')[3:]) is None
                    ):
                        raw += stream.read(32768 - len(raw))
            except OSError:
                return False
            fm, _ = okf_parse_frontmatter(raw.decode('utf-8', errors='replace'))
            meta = extract_okf_metadata(
                fm,
                rel_path=cur,
                okf_version=bundle_version,
                workspace_root=resolved_base,
            )
            if meta.lifecycle_status != 'deprecated' or not meta.superseded_by:
                return False
            cur = meta.superseded_by
        # Fail closed when supersession chain exceeds 64 hops so deep chains cannot smuggle cycles.
        return True

    @app.post('/api/workspace/document/supersede')
    def supersede_document(request: Request, body: DocumentSupersede):
        """Mark a concept `status: deprecated` and optionally point `superseded_by` to a replacement."""
        base = private_write_target(request, body.slug)
        subject = str(subject_of(request))
        try:
            with workspace_write_lock(base):
                resolved_base = base.resolve()
                target = target_for(resolved_base, body.path)
                rel_posix = target.relative_to(resolved_base).as_posix()
                if is_reserved_okf_path(rel_posix):
                    raise HTTPException(422, 'Reserved index.md/log.md files cannot be deprecated as concepts')
                if rel_posix.split('/', 1)[0] not in _VERIFIABLE_ROOTS:
                    raise HTTPException(
                        422,
                        'Only knowledge documents under kg/, wiki/, notes/, sources/, concepts/, or docs/ can be deprecated',
                    )
                if not target.is_file():
                    raise HTTPException(404, 'Document not found')
                raw = target.read_bytes()
                if len(raw) > 500000:
                    raise HTTPException(413, 'Document is too large')
                if sha(raw) != body.expected_sha256:
                    raise HTTPException(409, 'Document changed. Reload before deprecating.')
                try:
                    text = raw.decode('utf-8')
                except UnicodeDecodeError as exc:
                    raise HTTPException(415, 'Deprecation requires a UTF-8 Markdown document') from exc

                bundle_version = read_bundle_okf_version(resolved_base)
                raw_superseded_by = (body.superseded_by or '').strip() or None
                replacement_rel: str | None = None
                if raw_superseded_by is not None:
                    replacement = target_for(resolved_base, raw_superseded_by)
                    replacement_rel = replacement.relative_to(resolved_base).as_posix()
                    if is_reserved_okf_path(replacement_rel):
                        raise HTTPException(422, 'Reserved index.md/log.md files cannot be used as a replacement')
                    if replacement_rel.split('/', 1)[0] not in _VERIFIABLE_ROOTS:
                        raise HTTPException(
                            422,
                            'Replacement must be a knowledge document under kg/, wiki/, notes/, sources/, concepts/, or docs/',
                        )
                    if replacement_rel == rel_posix:
                        raise HTTPException(422, 'A document cannot supersede itself')
                    if not replacement.is_file():
                        raise HTTPException(404, 'Replacement document not found')
                    if rel_posix.startswith('kg/') and not replacement_rel.startswith('kg/'):
                        raise HTTPException(
                            422,
                            'A kg/ concept can only be superseded by another Markdown page inside kg/',
                        )
                    if _has_supersession_cycle(
                        resolved_base,
                        source_rel=rel_posix,
                        target_rel=replacement_rel,
                        bundle_version=bundle_version,
                    ):
                        raise HTTPException(422, 'Replacement target creates a circular supersession chain')

                try:
                    updated_text, meta = deprecate_document_content(
                        text,
                        rel_path=rel_posix,
                        superseded_by_rel_path=replacement_rel,
                        okf_version=bundle_version,
                        workspace_root=resolved_base,
                    )
                except ValueError as exc:
                    raise HTTPException(422, str(exc)) from exc
                updated_bytes = updated_text.encode('utf-8')
                if len(updated_bytes) > 500000:
                    raise HTTPException(413, 'Document is too large')
                validate_content(rel_posix, updated_bytes)
                atomic_write(target, updated_bytes)
                log_updated = record_okf_log(
                    resolved_base,
                    action='Superseded' if replacement_rel else 'Deprecated',
                    target_path=rel_posix,
                    actor=human_actor(subject),
                    detail=f'replaced by {replacement_rel}' if replacement_rel else None,
                )
                commit_sha, commit_error = None, None
                if body.commit:
                    from llm.ports import commit_workspace_paths
                    default_msg = (
                        f'Supersede {rel_posix} with {replacement_rel} (OKF v{OKF_VERSION})'
                        if replacement_rel
                        else f'Deprecate {rel_posix} (OKF v{OKF_VERSION})'
                    )
                    msg = (body.commit_message or '').strip() or default_msg
                    author_name = (request.headers.get('x-user-email') or '').strip() or subject
                    commit_paths = [rel_posix, 'kg/log.md'] if log_updated else [rel_posix]
                    try:
                        commit_sha = commit_workspace_paths(
                            resolved_base,
                            commit_paths,
                            message=msg[:200],
                            author=(author_name, f'{subject}@tina.local'),
                        )
                    except Exception:
                        commit_error = 'Deprecation saved, but local Git commit failed. No remote was changed.'
                return {
                    'path': rel_posix,
                    'content': updated_text,
                    'sha256': sha(updated_bytes),
                    'okf': meta.to_summary_dict(),
                    'log_updated': log_updated,
                    'commit': commit_sha,
                    'commit_error': commit_error,
                }
        except WorkspaceBusyError as exc:
            raise HTTPException(409, 'Workspace is busy. Retry shortly.') from exc
        except OSError as exc:
            raise HTTPException(503, 'Could not deprecate document; reload before retrying') from exc

    @app.get('/api/workspace/okf/status')
    def okf_status(request: Request, slug: str | None = None):
        """Return bounded OKF v0.3 bundle version and per-concept trust/lifecycle status for the space."""
        raw_base = read_target(request, slug)
        try:
            base = reader._guard_under_root(raw_base)
        except ValueError:
            base = raw_base.resolve()
        try:
            private_write_target(request, slug)
            writable = True
        except HTTPException:
            writable = False

        bundle_version = read_bundle_okf_version(base)
        kg_dir = base / 'kg'
        has_kg = not kg_dir.is_symlink() and kg_dir.is_dir()
        needs_bundle_upgrade = bool(has_kg and not is_okf_version_at_least(bundle_version, (0, 3)))

        items = []
        counts_by_type: dict[str, int] = {}
        counts = {
            'total_concepts': 0,
            'human_reviewed': 0,
            'machine_confirmed': 0,
            'needs_review': 0,
            'unverified': 0,
            'stale': 0,
            'contested': 0,
            'deprecated': 0,
            'draft': 0,
        }
        max_scan = 500
        max_dirs = 2000
        max_entries = 10000
        max_depth = 12
        scanned = 0
        dirs_seen = 0
        entries_seen = 0
        truncated = False
        scan_roots = ('kg', 'wiki', 'notes', 'sources', 'concepts', 'docs')

        for root_name in scan_roots:
            if truncated:
                break
            root_dir = base / root_name
            if root_dir.is_symlink() or not root_dir.is_dir():
                continue
            for directory, folders, filenames in os.walk(root_dir):
                dirs_seen += 1
                if dirs_seen > max_dirs:
                    truncated = True
                    break
                cur_dir = Path(directory)
                rel_dir_parts = cur_dir.relative_to(base).parts
                if len(rel_dir_parts) > max_depth:
                    folders[:] = []
                    truncated = True
                    continue
                folders[:] = sorted(
                    name for name in folders
                    if not name.startswith('.') and not (cur_dir / name).is_symlink()
                )
                for name in sorted(filenames):
                    entries_seen += 1
                    if entries_seen > max_entries:
                        truncated = True
                        break
                    if not name.endswith('.md') or name.startswith('.'):
                        continue
                    file_path = cur_dir / name
                    if file_path.is_symlink():
                        continue
                    rel_posix = file_path.relative_to(base).as_posix()
                    if is_reserved_okf_path(rel_posix):
                        continue
                    if scanned >= max_scan:
                        truncated = True
                        break
                    scanned += 1
                    safe = reader._workspace_child(base, rel_posix)
                    if safe is None:
                        continue
                    try:
                        fd = os.open(safe, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                    except OSError:
                        continue
                    try:
                        with os.fdopen(fd, 'rb') as stream:
                            st = os.fstat(stream.fileno())
                            if not stat.S_ISREG(st.st_mode):
                                continue
                            mtime_iso = datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
                            raw = stream.read(4096)
                            if (
                                len(raw) == 4096
                                and raw.startswith(b'---')
                                and _CLOSING_FM_BYTES_RE.search(raw.replace(b'\r\n', b'\n')[3:]) is None
                            ):
                                raw += stream.read(32768 - len(raw))
                    except OSError:
                        continue
                    text = raw.decode('utf-8', errors='replace')
                    fm, _ = okf_parse_frontmatter(text)
                    is_entity_path = rel_posix.startswith('kg/entities/')
                    has_type = isinstance(fm.get('type'), str) and bool(fm['type'].strip())
                    meta = extract_okf_metadata(
                        fm,
                        rel_path=rel_posix,
                        okf_version=bundle_version,
                        workspace_root=base,
                    )
                    if not (is_entity_path or has_type or meta.has_okf_fields):
                        continue

                    verified_before_last_change = (
                        meta.stale_verifications_count > 0 and not meta.current_verifications
                    )
                    raw_dec_status = str(fm.get('x-tina-decision-status') or '').strip().lower()
                    is_contested = bool(
                        meta.lifecycle_status != 'deprecated'
                        and ((meta.raw_status or '').lower() == 'contested' or raw_dec_status == 'contested')
                    )
                    needs_review = bool(
                        meta.lifecycle_status != 'deprecated'
                        and (
                            is_contested
                            or verified_before_last_change
                            or (
                                meta.trust_tier == 'unverified'
                                and (meta.generated_by is not None or is_entity_path)
                            )
                        )
                    )
                    counts['total_concepts'] += 1
                    if meta.trust_tier == 'human-reviewed':
                        counts['human_reviewed'] += 1
                    elif meta.trust_tier == 'machine-confirmed':
                        counts['machine_confirmed'] += 1
                    else:
                        counts['unverified'] += 1
                    if needs_review:
                        counts['needs_review'] += 1
                    if meta.is_stale:
                        counts['stale'] += 1
                    if is_contested:
                        counts['contested'] += 1
                    if meta.lifecycle_status == 'deprecated':
                        counts['deprecated'] += 1
                    if meta.lifecycle_status == 'draft':
                        counts['draft'] += 1

                    obj_fields = _extract_object_item_fields(
                        fm,
                        rel_posix=rel_posix,
                        meta=meta,
                        mtime_iso=mtime_iso,
                    )
                    etype = obj_fields['entity_type']
                    counts_by_type[etype] = counts_by_type.get(etype, 0) + 1

                    item = {
                        'path': rel_posix,
                        'trust_tier': meta.trust_tier,
                        'lifecycle_status': meta.lifecycle_status,
                        'stale': meta.is_stale,
                        'stale_malformed': meta.stale_malformed,
                        'contested': is_contested,
                        'verified_before_last_change': verified_before_last_change,
                        'needs_review': needs_review,
                        'superseded_by': meta.superseded_by,
                        **obj_fields,
                    }
                    if meta.lifecycle_status == 'unknown' and meta.raw_status:
                        item['raw_status'] = meta.raw_status
                    items.append(item)
                if truncated:
                    break

        return {
            'bundle_version': bundle_version,
            'needs_bundle_upgrade': needs_bundle_upgrade,
            'writable': writable,
            'counts': counts,
            'counts_by_type': counts_by_type,
            'items': items,
            'truncated': truncated,
        }

    @app.post('/api/workspace/okf/upgrade-bundle')
    def upgrade_okf_bundle(request: Request, body: OkfBundleUpgrade | None = None):
        """Idempotently add OKF v0.3 bundle-root frontmatter (`okf_version: "0.3"`) to `kg/index.md`."""
        req = body or OkfBundleUpgrade()
        base = private_write_target(request, req.slug)
        subject = str(subject_of(request))
        try:
            with workspace_write_lock(base):
                resolved_base = base.resolve()
                target = target_for(resolved_base, 'kg/index.md')
                existing_text = None
                if target.exists():
                    if not target.is_file():
                        raise HTTPException(400, 'Invalid kg/index.md path')
                    raw = target.read_bytes()
                    if len(raw) > 500000:
                        raise HTTPException(413, 'kg/index.md is too large')
                    try:
                        existing_text = raw.decode('utf-8')
                    except UnicodeDecodeError as exc:
                        raise HTTPException(415, 'kg/index.md must be valid UTF-8') from exc
                try:
                    updated_text, changed = upgrade_bundle_index_content(existing_text)
                except ValueError as exc:
                    raise HTTPException(422, str(exc)) from exc
                if not changed:
                    return {
                        'upgraded': False,
                        'bundle_version': read_bundle_okf_version(resolved_base) or OKF_VERSION,
                        'path': 'kg/index.md',
                        'commit': None,
                        'commit_error': None,
                    }
                updated_bytes = updated_text.encode('utf-8')
                if len(updated_bytes) > 500000:
                    raise HTTPException(413, 'kg/index.md is too large')
                target.parent.mkdir(parents=True, exist_ok=True)
                atomic_write(target, updated_bytes)
                log_updated = record_okf_log(
                    resolved_base,
                    action='Upgraded',
                    target_path='kg/index.md',
                    actor=human_actor(subject),
                    detail=f'OKF v{OKF_VERSION}',
                )
                commit_sha, commit_error = None, None
                if req.commit:
                    from llm.ports import commit_workspace_paths
                    author_name = (request.headers.get('x-user-email') or '').strip() or subject
                    commit_paths = ['kg/index.md', 'kg/log.md'] if log_updated else ['kg/index.md']
                    try:
                        commit_sha = commit_workspace_paths(
                            resolved_base,
                            commit_paths,
                            message=f'Upgrade knowledge graph index to OKF v{OKF_VERSION}',
                            author=(author_name, f'{subject}@tina.local'),
                        )
                    except Exception:
                        commit_error = 'Bundle upgraded, but local Git commit failed. No remote was changed.'
                return {
                    'upgraded': True,
                    'bundle_version': read_bundle_okf_version(resolved_base) or OKF_VERSION,
                    'path': 'kg/index.md',
                    'log_updated': log_updated,
                    'commit': commit_sha,
                    'commit_error': commit_error,
                }
        except WorkspaceBusyError as exc:
            raise HTTPException(409, 'Workspace is busy. Retry shortly.') from exc
        except OSError as exc:
            raise HTTPException(503, 'Could not upgrade kg/index.md; retry shortly') from exc

    @app.get('/api/workspace/okf/validate')
    def validate_okf_bundle(request: Request, slug: str | None = None):
        """Run bounded OKF v0.3 conformance checks across the workspace and return actionable issues."""
        raw_base = read_target(request, slug)
        try:
            base = reader._guard_under_root(raw_base)
        except ValueError:
            base = raw_base.resolve()
        try:
            private_write_target(request, slug)
            writable = True
        except HTTPException:
            writable = False

        bundle_version = read_bundle_okf_version(base)
        kg_dir = base / 'kg'
        has_kg = not kg_dir.is_symlink() and kg_dir.is_dir()
        needs_bundle_upgrade = bool(has_kg and not is_okf_version_at_least(bundle_version, (0, 3)))

        all_issues: list[dict] = []
        supersedes_graph: dict[str, str] = {}
        seen_kg_index = False
        files_checked = 0
        max_scan = 500
        max_dirs = 2000
        max_entries = 10000
        max_depth = 12
        scanned = 0
        dirs_seen = 0
        entries_seen = 0
        truncated = False
        scan_roots = ('kg', 'wiki', 'notes', 'sources', 'concepts', 'docs')

        for root_name in scan_roots:
            if truncated:
                break
            root_dir = base / root_name
            if root_dir.is_symlink() or not root_dir.is_dir():
                continue
            for directory, folders, filenames in os.walk(root_dir):
                dirs_seen += 1
                if dirs_seen > max_dirs:
                    truncated = True
                    break
                cur_dir = Path(directory)
                rel_dir_parts = cur_dir.relative_to(base).parts
                if len(rel_dir_parts) > max_depth:
                    folders[:] = []
                    truncated = True
                    continue
                folders[:] = sorted(
                    name for name in folders
                    if not name.startswith('.') and not (cur_dir / name).is_symlink()
                )
                for name in sorted(filenames):
                    entries_seen += 1
                    if entries_seen > max_entries:
                        truncated = True
                        break
                    if not name.endswith('.md') or name.startswith('.'):
                        continue
                    file_path = cur_dir / name
                    if file_path.is_symlink():
                        continue
                    if scanned >= max_scan:
                        truncated = True
                        break
                    scanned += 1
                    rel_posix = file_path.relative_to(base).as_posix()
                    safe = reader._workspace_child(base, rel_posix)
                    if safe is None:
                        continue
                    try:
                        fd = os.open(safe, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                    except OSError:
                        continue
                    try:
                        with os.fdopen(fd, 'rb') as stream:
                            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                                continue
                            raw = stream.read(4096)
                            if (
                                len(raw) == 4096
                                and raw.startswith(b'---')
                                and _CLOSING_FM_BYTES_RE.search(raw.replace(b'\r\n', b'\n')[3:]) is None
                            ):
                                raw += stream.read(32768 - len(raw))
                    except OSError:
                        continue
                    if rel_posix == 'kg/index.md':
                        seen_kg_index = True
                    text = raw.decode('utf-8', errors='replace')
                    doc_issues, meta = validate_okf_document(
                        text,
                        rel_path=rel_posix,
                        bundle_version=bundle_version,
                        workspace_root=base,
                    )
                    if doc_issues or meta is not None or is_reserved_okf_path(rel_posix):
                        files_checked += 1
                    all_issues.extend(doc_issues)
                    if meta is not None and meta.lifecycle_status == 'deprecated' and meta.superseded_by:
                        supersedes_graph[rel_posix] = meta.superseded_by
                if truncated:
                    break

        if has_kg and not seen_kg_index:
            all_issues.append(
                {
                    'severity': 'warning',
                    'code': 'bundle_legacy_version',
                    'path': 'kg/index.md',
                    'message': 'Bundle root kg/index.md is missing (upgrade adds OKF v0.3 metadata).',
                    'fix_action': 'upgrade_bundle',
                }
            )

        # Detect circular supersession chains of any length across scanned documents.
        cycle_nodes: set[str] = set()
        for start in sorted(supersedes_graph):
            if start in cycle_nodes:
                continue
            path_seen: dict[str, int] = {}
            trail: list[str] = []
            cur: str | None = start
            while cur is not None and cur in supersedes_graph:
                if cur in path_seen:
                    for node in trail[path_seen[cur] :]:
                        cycle_nodes.add(node)
                    break
                path_seen[cur] = len(trail)
                trail.append(cur)
                cur = supersedes_graph.get(cur)
        for node in sorted(cycle_nodes):
            all_issues.append(
                {
                    'severity': 'error',
                    'code': 'supersession_cycle',
                    'path': node,
                    'message': f'`superseded_by` chain starting at `{node}` forms a cycle.',
                    'fix_action': 'open_page',
                }
            )

        severity_order = {'error': 0, 'warning': 1, 'info': 2}
        all_issues.sort(key=lambda it: (severity_order.get(it['severity'], 3), it['path'], it['code']))

        summary = {
            'errors': sum(1 for it in all_issues if it['severity'] == 'error'),
            'warnings': sum(1 for it in all_issues if it['severity'] == 'warning'),
            'info': sum(1 for it in all_issues if it['severity'] == 'info'),
        }
        max_issues = 200
        issues_truncated = len(all_issues) > max_issues

        return {
            'ok': summary['errors'] == 0 and not truncated,
            'bundle_version': bundle_version,
            'needs_bundle_upgrade': needs_bundle_upgrade,
            'writable': writable,
            'files_checked': files_checked,
            'truncated': truncated,
            'issues_truncated': issues_truncated,
            'summary': summary,
            'issues': all_issues[:max_issues],
        }

    @app.get('/api/workspace/okf/search')
    def okf_search(
        request: Request,
        q: str = Query(min_length=1, max_length=200),
        slug: str | None = None,
        include_deprecated: bool = False,
        limit: int = Query(15, ge=1, le=50),
    ):
        """OKF v0.3-aware full-text search ranking human-reviewed > machine-confirmed > unverified."""
        clean_q = q.strip()
        if not clean_q:
            raise HTTPException(422, 'Enter search text')
        raw_base = read_target(request, slug)
        try:
            base = reader._guard_under_root(raw_base)
        except ValueError:
            base = raw_base.resolve()

        bundle_version = read_bundle_okf_version(base)
        q_lower = clean_q.lower()
        tokens = [tok for tok in re.split(r'\s+', q_lower) if len(tok) >= 2] or [q_lower]

        max_scan = 500
        max_dirs = 2000
        max_entries = 10000
        max_depth = 12
        max_file_bytes = 500_000
        scanned = 0
        dirs_seen = 0
        entries_seen = 0
        hard_stop = False
        depth_pruned = False
        oversized_skipped = False
        scan_roots = ('kg', 'wiki', 'notes', 'sources', 'concepts', 'docs')

        ranked: list[tuple[tuple[int, int, int], int, str, dict]] = []

        for root_name in scan_roots:
            if hard_stop:
                break
            root_dir = base / root_name
            if root_dir.is_symlink() or not root_dir.is_dir():
                continue
            for directory, folders, filenames in os.walk(root_dir):
                dirs_seen += 1
                if dirs_seen > max_dirs:
                    hard_stop = True
                    break
                cur_dir = Path(directory)
                if len(cur_dir.relative_to(base).parts) > max_depth:
                    folders[:] = []
                    depth_pruned = True
                    continue
                folders[:] = sorted(
                    name for name in folders
                    if not name.startswith('.') and not (cur_dir / name).is_symlink()
                )
                for name in sorted(filenames):
                    entries_seen += 1
                    if entries_seen > max_entries:
                        hard_stop = True
                        break
                    if not name.endswith('.md') or name.startswith('.'):
                        continue
                    file_path = cur_dir / name
                    if file_path.is_symlink():
                        continue
                    rel_posix = file_path.relative_to(base).as_posix()
                    if is_reserved_okf_path(rel_posix):
                        continue
                    if scanned >= max_scan:
                        hard_stop = True
                        break
                    scanned += 1
                    read_status, raw = _read_regular_nofollow(base, rel_posix, max_bytes=max_file_bytes)
                    if read_status == 'too_large':
                        oversized_skipped = True
                        continue
                    if read_status != 'ok' or raw is None:
                        continue
                    text = raw.decode('utf-8', errors='replace')
                    fm, body = okf_parse_frontmatter(text)
                    meta = extract_okf_metadata(
                        fm,
                        rel_path=rel_posix,
                        okf_version=bundle_version,
                        workspace_root=base,
                    )
                    if meta.lifecycle_status == 'deprecated' and not include_deprecated:
                        continue

                    title = fm.get('title') if isinstance(fm.get('title'), str) and fm['title'].strip() else Path(rel_posix).stem.replace('-', ' ').title()
                    tags_raw = fm.get('tags')
                    tags_text = ' '.join(str(t) for t in tags_raw) if isinstance(tags_raw, list) else str(tags_raw or '')
                    desc_text = str(fm.get('description') or '')
                    haystack = f'{rel_posix}\n{title}\n{tags_text}\n{desc_text}\n{body}'.lower()

                    score = 0
                    if q_lower in haystack:
                        score += 6
                    if q_lower in str(title).lower():
                        score += 5
                    if q_lower in rel_posix.lower():
                        score += 3
                    matched_tokens = sum(1 for tok in tokens if tok in haystack)
                    if matched_tokens == 0:
                        continue
                    score += matched_tokens * 2
                    if matched_tokens == len(tokens) and len(tokens) > 1:
                        score += 3

                    snippet = ''
                    for line in body.splitlines():
                        stripped = line.strip()
                        if not stripped:
                            continue
                        low = stripped.lower()
                        if q_lower in low or any(tok in low for tok in tokens):
                            snippet = stripped[:240]
                            break
                    if not snippet:
                        snippet = (desc_text or body.strip().replace('\n', ' '))[:240]

                    hit = {
                        'path': rel_posix,
                        'title': str(title).strip()[:160],
                        'snippet': snippet,
                        'matches': matched_tokens,
                        'trust_tier': meta.trust_tier,
                        'lifecycle_status': meta.lifecycle_status,
                        'stale': meta.is_stale,
                        'stale_malformed': meta.stale_malformed,
                        'stale_after': meta.stale_after,
                        'superseded_by': meta.superseded_by,
                        'verified_before_last_change': bool(
                            meta.stale_verifications_count > 0 and not meta.current_verifications
                        ),
                        'sources_count': len(meta.sources),
                    }
                    ranked.append((okf_rank_key(meta), -score, rel_posix, hit))
                if hard_stop:
                    break

        truncated = hard_stop or depth_pruned or oversized_skipped
        ranked.sort(key=lambda row: (row[0], row[1], row[2]))
        return {
            'query': clean_q,
            'bundle_version': bundle_version,
            'include_deprecated': include_deprecated,
            'total_matches': len(ranked),
            'truncated': truncated,
            'hits': [row[3] for row in ranked[:limit]],
        }

    @app.get('/api/workspace/okf/export')
    def export_okf_bundle(
        request: Request,
        slug: str | None = None,
        scope: Literal['kg', 'all'] = 'kg',
    ):
        """Export a portable OKF v0.3 `.zip` bundle (Obsidian / Claude Code / OKF tools compatible)."""
        raw_base = read_target(request, slug)
        try:
            base = reader._guard_under_root(raw_base)
        except ValueError:
            base = raw_base.resolve()

        max_files = 1000
        max_file_bytes = 500_000
        max_total_bytes = 25_000_000
        max_dirs = 2000
        max_entries = 10_000
        max_depth = 12
        exported_count = 0
        total_bytes = 0
        dirs_seen = 0
        entries_seen = 0
        hard_stop = False
        depth_pruned = False
        oversized_skipped = False
        index_arcname = 'index.md' if scope == 'kg' else 'kg/index.md'

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, mode='w', compression=zipfile.ZIP_DEFLATED) as zf:
            def _write_member(arcname: str, data: bytes) -> bool:
                nonlocal exported_count, total_bytes, hard_stop
                if exported_count >= max_files or total_bytes + len(data) > max_total_bytes:
                    hard_stop = True
                    return False
                zf.writestr(arcname, data)
                exported_count += 1
                total_bytes += len(data)
                return True

            # Write valid OKF v0.3 `index.md` / `kg/index.md` FIRST so even truncated exports stay valid.
            idx_status, idx_raw = _read_regular_nofollow(base, 'kg/index.md', max_bytes=max_file_bytes)
            index_bytes: bytes | None = None
            if idx_status == 'ok' and idx_raw is not None:
                try:
                    upgraded, _ = upgrade_bundle_index_content(idx_raw.decode('utf-8'))
                    index_bytes = upgraded.encode('utf-8')
                except (UnicodeDecodeError, ValueError):
                    index_bytes = idx_raw
            else:
                if idx_status == 'too_large':
                    oversized_skipped = True
                default_index, _ = upgrade_bundle_index_content(None)
                index_bytes = default_index.encode('utf-8')
            _write_member(index_arcname, index_bytes)

            scan_roots = ('kg',) if scope == 'kg' else ('kg', 'wiki', 'notes', 'sources', 'concepts', 'docs')

            if scope == 'all':
                readme_status, readme_bytes = _read_regular_nofollow(base, 'README.md', max_bytes=max_file_bytes)
                if readme_status == 'too_large':
                    oversized_skipped = True
                elif readme_status == 'ok' and readme_bytes is not None:
                    _write_member('README.md', readme_bytes)

            for root_name in scan_roots:
                if hard_stop:
                    break
                root_dir = base / root_name
                if root_dir.is_symlink() or not root_dir.is_dir():
                    continue
                for directory, folders, filenames in os.walk(root_dir):
                    dirs_seen += 1
                    if dirs_seen > max_dirs:
                        hard_stop = True
                        break
                    cur_dir = Path(directory)
                    if len(cur_dir.relative_to(base).parts) > max_depth:
                        folders[:] = []
                        depth_pruned = True
                        continue
                    folders[:] = sorted(
                        name for name in folders
                        if not name.startswith('.') and not (cur_dir / name).is_symlink()
                    )
                    for name in sorted(filenames):
                        entries_seen += 1
                        if entries_seen > max_entries:
                            hard_stop = True
                            break
                        if not name.endswith('.md') or name.startswith('.'):
                            continue
                        file_path = cur_dir / name
                        if file_path.is_symlink():
                            continue
                        rel_posix = file_path.relative_to(base).as_posix()
                        if rel_posix == 'kg/index.md':
                            continue
                        read_status, data = _read_regular_nofollow(base, rel_posix, max_bytes=max_file_bytes)
                        if read_status == 'too_large':
                            oversized_skipped = True
                            continue
                        if read_status != 'ok' or data is None:
                            continue
                        arcname = rel_posix[3:] if (scope == 'kg' and rel_posix.startswith('kg/')) else rel_posix
                        if not _write_member(arcname, data):
                            break
                    if hard_stop:
                        break

        truncated = hard_stop or depth_pruned or oversized_skipped
        safe_slug = re.sub(r'[^a-zA-Z0-9_-]+', '-', (slug or 'personal').strip()).strip('-')[:48] or 'personal'
        stamp = datetime.now(timezone.utc).strftime('%Y%m%d')
        suffix = '-full' if scope == 'all' else ''
        filename = f'tina-okf-{safe_slug}{suffix}-{stamp}.zip'
        return Response(
            content=buf.getvalue(),
            media_type='application/zip',
            headers={
                'Content-Disposition': f'attachment; filename="{filename}"',
                'Cache-Control': 'no-store',
                'X-OKF-Export-Count': str(exported_count),
                'X-OKF-Export-Truncated': 'true' if truncated else 'false',
            },
        )

    @app.post('/api/workspace/okf/import')
    async def import_okf_bundle(
        request: Request,
        slug: str | None = None,
        mode: Literal['merge', 'overwrite'] = 'merge',
        commit: bool = True,
    ):
        """Import a portable OKF v0.3 `.zip` bundle (from Obsidian, Claude Code, or TINA export)."""
        # Authorize BEFORE reading any upload bytes so unauthenticated/unauthorized callers cannot DoS disk/RAM.
        base = private_write_target(request, slug)
        subject = str(subject_of(request))
        author_name = (request.headers.get('x-user-email') or '').strip() or subject

        max_upload_bytes = 15 * 1024 * 1024
        max_body_bytes = max_upload_bytes + 1024 * 1024  # allow multipart envelope overhead
        declared_len = (request.headers.get('content-length') or '').strip()
        if declared_len.isdigit() and int(declared_len) > max_body_bytes:
            raise HTTPException(413, 'OKF bundle archive exceeds 15 MB limit')

        body_chunks: list[bytes] = []
        body_bytes = 0
        async for chunk in request.stream():
            if not chunk:
                continue
            body_bytes += len(chunk)
            if body_bytes > max_body_bytes:
                raise HTTPException(413, 'OKF bundle archive exceeds 15 MB limit')
            body_chunks.append(chunk)

        if body_bytes == 0:
            raise HTTPException(400, 'Uploaded archive is empty')

        raw_body = b''.join(body_chunks)
        ctype = (request.headers.get('content-type') or '').lower()
        if 'multipart/form-data' in ctype:
            sent = False

            async def _bounded_receive():
                nonlocal sent
                if not sent:
                    sent = True
                    return {'type': 'http.request', 'body': raw_body, 'more_body': False}
                return {'type': 'http.request', 'body': b'', 'more_body': False}

            bounded_req = Request(request.scope, _bounded_receive)
            try:
                form = await bounded_req.form()
            except Exception as exc:  # noqa: BLE001
                raise HTTPException(400, 'Invalid multipart upload') from exc
            try:
                uploaded = form.get('file')
                if not isinstance(uploaded, StarletteUploadFile):
                    raise HTTPException(422, 'Missing file field in multipart upload')
                raw_zip = await uploaded.read(max_upload_bytes + 1)
            finally:
                try:
                    await form.close()
                except Exception:  # noqa: BLE001
                    pass
        else:
            raw_zip = raw_body

        if not raw_zip:
            raise HTTPException(400, 'Uploaded archive is empty')
        if len(raw_zip) > max_upload_bytes:
            raise HTTPException(413, 'OKF bundle archive exceeds 15 MB limit')

        def _apply_okf_import() -> dict:
            max_zip_entries = 3000
            max_md_files = 1000
            max_file_bytes = 500_000
            max_total_uncompressed = 25_000_000

            try:
                zf = zipfile.ZipFile(io.BytesIO(raw_zip), mode='r')
            except (zipfile.BadZipFile, zipfile.LargeZipFile) as exc:
                raise HTTPException(400, 'File is not a valid ZIP archive') from exc

            try:
                try:
                    infos = zf.infolist()
                except (zipfile.BadZipFile, zipfile.LargeZipFile) as exc:
                    raise HTTPException(400, 'File is not a valid ZIP archive') from exc
                if len(infos) > max_zip_entries:
                    raise HTTPException(413, f'ZIP archive has too many entries (max {max_zip_entries})')

                eligible_infos: dict[str, zipfile.ZipInfo] = {}
                skipped_other = 0
                for info in infos:
                    if info.is_dir():
                        continue
                    if info.flag_bits & 0x1:
                        raise HTTPException(422, 'Encrypted ZIP archives are not supported')
                    # Reject symlinks inside zip archives (`S_IFLNK == 0o120000`).
                    unix_mode = (info.external_attr >> 16) & 0o170000
                    if unix_mode == stat.S_IFLNK:
                        skipped_other += 1
                        continue
                    if info.filename in eligible_infos:
                        skipped_other += 1
                        continue
                    eligible_infos[info.filename] = info

                mapping, map_skipped = plan_okf_import_mapping(list(eligible_infos.keys()))
                skipped_other += map_skipped
                if not mapping:
                    raise HTTPException(422, 'No valid OKF Markdown files found inside ZIP archive')
                if len(mapping) > max_md_files:
                    raise HTTPException(413, f'Archive contains too many Markdown files (max {max_md_files})')

                # Decompress with strict per-file and total uncompressed ceilings (zip-bomb defense).
                staged_files: list[tuple[str, bytes]] = []
                total_uncompressed = 0
                skipped_invalid: list[dict[str, str]] = []
                for raw_name, dest_rel in sorted(mapping.items(), key=lambda kv: kv[1]):
                    info = eligible_infos[raw_name]
                    if info.file_size > max_file_bytes:
                        skipped_invalid.append({'path': dest_rel, 'reason': 'File exceeds 500 KB limit'})
                        continue
                    try:
                        with zf.open(info, 'r') as entry_stream:
                            data = entry_stream.read(max_file_bytes + 1)
                    except NotImplementedError as exc:
                        raise HTTPException(422, 'ZIP archive uses an unsupported compression method') from exc
                    except (zipfile.BadZipFile, zipfile.LargeZipFile, zlib.error, EOFError, RuntimeError) as exc:
                        raise HTTPException(400, 'ZIP archive is corrupted or unreadable') from exc
                    # Account actual inflated bytes BEFORE per-file size rejection so forged `file_size=0`
                    # headers cannot bypass the 25 MB decompression budget.
                    total_uncompressed += len(data)
                    if total_uncompressed > max_total_uncompressed:
                        raise HTTPException(413, 'Uncompressed OKF bundle exceeds 25 MB limit')
                    if len(data) > max_file_bytes:
                        skipped_invalid.append({'path': dest_rel, 'reason': 'File exceeds 500 KB limit'})
                        continue
                    try:
                        text = data.decode('utf-8')
                    except UnicodeDecodeError:
                        skipped_invalid.append({'path': dest_rel, 'reason': 'File is not valid UTF-8'})
                        continue
                    if dest_rel.lower() == 'kg/index.md':
                        try:
                            text, _ = upgrade_bundle_index_content(text)
                            data = text.encode('utf-8')
                            if len(data) > max_file_bytes:
                                skipped_invalid.append({'path': dest_rel, 'reason': 'Upgraded kg/index.md exceeds 500 KB'})
                                continue
                        except ValueError as exc:
                            skipped_invalid.append({'path': dest_rel, 'reason': str(exc)})
                            continue
                    staged_files.append((dest_rel, data))
            finally:
                zf.close()

            imported: list[str] = []
            overwritten: list[str] = []
            skipped_existing: list[str] = []
            try:
                with workspace_write_lock(base):
                    resolved_base = base.resolve()
                    for dest_rel, data in staged_files:
                        try:
                            target = target_for(resolved_base, dest_rel)
                        except HTTPException as exc:
                            skipped_invalid.append({'path': dest_rel, 'reason': str(exc.detail)})
                            continue
                        rel_posix = target.relative_to(resolved_base).as_posix()
                        # Check parent components for existing non-directory collisions (regular file or symlink).
                        parent_conflict = False
                        cur = resolved_base
                        for part in Path(rel_posix).parts[:-1]:
                            cur = cur / part
                            if cur.is_symlink() or (cur.exists() and not cur.is_dir()):
                                parent_conflict = True
                                break
                        if parent_conflict:
                            skipped_invalid.append({'path': rel_posix, 'reason': 'Parent path conflicts with an existing file'})
                            continue
                        existed = target.exists()
                        if existed and mode == 'merge':
                            skipped_existing.append(rel_posix)
                            continue
                        if existed and (target.is_symlink() or not target.is_file()):
                            skipped_invalid.append({'path': rel_posix, 'reason': 'Target path is not a regular file'})
                            continue
                        try:
                            validate_content(rel_posix, data)
                        except HTTPException as exc:
                            skipped_invalid.append({'path': rel_posix, 'reason': str(exc.detail)})
                            continue
                        try:
                            target.parent.mkdir(parents=True, exist_ok=True)
                            atomic_write(target, data)
                        except OSError:
                            skipped_invalid.append({'path': rel_posix, 'reason': 'Could not write file path'})
                            continue
                        if existed:
                            overwritten.append(rel_posix)
                        else:
                            imported.append(rel_posix)

                    written_paths = imported + overwritten
                    log_updated = False
                    commit_sha, commit_error = None, None
                    if written_paths:
                        log_updated = record_okf_log(
                            resolved_base,
                            action='Imported',
                            target_path='kg/index.md' if any(p.startswith('kg/') for p in written_paths) else written_paths[0],
                            actor=human_actor(subject),
                            detail=f'{len(written_paths)} file(s), mode={mode}',
                        )
                        if commit:
                            from llm.ports import commit_workspace_paths
                            commit_paths = [*written_paths, 'kg/log.md'] if log_updated else written_paths
                            try:
                                commit_sha = commit_workspace_paths(
                                    resolved_base,
                                    commit_paths,
                                    message=f'Import OKF v{OKF_VERSION} bundle ({len(written_paths)} file(s))',
                                    author=(author_name, f'{subject}@tina.local'),
                                )
                            except Exception:
                                commit_error = 'Bundle imported, but local Git commit failed. No remote was changed.'
                    return {
                        'imported': imported,
                        'overwritten': overwritten,
                        'skipped_existing': skipped_existing,
                        'skipped_invalid': skipped_invalid,
                        'skipped_other': skipped_other,
                        'total_imported': len(written_paths),
                        'mode': mode,
                        'log_updated': log_updated,
                        'commit': commit_sha,
                        'commit_error': commit_error,
                    }
            except WorkspaceBusyError as exc:
                raise HTTPException(409, 'Workspace is busy. Retry shortly.') from exc
            except OSError as exc:
                raise HTTPException(503, 'Could not import OKF bundle; retry shortly') from exc

        return await run_in_threadpool(_apply_okf_import)

    # ── Strands Memory Inbox → OKF v0.3 Bridge REST APIs ──────────────────────
    _MEMORY_MAX_TOPICS = 60
    _MEMORY_MAX_FILE_BYTES = 200_000
    _MEMORY_RAW_STEM_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{0,49}$')

    def _resolve_memory_store(request: Request) -> tuple[Path | None, str]:
        """Resolve the caller's own Strands long-term memory directory (`_system` preferred, personal fallback).

        Strictly scoped to the authenticated subject (never honors a caller-supplied shared slug).
        """
        from llm.strands_harness.memory import workspace_memory_dir

        candidates: list[tuple[str, Path]] = []
        seen_resolved: set[str] = set()
        for scope, slug_arg in (('_system', '_system'), ('personal', None)):
            try:
                root = read_target(request, slug_arg)
            except HTTPException:
                continue
            try:
                key = str(root.resolve())
            except OSError:
                continue
            if key in seen_resolved:
                continue
            seen_resolved.add(key)
            candidates.append((scope, root))

        first_existing: tuple[Path, str] | None = None
        for scope, root in candidates:
            mem_dir = workspace_memory_dir(root, create=False)
            if mem_dir is None or not mem_dir.is_dir():
                continue
            if first_existing is None:
                first_existing = (mem_dir, scope)
            try:
                if any(
                    entry.is_file(follow_symlinks=False) and entry.name.endswith('.md') and not entry.name.startswith('.')
                    for entry in os.scandir(mem_dir)
                ):
                    return mem_dir, scope
            except OSError:
                continue
        if first_existing is not None:
            return first_existing
        return None, 'none'

    def _resolve_memory_topic_file(store_dir: Path, raw_topic: str) -> tuple[str, str]:
        """Return ``(topic_slug, filename)`` matching an existing regular `.md` file under ``store_dir``."""
        from llm.strands_harness.memory import normalize_memory_topic_slug

        slug = normalize_memory_topic_slug(raw_topic)
        tried: list[tuple[str, str]] = []
        if slug:
            tried.append((slug, f'{slug}.md'))
        raw_stem = str(raw_topic or '').strip().lower().removesuffix('.md')
        if _MEMORY_RAW_STEM_RE.fullmatch(raw_stem) and raw_stem != slug:
            tried.append((raw_stem, f'{raw_stem}.md'))
        if not tried:
            raise HTTPException(422, 'Invalid memory topic slug.')
        for cand_slug, fname in tried:
            status, _ = _read_regular_nofollow(store_dir, fname, max_bytes=_MEMORY_MAX_FILE_BYTES)
            if status == 'ok':
                return cand_slug, fname
            if status == 'symlink':
                raise HTTPException(400, 'Invalid memory topic file.')
        raise HTTPException(404, f"Memory topic '{tried[0][0]}' not found.")

    @app.get('/api/workspace/okf/memory')
    def list_okf_memory(request: Request):
        """List the authenticated user's Strands long-term memory topics for the Memory Inbox UI."""
        from llm.strands_harness.memory import (
            OKF_MEMORY_SOURCE_SCHEME,
            PRIVATE_ONLY_MEMORY_STEMS,
            clean_memory_single_line,
            parse_memory_bullets,
        )

        # Ensure caller is authorized to read their personal workspace before reading memory.
        read_target(request, None)
        store_dir, store_scope = _resolve_memory_store(request)
        if store_dir is None:
            return {
                'available': True,
                'store_scope': store_scope,
                'total_topics': 0,
                'total_bullets': 0,
                'topics': [],
                'truncated': False,
            }

        topics: list[dict[str, Any]] = []
        total_bullets = 0
        truncated = False
        try:
            entries = sorted(os.scandir(store_dir), key=lambda e: e.name)
        except OSError:
            entries = []

        for entry in entries:
            name = entry.name
            if not name.endswith('.md') or name.startswith('.'):
                continue
            try:
                if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                    continue
            except OSError:
                continue
            if len(topics) >= _MEMORY_MAX_TOPICS:
                truncated = True
                break
            status, raw = _read_regular_nofollow(store_dir, name, max_bytes=_MEMORY_MAX_FILE_BYTES)
            if status != 'ok' or raw is None:
                continue
            try:
                st = os.lstat(store_dir / name)
                updated_at = datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
            except OSError:
                updated_at = None
            text = _scrub_memory_secrets(raw.decode('utf-8', errors='replace'))
            heading, bullets = parse_memory_bullets(text)
            topic_slug = Path(name).stem.lower()
            title = clean_memory_single_line(heading, max_len=160) or topic_slug.replace('-', ' ').title()
            total_bullets += len(bullets)
            topics.append({
                'topic': topic_slug,
                'title': title,
                'bullets': bullets,
                'bullet_count': len(bullets),
                'updated_at': updated_at,
                'private_only': topic_slug in PRIVATE_ONLY_MEMORY_STEMS,
                'source_uri': f'{OKF_MEMORY_SOURCE_SCHEME}{topic_slug}.md',
            })

        topics.sort(key=lambda t: (t.get('updated_at') or '', t['topic']), reverse=True)
        return {
            'available': True,
            'store_scope': store_scope,
            'total_topics': len(topics),
            'total_bullets': total_bullets,
            'topics': topics,
            'truncated': truncated,
        }

    @app.post('/api/workspace/okf/memory-promote')
    def promote_okf_memory(request: Request, body: OkfMemoryPromote):
        """Promote selected Strands memory facts into a spec-compliant OKF v0.3 draft page."""
        from llm.openui_prompt import contains_openui_fence
        from llm.strands_harness.memory import (
            ENTITY_CONCEPT_TYPES,
            PRIVATE_ONLY_MEMORY_STEMS,
            build_promoted_okf_markdown,
            canonical_topic_slug,
            clean_memory_single_line,
            memory_store_write_lock,
            normalize_bullet_for_dedup,
            parse_memory_bullets,
            select_memory_bullets,
        )

        target_base = private_write_target(request, body.slug)
        subject = str(subject_of(request))
        store_dir, _ = _resolve_memory_store(request)
        if store_dir is None:
            raise HTTPException(404, 'No long-term memory store exists yet for this account.')

        topic_slug, fname = _resolve_memory_topic_file(store_dir, body.topic)
        target_is_shared = bool(is_shared_target(request, body.slug)) if is_shared_target is not None else False
        if target_is_shared and topic_slug in PRIVATE_ONLY_MEMORY_STEMS:
            raise HTTPException(
                403,
                "Personal 'user-preferences' memory cannot be promoted into a shared workspace; choose your private workspace instead.",
            )

        status, raw = _read_regular_nofollow(store_dir, fname, max_bytes=_MEMORY_MAX_FILE_BYTES)
        if status != 'ok' or raw is None:
            raise HTTPException(404, f"Memory topic '{topic_slug}' not found.")
        raw_text = _scrub_memory_secrets(raw.decode('utf-8', errors='replace'))
        if contains_openui_fence(raw_text):
            raise HTTPException(422, 'Promoted content cannot contain ```openui or ```openui-widget blocks.')

        topic_heading, all_bullets = parse_memory_bullets(raw_text)
        if not all_bullets:
            raise HTTPException(422, f"Memory topic '{topic_slug}' contains no durable facts to promote.")

        if body.bullets is not None:
            if not body.bullets:
                raise HTTPException(422, 'Select at least one memory fact to promote.')
            wanted_norms = {normalize_bullet_for_dedup(b) for b in body.bullets if isinstance(b, str) and b.strip()}
            selected_bullets = [b for b in all_bullets if normalize_bullet_for_dedup(b) in wanted_norms]
            if not selected_bullets:
                raise HTTPException(400, 'None of the requested bullets matched facts in this memory topic.')
        else:
            selected_pairs = select_memory_bullets(all_bullets, (body.fact_filter or '').strip())
            if not selected_pairs:
                raise HTTPException(400, 'No facts in this memory topic matched the filter.')
            selected_bullets = [b for _, b in selected_pairs]

        raw_title = clean_memory_single_line(body.title, max_len=160)
        title = raw_title or clean_memory_single_line(topic_heading, max_len=160) or topic_slug.replace('-', ' ').title()
        raw_concept_type = body.concept_type.strip().lower()

        if body.path and body.path.strip():
            rel_path = Path(body.path.strip().lstrip('/')).as_posix()
            if not editable(rel_path) or Path(rel_path).parts[0] not in _VERIFIABLE_ROOTS:
                raise HTTPException(400, 'path must be an allowed Markdown path under kg/, wiki/, notes/, sources/, concepts/, or docs/.')
            if rel_path.startswith('kg/entities/') and len(Path(rel_path).parts) < 4:
                raise HTTPException(422, 'Entity paths under kg/entities/ must include an entity type folder (kg/entities/<type>/<slug>.md).')
        else:
            file_slug = canonical_topic_slug(raw_title) if raw_title else topic_slug
            if not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,49}', file_slug):
                file_slug = topic_slug
            if file_slug in ('index', 'log'):
                file_slug = f'{file_slug}-notes'
            if raw_concept_type in ENTITY_CONCEPT_TYPES:
                rel_path = f'kg/entities/{raw_concept_type}/{file_slug}.md'
            else:
                rel_path = f'kg/concepts/{file_slug}.md'

        if is_reserved_okf_path(rel_path):
            raise HTTPException(422, f"Cannot promote memory onto reserved OKF file '{rel_path}'.")

        doc_text, stale_after, effective_concept_type = build_promoted_okf_markdown(
            topic_slug=topic_slug,
            topic_heading=topic_heading,
            rel_path=rel_path,
            title=title,
            concept_type=raw_concept_type,
            bullets=selected_bullets,
            stale_after_days=body.stale_after_days,
        )
        doc_text = _scrub_memory_secrets(doc_text)
        if contains_openui_fence(doc_text):
            raise HTTPException(422, 'Promoted content cannot contain ```openui or ```openui-widget blocks.')
        doc_bytes = doc_text.encode('utf-8')
        validate_content(rel_path, doc_bytes)

        log_updated = False
        commit_sha: str | None = None
        commit_error: str | None = None
        try:
            with workspace_write_lock(target_base):
                resolved_base = target_base.resolve()
                target = target_for(resolved_base, rel_path)
                if target.exists() or target.is_symlink():
                    raise HTTPException(409, f"Destination '{rel_path}' already exists; choose a different path or title.")
                cur = resolved_base
                for part in Path(rel_path).parts[:-1]:
                    cur = cur / part
                    if cur.is_symlink() or (cur.exists() and not cur.is_dir()):
                        raise HTTPException(400, 'Parent path conflicts with an existing file or symlink.')
                target.parent.mkdir(parents=True, exist_ok=True)
                atomic_write(target, doc_bytes, create=True)
                if rel_path.startswith('kg/'):
                    log_updated = record_okf_log(
                        resolved_base,
                        action='Created',
                        target_path=rel_path,
                        actor=human_actor(subject),
                        detail=f"promoted from memory topic '{topic_slug}'",
                    )
                if body.commit:
                    from llm.ports import commit_workspace_paths
                    commit_paths = [rel_path, 'kg/log.md'] if log_updated else [rel_path]
                    try:
                        commit_sha = commit_workspace_paths(
                            resolved_base,
                            commit_paths,
                            message=f"Promote memory '{topic_slug}' to {rel_path}",
                            author=(f'TINA User {subject}', f'{subject}@tina.local'),
                        )
                    except Exception:
                        commit_error = 'Promoted OKF page saved, but local Git commit failed. No remote was changed.'
        except FileExistsError as exc:
            raise HTTPException(409, f"Destination '{rel_path}' already exists; choose a different path or title.") from exc
        except WorkspaceBusyError as exc:
            raise HTTPException(409, 'Workspace is busy. Retry shortly.') from exc
        except HTTPException:
            raise
        except OSError as exc:
            raise HTTPException(503, 'Could not write promoted OKF document; retry shortly.') from exc

        archived = False
        archive_error: str | None = None
        remaining_count = len(all_bullets)
        if body.archive_from_memory:
            promoted_norms = {normalize_bullet_for_dedup(b) for b in selected_bullets}
            try:
                with memory_store_write_lock(store_dir):
                    fresh_store, _ = _resolve_memory_store(request)
                    if fresh_store is None or fresh_store.resolve() != store_dir.resolve():
                        raise OSError('Memory store changed during archival.')
                    st2, fresh_raw = _read_regular_nofollow(store_dir, fname, max_bytes=_MEMORY_MAX_FILE_BYTES)
                    if st2 == 'ok' and fresh_raw is not None:
                        fresh_heading, fresh_bullets = parse_memory_bullets(
                            _scrub_memory_secrets(fresh_raw.decode('utf-8', errors='replace'))
                        )
                        remaining = [b for b in fresh_bullets if normalize_bullet_for_dedup(b) not in promoted_norms]
                        remaining_count = len(remaining)
                        if not remaining:
                            _unlink_regular_nofollow(store_dir, fname)
                        else:
                            leaf = store_dir / fname
                            if leaf.is_symlink():
                                raise OSError('Refusing to overwrite symlink memory topic.')
                            header = f"# {fresh_heading or topic_slug.replace('-', ' ').title()}"
                            updated_mem = '\n'.join([header, *(f'- {b}' for b in remaining)]) + '\n'
                            atomic_write(leaf, updated_mem.encode('utf-8'))
                        archived = True
            except (WorkspaceBusyError, HTTPException, OSError):
                archive_error = 'Promoted page created, but archiving from hidden memory could not complete.'

        return {
            'promoted': True,
            'workspace': (body.slug or '').strip() or 'personal',
            'path': rel_path,
            'title': title,
            'concept_type': effective_concept_type,
            'trust_tier': 'unverified',
            'lifecycle_status': 'draft',
            'stale_after': stale_after,
            'bullets_promoted': len(selected_bullets),
            'archived_from_memory': archived,
            'archive_error': archive_error,
            'remaining_bullets': remaining_count,
            'log_updated': log_updated,
            'commit': commit_sha,
            'commit_error': commit_error,
        }

    @app.post('/api/workspace/okf/memory-delete')
    def delete_okf_memory(request: Request, body: OkfMemoryDelete):
        """Delete a Strands memory topic or specific facts from the authenticated user's private memory store."""
        from llm.strands_harness.memory import (
            memory_store_write_lock,
            normalize_bullet_for_dedup,
            parse_memory_bullets,
        )

        # Require write authorization on the caller's own personal workspace.
        private_write_target(request, None)
        if body.bullets is not None and not body.bullets:
            raise HTTPException(422, 'Provide at least one bullet to delete, or omit bullets to remove the whole topic.')

        store_dir, _ = _resolve_memory_store(request)
        if store_dir is None:
            raise HTTPException(404, 'No long-term memory store exists yet for this account.')
        topic_slug, fname = _resolve_memory_topic_file(store_dir, body.topic)

        try:
            with memory_store_write_lock(store_dir):
                fresh_store, _ = _resolve_memory_store(request)
                if fresh_store is None or fresh_store.resolve() != store_dir.resolve():
                    raise HTTPException(409, 'Memory store changed; retry shortly.')
                st, raw = _read_regular_nofollow(store_dir, fname, max_bytes=_MEMORY_MAX_FILE_BYTES)
                if st != 'ok' or raw is None:
                    raise HTTPException(404, f"Memory topic '{topic_slug}' not found.")
                heading, bullets = parse_memory_bullets(_scrub_memory_secrets(raw.decode('utf-8', errors='replace')))
                if body.bullets is None:
                    _unlink_regular_nofollow(store_dir, fname)
                    return {
                        'topic': topic_slug,
                        'deleted_topic': True,
                        'removed_bullets': len(bullets),
                        'remaining_bullets': 0,
                    }
                target_norms = {normalize_bullet_for_dedup(b) for b in body.bullets if isinstance(b, str) and b.strip()}
                remaining = [b for b in bullets if normalize_bullet_for_dedup(b) not in target_norms]
                removed = len(bullets) - len(remaining)
                if removed == 0:
                    raise HTTPException(404, 'None of the specified facts were found in this memory topic.')
                if not remaining:
                    _unlink_regular_nofollow(store_dir, fname)
                    return {
                        'topic': topic_slug,
                        'deleted_topic': True,
                        'removed_bullets': removed,
                        'remaining_bullets': 0,
                    }
                leaf = store_dir / fname
                if leaf.is_symlink():
                    raise HTTPException(400, 'Invalid memory topic file.')
                header = f"# {heading or topic_slug.replace('-', ' ').title()}"
                updated_mem = '\n'.join([header, *(f'- {b}' for b in remaining)]) + '\n'
                atomic_write(leaf, updated_mem.encode('utf-8'))
                return {
                    'topic': topic_slug,
                    'deleted_topic': False,
                    'removed_bullets': removed,
                    'remaining_bullets': len(remaining),
                }
        except WorkspaceBusyError as exc:
            raise HTTPException(409, 'Memory store is busy. Retry shortly.') from exc
        except HTTPException:
            raise
        except OSError as exc:
            raise HTTPException(503, 'Could not update memory store; retry shortly.') from exc
