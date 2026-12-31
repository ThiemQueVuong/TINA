"""Meeting-local speaker identities. Platform IDs bind voices; names alone never merge people."""
from __future__ import annotations

import base64
import copy
import hashlib
import re
from datetime import datetime, timezone
from urllib.parse import urlsplit
from uuid import NAMESPACE_URL, uuid4, uuid5

from pydantic import BaseModel, ConfigDict, Field, StrictInt, field_validator

from .transcript_document import CorrectionConflict, normalize


class SpeakerUpdate(BaseModel):
    expected_revision: StrictInt = Field(ge=1)
    name: str | None = Field(max_length=120)
    model_config = ConfigDict(extra="forbid")

    @field_validator("name")
    @classmethod
    def valid_name(cls, value):
        if value is None:
            return None
        if any(ord(c) < 32 for c in value):
            raise ValueError("Enter a name or choose unknown")
        value = normalize(value)
        if not value:
            raise ValueError("Enter a name or choose unknown")
        return value


def _now():
    return datetime.now(timezone.utc).isoformat()


_GOOGLE_AVATAR_HOST = re.compile(r"^lh\d+\.googleusercontent\.com$")
_DISCORD_AVATAR_HOST = "cdn.discordapp.com"
_DISCORD_AVATAR_PATH = re.compile(
    r"^/(?:avatars/\d{15,21}/[A-Za-z0-9_-]{1,128}\.(?:webp|png|jpe?g)|guilds/\d{15,21}/users/\d{15,21}/avatars/[A-Za-z0-9_-]{1,128}\.(?:webp|png|jpe?g)|embed/avatars/[0-5]\.png)$",
    re.IGNORECASE,
)
_STORED_AVATAR_PATH = re.compile(
    r"^/transcripts/by-id/[1-9]\d*/speakers/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/avatar(?:\?v=[0-9a-f]{8,16})?$",
    re.IGNORECASE,
)
_DATA_AVATAR_RE = re.compile(r"^data:(image/(?:webp|jpeg|png));base64,([A-Za-z0-9+/]+={0,2})$")
_NAME_QUALIFIER_RE = re.compile(
    r"\s*\((?:unverified|guest|bot|external|extern|invit[ée]|gast|gość|гость|外部|khách|chưa xác minh|bên ngoài|ẩn danh)\)\s*$",
    re.IGNORECASE,
)
_NAME_COLLISION_PAREN_RE = re.compile(r"\s+\(\d+\)\s*$")
_NAME_COLLISION_NUM_RE = re.compile(r"\s+\d+$")
_MAX_AVATAR_ENTRIES = 500
_MAX_BLOB_ENTRIES = 50
_MAX_BLOB_BYTES = 24 * 1024


def _valid_google_avatar_url(value: object) -> str | None:
    if not isinstance(value, str) or not value or len(value) > 2048:
        return None
    try:
        parsed = urlsplit(value)
    except ValueError:
        return None
    if (
        parsed.scheme != "https"
        or parsed.username is not None
        or parsed.password is not None
        or parsed.port is not None
        or not parsed.hostname
        or not _GOOGLE_AVATAR_HOST.fullmatch(parsed.hostname.lower())
    ):
        return None
    return value


def _valid_discord_avatar_url(value: object) -> str | None:
    if not isinstance(value, str) or not value or len(value) > 2048:
        return None
    try:
        parsed = urlsplit(value)
    except ValueError:
        return None
    if (
        parsed.scheme != "https"
        or parsed.username is not None
        or parsed.password is not None
        or parsed.port is not None
        or not parsed.hostname
        or parsed.hostname.lower() != _DISCORD_AVATAR_HOST
        or not _DISCORD_AVATAR_PATH.fullmatch(parsed.path)
    ):
        return None
    return value


def valid_avatar_url(value: object) -> str | None:
    google = _valid_google_avatar_url(value)
    if google:
        return google
    discord = _valid_discord_avatar_url(value)
    if discord:
        return discord
    if isinstance(value, str) and len(value) <= 256 and _STORED_AVATAR_PATH.fullmatch(value):
        return value
    return None


def _has_valid_image_magic(mime: str, raw: bytes) -> bool:
    if len(raw) < 16:
        return False
    if mime == "image/png":
        return raw.startswith(b"\x89PNG\r\n\x1a\n")
    if mime == "image/jpeg":
        return raw.startswith(b"\xff\xd8\xff")
    if mime == "image/webp":
        return raw[:4] == b"RIFF" and raw[8:12] == b"WEBP"
    return False


