"""Explicit owner Markdown edits with content preconditions and path-only local commits."""
import hashlib
import os
import re
import stat
import tempfile
import json
import difflib
from pathlib import Path

from fastapi import HTTPException, Query, Request
from pydantic import BaseModel, Field

from shared.adapters import WorkspaceBusyError, parse_entity, workspace_write_lock
from shared.document_links import rewrite_links
from shared.okf import (
    OKF_VERSION,
    extract_okf_metadata,
    is_okf_version_at_least,
    is_reserved_okf_path,
    parse_frontmatter as okf_parse_frontmatter,
    read_bundle_okf_version,
    stamp_human_verification,
    upgrade_bundle_index_content,
)

_VERIFIABLE_ROOTS = frozenset({'kg', 'wiki', 'notes', 'sources', 'concepts', 'docs'})
_CLOSING_FM_BYTES_RE = re.compile(rb'\n---[ \t]*\n')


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


class OkfBundleUpgrade(BaseModel):
    model_config = {'extra': 'forbid'}
    slug: str | None = None
    commit: bool = True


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


def register(app, subject_of, read_target, private_write_target, reader):
    def target_for(base, path):
        raw = base / path
        target = reader._workspace_child(base, path)
        if not editable(path):
            raise HTTPException(403, 'Only content Markdown documents can be changed here')
        if target is None or any(p.is_symlink() for p in [raw, *raw.parents] if base in p.parents):
            raise HTTPException(400, 'Invalid document path')
        return target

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
        base = read_target(request, slug)
        target = reader._workspace_child(base, path)
        if target is None:
            raise HTTPException(400, 'Invalid document path')
        if not target.is_file():
            raise HTTPException(404, 'Document not found')
        content = target.read_bytes()
        if len(content) > 500000:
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
        return {'content': text, 'sha256': sha(content), 'writable': writable}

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
                commit_sha, commit_error = None, None
                if body.commit:
                    from llm.ports import commit_workspace_paths
                    msg = (body.commit_message or '').strip() or f'Verify {rel_posix} (OKF v{OKF_VERSION})'
                    author_name = (request.headers.get('x-user-email') or '').strip() or subject
                    try:
                        commit_sha = commit_workspace_paths(
                            resolved_base,
                            [rel_posix],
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
                    'commit': commit_sha,
                    'commit_error': commit_error,
                }
        except WorkspaceBusyError as exc:
            raise HTTPException(409, 'Workspace is busy. Retry shortly.') from exc
        except OSError as exc:
            raise HTTPException(503, 'Could not verify document; reload before retrying') from exc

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
        counts = {
            'total_concepts': 0,
            'human_reviewed': 0,
            'machine_confirmed': 0,
            'needs_review': 0,
            'unverified': 0,
            'stale': 0,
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
                    needs_review = bool(
                        meta.lifecycle_status != 'deprecated'
                        and (
                            verified_before_last_change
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
                    if meta.lifecycle_status == 'deprecated':
                        counts['deprecated'] += 1
                    if meta.lifecycle_status == 'draft':
                        counts['draft'] += 1

                    item = {
                        'path': rel_posix,
                        'trust_tier': meta.trust_tier,
                        'lifecycle_status': meta.lifecycle_status,
                        'stale': meta.is_stale,
                        'stale_malformed': meta.stale_malformed,
                        'verified_before_last_change': verified_before_last_change,
                        'needs_review': needs_review,
                        'superseded_by': meta.superseded_by,
                    }
                    items.append(item)
                if truncated:
                    break

        return {
            'bundle_version': bundle_version,
            'needs_bundle_upgrade': needs_bundle_upgrade,
            'writable': writable,
            'counts': counts,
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
                commit_sha, commit_error = None, None
                if req.commit:
                    from llm.ports import commit_workspace_paths
                    author_name = (request.headers.get('x-user-email') or '').strip() or subject
                    try:
                        commit_sha = commit_workspace_paths(
                            resolved_base,
                            ['kg/index.md'],
                            message=f'Upgrade knowledge graph index to OKF v{OKF_VERSION}',
                            author=(author_name, f'{subject}@tina.local'),
                        )
                    except Exception:
                        commit_error = 'Bundle upgraded, but local Git commit failed. No remote was changed.'
                return {
                    'upgraded': True,
                    'bundle_version': read_bundle_okf_version(resolved_base) or OKF_VERSION,
                    'path': 'kg/index.md',
                    'commit': commit_sha,
                    'commit_error': commit_error,
                }
        except WorkspaceBusyError as exc:
            raise HTTPException(409, 'Workspace is busy. Retry shortly.') from exc
        except OSError as exc:
            raise HTTPException(503, 'Could not upgrade kg/index.md; retry shortly') from exc
