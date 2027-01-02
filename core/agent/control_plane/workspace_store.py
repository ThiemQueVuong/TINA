"""Control-plane S3 WorkspaceStore for agent-api (local NVMe cache + write-through S3).

Keeps every existing agent-api domain module (workspace_reader, workspace_attach,
workspace_membership, workspace_git_sync, workspace_publish, workspace_documents,
workspace_routines) working transparently against local NVMe directories while persisting
all state durably in KMS-encrypted S3 with If-Match CAS, Valkey distributed locks, and
O(1) invite resolution.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
from pathlib import Path
import re
import shutil
import threading
import time
from typing import Any, AsyncIterator, Iterator, Optional
import uuid

from shared.adapters import WorkspaceBusyError
from shared.s3_workspace import (
    SyncState,
    _is_not_found,
    _is_precondition_failed,
    _kms_kwargs,
    _safe_extract_tar,
    _s3_error_code,
    head_etag,
    pull_workspace,
    push_workspace,
    s3_prefix_for_mount,
)

log = logging.getLogger("agent_api.workspace_store")

_HEAD_CHECK_TTL_SEC = 1.5
_MAX_STATE_CAS = 5
_DEFAULT_SNAPSHOT_RETENTION = 10
_SNAPSHOT_REV_RE = re.compile(r"/(\d+)-[^/]+$")
_VERSION_UNSUPPORTED_CODES = frozenset({
    "AccessDenied", "AllAccessDisabled", "NotImplemented", "MethodNotAllowed",
})


class S3WorkspaceStore:
    """Synchronizes local NVMe workspace cache directories with KMS-encrypted S3."""

    def __init__(
        self,
        *,
        s3: Any,
        bucket: str,
        root: Path,
        kms_key_id: Optional[str] = None,
        secrets_kms_key_id: Optional[str] = None,
        redis_url: Optional[str] = None,
        snapshot_retention: int = _DEFAULT_SNAPSHOT_RETENTION,
    ) -> None:
        self.s3 = s3
        self.bucket = bucket
        self.root = Path(root)
        self.kms_key_id = kms_key_id
        self.secrets_kms_key_id = secrets_kms_key_id or kms_key_id
        self.snapshot_retention = max(0, int(snapshot_retention))
        self._redis_url = redis_url
        self._redis_client: Any = None
        self._lock = threading.Lock()
        self._states: dict[str, SyncState] = {}
        self._checked_at: dict[str, float] = {}
        self._state_etags: dict[str, tuple[Optional[str], float]] = {}
        self._state_snapshots: dict[str, dict[str, Any]] = {}
        self._draft_etags: dict[tuple[str, str], tuple[Optional[str], float]] = {}
        self._translation_etags: dict[str, tuple[Optional[str], float]] = {}
        self._translation_key_locks: dict[str, threading.Lock] = {}
        self._version_delete_supported: Optional[bool] = None
        self._legacy_invites_scanned = False
        self.root.mkdir(parents=True, exist_ok=True)

    @classmethod
    def from_env(cls, root: Path, *, redis_url: Optional[str] = None) -> Optional[S3WorkspaceStore]:
        if (os.getenv("TINA_WORKSPACE_STORAGE") or "").strip().lower() != "s3":
            return None
        bucket = (os.getenv("TINA_S3_WORKSPACE_BUCKET") or "").strip()
        if not bucket:
            raise ValueError("TINA_WORKSPACE_STORAGE=s3 requires TINA_S3_WORKSPACE_BUCKET")
        import boto3
        from botocore.config import Config

        region = (os.getenv("AWS_REGION") or os.getenv("AWS_DEFAULT_REGION") or "us-east-1").strip()
        s3 = boto3.client("s3", region_name=region, config=Config(retries={"max_attempts": 4, "mode": "standard"}))
        return cls(
            s3=s3,
            bucket=bucket,
            root=root,
            kms_key_id=(os.getenv("TINA_S3_WORKSPACE_KMS_KEY_ID") or "").strip() or None,
            secrets_kms_key_id=(os.getenv("TINA_S3_SECRETS_KMS_KEY_ID") or "").strip() or None,
            redis_url=redis_url,
        )

    def _redis(self):
        if not self._redis_url:
            return None
        with self._lock:
            if self._redis_client is None:
                try:
                    import redis
                    self._redis_client = redis.from_url(
                        self._redis_url, decode_responses=True, socket_connect_timeout=1, socket_timeout=2,
                    )
                except Exception:  # noqa: BLE001
                    return None
            return self._redis_client

    @staticmethod
    def _lock_ttl_ms(timeout: float, ttl: Optional[float] = None) -> int:
        if ttl is not None:
            return max(5_000, int(ttl * 1000))
        return max(30_000, int(max(timeout, 0.0) * 1000) + 10_000)

    @staticmethod
    def _try_acquire_lock(client: Any, lock_key: str, token: str, *, ttl_ms: int = 30000) -> Optional[bool]:
        try:
            return bool(client.set(lock_key, token, nx=True, px=ttl_ms))
        except Exception:  # noqa: BLE001
            return None

    @staticmethod
    def _release_lock(client: Any, lock_key: str, token: str) -> None:
        try:
            script = (
                "if redis.call('get', KEYS[1]) == ARGV[1] then "
                "return redis.call('del', KEYS[1]) else return 0 end"
            )
            client.eval(script, 1, lock_key, token)
        except Exception:  # noqa: BLE001
            pass

    @contextlib.contextmanager
    def distributed_lock(self, key: str, *, timeout: float = 25.0, ttl: Optional[float] = None) -> Iterator[None]:
        """Cross-replica Valkey mutex — fails CLOSED (WorkspaceBusyError) on contention timeout."""
        client = self._redis()
        if client is None:
            yield
            return
        lock_key = f"tina:ws-lock:{key}"
        token = uuid.uuid4().hex
        ttl_ms = self._lock_ttl_ms(timeout, ttl)
        deadline = time.monotonic() + timeout
        acquired = False
        timed_out = False
        while time.monotonic() < deadline:
            status = self._try_acquire_lock(client, lock_key, token, ttl_ms=ttl_ms)
            if status is True:
                acquired = True
                break
            if status is None:
                break
            time.sleep(0.05)
        else:
            timed_out = True
        if timed_out and not acquired:
            log.warning("distributed_lock timeout key=%s timeout=%.1fs ttl_ms=%d", key, timeout, ttl_ms)
            raise WorkspaceBusyError(f"distributed lock busy after {timeout:.1f}s: {key}")
        try:
            yield
        finally:
            if acquired:
                self._release_lock(client, lock_key, token)

    @contextlib.asynccontextmanager
    async def async_distributed_lock(
        self, key: str, *, timeout: float = 25.0, ttl: Optional[float] = None,
    ) -> AsyncIterator[None]:
        """Non-blocking cross-replica Valkey mutex — fails CLOSED (WorkspaceBusyError) on timeout."""
        client = await asyncio.to_thread(self._redis)
        if client is None:
            yield
            return
        lock_key = f"tina:ws-lock:{key}"
        token = uuid.uuid4().hex
        ttl_ms = self._lock_ttl_ms(timeout, ttl)
        deadline = time.monotonic() + timeout
        acquired = False
        timed_out = False
        while time.monotonic() < deadline:
            acquire_task = asyncio.create_task(
                asyncio.to_thread(self._try_acquire_lock, client, lock_key, token, ttl_ms=ttl_ms),
            )
            try:
                status = await asyncio.shield(acquire_task)
            except asyncio.CancelledError:
                def _release_if_acquired(done: asyncio.Task[Optional[bool]]) -> None:
                    if not done.cancelled() and done.exception() is None and done.result() is True:
                        cleanup = asyncio.create_task(
                            asyncio.to_thread(self._release_lock, client, lock_key, token),
                        )
                        cleanup.add_done_callback(lambda t: t.exception() if not t.cancelled() else None)
                acquire_task.add_done_callback(_release_if_acquired)
                raise
            if status is True:
                acquired = True
                break
            if status is None:
                break
            await asyncio.sleep(0.05)
        else:
            timed_out = True
        if timed_out and not acquired:
            log.warning("async_distributed_lock timeout key=%s timeout=%.1fs ttl_ms=%d", key, timeout, ttl_ms)
            raise WorkspaceBusyError(f"distributed lock busy after {timeout:.1f}s: {key}")
        try:
            yield
        finally:
            if acquired:
                release_task = asyncio.create_task(
                    asyncio.to_thread(self._release_lock, client, lock_key, token),
                )
                try:
                    await asyncio.shield(release_task)
                except asyncio.CancelledError:
                    release_task.add_done_callback(lambda t: t.exception() if not t.cancelled() else None)
                    raise

    # ── attach state.json sync ────────────────────────────────────────────────

    def _state_file(self, subject: str) -> Path:
        return self.root / "_attached" / subject / "state.json"

    def sync_attach_state(self, subject: str, *, force: bool = False) -> None:
        if not subject or not subject.isdecimal():
            return
        s3_key = f"users/{subject}/attached/state.json"
        now = time.monotonic()
        with self._lock:
            cached_etag, checked = self._state_etags.get(subject, (None, 0.0))
        if not force and (now - checked) < _HEAD_CHECK_TTL_SEC:
            return
        try:
            get_kwargs: dict[str, Any] = {"Bucket": self.bucket, "Key": s3_key}
            if cached_etag and self._state_file(subject).exists():
                get_kwargs["IfNoneMatch"] = cached_etag
            resp = self.s3.get_object(**get_kwargs)
            body = resp["Body"].read()
            etag = resp.get("ETag")
            dest = self._state_file(subject)
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_suffix(f".{uuid.uuid4().hex[:8]}.tmp")
            try:
                tmp.write_bytes(body)
                os.replace(tmp, dest)
            finally:
                if tmp.exists():
                    tmp.unlink(missing_ok=True)
            parsed_snap: Optional[dict[str, Any]] = None
            try:
                doc = json.loads(body.decode("utf-8"))
                if isinstance(doc, dict):
                    parsed_snap = doc
            except (UnicodeDecodeError, ValueError):
                pass
            with self._lock:
                self._state_etags[subject] = (etag, time.monotonic())
                if parsed_snap is not None:
                    self._state_snapshots[subject] = parsed_snap
        except Exception as exc:
            code, status = _s3_error_code(exc)
            if status == 304 or code == "304":
                with self._lock:
                    self._state_etags[subject] = (cached_etag, time.monotonic())
                return
            if _is_not_found(exc):
                with self._lock:
                    self._state_etags[subject] = (None, time.monotonic())
                    self._state_snapshots.pop(subject, None)
                return
            raise

    @staticmethod
    def _atomic_write_bytes(dest: Path, raw: bytes) -> None:
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_suffix(f".{uuid.uuid4().hex[:8]}.tmp")
        try:
            tmp.write_bytes(raw)
            os.replace(tmp, dest)
        finally:
            if tmp.exists():
                tmp.unlink(missing_ok=True)

    @staticmethod
    def _merge_attach_state(
        base: Optional[dict[str, Any]],
        local: dict[str, Any],
        remote: dict[str, Any],
    ) -> dict[str, Any]:
        """Three-way merge attach ``state.json`` on S3 CAS 412 so concurrent replicas keep disjoint slots."""
        merged = dict(remote)
        remote_slots = remote.get("slots") if isinstance(remote.get("slots"), dict) else {}
        local_slots = local.get("slots") if isinstance(local.get("slots"), dict) else {}
        if isinstance(base, dict):
            base_slots = base.get("slots") if isinstance(base.get("slots"), dict) else {}
            removed = set(base_slots) - set(local_slots)
            merged_slots = {k: v for k, v in remote_slots.items() if k not in removed}
            for k, v in local_slots.items():
                if k not in base_slots or base_slots[k] != v:
                    merged_slots[k] = v
            if merged_slots or "slots" in local or "slots" in remote:
                merged["slots"] = merged_slots
            if isinstance(local.get("active_set"), list) and isinstance(remote.get("active_set"), list):
                base_as = base.get("active_set") if isinstance(base.get("active_set"), list) else []
                removed_as = set(base_as) - set(local["active_set"])
                merged_as = [s for s in remote["active_set"] if s not in removed_as]
                for s in local["active_set"]:
                    if s not in base_as and s not in merged_as:
                        merged_as.append(s)
                merged["active_set"] = merged_as
            for k, v in local.items():
                if k in ("slots", "active_set"):
                    continue
                if base.get(k) != v:
                    merged[k] = v
        else:
            merged_slots = dict(remote_slots)
            merged_slots.update(local_slots)
            if merged_slots or "slots" in local or "slots" in remote:
                merged["slots"] = merged_slots
            for k, v in local.items():
                if k != "slots":
                    merged[k] = v
        return merged

    def push_attach_state(self, subject: str) -> None:
        if not subject or not subject.isdecimal():
            return
        src = self._state_file(subject)
        if not src.exists():
            return
        s3_key = f"users/{subject}/attached/state.json"
        for attempt in range(_MAX_STATE_CAS):
            body = src.read_bytes()
            with self._lock:
                cached_etag, _ = self._state_etags.get(subject, (None, 0.0))
                base_snap = self._state_snapshots.get(subject)
            put_kwargs: dict[str, Any] = {
                "Bucket": self.bucket,
                "Key": s3_key,
                "Body": body,
                "ContentType": "application/json",
                **_kms_kwargs(self.kms_key_id),
            }
            if cached_etag is None:
                put_kwargs["IfNoneMatch"] = "*"
            else:
                put_kwargs["IfMatch"] = cached_etag
            try:
                resp = self.s3.put_object(**put_kwargs)
                parsed_doc: Optional[dict[str, Any]] = None
                try:
                    doc = json.loads(body.decode("utf-8"))
                    if isinstance(doc, dict):
                        parsed_doc = doc
                except (UnicodeDecodeError, ValueError):
                    pass
                with self._lock:
                    self._state_etags[subject] = (resp.get("ETag"), time.monotonic())
                    if parsed_doc is not None:
                        self._state_snapshots[subject] = parsed_doc
                return
            except Exception as exc:
                if not _is_precondition_failed(exc) or attempt == _MAX_STATE_CAS - 1:
                    raise
                log.info("S3 CAS conflict on attach state %s (attempt %d/%d) — merging",
                         subject, attempt + 1, _MAX_STATE_CAS)
                remote_resp = self.s3.get_object(Bucket=self.bucket, Key=s3_key)
                remote_etag = remote_resp.get("ETag")
                remote_raw = remote_resp["Body"].read()
                if remote_raw == body:
                    try:
                        same_doc = json.loads(remote_raw.decode("utf-8"))
                    except (UnicodeDecodeError, ValueError):
                        same_doc = None
                    with self._lock:
                        self._state_etags[subject] = (remote_etag, time.monotonic())
                        if isinstance(same_doc, dict):
                            self._state_snapshots[subject] = same_doc
                    return
                try:
                    local_doc = json.loads(body.decode("utf-8"))
                    remote_doc = json.loads(remote_raw.decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    local_doc, remote_doc = None, None
                if isinstance(local_doc, dict) and isinstance(remote_doc, dict):
                    merged = self._merge_attach_state(base_snap, local_doc, remote_doc)
                    self._atomic_write_bytes(src, json.dumps(merged, indent=2, sort_keys=True).encode("utf-8"))
                    with self._lock:
                        self._state_snapshots[subject] = remote_doc
                with self._lock:
                    self._state_etags[subject] = (remote_etag, time.monotonic())
                time.sleep(0.03 * (attempt + 1))

    # ── post-meeting draft latest.json sync ──────────────────────────────────

    def _post_meeting_draft_key(self, subject: str, meeting_id: int | str) -> Optional[str]:
        mid = str(meeting_id).strip()
        if not subject or not subject.isdecimal() or not mid or not mid.isdecimal():
            return None
        return f"_post-meeting-drafts/{subject}/{mid}/latest.json"

    def sync_post_meeting_draft(
        self,
        subject: str,
        meeting_id: int | str,
        dest: Path,
        *,
        force: bool = False,
    ) -> None:
        """Pull owner-scoped post-meeting draft state from KMS-encrypted S3 into local cache."""
        s3_key = self._post_meeting_draft_key(subject, meeting_id)
        if s3_key is None:
            return
        cache_key = (subject, str(meeting_id).strip())
        now = time.monotonic()
        with self._lock:
            cached_etag, checked = self._draft_etags.get(cache_key, (None, 0.0))
        if not force and dest.exists() and (now - checked) < _HEAD_CHECK_TTL_SEC:
            return
        try:
            get_kwargs: dict[str, Any] = {"Bucket": self.bucket, "Key": s3_key}
            if cached_etag and dest.exists():
                get_kwargs["IfNoneMatch"] = cached_etag
            resp = self.s3.get_object(**get_kwargs)
            body = resp["Body"].read()
            etag = resp.get("ETag")
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_suffix(f".{uuid.uuid4().hex[:8]}.tmp")
            try:
                tmp.write_bytes(body)
                os.replace(tmp, dest)
            finally:
                if tmp.exists():
                    tmp.unlink(missing_ok=True)
            with self._lock:
                self._draft_etags[cache_key] = (etag, time.monotonic())
        except Exception as exc:
            code, status = _s3_error_code(exc)
            if status == 304 or code == "304":
                with self._lock:
                    self._draft_etags[cache_key] = (cached_etag, time.monotonic())
                return
            if _is_not_found(exc):
                with self._lock:
                    self._draft_etags[cache_key] = (None, time.monotonic())
                return
            raise

    @staticmethod
    def _remote_draft_supersedes(local_doc: dict[str, Any], remote_doc: dict[str, Any]) -> bool:
        """True if remote ``latest.json`` represents a newer job or already-terminal state for the same job."""
        local_id = local_doc.get("id")
        remote_id = remote_doc.get("id")
        if local_id and remote_id and local_id == remote_id:
            return local_doc.get("status") == "running" and remote_doc.get("status") in ("completed", "failed")
        local_exp = local_doc.get("expires_at")
        remote_exp = remote_doc.get("expires_at")
        if isinstance(local_exp, (int, float)) and isinstance(remote_exp, (int, float)):
            return remote_exp > local_exp
        return False

    def push_post_meeting_draft(self, subject: str, meeting_id: int | str, src: Path) -> None:
        """Persist owner-scoped post-meeting draft state durably to KMS-encrypted S3 with CAS IfMatch."""
        s3_key = self._post_meeting_draft_key(subject, meeting_id)
        if s3_key is None or not src.exists():
            return
        cache_key = (subject, str(meeting_id).strip())
        for attempt in range(_MAX_STATE_CAS):
            body = src.read_bytes()
            with self._lock:
                cached_etag, _ = self._draft_etags.get(cache_key, (None, 0.0))
            put_kwargs: dict[str, Any] = {
                "Bucket": self.bucket,
                "Key": s3_key,
                "Body": body,
                "ContentType": "application/json",
                **_kms_kwargs(self.kms_key_id),
            }
            if cached_etag is None:
                put_kwargs["IfNoneMatch"] = "*"
            else:
                put_kwargs["IfMatch"] = cached_etag
            try:
                resp = self.s3.put_object(**put_kwargs)
                with self._lock:
                    self._draft_etags[cache_key] = (resp.get("ETag"), time.monotonic())
                return
            except Exception as exc:
                if not _is_precondition_failed(exc) or attempt == _MAX_STATE_CAS - 1:
                    raise
                log.info("S3 CAS conflict on post-meeting draft %s/%s (attempt %d/%d)",
                         subject, meeting_id, attempt + 1, _MAX_STATE_CAS)
                remote_resp = self.s3.get_object(Bucket=self.bucket, Key=s3_key)
                remote_etag = remote_resp.get("ETag")
                remote_raw = remote_resp["Body"].read()
                if remote_raw == body:
                    with self._lock:
                        self._draft_etags[cache_key] = (remote_etag, time.monotonic())
                    return
                try:
                    local_doc = json.loads(body.decode("utf-8"))
                    remote_doc = json.loads(remote_raw.decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    local_doc, remote_doc = None, None
                if isinstance(local_doc, dict) and isinstance(remote_doc, dict):
                    if self._remote_draft_supersedes(local_doc, remote_doc):
                        self._atomic_write_bytes(src, remote_raw)
                        with self._lock:
                            self._draft_etags[cache_key] = (remote_etag, time.monotonic())
                        return
                with self._lock:
                    self._draft_etags[cache_key] = (remote_etag, time.monotonic())
                time.sleep(0.03 * (attempt + 1))

    # ── workspace directory sync ──────────────────────────────────────────────

    def ensure_synced(self, path: Path, *, force: bool = False) -> SyncState:
        prefix, kind = s3_prefix_for_mount(self.root, path)
        now = time.monotonic()
        with self._lock:
            cur = self._states.get(prefix)
            last_check = self._checked_at.get(prefix, 0.0)
        if not force and cur is not None and path.exists() and (now - last_check) < _HEAD_CHECK_TTL_SEC:
            return cur
        if cur is not None and path.exists():
            remote_etag = head_etag(self.s3, self.bucket, prefix)
            if remote_etag == cur.etag:
                with self._lock:
                    self._checked_at[prefix] = time.monotonic()
                return cur
        new_state, _changed = pull_workspace(self.s3, self.bucket, prefix, kind, path, current_state=cur)
        with self._lock:
            self._states[prefix] = new_state
            self._checked_at[prefix] = time.monotonic()
        return new_state

    def push_if_changed(self, path: Path, *, actor: str = "system", protect_policy: bool = False, force: bool = False) -> bool:
        prefix, kind = s3_prefix_for_mount(self.root, path)
        with self._lock:
            base = self._states.get(prefix) or SyncState(prefix=prefix, kind=kind)
        new_state, changed = push_workspace(
            self.s3, self.bucket, prefix, kind, path, base,
            actor=actor, kms_key_id=self.kms_key_id,
            protect_policy=protect_policy, force=force,
        )
        with self._lock:
            self._states[prefix] = new_state
            self._checked_at[prefix] = time.monotonic()
        if changed and new_state.has_routines and prefix.startswith("users/"):
            subj = prefix.split("/", 2)[1]
            self.mark_routine_subject(subj)
        if changed:
            self.prune_snapshots(
                prefix,
                active_key=new_state.bundle_key,
                active_rev=new_state.rev,
            )
        return changed

    # ── snapshot retention housekeeping ───────────────────────────────────────

    @staticmethod
    def _snapshot_rev(key: str) -> Optional[int]:
        match = _SNAPSHOT_REV_RE.search(key)
        return int(match.group(1)) if match else None

    @classmethod
    def _snapshot_sort_key(cls, obj: dict[str, Any]) -> tuple[int, int, float, str]:
        lm = obj.get("LastModified")
        ts = 0.0
        if lm is not None:
            try:
                ts = float(lm.timestamp())
            except Exception:  # noqa: BLE001
                ts = 0.0
        key = str(obj.get("Key") or "")
        rev = cls._snapshot_rev(key)
        # Prioritize CAS-enforced monotonic revision over S3 LastModified (1s granularity / clock skew / CopyObject).
        return (1, rev, ts, key) if rev is not None else (0, -1, ts, key)

    @staticmethod
    def _is_version_access_or_unsupported(exc: BaseException) -> bool:
        code, status = _s3_error_code(exc)
        return code in _VERSION_UNSUPPORTED_CODES or status in (403, 405, 501)

    def _list_snapshot_objects(self, snap_prefix: str) -> list[dict[str, Any]]:
        objs: list[dict[str, Any]] = []
        token: Optional[str] = None
        while True:
            kwargs: dict[str, Any] = {"Bucket": self.bucket, "Prefix": snap_prefix}
            if token:
                kwargs["ContinuationToken"] = token
            resp = self.s3.list_objects_v2(**kwargs)
            objs.extend(resp.get("Contents") or [])
            if not resp.get("IsTruncated"):
                break
            token = resp.get("NextContinuationToken")
            if not token:
                break
        return objs

    def _list_snapshot_versions(
        self, snap_prefix: str,
    ) -> Optional[tuple[list[dict[str, Any]], list[dict[str, Any]]]]:
        with self._lock:
            if self._version_delete_supported is False:
                return None
        list_versions = getattr(self.s3, "list_object_versions", None)
        if not callable(list_versions):
            with self._lock:
                self._version_delete_supported = False
            return None
        versions: list[dict[str, Any]] = []
        markers: list[dict[str, Any]] = []
        key_marker: Optional[str] = None
        ver_marker: Optional[str] = None
        while True:
            kwargs: dict[str, Any] = {"Bucket": self.bucket, "Prefix": snap_prefix}
            if key_marker:
                kwargs["KeyMarker"] = key_marker
            if ver_marker:
                kwargs["VersionIdMarker"] = ver_marker
            try:
                resp = list_versions(**kwargs)
            except Exception as exc:  # noqa: BLE001
                if self._is_version_access_or_unsupported(exc):
                    with self._lock:
                        self._version_delete_supported = False
                    log.debug("S3 list_object_versions unavailable for %s: %s", snap_prefix, type(exc).__name__)
                    return None
                raise
            versions.extend(resp.get("Versions") or [])
            markers.extend(resp.get("DeleteMarkers") or [])
            if not resp.get("IsTruncated"):
                break
            key_marker = resp.get("NextKeyMarker")
            ver_marker = resp.get("NextVersionIdMarker")
            if not key_marker:
                break
        return versions, markers

    def _delete_keyless_targets(self, keys: list[str]) -> int:
        unique_keys = list(dict.fromkeys(k for k in keys if k))
        if not unique_keys:
            return 0
        delete_batch = getattr(self.s3, "delete_objects", None)
        deleted = 0
        for i in range(0, len(unique_keys), 500):
            chunk = [{"Key": k} for k in unique_keys[i : i + 500]]
            if callable(delete_batch):
                resp = delete_batch(Bucket=self.bucket, Delete={"Objects": chunk, "Quiet": True})
                errs = resp.get("Errors") or []
                deleted += len(chunk) - len(errs)
                if errs:
                    log.warning(
                        "S3 snapshot retention partial delete errors (%d/%d), sample=%s",
                        len(errs), len(chunk), errs[:2],
                    )
            else:
                for entry in chunk:
                    self.s3.delete_object(Bucket=self.bucket, **entry)
                    deleted += 1
        return deleted

    def _delete_snapshot_targets(
        self,
        versioned_targets: list[dict[str, str]],
        *,
        keyless_keys: list[str],
        allowed_keyless: Optional[set[str]] = None,
    ) -> int:
        if not versioned_targets and not keyless_keys:
            return 0
        delete_batch = getattr(self.s3, "delete_objects", None)
        deleted = 0
        pending_keyless: list[str] = list(keyless_keys)

        def _append_keyless(keys_iter) -> None:
            for k in keys_iter:
                if k and (allowed_keyless is None or k in allowed_keyless):
                    pending_keyless.append(k)

        for i in range(0, len(versioned_targets), 500):
            chunk = versioned_targets[i : i + 500]
            try:
                if callable(delete_batch):
                    resp = delete_batch(Bucket=self.bucket, Delete={"Objects": chunk, "Quiet": True})
                    errs = resp.get("Errors") or []
                    deleted += len(chunk) - len(errs)
                    if errs:
                        denied_keys: list[str] = []
                        other_errs: list[dict[str, Any]] = []
                        for err in errs:
                            if err.get("Code") in _VERSION_UNSUPPORTED_CODES and err.get("Key"):
                                denied_keys.append(str(err["Key"]))
                            else:
                                other_errs.append(err)
                        if denied_keys:
                            with self._lock:
                                self._version_delete_supported = False
                            _append_keyless(denied_keys)
                            _append_keyless(t["Key"] for t in versioned_targets[i + 500 :])
                            if other_errs:
                                log.warning(
                                    "S3 snapshot retention partial delete errors (%d/%d), sample=%s",
                                    len(other_errs), len(chunk), other_errs[:2],
                                )
                            break
                        if other_errs:
                            log.warning(
                                "S3 snapshot retention partial delete errors (%d/%d), sample=%s",
                                len(other_errs), len(chunk), other_errs[:2],
                            )
                else:
                    for j, entry in enumerate(chunk):
                        try:
                            self.s3.delete_object(Bucket=self.bucket, **entry)
                            deleted += 1
                        except Exception as exc:  # noqa: BLE001
                            if self._is_version_access_or_unsupported(exc):
                                with self._lock:
                                    self._version_delete_supported = False
                                _append_keyless(t["Key"] for t in versioned_targets[i + j :])
                                return deleted + self._delete_keyless_targets(pending_keyless)
                            raise
            except Exception as exc:  # noqa: BLE001
                if self._is_version_access_or_unsupported(exc):
                    with self._lock:
                        self._version_delete_supported = False
                    log.debug("S3 versioned delete unavailable; falling back to delete_object by key")
                    _append_keyless(t["Key"] for t in versioned_targets[i:])
                    break
                raise
        return deleted + self._delete_keyless_targets(pending_keyless)

    def prune_snapshots(
        self,
        prefix: str,
        *,
        keep: Optional[int] = None,
        active_key: Optional[str] = None,
        active_rev: Optional[int] = None,
    ) -> int:
        """Delete old snapshot bundles under ``<prefix>/snapshots/``, keeping the newest ``keep``.

        Best-effort housekeeping called by ``agent-api`` only (workers/sidecars are IAM-denied
        ``s3:DeleteObject*``). Always pins ``head.json``'s ``bundle_key`` and any snapshot with
        ``rev > active_rev`` so concurrent in-flight uploads are never removed. Covers every
        workspace prefix pushed through ``push_if_changed`` (git bundles use ``--all``, so
        keeping the newest ``keep`` snapshots preserves full git commit history).
        """
        keep_n = self.snapshot_retention if keep is None else max(0, int(keep))
        clean_prefix = prefix.strip("/")
        if keep_n <= 0 or not clean_prefix or ".." in clean_prefix.split("/"):
            return 0
        snap_prefix = f"{clean_prefix}/snapshots/"
        try:
            pinned_key = active_key
            pinned_rev = active_rev
            if not pinned_key or not pinned_key.startswith(snap_prefix):
                try:
                    head_resp = self.s3.get_object(Bucket=self.bucket, Key=f"{clean_prefix}/head.json")
                    head_doc = json.loads(head_resp["Body"].read().decode("utf-8"))
                except Exception as exc:  # noqa: BLE001
                    if _is_not_found(exc):
                        return 0
                    log.warning("S3 snapshot retention skipped for %s (head unreadable): %s", clean_prefix, type(exc).__name__)
                    return 0
                pinned_key = str(head_doc.get("bundle_key") or "")
                if not pinned_key.startswith(snap_prefix):
                    return 0
                head_rev = int(head_doc.get("rev") or 0) or None
                if head_rev is not None:
                    pinned_rev = head_rev if pinned_rev is None else max(pinned_rev, head_rev)
            if pinned_rev is None:
                pinned_rev = self._snapshot_rev(pinned_key)

            objs = self._list_snapshot_objects(snap_prefix)
            if len(objs) <= keep_n:
                return 0
            objs_sorted = sorted(objs, key=self._snapshot_sort_key, reverse=True)
            keep_keys = {str(o["Key"]) for o in objs_sorted[:keep_n] if o.get("Key")}
            keep_keys.add(pinned_key)

            def _is_protected(key: str) -> bool:
                if key in keep_keys:
                    return True
                if pinned_rev is not None:
                    rev = self._snapshot_rev(key)
                    if rev is not None and rev > pinned_rev:
                        return True
                return False

            del_keys = [
                str(o["Key"]) for o in objs_sorted
                if o.get("Key") and not _is_protected(str(o["Key"]))
            ]
            if not del_keys:
                return 0

            del_keys_set = set(del_keys)
            listed_keys = {str(o["Key"]) for o in objs_sorted if o.get("Key")}
            kept_count = sum(1 for k in listed_keys if _is_protected(k)) + (0 if pinned_key in listed_keys else 1)

            ver_info = self._list_snapshot_versions(snap_prefix)
            versioned_targets: list[dict[str, str]] = []
            keyless_keys: list[str] = []
            if ver_info is not None:
                versions, markers = ver_info
                # Only target live keys in del_keys_set or noncurrent versions / delete markers
                # for unprotected keys so a concurrent non-numeric upload after list_objects_v2 is never deleted.
                for entry in versions:
                    ek = str(entry.get("Key") or "")
                    vid = str(entry.get("VersionId") or "")
                    if not ek or not vid or _is_protected(ek):
                        continue
                    if ek in del_keys_set or entry.get("IsLatest") is False:
                        versioned_targets.append({"Key": ek, "VersionId": vid})
                for entry in markers:
                    ek = str(entry.get("Key") or "")
                    vid = str(entry.get("VersionId") or "")
                    if not ek or not vid or _is_protected(ek):
                        continue
                    versioned_targets.append({"Key": ek, "VersionId": vid})
                covered_keys = {t["Key"] for t in versioned_targets}
                keyless_keys = [k for k in del_keys if k not in covered_keys]
            else:
                keyless_keys = del_keys

            deleted = self._delete_snapshot_targets(
                versioned_targets, keyless_keys=keyless_keys, allowed_keyless=del_keys_set,
            )
            if deleted > 0:
                log.info(
                    "S3 snapshot retention %s: deleted %d old snapshot entry(ies) (kept %d)",
                    clean_prefix, deleted, kept_count,
                )
            return deleted
        except Exception as exc:  # noqa: BLE001
            log.warning("S3 snapshot retention skipped for %s: %s", clean_prefix, type(exc).__name__)
            return 0

    def sync_subject_workspaces(self, subject: str, *, memberships: Optional[list[dict]] = None,
                                include_system: bool = False, force: bool = False) -> None:
        if not subject or not subject.isdecimal():
            return
        self.sync_attach_state(subject, force=force)
        paths: list[Path] = [self.root / subject]
        if include_system:
            paths.append(self.root / "_system" / subject)
        state_file = self._state_file(subject)
        if state_file.exists():
            try:
                data = json.loads(state_file.read_text(encoding="utf-8"))
                for slug in (data.get("slots") or {}).keys():
                    if slug and slug not in ("seed", "seed-prev"):
                        paths.append(self.root / "_attached" / subject / slug)
            except (OSError, ValueError):
                pass
        for entry in memberships or []:
            ws_id = (entry.get("workspace_id") or "").strip() if isinstance(entry, dict) else ""
            if ws_id and not ws_id.startswith(".") and not ws_id.startswith("_") and not ws_id.isdecimal():
                paths.append(self.root / ws_id)
        for p in dict.fromkeys(paths):
            try:
                self.ensure_synced(p, force=force)
            except Exception:  # noqa: BLE001
                log.debug("skipping sync for %s", p, exc_info=True)

    # ── O(1) invite index on S3 ───────────────────────────────────────────────

    def record_invite_index(self, token_hash: str, workspace_id: str) -> None:
        self.s3.put_object(
            Bucket=self.bucket,
            Key=f"_invites/{token_hash}.json",
            Body=json.dumps({"workspace_id": workspace_id}).encode("utf-8"),
            ContentType="application/json",
            **_kms_kwargs(self.kms_key_id),
        )

    def sync_invite_target(self, token_hash: str, *, allow_legacy_scan: bool = False) -> Optional[str]:
        if (
            not isinstance(token_hash, str)
            or len(token_hash) != 64
            or any(ch not in "0123456789abcdef" for ch in token_hash)
        ):
            return None
        try:
            resp = self.s3.get_object(Bucket=self.bucket, Key=f"_invites/{token_hash}.json")
            wid = str(json.loads(resp["Body"].read().decode("utf-8")).get("workspace_id") or "").strip()
            if (
                wid
                and "/" not in wid
                and "\\" not in wid
                and not wid.startswith((".", "_"))
                and not wid.isdecimal()
            ):
                self.ensure_synced(self.root / wid, force=True)
                return wid
            return None
        except Exception as exc:
            if not _is_not_found(exc):
                raise
        # Never fan out across all tenants' shared/* prefixes on unauthenticated preview misses.
        if not allow_legacy_scan:
            return None
        with self._lock:
            if self._legacy_invites_scanned:
                return None
            self._legacy_invites_scanned = True
        for wid in self.list_shared_workspaces():
            self.ensure_synced(self.root / wid, force=False)
        return None

    def list_shared_workspaces(self) -> list[str]:
        found: list[str] = []
        token: Optional[str] = None
        while True:
            kwargs: dict[str, Any] = {"Bucket": self.bucket, "Prefix": "shared/", "Delimiter": "/"}
            if token:
                kwargs["ContinuationToken"] = token
            page = self.s3.list_objects_v2(**kwargs)
            for cp in page.get("CommonPrefixes", []):
                parts = cp["Prefix"].strip("/").split("/")
                if len(parts) == 2 and parts[1]:
                    found.append(parts[1])
            token = page.get("NextContinuationToken")
            if not token:
                break
        return sorted(found)

    def list_user_subjects(self) -> list[str]:
        found: list[str] = []
        token: Optional[str] = None
        while True:
            kwargs: dict[str, Any] = {"Bucket": self.bucket, "Prefix": "users/", "Delimiter": "/"}
            if token:
                kwargs["ContinuationToken"] = token
            page = self.s3.list_objects_v2(**kwargs)
            for cp in page.get("CommonPrefixes", []):
                parts = cp["Prefix"].strip("/").split("/")
                if len(parts) == 2 and parts[1].isdecimal():
                    found.append(parts[1])
            token = page.get("NextContinuationToken")
            if not token:
                break
        return sorted(found)

    def mark_routine_subject(self, subject: str) -> None:
        client = self._redis()
        if client is not None and subject.isdecimal():
            try:
                client.sadd("tina:routines:active_subjects", subject)
            except Exception:  # noqa: BLE001
                pass

    # ── secrets (GitHub PAT) ──────────────────────────────────────────────────

    def read_secret_token(self, subject: str) -> Optional[str]:
        try:
            resp = self.s3.get_object(Bucket=self.bucket, Key=f"secrets/users/{subject}/github.token")
            tok = resp["Body"].read().decode("utf-8").strip()
            return tok or None
        except Exception as exc:
            if _is_not_found(exc):
                return None
            raise

    def write_secret_token(self, subject: str, token: Optional[str]) -> bool:
        key = f"secrets/users/{subject}/github.token"
        tok = (token or "").strip()
        if not tok:
            try:
                self.s3.delete_object(Bucket=self.bucket, Key=key)
            except Exception:
                pass
            return False
        self.s3.put_object(
            Bucket=self.bucket,
            Key=key,
            Body=tok.encode("utf-8"),
            ContentType="text/plain",
            **_kms_kwargs(self.secrets_kms_key_id),
        )
        return True

    # ── one-time idempotent EFS -> S3 migration ───────────────────────────────

    def migrate_from_efs(self, efs_root: Path) -> dict[str, int]:
        """Idempotently mirror existing EFS workspaces/secrets to S3 (never overwrites existing S3 heads)."""
        counts = {"git": 0, "system": 0, "state": 0, "secrets": 0, "invites": 0, "skipped": 0}
        if not efs_root.is_dir():
            return counts

        def _migrate_tree(src: Path, prefix: str, kind: str) -> None:
            if head_etag(self.s3, self.bucket, prefix) is not None:
                counts["skipped"] += 1
                return
            try:
                _st, changed = push_workspace(
                    self.s3, self.bucket, prefix, kind, src,
                    SyncState(prefix=prefix, kind=kind),
                    actor="efs-migration", kms_key_id=self.kms_key_id,
                    protect_policy=False, force=True,
                )
                if changed:
                    counts["system" if kind == "tar" else "git"] += 1
            except Exception as exc:
                if _is_precondition_failed(exc):
                    counts["skipped"] += 1
                else:
                    log.exception("EFS->S3 migration failed for %s (%s)", src, prefix)

        # 1. Top-level numeric homes + shared workspaces
        for child in sorted(efs_root.iterdir()):
            if not child.is_dir() or child.is_symlink():
                continue
            name = child.name
            if name.startswith(".") or name in ("_system", "_attached", "_global"):
                continue
            if name.isdecimal():
                if (child / ".git").exists():
                    _migrate_tree(child, f"users/{name}/home", "git")
            else:
                if (child / ".git").exists():
                    _migrate_tree(child, f"shared/{name}", "git")
                    # Index existing invites for O(1) lookup
                    inv_file = child / "policy" / "invites.json"
                    if inv_file.is_file():
                        try:
                            for rec in json.loads(inv_file.read_text(encoding="utf-8")):
                                if isinstance(rec, dict) and rec.get("hash"):
                                    self.record_invite_index(str(rec["hash"]), name)
                                    counts["invites"] += 1
                        except (OSError, ValueError):
                            pass

        # 2. _system/<uid> (and fallback .system/<uid>)
        for sys_dir_name in ("_system", ".system"):
            sroot = efs_root / sys_dir_name
            if sroot.is_dir() and not sroot.is_symlink():
                for child in sorted(sroot.iterdir()):
                    if child.is_dir() and not child.is_symlink() and child.name.isdecimal():
                        _migrate_tree(child, f"users/{child.name}/system", "tar")

        # 3. _attached/<uid> (and fallback .attached/<uid>) state.json + slots
        for att_dir_name in ("_attached", ".attached"):
            aroot = efs_root / att_dir_name
            if aroot.is_dir() and not aroot.is_symlink():
                for subj_dir in sorted(aroot.iterdir()):
                    if not subj_dir.is_dir() or subj_dir.is_symlink() or not subj_dir.name.isdecimal():
                        continue
                    uid = subj_dir.name
                    st_file = subj_dir / "state.json"
                    if st_file.is_file():
                        s3_key = f"users/{uid}/attached/state.json"
                        try:
                            self.s3.put_object(
                                Bucket=self.bucket, Key=s3_key, Body=st_file.read_bytes(),
                                ContentType="application/json", IfNoneMatch="*",
                                **_kms_kwargs(self.kms_key_id),
                            )
                            counts["state"] += 1
                        except Exception as exc:
                            if _is_precondition_failed(exc):
                                counts["skipped"] += 1
                            else:
                                raise
                    for slot in sorted(subj_dir.iterdir()):
                        if slot.is_dir() and not slot.is_symlink() and not slot.name.startswith(".") and (slot / ".git").exists():
                            _migrate_tree(slot, f"users/{uid}/attached/slots/{slot.name}", "git")

        # 4. .secrets/<uid>.ghtoken -> secrets/users/<uid>/github.token (KMS Secrets Key)
        sec_root = efs_root / ".secrets"
        if sec_root.is_dir() and not sec_root.is_symlink():
            for f in sorted(sec_root.glob("*.ghtoken")):
                uid = f.name[:-len(".ghtoken")]
                if not uid.isdecimal():
                    continue
                if self.read_secret_token(uid) is None:
                    tok = f.read_text(encoding="utf-8").strip()
                    if tok:
                        self.write_secret_token(uid, tok)
                        counts["secrets"] += 1
                else:
                    counts["skipped"] += 1

        log.info("EFS->S3 migration summary: %s", counts)
        return counts

    def compact_bloated_system_snapshots(
        self,
        threshold_bytes: int = 5_000_000,
        *,
        keep: Optional[int] = None,
    ) -> dict[str, int]:
        """Atomically strip excluded CLI caches from any oversized users/*/system tarball on S3."""
        import tempfile

        summary = {"checked": 0, "compacted": 0, "skipped": 0, "bytes_saved": 0, "pruned": 0}
        for uid in self.list_user_subjects():
            prefix = f"users/{uid}/system"
            head_key = f"{prefix}/head.json"
            try:
                resp = self.s3.get_object(Bucket=self.bucket, Key=head_key)
            except Exception as exc:
                if _is_not_found(exc):
                    continue
                raise
            summary["checked"] += 1
            etag = resp.get("ETag")
            head = json.loads(resp["Body"].read().decode("utf-8"))
            old_bytes = int(head.get("bundle_bytes") or 0)
            bundle_key = head.get("bundle_key")
            head_rev = int(head.get("rev") or 0) or None
            if head.get("kind") != "tar" or old_bytes <= threshold_bytes:
                summary["skipped"] += 1
                if head.get("kind") == "tar" and bundle_key:
                    summary["pruned"] += self.prune_snapshots(
                        prefix, keep=keep, active_key=bundle_key, active_rev=head_rev,
                    )
                continue
            if not bundle_key:
                summary["skipped"] += 1
                continue
            with tempfile.TemporaryDirectory(prefix="tina-sys-compact-") as td:
                archive = Path(td) / "old.tar.gz"
                staged = Path(td) / "clean"
                obj = self.s3.get_object(Bucket=self.bucket, Key=bundle_key)
                with archive.open("wb") as out:
                    for chunk in iter(lambda: obj["Body"].read(256 * 1024), b""):
                        out.write(chunk)
                _safe_extract_tar(archive, staged)
                cur_state = SyncState(
                    prefix=prefix,
                    kind="tar",
                    rev=int(head.get("rev") or 0),
                    etag=etag,
                    head_sha=head.get("head_sha"),
                )
                try:
                    new_state, changed = push_workspace(
                        self.s3, self.bucket, prefix, "tar", staged, cur_state,
                        actor="system-compact", kms_key_id=self.kms_key_id,
                        protect_policy=False, force=True, tmp_dir=Path(td),
                    )
                    if changed:
                        new_head = json.loads(
                            self.s3.get_object(Bucket=self.bucket, Key=head_key)["Body"].read().decode("utf-8")
                        )
                        new_bytes = int(new_head.get("bundle_bytes") or 0)
                        saved = max(0, old_bytes - new_bytes)
                        summary["compacted"] += 1
                        summary["bytes_saved"] += saved
                        log.info(
                            "S3 system compaction %s: %d -> %d bytes (rev %d)",
                            prefix, old_bytes, new_bytes, new_state.rev,
                        )
                        summary["pruned"] += self.prune_snapshots(
                            prefix, keep=keep, active_key=new_head.get("bundle_key"), active_rev=new_state.rev,
                        )
                    else:
                        summary["pruned"] += self.prune_snapshots(
                            prefix, keep=keep, active_key=bundle_key, active_rev=head_rev,
                        )
                except Exception as exc:
                    if _is_precondition_failed(exc):
                        summary["skipped"] += 1
                    else:
                        log.warning("S3 system compaction skipped for %s", prefix, exc_info=True)
        log.info("S3 system compaction summary: %s", summary)
        return summary

    # ── durable live-translation & Word List S3 persistence ───────────────────

    @staticmethod
    def _safe_translation_subject(subject: str) -> Optional[str]:
        s = str(subject or "").strip()
        if not s or len(s) > 128 or ".." in s or "/" in s or "\\" in s:
            return None
        if not all(c.isalnum() or c in "._:@-" for c in s):
            return None
        return s

    def _translation_glossary_key(self, subject: str) -> Optional[str]:
        safe = self._safe_translation_subject(subject)
        return f"users/{safe}/translation/glossary.json" if safe else None

    def _meeting_translation_key(self, subject: str, meeting_id: int | str, lang: str) -> Optional[str]:
        safe = self._safe_translation_subject(subject)
        mid = str(meeting_id).strip()
        clean_lang = str(lang or "en").strip().lower()
        if not safe or not mid.isdecimal() or clean_lang not in ("en", "vi"):
            return None
        return f"users/{safe}/translation/meetings/{mid}/{clean_lang}.json"

    def load_translation_glossary(self, subject: str, *, force: bool = False) -> Optional[dict[str, Any]]:
        """Pull owner-scoped Word List from KMS-encrypted S3 (returns None if unchanged/not found)."""
        s3_key = self._translation_glossary_key(subject)
        if s3_key is None:
            return None
        now = time.monotonic()
        with self._lock:
            cached_etag, checked = self._translation_etags.get(s3_key, (None, 0.0))
        if not force and checked > 0.0 and (now - checked) < _HEAD_CHECK_TTL_SEC:
            return None
        try:
            get_kwargs: dict[str, Any] = {"Bucket": self.bucket, "Key": s3_key}
            if cached_etag:
                get_kwargs["IfNoneMatch"] = cached_etag
            resp = self.s3.get_object(**get_kwargs)
            body = resp["Body"].read()
            etag = resp.get("ETag")
            doc = json.loads(body.decode("utf-8"))
            with self._lock:
                self._translation_etags[s3_key] = (etag, time.monotonic())
            return doc if isinstance(doc, dict) else None
        except Exception as exc:
            code, status = _s3_error_code(exc)
            if status == 304 or code == "304":
                with self._lock:
                    self._translation_etags[s3_key] = (cached_etag, time.monotonic())
                return None
            if _is_not_found(exc):
                with self._lock:
                    self._translation_etags[s3_key] = (None, time.monotonic())
                return None
            log.warning("S3 translation glossary load skipped key=%s error=%s", s3_key, type(exc).__name__)
            return None

    def _translation_lock(self, s3_key: str) -> threading.Lock:
        import zlib

        with self._lock:
            stripes = getattr(self, "_translation_lock_stripes", None)
            if stripes is None:
                stripes = [threading.Lock() for _ in range(256)]
                self._translation_lock_stripes = stripes
        return stripes[zlib.crc32(s3_key.encode("utf-8")) & 255]

    def _set_translation_etag_locked(self, s3_key: str, etag: Optional[str]) -> None:
        if len(self._translation_etags) > 2048 and s3_key not in self._translation_etags:
            oldest = sorted(self._translation_etags.items(), key=lambda kv: kv[1][1])[:512]
            for k, _ in oldest:
                self._translation_etags.pop(k, None)
        self._translation_etags[s3_key] = (etag, time.monotonic())

    def save_translation_glossary(
        self,
        subject: str,
        terms: list[str],
        updated_at: float,
        *,
        merge_terms: list[str] | None = None,
    ) -> list[str]:
        """Write-through owner-scoped Word List to KMS-encrypted S3 with CAS retry.

        When ``merge_terms`` is supplied (additive append), CAS conflicts reload remote terms
        and union them with ``merge_terms`` so concurrent appends across ECS tasks never drop terms.
        """
        from shared.translation_prompt import MAX_USER_GLOSSARY_TERMS, normalize_glossary_terms

        s3_key = self._translation_glossary_key(subject)
        current_terms = normalize_glossary_terms(list(terms), max_terms=MAX_USER_GLOSSARY_TERMS)
        if s3_key is None:
            return current_terms
        with self._translation_lock(s3_key):
            for attempt in range(_MAX_STATE_CAS):
                with self._lock:
                    cached_etag, _ = self._translation_etags.get(s3_key, (None, 0.0))
                payload = json.dumps(
                    {"version": 1, "terms": current_terms, "updated_at": float(updated_at)},
                    ensure_ascii=False,
                    separators=(",", ":"),
                ).encode("utf-8")
                put_kwargs: dict[str, Any] = {
                    "Bucket": self.bucket,
                    "Key": s3_key,
                    "Body": payload,
                    "ContentType": "application/json",
                    **_kms_kwargs(self.kms_key_id),
                }
                if cached_etag is None:
                    put_kwargs["IfNoneMatch"] = "*"
                else:
                    put_kwargs["IfMatch"] = cached_etag
                try:
                    resp = self.s3.put_object(**put_kwargs)
                    with self._lock:
                        self._set_translation_etag_locked(s3_key, resp.get("ETag"))
                    return current_terms
                except Exception as exc:
                    if not _is_precondition_failed(exc) or attempt == _MAX_STATE_CAS - 1:
                        log.warning("S3 translation glossary save skipped key=%s error=%s", s3_key, type(exc).__name__)
                        return current_terms
                    try:
                        remote_resp = self.s3.get_object(Bucket=self.bucket, Key=s3_key)
                        remote_etag = remote_resp.get("ETag")
                        remote_doc = json.loads(remote_resp["Body"].read().decode("utf-8"))
                        if merge_terms is not None and isinstance(remote_doc, dict) and isinstance(remote_doc.get("terms"), list):
                            current_terms = normalize_glossary_terms(
                                list(remote_doc["terms"]) + list(merge_terms),
                                max_terms=MAX_USER_GLOSSARY_TERMS,
                            )
                        with self._lock:
                            self._set_translation_etag_locked(s3_key, remote_etag)
                    except Exception as merge_exc:
                        if _is_not_found(merge_exc):
                            with self._lock:
                                self._set_translation_etag_locked(s3_key, None)
                        else:
                            log.warning("S3 translation glossary CAS reload failed key=%s error=%s", s3_key, type(merge_exc).__name__)
                            return current_terms
                    time.sleep(0.03 * (attempt + 1))
        return current_terms

    def load_meeting_translations(
        self, subject: str, meeting_id: int | str, lang: str = "en", *, force: bool = False,
    ) -> Optional[dict[str, dict[str, str]]]:
        """Pull finalized phrase translations for (owner, meeting, lang) from KMS-encrypted S3."""
        s3_key = self._meeting_translation_key(subject, meeting_id, lang)
        if s3_key is None:
            return None
        now = time.monotonic()
        with self._lock:
            cached_etag, checked = self._translation_etags.get(s3_key, (None, 0.0))
        if not force and checked > 0.0 and (now - checked) < _HEAD_CHECK_TTL_SEC:
            return None
        try:
            get_kwargs: dict[str, Any] = {"Bucket": self.bucket, "Key": s3_key}
            if cached_etag:
                get_kwargs["IfNoneMatch"] = cached_etag
            resp = self.s3.get_object(**get_kwargs)
            body = resp["Body"].read()
            etag = resp.get("ETag")
            doc = json.loads(body.decode("utf-8"))
            with self._lock:
                self._translation_etags[s3_key] = (etag, time.monotonic())
            entries = doc.get("entries") if isinstance(doc, dict) else None
            return entries if isinstance(entries, dict) else None
        except Exception as exc:
            code, status = _s3_error_code(exc)
            if status == 304 or code == "304":
                with self._lock:
                    self._translation_etags[s3_key] = (cached_etag, time.monotonic())
                return None
            if _is_not_found(exc):
                with self._lock:
                    self._translation_etags[s3_key] = (None, time.monotonic())
                return None
            log.warning("S3 meeting translations load skipped key=%s error=%s", s3_key, type(exc).__name__)
            return None

    def save_meeting_translations(
        self, subject: str, meeting_id: int | str, lang: str, entries: dict[str, dict[str, Any]],
    ) -> None:
        """Persist finalized phrase translations for (owner, meeting, lang) to KMS-encrypted S3 with CAS merge.

        Merges per-phrase using ``updated_at`` so stale rows from one ECS task never roll back a
        newer ``source_hash`` translation written by another task.
        """
        s3_key = self._meeting_translation_key(subject, meeting_id, lang)
        if s3_key is None or not entries:
            return

        def _norm_entry(val: Any) -> Optional[dict[str, Any]]:
            if not isinstance(val, dict) or not val.get("source_hash") or not val.get("translated"):
                return None
            raw_ts = val.get("updated_at")
            try:
                ts = float(raw_ts) if raw_ts is not None else 0.0
            except (TypeError, ValueError):
                ts = 0.0
            return {
                "source_hash": str(val["source_hash"]),
                "translated": str(val["translated"]),
                "updated_at": ts,
            }

        def _merge_maps(remote_map: dict[str, dict[str, Any]], local_map: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
            out = dict(remote_map)
            for k, loc in local_map.items():
                rem = out.get(k)
                if rem is None:
                    out[k] = loc
                elif float(loc.get("updated_at") or 0.0) >= float(rem.get("updated_at") or 0.0):
                    out[k] = loc
            return out

        local_entries: dict[str, dict[str, Any]] = {}
        for k, v in entries.items():
            norm = _norm_entry(v)
            if norm is not None:
                local_entries[str(k)] = norm
        if not local_entries:
            return
        merged = dict(local_entries)
        with self._translation_lock(s3_key):
            for attempt in range(_MAX_STATE_CAS):
                with self._lock:
                    cached_etag, _ = self._translation_etags.get(s3_key, (None, 0.0))
                payload = json.dumps(
                    {"version": 1, "lang": lang, "entries": merged, "updated_at": time.time()},
                    ensure_ascii=False,
                    separators=(",", ":"),
                ).encode("utf-8")
                put_kwargs: dict[str, Any] = {
                    "Bucket": self.bucket,
                    "Key": s3_key,
                    "Body": payload,
                    "ContentType": "application/json",
                    **_kms_kwargs(self.kms_key_id),
                }
                if cached_etag is None:
                    put_kwargs["IfNoneMatch"] = "*"
                else:
                    put_kwargs["IfMatch"] = cached_etag
                try:
                    resp = self.s3.put_object(**put_kwargs)
                    with self._lock:
                        self._set_translation_etag_locked(s3_key, resp.get("ETag"))
                    return
                except Exception as exc:
                    if not _is_precondition_failed(exc) or attempt == _MAX_STATE_CAS - 1:
                        log.warning("S3 meeting translations save skipped key=%s error=%s", s3_key, type(exc).__name__)
                        return
                    try:
                        remote_resp = self.s3.get_object(Bucket=self.bucket, Key=s3_key)
                        remote_etag = remote_resp.get("ETag")
                        remote_doc = json.loads(remote_resp["Body"].read().decode("utf-8"))
                        remote_entries = remote_doc.get("entries") if isinstance(remote_doc, dict) else None
                        if isinstance(remote_entries, dict):
                            remote_norm: dict[str, dict[str, Any]] = {}
                            for rk, rv in remote_entries.items():
                                norm = _norm_entry(rv)
                                if norm is not None:
                                    remote_norm[str(rk)] = norm
                            merged = _merge_maps(remote_norm, merged)
                        with self._lock:
                            self._set_translation_etag_locked(s3_key, remote_etag)
                    except Exception as merge_exc:
                        if _is_not_found(merge_exc):
                            with self._lock:
                                self._set_translation_etag_locked(s3_key, None)
                        else:
                            log.warning("S3 meeting translations CAS reload failed key=%s error=%s", s3_key, type(merge_exc).__name__)
                            return
                    time.sleep(0.03 * (attempt + 1))