def decode_avatar_data_url(value: object) -> tuple[str, bytes, str] | None:
    """Strictly validate a compact base64 WebP/JPEG/PNG avatar thumbnail (<= 24 KB, magic-checked)."""
    if not isinstance(value, str) or len(value) < 32 or len(value) > 34_000:
        return None
    match = _DATA_AVATAR_RE.fullmatch(value)
    if not match:
        return None
    mime, b64 = match.group(1), match.group(2)
    try:
        raw = base64.b64decode(b64, validate=True)
    except (ValueError, TypeError):
        return None
    if len(raw) < 16 or len(raw) > _MAX_BLOB_BYTES or not _has_valid_image_magic(mime, raw):
        return None
    digest = hashlib.sha256(raw).hexdigest()[:12]
    return mime, raw, digest


def _normalize_name_key(name: object) -> str | None:
    if not isinstance(name, str):
        return None
    text = normalize(name).rstrip()
    if not text:
        return None
    while True:
        prev = text
        text = _NAME_QUALIFIER_RE.sub("", text)
        text = _NAME_COLLISION_PAREN_RE.sub("", text)
        text = _NAME_COLLISION_NUM_RE.sub("", text)
        text = text.rstrip()
        if text == prev:
            break
    cleaned = text.strip().lower()
    if not cleaned or len(cleaned) > 120:
        return None
    return f"name:{cleaned}"


def _stored_avatar_path(meeting_id: int, speaker_id: str, digest: str) -> str:
    return f"/transcripts/by-id/{meeting_id}/speakers/{speaker_id}/avatar?v={digest}"


def _unambiguous_name_keys(speakers: dict) -> set[str]:
    counts: dict[str, int] = {}
    for entry in speakers.values():
        if not isinstance(entry, dict) or entry.get("status") == "unknown":
            continue
        nk = _normalize_name_key(entry.get("name") or entry.get("candidate_name"))
        if nk:
            counts[nk] = counts.get(nk, 0) + 1
    return {k for k, c in counts.items() if c == 1}


def _entry_avatar_url(registry: dict, entry: dict | None, *, meeting_id: int | None = None) -> str | None:
    if not entry or entry.get("status") == "unknown":
        return None
    candidate = entry.get("avatar_url")
    if not candidate:
        pid = entry.get("participant_id")
        if isinstance(pid, str) and pid:
            candidate = (registry.get("avatars") or {}).get(pid)
    if not candidate and meeting_id is not None:
        blob_key = entry.get("avatar_blob_key")
        if isinstance(blob_key, str) and blob_key:
            blob = (registry.get("avatar_blobs") or {}).get(blob_key)
            if isinstance(blob, dict) and isinstance(blob.get("digest"), str):
                candidate = _stored_avatar_path(meeting_id, str(entry.get("speaker_id") or ""), blob["digest"])
    return valid_avatar_url(candidate)


def speaker_avatar_blob(data: dict, speaker_id: str) -> tuple[str, bytes, str] | None:
    """Return validated ``(mime, bytes, digest)`` for a stored Teams/meeting-local speaker avatar."""
    registry = data.get("speaker_registry")
    if not isinstance(registry, dict):
        return None
    speakers = registry.get("speakers")
    blobs = registry.get("avatar_blobs")
    if not isinstance(speakers, dict) or not isinstance(blobs, dict):
        return None
    entry = speakers.get(speaker_id)
    if not isinstance(entry, dict) or entry.get("status") == "unknown":
        return None
    blob_key = entry.get("avatar_blob_key")
    if not isinstance(blob_key, str) or blob_key not in blobs:
        nk = _normalize_name_key(entry.get("name") or entry.get("candidate_name"))
        if nk and nk in _unambiguous_name_keys(speakers) and nk in blobs:
            blob_key = nk
        else:
            return None
    rec = blobs.get(blob_key)
    if not isinstance(rec, dict):
        return None
    mime = rec.get("mime")
    b64 = rec.get("b64")
    if not isinstance(mime, str) or not isinstance(b64, str):
        return None
    return decode_avatar_data_url(f"data:{mime};base64,{b64}")


def _registry(data):
    return copy.deepcopy(data.get("speaker_registry") or {"version": "speaker-registry.v1", "speakers": {}, "bindings": {}, "segments": {}})


