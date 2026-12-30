"""Open Knowledge Format (OKF) v0.3 frontmatter metadata, trust tiers, and lifecycle helpers.

Implements the consumer and producer rules from OKF v0.3:
- RFC 3339 timestamp parsing (`date-time` with offset or `full-date` as UTC midnight; naive
  date-times and out-of-range offsets are rejected; leap seconds `:60` are handled cleanly).
- Dynamic trust tier computation (`human-reviewed`, `machine-confirmed`, `unverified`) from
  `generated` and `verified` events (`verified.at >= generated.at` or `generated` absent),
  preserving sub-second precision.
- Lifecycle evaluation (`status`, `superseded_by`, `stale_after`) with fail-closed handling for
  unparseable `stale_after` values and dotfile/symlink/path-traversal-safe bundle path resolution.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
import os
from pathlib import Path
import posixpath
import re
import stat
from typing import Any, Literal
import unicodedata
from urllib.parse import unquote
import yaml

OKF_VERSION = "0.3"
OKF_SPEC_URL = "https://github.com/open-knowledge-format/open-knowledge-format"
KNOWN_LIFECYCLE_STATUSES = frozenset({"draft", "stable", "deprecated"})
RESERVED_OKF_FILENAMES = frozenset({"index.md", "log.md"})

TrustTier = Literal["human-reviewed", "machine-confirmed", "unverified"]
LifecycleStatus = Literal["draft", "stable", "deprecated", "unknown"]

_FRONTMATTER_RE = re.compile(r"\A---[ \t]*\n(?:(.*?)\n)??---[ \t]*(?:\n|\Z)", re.DOTALL)
_FULL_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$", re.ASCII)
_RFC3339_DATETIME_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$",
    re.ASCII,
)
_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
_URI_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")
_ENCODED_TRAVERSAL_RE = re.compile(r"%(?:2e|2f|5c)", re.IGNORECASE)
_UNSAFE_UNICODE_CATS = frozenset({"Cc", "Cf", "Zl", "Zp"})


def _has_unsafe_unicode(value: str) -> bool:
    return any(unicodedata.category(ch) in _UNSAFE_UNICODE_CATS for ch in value)


def parse_rfc3339(value: Any) -> datetime | None:
    """Parse an OKF v0.3 RFC 3339 timestamp (`date-time` with offset or `full-date`).

    Accepts quoted strings and YAML-native ``date``/``datetime`` objects.
    Naive ``datetime`` values (without offset/``Z``) and invalid offset minutes (e.g. ``+00:60``)
    are invalid per OKF v0.3 §5 and return ``None``. Leap seconds (``:60``) are accepted and
    clamped cleanly into the end of the preceding second without raising.
    """
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, datetime):
        if value.tzinfo is None or value.utcoffset() is None:
            return None
        return value.astimezone(timezone.utc)
    if isinstance(value, date):
        return datetime(value.year, value.month, value.day, tzinfo=timezone.utc)
    if not isinstance(value, str):
        return None
    raw = value.strip()
    if not raw:
        return None
    if _FULL_DATE_RE.fullmatch(raw):
        try:
            d = date.fromisoformat(raw)
        except ValueError:
            return None
        return datetime(d.year, d.month, d.day, tzinfo=timezone.utc)
    m = _RFC3339_DATETIME_RE.fullmatch(raw)
    if not m:
        return None
    date_part, hh_s, mm_s, ss_s, frac_part, tz_part = m.groups()
    hh, mm, ss = int(hh_s), int(mm_s), int(ss_s)
    if hh > 23 or mm > 59 or ss > 60:
        return None
    leap = ss == 60
    clamped_ss = "59" if leap else ss_s
    tz_iso = "+00:00" if tz_part in ("Z", "z") else tz_part
    iso = f"{date_part}T{hh_s}:{mm_s}:{clamped_ss}{frac_part or ''}{tz_iso}"
    try:
        dt = datetime.fromisoformat(iso)
    except ValueError:
        return None
    if dt.tzinfo is None or dt.utcoffset() is None:
        return None
    utc = dt.astimezone(timezone.utc)
    if leap:
        # Advance to the start of the next second so 23:59:60Z >= 23:59:59.999999Z
        utc = utc.replace(microsecond=0) + timedelta(seconds=1)
    return utc


def format_rfc3339_utc(dt: datetime | None = None, *, keep_microseconds: bool = False) -> str:
    """Format an instant as canonical UTC RFC 3339 (`YYYY-MM-DDTHH:MM:SSZ`, preserving subseconds if requested)."""
    instant = (dt or datetime.now(timezone.utc)).astimezone(timezone.utc)
    if keep_microseconds and instant.microsecond:
        return instant.isoformat().replace("+00:00", "Z")
    return instant.replace(microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")


def _timestamp_to_str(value: Any, parsed: datetime | None) -> str | None:
    if isinstance(value, str):
        stripped = value.strip()
        return stripped or None
    if isinstance(value, datetime) and parsed is not None:
        return format_rfc3339_utc(parsed, keep_microseconds=True)
    if isinstance(value, date):
        return value.isoformat()
    if parsed is not None:
        return format_rfc3339_utc(parsed, keep_microseconds=True)
    return str(value).strip() if value is not None else None


def is_human_actor(actor: Any) -> bool:
    """Return True only for OKF v0.3 `human:<id>` actors (§7)."""
    return isinstance(actor, str) and actor.startswith("human:") and bool(actor[6:].strip())


def human_actor(subject: Any) -> str:
    """Format a TINA user subject/owner identifier as an OKF v0.3 `human:<id>` actor."""
    clean = str(subject or "").strip()
    if clean.startswith("human:"):
        ident = clean[6:].strip()
        return f"human:{ident}" if ident else "human:unknown"
    return f"human:{clean}" if clean else "human:unknown"


def _canonical_event_timestamp(at: Any) -> str:
    """Normalize a producer event timestamp to canonical RFC 3339 date-time (UTC `Z`)."""
    if at is None or (isinstance(at, str) and not at.strip()):
        return format_rfc3339_utc()
    parsed = parse_rfc3339(at)
    if parsed is None:
        raise ValueError(f"Invalid RFC 3339 timestamp for OKF event: {at!r}")
    return format_rfc3339_utc(parsed, keep_microseconds=bool(parsed.microsecond))


def build_generated(actor: str, at: Any = None) -> dict[str, str]:
    """Build an OKF v0.3 `generated: {by, at}` mapping using canonical RFC 3339 UTC `date-time`."""
    clean_actor = str(actor or "").strip() or "tina-agent/0.12"
    if at is None or (isinstance(at, str) and not at.strip()):
        ts = format_rfc3339_utc()
    else:
        parsed = parse_rfc3339(at)
        ts = format_rfc3339_utc(parsed, keep_microseconds=bool(parsed.microsecond)) if parsed is not None else format_rfc3339_utc()
    return {"by": clean_actor, "at": ts}


def normalize_verified_entries(raw: Any) -> list[dict[str, Any]]:
    """Normalize `verified` (list or bare mapping) into valid dicts (§5.2), preserving extension keys (§4.1)."""
    if isinstance(raw, dict):
        candidates = [raw]
    elif isinstance(raw, list):
        candidates = raw
    else:
        return []
    entries: list[dict[str, Any]] = []
    for item in candidates:
        if not isinstance(item, dict):
            continue
        actor = item.get("by")
        raw_at = item.get("at")
        if not isinstance(actor, str) or not actor.strip():
            continue
        parsed_at = parse_rfc3339(raw_at)
        if parsed_at is None:
            continue
        at_str = _timestamp_to_str(raw_at, parsed_at) or format_rfc3339_utc(parsed_at, keep_microseconds=True)
        preserved = dict(item)
        preserved["by"] = actor.strip()
        preserved["at"] = at_str
        entries.append(preserved)
    return entries


def append_verification(existing: Any, *, actor: str, at: Any = None) -> list[dict[str, Any]]:
    """Append a new verification event while preserving prior history and deduplicating by UTC instant."""
    history = normalize_verified_entries(existing)
    clean_actor = str(actor or "").strip()
    if not clean_actor:
        return history
    if at is None or (isinstance(at, str) and not at.strip()):
        ts = format_rfc3339_utc()
    else:
        parsed = parse_rfc3339(at)
        ts = format_rfc3339_utc(parsed, keep_microseconds=bool(parsed.microsecond)) if parsed is not None else format_rfc3339_utc()
    new_dt = parse_rfc3339(ts)
    entry = {"by": clean_actor, "at": ts}
    if not any(
        item["by"] == entry["by"] and parse_rfc3339(item["at"]) == new_dt
        for item in history
    ):
        history.append(entry)
    return history


def build_source_entry(
    resource: str,
    *,
    source_id: str | None = None,
    title: str | None = None,
    author: str | None = None,
    last_modified: str | None = None,
    description: str | None = None,
) -> dict[str, Any]:
    """Build a compact OKF v0.3 `sources[]` entry with required `resource`."""
    entry: dict[str, Any] = {}
    if isinstance(source_id, str) and source_id.strip():
        entry["id"] = source_id.strip()
    entry["resource"] = resource.strip()
    if isinstance(title, str) and title.strip():
        entry["title"] = title.strip()
    if isinstance(author, str) and author.strip():
        entry["author"] = author.strip()
    if isinstance(last_modified, str) and parse_rfc3339(last_modified) is not None:
        entry["last_modified"] = last_modified.strip()
    if isinstance(description, str) and description.strip():
        entry["description"] = description.strip()
    return entry


def parse_frontmatter(text: str) -> tuple[dict[str, Any], str]:
    """Safely parse YAML frontmatter from Markdown text, returning ``(frontmatter, body)``."""
    if not isinstance(text, str) or not text:
        return {}, ""
    normalized = text.replace("\r\n", "\n")
    match = _FRONTMATTER_RE.match(normalized)
    if match is None:
        return {}, normalized
    try:
        parsed = yaml.safe_load(match.group(1) or "")
    except Exception:
        return {}, normalized[match.end() :]
    return (parsed if isinstance(parsed, dict) else {}), normalized[match.end() :]


def is_reserved_okf_path(rel_path: str) -> bool:
    """Return True for OKF v0.3 reserved non-concept filenames (`index.md`, `log.md`, §3.1)."""
    clean = rel_path.replace("\\", "/").strip("/")
    if not clean:
        return False
    return Path(clean).name.lower() in RESERVED_OKF_FILENAMES


def parse_okf_version(version: Any) -> tuple[int, int] | None:
    """Parse an OKF major.minor version string (e.g. ``"0.3"``, ``"0.4"``, ``"1.0"``)."""
    if isinstance(version, bool) or version is None:
        return None
    clean = str(version).strip()
    if not clean:
        return None
    parts = clean.split(".")
    try:
        major = int(parts[0])
        minor = int(parts[1]) if len(parts) > 1 else 0
    except ValueError:
        return None
    if major < 0 or minor < 0:
        return None
    return (major, minor)


def is_okf_version_at_least(version: Any, minimum: tuple[int, int] = (0, 3)) -> bool:
    """Return True when ``version`` parses as ``>= minimum`` (preventing accidental downgrades)."""
    parsed = parse_okf_version(version)
    return parsed is not None and parsed >= minimum


def _is_legacy_okf_version(version: str | None) -> bool:
    parsed = parse_okf_version(version)
    if parsed is None:
        return version is None or not str(version).strip()
    return parsed <= (0, 2)


def _is_safe_regular_file(workspace_root: Path, rel_posix: str) -> bool:
    """Verify ``workspace_root / rel_posix`` exists as a regular file with zero symlink ancestors."""
    try:
        if workspace_root.is_symlink() or not workspace_root.is_dir():
            return False
        cur = workspace_root
        parts = rel_posix.split("/")
        for part in parts[:-1]:
            cur = cur / part
            if cur.is_symlink() or not cur.is_dir():
                return False
        target = cur / parts[-1]
        if target.is_symlink() or not target.is_file():
            return False
        return True
    except OSError:
        return False


def resolve_bundle_path(
    target: Any,
    *,
    source_rel_path: str = "",
    bundle_prefix: str = "kg",
    okf_version: str | None = OKF_VERSION,
    workspace_root: Path | None = None,
) -> str | None:
    """Resolve an OKF v0.3 in-bundle path field (`superseded_by`, `sources[].resource`) safely.

    Follows OKF v0.3 §3.2, §6, and §6.2:
    - Rejects external URLs (before and after percent-decoding), control characters, backslashes,
      double-encoded traversal markers, dot-prefixed segments (`.env`, `.git`), and paths escaping
      the bundle root.
    - Leading `/` resolves from the bundle root (`kg/` for documents under `kg/`, else workspace root).
    - Relative paths resolve from the directory containing `source_rel_path`.
    - For unversioned or `<= 0.2` bundles, falls back to bundle-root resolution without following
      symlinks when `workspace_root` is provided and the relative target does not exist.
    """
    if not isinstance(target, str):
        return None
    raw = target.strip()
    if not raw or len(raw) > 512 or _CONTROL_CHAR_RE.search(raw) or _has_unsafe_unicode(raw) or "\\" in raw:
        return None
    if _URI_SCHEME_RE.match(raw) or raw.startswith("//"):
        return None
    without_frag = raw.split("#", 1)[0].split("?", 1)[0].strip()
    if not without_frag:
        return None
    decoded = unquote(without_frag)
    if (
        not decoded
        or len(decoded) > 240
        or _CONTROL_CHAR_RE.search(decoded)
        or _has_unsafe_unicode(decoded)
        or "\\" in decoded
        or _URI_SCHEME_RE.match(decoded)
        or decoded.startswith("//")
        or _ENCODED_TRAVERSAL_RE.search(decoded)
    ):
        return None

    raw_source = source_rel_path.replace("\\", "/").lstrip("/")
    clean_source = posixpath.normpath(raw_source) if raw_source else ""
    if clean_source in (".", "..") or clean_source.startswith("../"):
        clean_source = ""
    clean_prefix = bundle_prefix.strip("/")
    in_bundle = bool(
        clean_prefix
        and (not clean_source or clean_source == clean_prefix or clean_source.startswith(f"{clean_prefix}/"))
    )
    root_prefix = clean_prefix if in_bundle else ""

    def _finalize(rel_in_root: str) -> str | None:
        norm = posixpath.normpath(rel_in_root)
        if norm in ("", ".", "..") or norm.startswith("../"):
            return None
        parts = norm.split("/")
        if any(not part or part.startswith(".") for part in parts):
            return None
        return f"{root_prefix}/{norm}" if root_prefix else norm

    if decoded.startswith("/"):
        return _finalize(decoded.lstrip("/"))

    source_in_root = (
        clean_source[len(root_prefix) + 1 :]
        if root_prefix and clean_source.startswith(f"{root_prefix}/")
        else clean_source
    )
    source_dir = posixpath.dirname(source_in_root) if source_in_root else ""
    joined = posixpath.join(source_dir, decoded) if source_dir else decoded
    primary = _finalize(joined)

    if _is_legacy_okf_version(okf_version) and workspace_root is not None:
        if primary is not None and _is_safe_regular_file(workspace_root, primary):
            return primary
        fallback = _finalize(decoded)
        if fallback is not None and _is_safe_regular_file(workspace_root, fallback):
            return fallback

    return primary


def read_bundle_okf_version(workspace_root: Path) -> str | None:
    """Read `okf_version` from `kg/index.md` frontmatter safely via O_NOFOLLOW bounded read."""
    try:
        root_fd = os.open(workspace_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return None
    try:
        try:
            kg_fd = os.open("kg", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root_fd)
        except OSError:
            return None
        try:
            try:
                file_fd = os.open("index.md", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=kg_fd)
            except OSError:
                return None
            with os.fdopen(file_fd, "rb") as stream:
                if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                    return None
                raw_bytes = stream.read(8192)
        finally:
            os.close(kg_fd)
    finally:
        os.close(root_fd)

    text = raw_bytes.decode("utf-8", errors="replace")
    fm, _ = parse_frontmatter(text)
    raw = fm.get("okf_version")
    if isinstance(raw, (str, int, float)) and not isinstance(raw, bool):
        cleaned = str(raw).strip()
        return cleaned or None
    return None


@dataclass(frozen=True)
class OkfMetadata:
    okf_version: str | None
    generated_by: str | None
    generated_at: str | None
    generated_at_dt: datetime | None
    verified_events: tuple[dict[str, str], ...]
    current_verifications: tuple[dict[str, str], ...]
    stale_verifications_count: int
    trust_tier: TrustTier
    lifecycle_status: LifecycleStatus
    raw_status: str | None
    stale_after: str | None
    stale_after_dt: datetime | None
    is_stale: bool
    stale_malformed: bool
    superseded_by: str | None
    raw_superseded_by: str | None
    sources: tuple[dict[str, Any], ...]
    has_okf_fields: bool

    def to_summary_dict(self, *, compact: bool = False) -> dict[str, Any]:
        """Return a JSON-serializable OKF summary for tools and RAG metadata."""
        data: dict[str, Any] = {
            "trust_tier": self.trust_tier,
            "lifecycle_status": self.lifecycle_status,
            "stale": self.is_stale,
        }
        if self.raw_status is not None and self.lifecycle_status == "unknown":
            data["raw_status"] = self.raw_status
        if self.stale_malformed:
            data["stale_malformed"] = True
        if self.superseded_by:
            data["superseded_by"] = self.superseded_by
        if not compact:
            if self.stale_after:
                data["stale_after"] = self.stale_after
            if self.generated_by:
                data["generated_by"] = self.generated_by
            if self.generated_at:
                data["generated_at"] = self.generated_at
            if self.stale_verifications_count > 0 and not self.current_verifications:
                data["verified_before_last_change"] = True
        return data


def extract_okf_metadata(
    frontmatter: dict[str, Any] | None,
    *,
    rel_path: str = "",
    okf_version: str | None = OKF_VERSION,
    now: datetime | None = None,
    workspace_root: Path | None = None,
) -> OkfMetadata:
    """Compute OKF v0.3 provenance, dynamic trust tier, and lifecycle metadata from frontmatter."""
    fm = frontmatter if isinstance(frontmatter, dict) else {}

    raw_doc_ver = fm.get("okf_version")
    doc_version = (
        str(raw_doc_ver).strip()
        if isinstance(raw_doc_ver, (str, int, float)) and not isinstance(raw_doc_ver, bool) and str(raw_doc_ver).strip()
        else okf_version
    )

    if is_reserved_okf_path(rel_path):
        return OkfMetadata(
            okf_version=doc_version,
            generated_by=None,
            generated_at=None,
            generated_at_dt=None,
            verified_events=(),
            current_verifications=(),
            stale_verifications_count=0,
            trust_tier="unverified",
            lifecycle_status="stable",
            raw_status=None,
            stale_after=None,
            stale_after_dt=None,
            is_stale=False,
            stale_malformed=False,
            superseded_by=None,
            raw_superseded_by=None,
            sources=(),
            has_okf_fields=False,
        )

    # 1. generated
    raw_gen = fm.get("generated")
    gen_by: str | None = None
    gen_at: str | None = None
    gen_at_dt: datetime | None = None
    gen_at_malformed = False
    if isinstance(raw_gen, dict):
        if isinstance(raw_gen.get("by"), str) and raw_gen["by"].strip():
            gen_by = raw_gen["by"].strip()
        raw_gen_at = raw_gen.get("at")
        if raw_gen_at is not None and not (isinstance(raw_gen_at, str) and not raw_gen_at.strip()):
            gen_at_dt = parse_rfc3339(raw_gen_at)
            gen_at = _timestamp_to_str(raw_gen_at, gen_at_dt)
            if gen_at_dt is None:
                gen_at_malformed = True
    elif raw_gen is not None and not (isinstance(raw_gen, str) and not raw_gen.strip()):
        # Malformed `generated` value -> fail closed so prior verifications cannot pass as current.
        gen_at_malformed = True

    # 2. verified + dynamic trust tier (§5.3, keeping parsed datetime microsecond precision)
    all_verified = normalize_verified_entries(fm.get("verified"))
    current_verified_pairs: list[tuple[datetime, dict[str, str]]] = []
    stale_verified_count = 0
    for ev in all_verified:
        ev_dt = parse_rfc3339(ev["at"])
        if ev_dt is None:
            continue
        if gen_at_malformed:
            stale_verified_count += 1
        elif gen_at_dt is not None and ev_dt < gen_at_dt:
            stale_verified_count += 1
        else:
            current_verified_pairs.append((ev_dt, ev))
    current_verified_pairs.sort(key=lambda pair: pair[0])
    current_verified = [pair[1] for pair in current_verified_pairs]

    if any(is_human_actor(ev["by"]) for ev in current_verified):
        trust_tier: TrustTier = "human-reviewed"
    elif current_verified:
        trust_tier = "machine-confirmed"
    else:
        trust_tier = "unverified"

    # 3. status (§5.4)
    raw_status_val = fm.get("status")
    if raw_status_val is None or (isinstance(raw_status_val, str) and not raw_status_val.strip()):
        lifecycle_status: LifecycleStatus = "stable"
        raw_status: str | None = None
    elif isinstance(raw_status_val, str) and raw_status_val.strip() in KNOWN_LIFECYCLE_STATUSES:
        lifecycle_status = raw_status_val.strip()  # type: ignore[assignment]
        raw_status = lifecycle_status
    else:
        lifecycle_status = "unknown"
        raw_status = str(raw_status_val).strip()

    # 4. stale_after (§5.5 — unparseable MUST NOT be treated as fresh)
    raw_stale = fm.get("stale_after")
    stale_after: str | None = None
    stale_after_dt: datetime | None = None
    is_stale = False
    stale_malformed = False
    if raw_stale is not None and not (isinstance(raw_stale, str) and not raw_stale.strip()):
        stale_after_dt = parse_rfc3339(raw_stale)
        stale_after = _timestamp_to_str(raw_stale, stale_after_dt)
        if stale_after_dt is None:
            is_stale = True
            stale_malformed = True
        else:
            now_utc = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
            is_stale = now_utc >= stale_after_dt

    # 5. superseded_by (§5.4 — only meaningful with status: deprecated; never self or reserved index/log)
    raw_sup = fm.get("superseded_by")
    raw_sup_str = raw_sup.strip() if isinstance(raw_sup, str) and raw_sup.strip() else None
    superseded_by: str | None = None
    if lifecycle_status == "deprecated" and raw_sup_str:
        resolved_sup = resolve_bundle_path(
            raw_sup_str,
            source_rel_path=rel_path,
            okf_version=doc_version,
            workspace_root=workspace_root,
        )
        clean_self = rel_path.replace("\\", "/").lstrip("/")
        if (
            resolved_sup
            and resolved_sup.endswith(".md")
            and not is_reserved_okf_path(resolved_sup)
            and resolved_sup != clean_self
        ):
            superseded_by = resolved_sup

    # 6. sources (§5.1)
    raw_sources = fm.get("sources")
    source_candidates = (
        [raw_sources] if isinstance(raw_sources, dict) else (raw_sources if isinstance(raw_sources, list) else [])
    )
    sources: list[dict[str, Any]] = []
    for item in source_candidates:
        if isinstance(item, dict) and isinstance(item.get("resource"), str) and item["resource"].strip():
            sources.append(dict(item))

    # §11.2 rule 1: empty lists / empty strings / null values count as absent
    has_okf_fields = bool(
        (isinstance(raw_doc_ver, (str, int, float)) and not isinstance(raw_doc_ver, bool) and str(raw_doc_ver).strip())
        or gen_by is not None
        or gen_at is not None
        or gen_at_malformed
        or len(all_verified) > 0
        or stale_after is not None
        or (lifecycle_status == "deprecated" and raw_sup_str is not None)
        or len(sources) > 0
        or (raw_status in KNOWN_LIFECYCLE_STATUSES)
    )

    return OkfMetadata(
        okf_version=doc_version,
        generated_by=gen_by,
        generated_at=gen_at,
        generated_at_dt=gen_at_dt,
        verified_events=tuple(all_verified),
        current_verifications=tuple(current_verified),
        stale_verifications_count=stale_verified_count,
        trust_tier=trust_tier,
        lifecycle_status=lifecycle_status,
        raw_status=raw_status,
        stale_after=stale_after,
        stale_after_dt=stale_after_dt,
        is_stale=is_stale,
        stale_malformed=stale_malformed,
        superseded_by=superseded_by,
        raw_superseded_by=raw_sup_str,
        sources=tuple(sources),
        has_okf_fields=has_okf_fields,
    )


def okf_summary_rank_key(summary: dict[str, Any] | None) -> tuple[int, int, int]:
    """Return a shared ``(deprecated, stale, trust_tier)`` penalty tuple from an OKF summary dict."""
    if not isinstance(summary, dict):
        return (0, 0, 2)
    status = summary.get("lifecycle_status") or summary.get("status")
    deprecated_penalty = 1 if status == "deprecated" else 0
    stale_penalty = 1 if summary.get("stale") else 0
    tier = summary.get("trust_tier")
    trust_penalty = 0 if tier == "human-reviewed" else (1 if tier == "machine-confirmed" else 2)
    return (deprecated_penalty, stale_penalty, trust_penalty)


def okf_rank_key(meta: OkfMetadata) -> tuple[int, int, int]:
    """Return a sort-penalty tuple ``(deprecated, stale, trust_tier)`` where lower is better."""
    deprecated_penalty = 1 if meta.lifecycle_status == "deprecated" else 0
    stale_penalty = 1 if meta.is_stale else 0
    trust_penalty = 0 if meta.trust_tier == "human-reviewed" else (1 if meta.trust_tier == "machine-confirmed" else 2)
    return (deprecated_penalty, stale_penalty, trust_penalty)


def _extract_body_h1(body: str) -> str | None:
    for line in body.splitlines()[:20]:
        stripped = line.strip()
        if stripped.startswith("# ") and len(stripped) > 2:
            return stripped[2:].strip()[:160]
    return None


def _humanize_stem(rel_path: str) -> str:
    stem = Path(rel_path).stem.replace("-", " ").replace("_", " ").strip()
    return stem.title() if stem else "Untitled"


def stamp_human_verification(
    text: str,
    *,
    actor: str,
    at: datetime | None = None,
    rel_path: str = "",
    clear_stale_after: bool = False,
) -> tuple[str, OkfMetadata]:
    """Append a current OKF v0.3 `human:` verification event while preserving unknown keys and body.

    Fails closed (raises ``ValueError``) if the document is a reserved OKF index/log file or has a
    malformed ``generated.at`` timestamp that cannot be ordered safely. When ``clear_stale_after``
    is True, removes an already-expired or malformed ``stale_after`` field without inventing a date.
    """
    if rel_path and is_reserved_okf_path(rel_path):
        raise ValueError("Reserved index.md/log.md files cannot be verified as concepts.")

    eol = "\r\n" if "\r\n" in text else "\n"
    normalized = text.replace("\r\n", "\n")
    match = _FRONTMATTER_RE.match(normalized)

    if match is not None:
        raw_fm = match.group(1) or ""
        try:
            loaded = yaml.safe_load(raw_fm)
        except yaml.YAMLError as exc:
            raise ValueError("Document frontmatter is not valid YAML.") from exc
        if loaded is None:
            fm: dict[str, Any] = {}
        elif isinstance(loaded, dict):
            fm = dict(loaded)
        else:
            raise ValueError("Document frontmatter must be a YAML mapping.")
        body = normalized[match.end() :]
    else:
        fm = {}
        body = normalized

    # Fail closed if existing `generated` or `generated.at` is malformed.
    raw_gen = fm.get("generated")
    gen_at_dt: datetime | None = None
    if raw_gen is not None and not (isinstance(raw_gen, str) and not raw_gen.strip()):
        if not isinstance(raw_gen, dict):
            raise ValueError("Document has a malformed generated field; fix it before verifying.")
        raw_gen_at = raw_gen.get("at")
        if raw_gen_at is not None and not (isinstance(raw_gen_at, str) and not raw_gen_at.strip()):
            gen_at_dt = parse_rfc3339(raw_gen_at)
            if gen_at_dt is None:
                raise ValueError("Document has a malformed generated.at timestamp; fix it before verifying.")

    if not isinstance(fm.get("type"), str) or not fm["type"].strip():
        fm["type"] = "concept"
    if not isinstance(fm.get("title"), str) or not fm["title"].strip():
        fm["title"] = _extract_body_h1(body) or _humanize_stem(rel_path or "document.md")

    now_dt = (at or datetime.now(timezone.utc)).astimezone(timezone.utc)
    # Guarantee verified.at >= generated.at even under minor host clock skew.
    verify_dt = max(now_dt, gen_at_dt) if gen_at_dt is not None else now_dt
    verify_iso = format_rfc3339_utc(verify_dt, keep_microseconds=bool(verify_dt.microsecond))
    verified_actor = human_actor(actor)
    fm["verified"] = append_verification(fm.get("verified"), actor=verified_actor, at=verify_iso)

    # Human verification on a contested (non-deprecated) document resolves the dispute back to
    # active OKF v0.3 `stable` (and `x-tina-decision-status: decided` for decision entities).
    raw_status_lower = str(fm.get("status") or "").strip().lower()
    raw_dec_status_lower = str(fm.get("x-tina-decision-status") or "").strip().lower()
    if raw_status_lower != "deprecated" and (
        raw_status_lower == "contested" or raw_dec_status_lower == "contested"
    ):
        fm["status"] = "stable"
        if str(fm.get("type") or "").strip().lower() == "decision":
            fm["x-tina-decision-status"] = "decided"
        else:
            fm.pop("x-tina-decision-status", None)

    if clear_stale_after and "stale_after" in fm:
        raw_stale = fm.get("stale_after")
        stale_dt = parse_rfc3339(raw_stale)
        if stale_dt is None or verify_dt >= stale_dt:
            fm.pop("stale_after", None)

    serialized_fm = yaml.safe_dump(fm, allow_unicode=True, sort_keys=False, width=10_000).strip()
    if match is not None:
        rebuilt = f"---\n{serialized_fm}\n---\n{body}"
    else:
        body_clean = body.lstrip("\n")
        rebuilt = f"---\n{serialized_fm}\n---\n\n{body_clean}" if body_clean else f"---\n{serialized_fm}\n---\n"
    if eol == "\r\n":
        rebuilt = rebuilt.replace("\n", "\r\n")

    meta = extract_okf_metadata(fm, rel_path=rel_path, now=verify_dt)
    return rebuilt, meta


def deprecate_document_content(
    text: str,
    *,
    rel_path: str = "",
    superseded_by_rel_path: str | None = None,
    okf_version: str | None = OKF_VERSION,
    workspace_root: Path | None = None,
) -> tuple[str, OkfMetadata]:
    """Mark an OKF v0.3 concept `status: deprecated` and optionally set canonical relative `superseded_by`.

    Fails closed (raises ``ValueError``) on reserved `index.md`/`log.md`, invalid/non-mapping YAML
    frontmatter, self-supersession, dotfile/non-Markdown targets, or crossing out of a `kg/` bundle.
    Preserves unknown extension keys, existing provenance (`generated`, `verified`, `sources`), and body.
    """
    clean_src = posixpath.normpath(rel_path.replace("\\", "/").lstrip("/")) if rel_path else ""
    if clean_src in (".", "..") or clean_src.startswith("../"):
        clean_src = ""
    if clean_src and is_reserved_okf_path(clean_src):
        raise ValueError("Reserved index.md/log.md files cannot be deprecated as concepts.")

    eol = "\r\n" if "\r\n" in text else "\n"
    normalized = text.replace("\r\n", "\n")
    match = _FRONTMATTER_RE.match(normalized)

    if match is not None:
        raw_fm = match.group(1) or ""
        try:
            loaded = yaml.safe_load(raw_fm)
        except yaml.YAMLError as exc:
            raise ValueError("Document frontmatter is not valid YAML.") from exc
        if loaded is None:
            fm: dict[str, Any] = {}
        elif isinstance(loaded, dict):
            fm = dict(loaded)
        else:
            raise ValueError("Document frontmatter must be a YAML mapping.")
        body = normalized[match.end() :]
    else:
        fm = {}
        body = normalized

    if not isinstance(fm.get("type"), str) or not fm["type"].strip():
        fm["type"] = "concept"
    if not isinstance(fm.get("title"), str) or not fm["title"].strip():
        fm["title"] = _extract_body_h1(body) or _humanize_stem(clean_src or "document.md")

    fm["status"] = "deprecated"
    raw_dec_status_lower = str(fm.get("x-tina-decision-status") or "").strip().lower()
    if str(fm.get("type") or "").strip().lower() == "decision":
        if "x-tina-decision-status" in fm or raw_dec_status_lower in ("contested", "decided", "proposed"):
            fm["x-tina-decision-status"] = "superseded"
    elif raw_dec_status_lower == "contested":
        fm.pop("x-tina-decision-status", None)

    if superseded_by_rel_path is not None and superseded_by_rel_path.strip():
        clean_dst = posixpath.normpath(superseded_by_rel_path.replace("\\", "/").lstrip("/"))
        if (
            not clean_dst
            or clean_dst in (".", "..")
            or clean_dst.startswith("../")
            or not clean_dst.lower().endswith(".md")
            or any(part.startswith(".") for part in clean_dst.split("/"))
            or is_reserved_okf_path(clean_dst)
        ):
            raise ValueError("Replacement must be a valid Markdown concept inside this workspace.")
        if clean_src and clean_dst == clean_src:
            raise ValueError("A document cannot supersede itself.")

        src_in_kg = bool(clean_src == "kg" or clean_src.startswith("kg/"))
        dst_in_kg = bool(clean_dst == "kg" or clean_dst.startswith("kg/"))
        if src_in_kg and not dst_in_kg:
            raise ValueError("A kg/ concept can only be superseded by another Markdown page inside kg/.")

        if clean_src:
            src_dir = posixpath.dirname(clean_src)
            rel_link = posixpath.relpath(clean_dst, src_dir or ".")
            resolved = resolve_bundle_path(
                rel_link,
                source_rel_path=clean_src,
                workspace_root=workspace_root,
            )
            if resolved != clean_dst:
                raise ValueError("Replacement path could not be resolved cleanly within the OKF bundle.")
            fm["superseded_by"] = rel_link
        else:
            fm["superseded_by"] = clean_dst
    else:
        fm.pop("superseded_by", None)

    serialized_fm = yaml.safe_dump(fm, allow_unicode=True, sort_keys=False, width=10_000).strip()
    if match is not None:
        rebuilt = f"---\n{serialized_fm}\n---\n{body}"
    else:
        body_clean = body.lstrip("\n")
        rebuilt = f"---\n{serialized_fm}\n---\n\n{body_clean}" if body_clean else f"---\n{serialized_fm}\n---\n"
    if eol == "\r\n":
        rebuilt = rebuilt.replace("\n", "\r\n")

    meta = extract_okf_metadata(fm, rel_path=clean_src, okf_version=okf_version, workspace_root=workspace_root)
    return rebuilt, meta


def upgrade_bundle_index_content(existing_text: str | None) -> tuple[str, bool]:
    """Ensure `kg/index.md` carries OKF v0.3+ bundle-root frontmatter without adding `type` (§8.1).

    Returns ``(updated_text, changed)``. Never downgrades newer `okf_version` (>= 0.4), fails closed
    on non-mapping YAML frontmatter, and preserves the existing body and extension keys.
    """
    default_desc = (
        "Personal and team knowledge graph maintained by TINA in Open Knowledge Format (OKF) v0.3."
    )
    if existing_text is None:
        fm: dict[str, Any] = {
            "okf_version": OKF_VERSION,
            "title": "Knowledge Graph",
            "description": default_desc,
        }
        header = yaml.safe_dump(fm, allow_unicode=True, sort_keys=False, width=10_000).strip()
        body = (
            "# Knowledge graph\n\n"
            f"This directory is an [Open Knowledge Format]({OKF_SPEC_URL}) v{OKF_VERSION} bundle: "
            "durable knowledge stored as Markdown files with YAML frontmatter.\n"
        )
        return f"---\n{header}\n---\n\n{body}", True

    eol = "\r\n" if "\r\n" in existing_text else "\n"
    normalized = existing_text.replace("\r\n", "\n")
    match = _FRONTMATTER_RE.match(normalized)
    if match is not None:
        try:
            loaded = yaml.safe_load(match.group(1) or "")
        except yaml.YAMLError as exc:
            raise ValueError("kg/index.md frontmatter is not valid YAML.") from exc
        if loaded is None:
            fm = {}
        elif isinstance(loaded, dict):
            fm = dict(loaded)
        else:
            raise ValueError("kg/index.md frontmatter must be a YAML mapping.")
        body = normalized[match.end() :]
        parsed_ver = parse_okf_version(fm.get("okf_version"))
        had_type = "type" in fm
        if parsed_ver is not None and parsed_ver >= (0, 3):
            if not had_type:
                return existing_text, False
            # Strip forbidden `type` from bundle-root index.md while preserving version >= 0.3.
            fm.pop("type", None)
        else:
            fm["okf_version"] = OKF_VERSION
            if not isinstance(fm.get("title"), str) or not fm["title"].strip():
                fm["title"] = _extract_body_h1(body) or "Knowledge Graph"
            if not isinstance(fm.get("description"), str) or not fm["description"].strip():
                fm["description"] = default_desc
            fm.pop("type", None)
        header = yaml.safe_dump(fm, allow_unicode=True, sort_keys=False, width=10_000).strip()
        rebuilt = f"---\n{header}\n---\n{body}"
    else:
        body = normalized.lstrip("\n")
        fm = {
            "okf_version": OKF_VERSION,
            "title": _extract_body_h1(body) or "Knowledge Graph",
            "description": default_desc,
        }
        header = yaml.safe_dump(fm, allow_unicode=True, sort_keys=False, width=10_000).strip()
        rebuilt = f"---\n{header}\n---\n\n{body}" if body else f"---\n{header}\n---\n"

    if eol == "\r\n":
        rebuilt = rebuilt.replace("\n", "\r\n")
    return rebuilt, True


_LOG_DATE_HEADING_RE = re.compile(r"^##[ \t]+(\d{4}-\d{2}-\d{2})[ \t]*$", re.MULTILINE)
_TINA_LEGACY_STATUSES = frozenset({
    "active",
    "in-progress",
    "in_progress",
    "open",
    "completed",
    "done",
    "on-hold",
    "upcoming",
    "decided",
    "proposed",
})
_LOG_TRUNCATION_FOOTER = "_Older entries archived in Git history._\n"


def _sanitize_log_fragment(value: Any, *, max_len: int = 160, strip_backticks: bool = False) -> str:
    raw = str(value or "")
    cleaned = _CONTROL_CHAR_RE.sub(" ", raw)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if strip_backticks:
        cleaned = cleaned.replace("`", "")
    return cleaned[:max_len]


def append_okf_log_entry(
    existing_text: str | None,
    *,
    action: str,
    target_path: str,
    actor: str,
    detail: str | None = None,
    at: datetime | None = None,
    max_bytes: int = 200_000,
) -> str:
    """Append a newest-first OKF v0.3 §8.2 entry to `kg/log.md` grouped under `## YYYY-MM-DD`.

    Preserves existing frontmatter (without adding `type`), sanitizes inputs against heading
    injection, and trims oldest date sections when the file would exceed `max_bytes`.
    """
    now_dt = (at or datetime.now(timezone.utc)).astimezone(timezone.utc)
    today_iso = now_dt.strftime("%Y-%m-%d")
    time_hm = now_dt.strftime("%H:%M")

    clean_action = _sanitize_log_fragment(action, max_len=40, strip_backticks=True) or "Updated"
    clean_path = _sanitize_log_fragment(target_path, max_len=240, strip_backticks=True) or "kg/index.md"
    clean_actor = _sanitize_log_fragment(actor, max_len=80, strip_backticks=True) or "human:unknown"
    clean_detail = _sanitize_log_fragment(detail, max_len=240, strip_backticks=False) if detail else ""

    detail_part = f" ({clean_detail})" if clean_detail else ""
    bullet = f"- **{clean_action}** `{clean_path}`{detail_part} by `{clean_actor}` ({time_hm} UTC)"

    eol = "\r\n" if (existing_text and "\r\n" in existing_text) else "\n"
    if existing_text is None or not existing_text.strip():
        prefix = ""
        body = "# Knowledge Log\n\n"
    else:
        normalized = existing_text.replace("\r\n", "\n")
        fm_match = _FRONTMATTER_RE.match(normalized)
        if fm_match is not None:
            prefix = normalized[: fm_match.end()]
            body = normalized[fm_match.end() :]
        else:
            prefix = ""
            body = normalized

    # Strip previous truncation marker so re-trimming stays idempotent.
    body_clean = body.replace(f"\n{_LOG_TRUNCATION_FOOTER}", "\n").replace(_LOG_TRUNCATION_FOOTER, "")
    cap = max(1024, int(max_bytes))

    matches = list(_LOG_DATE_HEADING_RE.finditer(body_clean))
    if not matches:
        intro = body_clean.rstrip()
        intro_lines = intro.splitlines() if intro else ["# Knowledge Log"]
        sections: list[tuple[str, str]] = [(today_iso, bullet)]
    else:
        intro = body_clean[: matches[0].start()].rstrip()
        intro_lines = intro.splitlines() if intro else []
        raw_sections: list[tuple[str, str]] = []
        for idx, m in enumerate(matches):
            sec_date = m.group(1)
            sec_end = matches[idx + 1].start() if idx + 1 < len(matches) else len(body_clean)
            sec_content = body_clean[m.end() : sec_end].strip("\n")
            raw_sections.append((sec_date, sec_content))

        # Merge into any existing `today_iso` section (even if not first) and place newest-first at top.
        today_parts: list[str] = [bullet]
        other_sections: list[tuple[str, str]] = []
        for sec_date, sec_content in raw_sections:
            if sec_date == today_iso:
                cleaned_part = sec_content.strip("\n")
                if cleaned_part:
                    today_parts.append(cleaned_part)
            else:
                other_sections.append((sec_date, sec_content))
        sections = [(today_iso, "\n".join(today_parts)), *other_sections]

    def _render(intro_ls: list[str], sec_list: list[tuple[str, str]], *, truncated: bool) -> str:
        intro_text = "\n".join(intro_ls).rstrip()
        intro_block = f"{intro_text}\n\n" if intro_text else ""
        parts = [f"## {d}\n\n{c.strip()}\n" for d, c in sec_list if c.strip()]
        out = intro_block + "\n".join(parts)
        if truncated:
            out = out.rstrip("\n") + f"\n\n{_LOG_TRUNCATION_FOOTER}"
        return out

    trimmed = False
    rebuilt_body = _render(intro_lines, sections, truncated=False)

    # 1. Trim oldest date sections first.
    while len((prefix + rebuilt_body).encode("utf-8")) > cap and len(sections) > 1:
        sections.pop()
        trimmed = True
        rebuilt_body = _render(intro_lines, sections, truncated=True)

    # 2. If a single date section still exceeds cap, trim oldest bullets from its tail.
    if len((prefix + rebuilt_body).encode("utf-8")) > cap and sections:
        sec_date, sec_text = sections[0]
        lines = sec_text.splitlines()
        while (
            len(lines) > 1
            and len((prefix + _render(intro_lines, [(sec_date, "\n".join(lines))], truncated=True)).encode("utf-8")) > cap
        ):
            lines.pop()
            trimmed = True
        sections = [(sec_date, "\n".join(lines))]
        rebuilt_body = _render(intro_lines, sections, truncated=trimmed)

    # 3. If a free-form intro pushes the file over cap (e.g. legacy log with no date headings), trim intro lines.
    if len((prefix + rebuilt_body).encode("utf-8")) > cap and len(intro_lines) > 1:
        while (
            len(intro_lines) > 1
            and len((prefix + _render(intro_lines, sections, truncated=True)).encode("utf-8")) > cap
        ):
            intro_lines.pop()
            trimmed = True
        rebuilt_body = _render(intro_lines, sections, truncated=trimmed)

    rebuilt = prefix + rebuilt_body
    if eol == "\r\n":
        rebuilt = rebuilt.replace("\n", "\r\n")
    return rebuilt


def validate_okf_document(
    text: str,
    *,
    rel_path: str,
    bundle_version: str | None = OKF_VERSION,
    workspace_root: Path | None = None,
    now: datetime | None = None,
) -> tuple[list[dict[str, Any]], OkfMetadata | None]:
    """Validate one Markdown file against OKF v0.3 rules (§3, §5, §6, §8).

    Returns ``(issues, meta)`` where each issue has ``severity`` (``error``|``warning``|``info``),
    ``code``, ``path``, ``message``, and ``fix_action``.
    """
    clean_rel = posixpath.normpath(rel_path.replace("\\", "/").lstrip("/"))
    issues: list[dict[str, Any]] = []

    def _add(severity: str, code: str, message: str, fix_action: str | None = "open_page") -> None:
        issues.append(
            {
                "severity": severity,
                "code": code,
                "path": clean_rel,
                "message": message,
                "fix_action": fix_action,
            }
        )

    normalized = text.replace("\r\n", "\n") if isinstance(text, str) else ""
    fm_match = _FRONTMATTER_RE.match(normalized)
    fm: dict[str, Any] = {}
    if fm_match is not None:
        try:
            loaded = yaml.safe_load(fm_match.group(1) or "")
        except yaml.YAMLError:
            _add("error", "invalid_yaml", "Frontmatter YAML could not be parsed.")
            return issues, None
        if loaded is None:
            fm = {}
        elif isinstance(loaded, dict):
            fm = loaded
        else:
            _add("error", "invalid_yaml", "Frontmatter must be a YAML mapping.")
            return issues, None
    elif re.match(r"\A---[ \t]*(?:\n|\Z)", normalized):
        _add(
            "error",
            "invalid_yaml",
            "Frontmatter opening `---` has no closing delimiter (or exceeds 32 KB).",
        )
        return issues, None

    # Reserved bundle files: index.md (§8.1) & log.md (§8.2)
    if is_reserved_okf_path(clean_rel):
        base_name = posixpath.basename(clean_rel).lower()
        if "type" in fm:
            if clean_rel == "kg/index.md":
                _add(
                    "error",
                    "index_forbidden_type",
                    "Bundle root kg/index.md must not declare a `type` field (OKF v0.3 §8.1).",
                    fix_action="upgrade_bundle",
                )
            elif base_name == "index.md":
                _add(
                    "error",
                    "index_forbidden_type",
                    "Reserved index.md file must not declare a `type` field (OKF v0.3 §8.1).",
                )
            else:
                _add(
                    "error",
                    "log_forbidden_type",
                    "Reserved log.md file must not declare a `type` field (OKF v0.3 §8.2).",
                )
        if clean_rel == "kg/index.md":
            raw_ver = fm.get("okf_version")
            if not is_okf_version_at_least(raw_ver, (0, 3)):
                _add(
                    "warning",
                    "bundle_legacy_version",
                    'Bundle root kg/index.md is missing `okf_version: "0.3"`.',
                    fix_action="upgrade_bundle",
                )
        return issues, None

    meta = extract_okf_metadata(
        fm,
        rel_path=clean_rel,
        okf_version=bundle_version,
        workspace_root=workspace_root,
        now=now,
    )
    is_kg_concept = clean_rel.startswith("kg/")
    has_type = isinstance(fm.get("type"), str) and bool(fm["type"].strip())
    if not (is_kg_concept or has_type or meta.has_okf_fields):
        return issues, None

    if is_kg_concept and not has_type:
        _add("error", "missing_type", "Knowledge concept under kg/ is missing a required `type` field (OKF v0.3 §4.1).")

    if not isinstance(fm.get("title"), str) or not fm["title"].strip():
        _add("warning", "missing_title", "Concept is missing a `title` in frontmatter.")

    # §5.2 generated
    raw_gen = fm.get("generated")
    if raw_gen is not None and not (isinstance(raw_gen, str) and not raw_gen.strip()):
        if not isinstance(raw_gen, dict):
            _add("error", "malformed_generated", "`generated` must be a mapping with `by` and `at`.")
        else:
            raw_gen_at = raw_gen.get("at")
            if raw_gen_at is not None and not (isinstance(raw_gen_at, str) and not raw_gen_at.strip()):
                if parse_rfc3339(raw_gen_at) is None:
                    _add(
                        "error",
                        "malformed_generated",
                        "`generated.at` is not a valid RFC 3339 timestamp with timezone offset.",
                    )

    # §5.3 verified
    raw_ver_list = fm.get("verified")
    if raw_ver_list is not None and not (isinstance(raw_ver_list, str) and not raw_ver_list.strip()):
        if isinstance(raw_ver_list, dict):
            ver_items = [raw_ver_list]
        elif isinstance(raw_ver_list, list):
            ver_items = raw_ver_list
        else:
            ver_items = []
            _add("warning", "malformed_verified", "`verified` must be a list of `{by, at}` verification events.")
        bad_ver = 0
        for entry in ver_items:
            if not isinstance(entry, dict):
                bad_ver += 1
                continue
            by_val = entry.get("by")
            at_val = entry.get("at")
            if not isinstance(by_val, str) or not by_val.strip() or parse_rfc3339(at_val) is None:
                bad_ver += 1
        if bad_ver:
            _add(
                "warning",
                "malformed_verified",
                f"{bad_ver} `verified[]` entry(ies) are missing a valid `by` actor or RFC 3339 `at` timestamp.",
            )

    # §5.5 stale_after
    if meta.stale_malformed:
        _add(
            "error",
            "malformed_stale_after",
            "`stale_after` is not a valid RFC 3339 timestamp (treated as stale by OKF v0.3 §5.5).",
        )
    elif meta.is_stale:
        _add(
            "warning",
            "stale_document",
            f"Concept review due since {meta.stale_after or 'past date'} (`stale_after`).",
            fix_action="verify_page",
        )

    # §5.4 status & superseded_by
    raw_dec_status = str(fm.get("x-tina-decision-status") or "").strip().lower()
    if meta.lifecycle_status != "deprecated" and (
        (meta.raw_status or "").lower() == "contested" or raw_dec_status == "contested"
    ):
        _add(
            "warning",
            "contested_decision",
            "Decision is marked contested after conflicting meeting statements; review and resolve or supersede.",
            fix_action="verify_page",
        )
    elif meta.lifecycle_status == "unknown" and meta.raw_status:
        if meta.raw_status.lower() in _TINA_LEGACY_STATUSES:
            _add(
                "info",
                "non_okf_status",
                f"Uses workspace status `{meta.raw_status}` (standard OKF v0.3 statuses are draft, stable, deprecated).",
            )
        else:
            _add(
                "warning",
                "unknown_status",
                f"Unrecognized `status: {meta.raw_status}` (expected draft, stable, or deprecated).",
            )

    if meta.raw_superseded_by is not None:
        if meta.lifecycle_status != "deprecated":
            _add(
                "warning",
                "superseded_without_deprecated",
                "`superseded_by` is set but `status` is not `deprecated` (OKF v0.3 §5.4).",
            )
        elif meta.superseded_by is None:
            _add(
                "error",
                "broken_superseded_by",
                f"`superseded_by: {meta.raw_superseded_by}` is invalid, self-referential, reserved, or escapes the bundle.",
            )
        elif workspace_root is not None and not _is_safe_regular_file(workspace_root, meta.superseded_by):
            _add(
                "error",
                "broken_superseded_by",
                f"`superseded_by` target `{meta.superseded_by}` does not exist in this workspace.",
            )

    # §5.1 sources
    raw_sources = fm.get("sources")
    if raw_sources is not None and not (isinstance(raw_sources, str) and not raw_sources.strip()):
        if isinstance(raw_sources, dict):
            src_items = [raw_sources]
        elif isinstance(raw_sources, list):
            src_items = raw_sources
        else:
            src_items = []
            _add("warning", "invalid_source", "`sources` must be a list of source entries with `resource`.")
        for idx, item in enumerate(src_items):
            if not isinstance(item, dict) or not isinstance(item.get("resource"), str) or not item["resource"].strip():
                _add("warning", "invalid_source", f"`sources[{idx}]` is missing a non-empty `resource` field.")
                continue
            res_str = item["resource"].strip()
            if is_unsafe_uri_scheme(res_str):
                _add(
                    "error",
                    "unsafe_source_uri",
                    f"`sources[{idx}].resource` uses an unsafe URI scheme.",
                )
                continue
            if not _URI_SCHEME_RE.match(res_str) and not res_str.startswith("//"):
                resolved_src = resolve_bundle_path(
                    res_str,
                    source_rel_path=clean_rel,
                    okf_version=bundle_version,
                    workspace_root=workspace_root,
                )
                if resolved_src is None:
                    _add(
                        "warning",
                        "broken_source_link",
                        f"`sources[{idx}].resource` (`{res_str}`) is not a safe in-bundle path.",
                    )
                elif (
                    res_str.split("#", 1)[0].split("?", 1)[0].lower().endswith(".md")
                    and workspace_root is not None
                    and not _is_safe_regular_file(workspace_root, resolved_src)
                ):
                    _add(
                        "warning",
                        "broken_source_link",
                        f"`sources[{idx}].resource` (`{res_str}`) does not point to an existing Markdown file.",
                    )

    if meta.stale_verifications_count > 0 and not meta.current_verifications:
        _add(
            "info",
            "needs_reverification",
            "Edited after last verification (`generated.at > verified.at`); re-verify to restore trust.",
            fix_action="verify_page",
        )

    return issues, meta


_IMPORT_WORKSPACE_ROOTS = frozenset({"kg", "wiki", "notes", "sources", "concepts", "docs"})
_NON_WRAPPER_IMPORT_DIRS = _IMPORT_WORKSPACE_ROOTS | frozenset({"entities"})
_UNSAFE_URI_SCHEME_RE = re.compile(r"^(?:javascript|data|vbscript):", re.IGNORECASE)
_MAX_IMPORT_PATH_LEN = 500
_MAX_IMPORT_SEG_BYTES = 200
_MAX_IMPORT_DEPTH = 12


def is_unsafe_uri_scheme(value: str) -> bool:
    """Return True for executable/inline URI schemes disallowed in OKF provenance links."""
    if not isinstance(value, str):
        return False
    compact = re.sub(r"[\x00-\x20\x7f]+", "", value)
    return bool(_UNSAFE_URI_SCHEME_RE.match(compact))


def project_okf_sources(
    sources: list[dict[str, Any]] | tuple[dict[str, Any], ...],
    *,
    max_items: int = 20,
) -> list[dict[str, str]]:
    """Project raw YAML `sources[]` entries into explicit, bounded, JSON-safe string dicts.

    Drops non-string/NaN/Inf/binary extension fields and strips unsafe `javascript:`/`data:`/`vbscript:`
    URIs so malformed frontmatter can never break JSON serialization or leak unsafe links.
    """
    field_caps = (
        ("id", 160),
        ("title", 240),
        ("author", 160),
        ("last_modified", 64),
        ("description", 400),
    )
    projected: list[dict[str, str]] = []
    for entry in sources[:max_items]:
        if not isinstance(entry, dict):
            continue
        raw_res = entry.get("resource")
        if not isinstance(raw_res, str):
            continue
        res = raw_res.strip()
        if not res or is_unsafe_uri_scheme(res):
            continue
        out: dict[str, str] = {"resource": res[:1000]}
        for key, cap in field_caps:
            val = entry.get(key)
            if isinstance(val, str):
                cleaned = val.strip()
                if cleaned:
                    out[key] = cleaned[:cap]
            elif key == "last_modified" and isinstance(val, (datetime, date)):
                out[key] = val.isoformat()[:cap]
        projected.append(out)
    return projected


def normalize_okf_import_archive_path(raw_name: str) -> str | None:
    """Validate and normalize one zip entry filename for OKF `.md` bundle import.

    Rejects absolute paths, drive letters, backslashes, control characters, path traversal (`..`),
    macOS metadata (`__MACOSX`), dotfiles/dot-directories (`.git`, `.obsidian`, `.DS_Store`),
    non-Markdown files, over-long segments/paths, and paths exceeding the workspace depth ceiling.
    Returns a clean POSIX relative path with lowercase `.md` suffix, or ``None``.
    """
    if not isinstance(raw_name, str):
        return None
    if not raw_name or "\\" in raw_name or _CONTROL_CHAR_RE.search(raw_name):
        return None
    if raw_name.startswith("/") or raw_name.endswith("/"):
        return None
    # Reject Windows drive letters like `C:foo.md` or `C:/foo.md`.
    if len(raw_name) >= 2 and raw_name[1] == ":" and raw_name[0].isalpha():
        return None
    parts = [p for p in raw_name.split("/") if p != ""]
    while parts and parts[0] == ".":
        parts.pop(0)
    if not parts or len(parts) > _MAX_IMPORT_DEPTH:
        return None
    for part in parts:
        if part in (".", "..") or part.startswith(".") or part == "__MACOSX":
            return None
        if len(part.encode("utf-8")) > _MAX_IMPORT_SEG_BYTES:
            return None
    if not parts[-1].lower().endswith(".md"):
        return None
    if not parts[-1].endswith(".md"):
        parts[-1] = parts[-1][:-3] + ".md"
    normalized = "/".join(parts)
    if len(normalized) > _MAX_IMPORT_PATH_LEN:
        return None
    return normalized


def plan_okf_import_mapping(raw_names: list[str]) -> tuple[dict[str, str], int]:
    """Map zip entry names to safe workspace-relative POSIX paths for OKF v0.3 import.

    - Strips a single shared top-level wrapper folder (e.g. `my-vault/index.md` -> `index.md`)
      unless that folder is already a workspace root (`kg`, `wiki`, `notes`, ...) or `entities`.
    - Enters full-workspace mode only when there is no top-level `index.md` and either
      `kg/index.md` is present or every entry lives under known workspace roots / `README.md`.
    - Otherwise treats the archive as a standalone OKF v0.3 bundle (`index.md`, `entities/...`,
      concepts) and places files under `kg/<path>`.
    - Never overwrites `kg/log.md` directly (the import itself appends an OKF §8.2 entry).
    - Deduplicates destinations case-insensitively and blocks file-vs-directory prefix collisions.
    Returns ``(mapping_raw_to_dest, skipped_count)``.
    """
    normalized_pairs: list[tuple[str, str]] = []
    skipped = 0
    for raw in raw_names:
        norm = normalize_okf_import_archive_path(raw)
        if norm is None:
            skipped += 1
            continue
        normalized_pairs.append((raw, norm))

    if not normalized_pairs:
        return {}, skipped

    # Strip a single common non-root wrapper folder (common in Obsidian/GitHub zip exports).
    first_segments = {norm.split("/", 1)[0] for _, norm in normalized_pairs if "/" in norm}
    all_have_slash = all("/" in norm for _, norm in normalized_pairs)
    if all_have_slash and len(first_segments) == 1:
        wrapper = next(iter(first_segments))
        if wrapper.lower() not in _NON_WRAPPER_IMPORT_DIRS:
            prefix = f"{wrapper}/"
            normalized_pairs = [(raw, norm[len(prefix) :]) for raw, norm in normalized_pairs]

    has_root_index = any(norm.lower() == "index.md" for _, norm in normalized_pairs)
    has_kg_index = any(norm.lower() == "kg/index.md" for _, norm in normalized_pairs)
    has_any_kg_dir = any("/" in norm and norm.split("/", 1)[0].lower() == "kg" for _, norm in normalized_pairs)
    all_under_workspace_roots = all(
        norm.lower() == "readme.md" or ("/" in norm and norm.split("/", 1)[0].lower() in _IMPORT_WORKSPACE_ROOTS)
        for _, norm in normalized_pairs
    )
    has_kg_root = (not has_root_index) and (has_kg_index or (has_any_kg_dir and all_under_workspace_roots))

    # First pass: compute canonical candidate destinations and filter bounds/case duplicates.
    candidates: list[tuple[str, str]] = []
    seen_dests_lower: set[str] = set()
    for raw, norm in normalized_pairs:
        if has_kg_root:
            if norm.lower() == "readme.md":
                dest = "README.md"
            elif "/" in norm and norm.split("/", 1)[0].lower() in _IMPORT_WORKSPACE_ROOTS:
                top, rest = norm.split("/", 1)
                dest = f"{top.lower()}/{rest}"
            else:
                skipped += 1
                continue
        else:
            dest = f"kg/{norm}"

        if dest.lower() == "kg/index.md":
            dest = "kg/index.md"
        if dest.lower() == "kg/log.md":
            skipped += 1
            continue
        if len(dest) > _MAX_IMPORT_PATH_LEN or len(dest.split("/")) > _MAX_IMPORT_DEPTH:
            skipped += 1
            continue
        dest_low = dest.lower()
        if dest_low in seen_dests_lower:
            skipped += 1
            continue
        seen_dests_lower.add(dest_low)
        candidates.append((raw, dest))

    # Second pass: reject file-vs-directory prefix collisions (e.g. `kg/foo.md` + `kg/foo.md/bar.md`).
    file_set_lower = {dest.lower() for _, dest in candidates}
    dir_prefixes_lower: set[str] = set()
    for _, dest in candidates:
        parts = dest.lower().split("/")
        for i in range(1, len(parts)):
            dir_prefixes_lower.add("/".join(parts[:i]))

    mapping: dict[str, str] = {}
    for raw, dest in candidates:
        dest_low = dest.lower()
        parts = dest_low.split("/")
        collides_parent = any("/".join(parts[:i]) in file_set_lower for i in range(1, len(parts)))
        if dest_low in dir_prefixes_lower or collides_parent:
            skipped += 1
            continue
        mapping[raw] = dest

    return mapping, skipped



