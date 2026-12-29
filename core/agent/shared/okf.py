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
from urllib.parse import unquote
import yaml

OKF_VERSION = "0.3"
OKF_SPEC_URL = "https://github.com/open-knowledge-format/open-knowledge-format"
KNOWN_LIFECYCLE_STATUSES = frozenset({"draft", "stable", "deprecated"})
RESERVED_OKF_FILENAMES = frozenset({"index.md", "log.md"})

TrustTier = Literal["human-reviewed", "machine-confirmed", "unverified"]
LifecycleStatus = Literal["draft", "stable", "deprecated", "unknown"]

_FRONTMATTER_RE = re.compile(r"\A---[ \t]*\n(?:(.*?)\n)?---[ \t]*(?:\n|\Z)", re.DOTALL)
_FULL_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$", re.ASCII)
_RFC3339_DATETIME_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$",
    re.ASCII,
)
_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
_URI_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")
_ENCODED_TRAVERSAL_RE = re.compile(r"%(?:2e|2f|5c)", re.IGNORECASE)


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
    if not raw or _CONTROL_CHAR_RE.search(raw) or "\\" in raw:
        return None
    if _URI_SCHEME_RE.match(raw) or raw.startswith("//"):
        return None
    without_frag = raw.split("#", 1)[0].split("?", 1)[0].strip()
    if not without_frag:
        return None
    decoded = unquote(without_frag)
    if (
        not decoded
        or _CONTROL_CHAR_RE.search(decoded)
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