def record_avatars(
    data: dict,
    avatars: dict[str, str],
    *,
    meeting_id: int | None = None,
    platform: str = "google_meet",
) -> tuple[bool, int]:
    """Store strictly validated participant avatars inside speaker_registry.

    - Google Meet: stores public ``lh*.googleusercontent.com`` URLs keyed by ``participant_id``.
    - MS Teams: stores compact magic-checked WebP/JPEG/PNG thumbnails (<= 24 KB) keyed by
      ``name:<normalized-display-name>`` and attaches authenticated meeting-local avatar URLs
      to matching unambiguous Teams speakers.
    """
    if not isinstance(avatars, dict) or not avatars:
        return False, 0
    registry = _registry(data)
    changed = False
    accepted = 0

    if platform == "teams":
        blobs = registry.setdefault("avatar_blobs", {})
        if not isinstance(blobs, dict):
            blobs = {}
            registry["avatar_blobs"] = blobs
        for raw_key, raw_val in avatars.items():
            if not isinstance(raw_key, str) or not raw_key.startswith("name:") or len(raw_key) > 160:
                continue
            norm_key = _normalize_name_key(raw_key[5:])
            if not norm_key:
                continue
            decoded = decode_avatar_data_url(raw_val)
            if not decoded:
                continue
            mime, raw_bytes, digest = decoded
            canonical_b64 = base64.b64encode(raw_bytes).decode("ascii")
            accepted += 1
            existing = blobs.get(norm_key)
            if not isinstance(existing, dict) or existing.get("digest") != digest or existing.get("mime") != mime:
                blobs.pop(norm_key, None)
                blobs[norm_key] = {"mime": mime, "b64": canonical_b64, "digest": digest}
                changed = True
        while len(blobs) > _MAX_BLOB_ENTRIES:
            blobs.pop(next(iter(blobs)))
            changed = True
        speakers = registry.get("speakers") or {}
        unique_names = _unambiguous_name_keys(speakers)
        for entry in speakers.values():
            if not isinstance(entry, dict) or entry.get("status") == "unknown":
                continue
            nk = entry.get("avatar_blob_key") or _normalize_name_key(entry.get("name") or entry.get("candidate_name"))
            if not isinstance(nk, str) or nk not in blobs:
                continue
            if entry.get("avatar_blob_key") != nk and nk not in unique_names:
                continue
            blob = blobs[nk]
            if entry.get("avatar_blob_key") != nk:
                entry["avatar_blob_key"] = nk
                changed = True
            if meeting_id is not None and isinstance(blob.get("digest"), str):
                url = _stored_avatar_path(meeting_id, str(entry.get("speaker_id") or ""), blob["digest"])
                if entry.get("avatar_url") != url:
                    entry["avatar_url"] = url
                    changed = True
        if changed:
            data["speaker_registry"] = registry
        return changed, accepted

    avatar_map = registry.setdefault("avatars", {})
    if not isinstance(avatar_map, dict):
        avatar_map = {}
        registry["avatars"] = avatar_map
    for pid, raw_url in avatars.items():
        if not isinstance(pid, str) or not pid or len(pid) > 512:
            continue
        url = _valid_discord_avatar_url(raw_url) if platform == "discord" else _valid_google_avatar_url(raw_url)
        if not url:
            continue
        accepted += 1
        if avatar_map.get(pid) != url:
            avatar_map.pop(pid, None)
            avatar_map[pid] = url
            changed = True
    while len(avatar_map) > _MAX_AVATAR_ENTRIES:
        avatar_map.pop(next(iter(avatar_map)))
        changed = True
    for entry in registry.get("speakers", {}).values():
        pid = entry.get("participant_id")
        if isinstance(pid, str) and pid in avatar_map:
            url = avatar_map[pid]
            if entry.get("avatar_url") != url:
                entry["avatar_url"] = url
                changed = True
    if changed:
        data["speaker_registry"] = registry
    return changed, accepted


def has_source_assignment(entry):
    if not entry:
        return False
    if entry.get("participant_id"):
        return True
    # Naming an acoustic voice does not assign the whole segment to that voice.
    if any(h.get("recording_key") for h in entry.get("history", [])):
        return False
    return bool(entry.get("manual") or entry.get("status") in ("confirmed", "observed"))


def _record(entry, *, name, status, source, actor=None):
    history = entry.setdefault("history", [])
    if len(history) >= 100:
        raise CorrectionConflict("Speaker history limit reached")
    entry.update(name=name, status=status, source=source, revision=entry.get("revision", 0) + 1)
    history.append({"revision": entry["revision"], "name": name, "status": status, "source": source, "participant_id": entry.get("participant_id"), "actor_id": actor, "at": _now()})


def _event(data, meeting, entry):
    event = {"version": "speaker-revision.v1", "type": "speaker.revised", "event_id": str(uuid4()),
             "meeting_id": meeting["id"], "platform": meeting["platform"], "native_meeting_id": meeting.get("native_meeting_id"),
             "speaker_id": entry["speaker_id"], "revision": entry["revision"], "kind": "speaker", "at": _now()}
    data["transcript_outbox"] = [*(data.get("transcript_outbox") or []), event]


_TEAMS_CSRC_KEY = re.compile(r"^csrc:(\d+)$")
_TEAMS_CSRC_SID = re.compile(r"^csrc-(\d+):")


def _teams_csrc_key(segment: dict) -> str | None:
    speaker_key = segment.get("speaker_key")
    if isinstance(speaker_key, str):
        match = _TEAMS_CSRC_KEY.match(speaker_key.strip())
        if match:
            return f"csrc:{match.group(1)}"
    sid = segment.get("segment_id")
    if isinstance(sid, str):
        match = _TEAMS_CSRC_SID.match(sid.strip())
        if match:
            return f"csrc:{match.group(1)}"
    return None


def observe(data: dict, meeting: dict, segments: list[dict]) -> bool:
    registry = _registry(data)
    changed = False
    for segment in segments:
        sid = segment.get("segment_id")
        if not sid or segment.get("source") == "chat":
            continue
        participant = segment.get("participant_id")
        trusted_meet = meeting["platform"] == "google_meet" and segment.get("source") == "glow-bound" and isinstance(participant, str) and 0 < len(participant) <= 512
        trusted_discord = meeting.get("platform") == "discord" and segment.get("source") == "glow-bound" and isinstance(participant, str) and 0 < len(participant) <= 512
        teams_csrc = _teams_csrc_key(segment) if meeting.get("platform") == "teams" and segment.get("source") in (None, "merged") else None
        trusted_teams = teams_csrc is not None
        trusted_participant = trusted_meet or trusted_discord
        trusted = trusted_participant or trusted_teams
        trusted_source = "meet_dom" if trusted_meet else ("discord_voice" if trusted_discord else "teams_csrc")
        participant_key = ("meet:" + participant) if trusted_meet else (("discord:" + participant) if trusted_discord else None)
        source_key = teams_csrc if trusted_teams else str(segment.get("speaker_key") or str(sid).rsplit(":", 1)[0])
        binding = f'{segment.get("session_uid") or "legacy"}:{source_key}'
        speaker_id = registry["segments"].get(sid) or registry["bindings"].get(binding) or (registry["bindings"].get(participant_key) if participant_key else None)
        speaker_id = speaker_id or str(uuid5(NAMESPACE_URL, f'tina:meeting:{meeting["id"]}:{participant_key or binding}'))
        raw_name = normalize(str(segment.get("raw_speaker", segment.get("speaker")) or ""))[:120]
        candidate = raw_name if raw_name and not re.fullmatch(r"(?i)(speaker(?: [a-z0-9]+)?|unknown(?: speaker)?|ch-\d+)", raw_name) else None
        entry = registry["speakers"].get(speaker_id)
        avatar_from_map = (registry.get("avatars") or {}).get(participant) if trusted_participant else None
        avatar_url = (
            _valid_discord_avatar_url(avatar_from_map) if trusted_discord else _valid_google_avatar_url(avatar_from_map)
        ) if avatar_from_map else None
        teams_blob_key: str | None = None
        if trusted_teams and candidate:
            nk = _normalize_name_key(candidate)
            blobs = registry.get("avatar_blobs") or {}
            if nk and isinstance(blobs, dict) and nk in blobs and isinstance(blobs[nk], dict):
                other_same_name = any(
                    sid_other != speaker_id
                    and isinstance(other, dict)
                    and other.get("status") != "unknown"
                    and _normalize_name_key(other.get("name") or other.get("candidate_name")) == nk
                    for sid_other, other in registry["speakers"].items()
                )
                if not other_same_name and isinstance(blobs[nk].get("digest"), str):
                    teams_blob_key = nk
                    avatar_url = _stored_avatar_path(int(meeting["id"]), speaker_id, blobs[nk]["digest"])
        if entry is None:
            entry = {"speaker_id": speaker_id, "candidate_name": candidate, "participant_id": participant if trusted_participant else None, "manual": False, "history": []}
            if teams_blob_key:
                entry["avatar_blob_key"] = teams_blob_key
            if avatar_url:
                entry["avatar_url"] = avatar_url
            _record(entry, name=candidate if trusted else None, status="observed" if trusted and candidate else "unknown", source=trusted_source if trusted else "unattributed")
            registry["speakers"][speaker_id] = entry
            _event(data, meeting, entry)
            changed = True
        elif trusted_participant and not entry["manual"] and (entry.get("participant_id") != participant or entry.get("candidate_name") != candidate) and len(entry["history"]) < 100:
            entry.update(participant_id=participant, candidate_name=candidate)
            if avatar_url:
                entry["avatar_url"] = avatar_url
            _record(entry, name=candidate, status="observed" if candidate else "unknown", source=trusted_source)
            _event(data, meeting, entry)
            changed = True
        elif (
            trusted_teams
            and not entry["manual"]
            and candidate is not None
            and (segment.get("source") == "merged" or entry.get("status") != "observed")
            and (entry.get("name") != candidate or entry.get("candidate_name") != candidate or entry.get("status") != "observed")
            and len(entry["history"]) < 100
        ):
            entry.update(candidate_name=candidate)
            _record(entry, name=candidate, status="observed", source="teams_csrc")
            _event(data, meeting, entry)
            changed = True
        if teams_blob_key and entry.get("avatar_blob_key") != teams_blob_key:
            entry["avatar_blob_key"] = teams_blob_key
            changed = True
        if avatar_url and entry.get("avatar_url") != avatar_url:
            entry["avatar_url"] = avatar_url
            changed = True
        for key in [binding, participant_key]:
            if key and key not in registry["bindings"]:
                registry["bindings"][key] = speaker_id
                changed = True
        if registry["segments"].get(sid) != speaker_id:
            registry["segments"][sid] = speaker_id
            changed = True
        resolved_avatar = _entry_avatar_url(registry, entry, meeting_id=int(meeting["id"]))
        segment.update(raw_speaker=segment.get("raw_speaker", segment.get("speaker")), speaker=entry["name"] or "Unknown speaker",
                       speaker_id=speaker_id, speaker_revision=entry["revision"], speaker_status=entry["status"])
        if resolved_avatar:
            segment["speaker_avatar_url"] = resolved_avatar
        else:
            segment.pop("speaker_avatar_url", None)
    if changed:
        data["speaker_registry"] = registry
    return changed


def update(data, meeting, speaker_id, command: SpeakerUpdate, actor):
    registry = _registry(data)
    entry = registry["speakers"].get(speaker_id)
    if entry is None:
        raise KeyError(speaker_id)
    if entry["revision"] != command.expected_revision:
        raise CorrectionConflict("Speaker changed; reload before saving")
    entry["manual"] = True
    _record(entry, name=command.name, status="confirmed" if command.name else "unknown", source="manual", actor=actor)
    data["speaker_registry"] = registry
    _event(data, meeting, entry)


def view(data, meeting_id):
    registry = _registry(data)
    counts = {}
    for speaker_id in registry["segments"].values():
        counts[speaker_id] = counts.get(speaker_id, 0) + 1
    job = data.get("transcript_diarization") or {}
    speakers_out = []
    for sid, entry in registry["speakers"].items():
        if sid in counts or (job.get("applied_at") and any(h.get("job_id") == job.get("id") for h in entry.get("history", []))):
            item = {**entry, "segment_count": counts.get(sid, 0)}
            item.pop("avatar_blob_key", None)
            avatar = _entry_avatar_url(registry, entry, meeting_id=meeting_id)
            if avatar:
                item["avatar_url"] = avatar
            else:
                item.pop("avatar_url", None)
            speakers_out.append(item)
    return {"version": "speaker-registry.v1", "meeting_id": meeting_id, "speakers": speakers_out}


def overlay(segments, data):
    registry = _registry(data)
    result = []
    for segment in segments:
        entry = registry["speakers"].get(registry["segments"].get(segment.get("segment_id")))
        merged = {**segment}
        if entry:
            avatar = _entry_avatar_url(registry, entry)
            merged.update({
                "speaker": entry["name"] or "Unknown speaker",
                "speaker_id": entry["speaker_id"],
                "speaker_revision": entry["revision"],
                "speaker_status": entry["status"],
            })
            if avatar:
                merged["speaker_avatar_url"] = avatar
            else:
                merged.pop("speaker_avatar_url", None)
        else:
            merged.pop("speaker_avatar_url", None)
        result.append(merged)
    return result
