"""Pure-Python live meeting talk metrics and coaching nudge evaluator for TINA MCP.

Mirrors the formulas, constants, bilingual EN/VI pace thresholds, and filler/question rules in
``clients/terminal/src/web/SpeakerTalkTime.tsx`` and ``clients/terminal/src/web/liveCoachingNudges.ts``
so numbers returned over MCP match the Web UI 1-to-1.

Stateless and stdlib-only (no DB, no network, no sibling-service imports).
"""
from __future__ import annotations

import math
import re
import time
import unicodedata
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, List, Literal, Optional, Set, Tuple

# ── Shared constants (aligned with SpeakerTalkTime.tsx & liveCoachingNudges.ts) ─────────────────

MAX_SEGMENT_DURATION_MS = 10 * 60_000  # 600_000 ms (10 minutes)
MONOLOGUE_MAX_GAP_MS = 8_000           # 8s gap splits consecutive same-speaker monologue runs
OVERLAP_MIN_MS = 400                   # >= 400ms cross-speaker overlap
FALLBACK_WPM = 145                     # fallback speech rate when timestamps are absent
EPOCH_MS_THRESHOLD = 100_000_000_000   # separates epoch-ms from relative meeting-ms
LONG_MONOLOGUE_MS = 150_000            # 2m 30s continuous speech threshold

OPEN_QUESTION_STALE_MS = 75_000        # 75s unanswered open-question threshold
OPEN_QUESTION_MAX_AGE_MS = 24 * 60 * 60_000
PACE_WINDOW_MS = 60_000                # trailing 60s window for fast-pace detection
PACE_MIN_WORDS = 25
PACE_MIN_DURATION_MS = 15_000
TALK_HEAVY_MIN_TOTAL_MS = 180_000      # 3m total meeting speech before talk-heavy alerts
FUTURE_CLOCK_SKEW_TOLERANCE_MS = 30_000
MAX_SPEAKER_NAME_CHARS = 120

PaceLang = Literal["en", "vi", "auto"]

NUDGE_PRIORITY = (
    "open_question_stale",
    "monologue_long",
    "pace_fast",
    "talk_heavy",
)

# ── Bilingual text helpers ──────────────────────────────────────────────────────────────────────

_TRIVIAL_QUESTION_RE = re.compile(
    r"^(?:ok|okay|huh|what|right|really|yeah|yes|no|sure|hm+|hả|à|ừ|sao|vậy|nhỉ|chứ|hở|ủa)$",
    re.IGNORECASE | re.UNICODE,
)

_FILLER_PHRASE_RE = re.compile(
    r"(?:you\s+know|i\s+mean|sort\s+of|kind\s+of|à\s+ờ|ờ\s+à|kiểu\s+như|"
    r"nói\s+chung\s+là|thực\s+ra\s+thì|cái\s+kiểu|đại\s+loại\s+là|tức\s+là|"
    r"um+|uhm+|uh+|erm+|hmm+|ừm+|ờm+|basically|actually|literally)",
    re.IGNORECASE | re.UNICODE,
)

_CONTEXTUAL_LIKE_RE = re.compile(r",\s*like\s*,", re.IGNORECASE | re.UNICODE)

_VI_EXCLUSIVE_RE = re.compile(
    r"[ăâđêôơưĂÂĐÊÔƠƯạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳýỷỹỵ"
    r"ẠẢẤẦẨẪẬẮẰẲẴẶẸẺẼẾỀỂỄỆỈỊỌỎỐỒỔỖỘỚỜỞỠỢỤỦỨỪỬỮỰỲÝỶỸỴ]"
)

_VI_DIACRITIC_RE = re.compile(
    r"[ăâđêôơưĂÂĐÊÔƠƯàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ"
    r"ÀÁẢÃẠẰẮẲẴẶẦẤẨẪẬÈÉẺẼẸỀẾỂỄỆÌÍỈĨỊÒÓỎÕỌỒỐỔỖỘỜỚỞỠỢÙÚỦŨỤỪỨỬỮỰỲÝỶỸỴ]"
)


def _round_half_up(value: float) -> int:
    """Match JavaScript ``Math.round`` for non-negative metrics (round half up)."""
    if not math.isfinite(value):
        return 0
    return int(math.floor(value + 0.5))


def _is_unicode_letter(ch: str) -> bool:
    return unicodedata.category(ch).startswith("L")


def _is_unicode_letter_or_number(ch: str) -> bool:
    cat = unicodedata.category(ch)
    return cat.startswith("L") or cat.startswith("N")


def _is_epoch_ms(value: float) -> bool:
    return value > EPOCH_MS_THRESHOLD


def _is_finite_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _clip_label(value: str, limit: int = MAX_SPEAKER_NAME_CHARS) -> str:
    cleaned = re.sub(r"\s+", " ", value).strip()
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: max(1, limit - 1)].rstrip() + "\u2026"


def _locale_sort_key(term: str) -> Tuple[str, str]:
    """Diacritic-folded sort key aligning tie-breaks with JS ``localeCompare`` on Vietnamese."""
    folded = term.replace("đ", "d").replace("Đ", "D")
    stripped = "".join(
        ch for ch in unicodedata.normalize("NFD", folded)
        if unicodedata.category(ch) != "Mn"
    )
    return (stripped.lower(), term.lower())


def count_words(text: str) -> int:
    trimmed = (text or "").strip()
    if not trimmed:
        return 0
    return len(trimmed.split())


def format_talk_duration(ms: float) -> str:
    total_sec = max(0, _round_half_up(ms / 1000.0))
    if total_sec < 60:
        return f"{total_sec}s"
    mins = total_sec // 60
    secs = total_sec % 60
    if mins < 60:
        return f"{mins}m {secs}s" if secs > 0 else f"{mins}m"
    hrs = mins // 60
    rem_mins = mins % 60
    return f"{hrs}h {rem_mins}m" if rem_mins > 0 else f"{hrs}h"


def _normalize_filler_term(raw: str) -> str:
    collapsed = re.sub(r"\s+", " ", unicodedata.normalize("NFC", raw).lower()).strip()
    if re.fullmatch(r"u+m+", collapsed):
        return "um"
    if re.fullmatch(r"u+h+m+", collapsed):
        return "uhm"
    if re.fullmatch(r"u+h+", collapsed):
        return "uh"
    if re.fullmatch(r"e+r+m+", collapsed):
        return "erm"
    if re.fullmatch(r"h+m+", collapsed):
        return "hmm"
    if re.fullmatch(r"ừ+m+", collapsed):
        return "ừm"
    if re.fullmatch(r"ờ+m+", collapsed):
        return "ờm"
    return collapsed


def extract_filler_counts(text: str) -> Dict[str, int]:
    """Count bilingual EN + VI filler words using Unicode letter boundaries (matches SpeakerTalkTime.tsx).

    Uses an explicit cursor loop (`search(text, pos)`): when a candidate match fails a letter
    boundary (e.g. `à ờ` inside `"và ờm"` or `"mà ờ à"`), advancing by `start + 1` instead of
    `end` ensures an overlapping valid filler (`"ờm"`, `"ờ à"`) is never skipped.
    """
    normalized = unicodedata.normalize("NFC", text or "")
    counts: Dict[str, int] = {}
    if not normalized.strip():
        return counts
    length = len(normalized)
    pos = 0
    while pos < length:
        match = _FILLER_PHRASE_RE.search(normalized, pos)
        if match is None:
            break
        start, end = match.span()
        if (start > 0 and _is_unicode_letter(normalized[start - 1])) or (
            end < length and _is_unicode_letter(normalized[end])
        ):
            pos = start + 1
            continue
        term = _normalize_filler_term(match.group(0))
        counts[term] = counts.get(term, 0) + 1
        pos = end
    for _ in _CONTEXTUAL_LIKE_RE.finditer(normalized):
        counts["like"] = counts.get("like", 0) + 1
    return counts


def _strip_edge_non_alnum(text: str) -> str:
    start = 0
    end = len(text)
    while start < end and not _is_unicode_letter_or_number(text[start]):
        start += 1
    while end > start and not _is_unicode_letter_or_number(text[end - 1]):
        end -= 1
    return text[start:end].strip()


def count_meaningful_questions(text: str) -> int:
    normalized = unicodedata.normalize("NFC", text or "").strip()
    if not normalized or ("?" not in normalized and "？" not in normalized):
        return 0
    parts = re.split(r"[?？]+", normalized)
    count = 0
    for part in parts[:-1]:
        sentences = re.split(r"[.!。\n]+", part)
        clause = _strip_edge_non_alnum(sentences[-1] if sentences else "")
        if not clause:
            continue
        if _TRIVIAL_QUESTION_RE.fullmatch(clause):
            continue
        words = len(clause.split())
        if words >= 3 or len(clause) >= 14:
            count += 1
    return count


def detect_text_lang(sample_text: str = "") -> Literal["en", "vi"]:
    """Detect Vietnamese vs English using the same density rules as ``SpeakerTalkTime.tsx``."""
    text = unicodedata.normalize("NFC", sample_text or "")
    if not text:
        return "en"
    letters = sum(1 for ch in text if _is_unicode_letter(ch))
    if letters == 0:
        return "en"
    exclusive_count = len(_VI_EXCLUSIVE_RE.findall(text))
    if exclusive_count >= 2 and (exclusive_count / letters) >= 0.04:
        return "vi"
    if exclusive_count >= 4:
        return "vi"
    vi_count = len(_VI_DIACRITIC_RE.findall(text))
    return "vi" if (vi_count >= 3 and letters >= 12 and (vi_count / letters) >= 0.1) else "en"


def pace_coaching_badge(
    wpm: float,
    *,
    lang: PaceLang = "auto",
    sample_text: str = "",
) -> Optional[Dict[str, str]]:
    if not _is_finite_number(wpm) or wpm <= 0:
        return None
    resolved: Literal["en", "vi"] = (
        lang if lang in ("en", "vi") else detect_text_lang(sample_text)
    )
    if resolved == "vi":
        if wpm < 140:
            return {"label": "Slow", "tone": "neutral", "hint": "Under 140 wpm conversational Vietnamese pace"}
        if wpm <= 200:
            return {"label": "Ideal", "tone": "good", "hint": "Inside 140-200 wpm clear Vietnamese pace"}
        if wpm <= 215:
            return {"label": "Brisk", "tone": "neutral", "hint": "Slightly brisk Vietnamese pace (201-215 wpm)"}
        return {"label": "Fast", "tone": "warn", "hint": "Over 215 wpm — pause briefly between points"}

    if wpm < 115:
        return {"label": "Slow", "tone": "neutral", "hint": "Under 115 wpm conversational range"}
    if wpm <= 165:
        return {"label": "Ideal", "tone": "good", "hint": "Inside 115-165 wpm clear conversational pace"}
    if wpm <= 170:
        return {"label": "Brisk", "tone": "neutral", "hint": "Slightly brisk pace (166-170 wpm)"}
    return {"label": "Fast", "tone": "warn", "hint": "Over 170 wpm — pause briefly between points"}


# ── Timestamp & interval helpers ────────────────────────────────────────────────────────────────

def parse_iso_epoch_ms(raw: Any) -> Optional[float]:
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    ts_ms = dt.timestamp() * 1000.0
    return ts_ms if (math.isfinite(ts_ms) and ts_ms >= 0) else None


def _to_ms_from_seconds_or_ms(value: Any) -> Optional[float]:
    if not _is_finite_number(value):
        return None
    num = float(value)
    if num < 0:
        return None
    return num * 1000.0 if num < EPOCH_MS_THRESHOLD else num


def _to_ms_direct(value: Any) -> Optional[float]:
    if not _is_finite_number(value):
        return None
    num = float(value)
    return num if num >= 0 else None


def _resolve_timestamp_pair(
    raw: Dict[str, Any],
) -> Tuple[Optional[float], Optional[float], Optional[Tuple[float, float, bool]]]:
    """Resolve `(start_ms, end_ms, interval)` using matched pairs so clocks never mix across fields."""
    candidates = (
        (_to_ms_direct(raw.get("tsMs")), _to_ms_direct(raw.get("endTsMs"))),
        (_to_ms_direct(raw.get("start_ms")), _to_ms_direct(raw.get("end_ms"))),
        (_to_ms_from_seconds_or_ms(raw.get("start")), _to_ms_from_seconds_or_ms(raw.get("end"))),
        (parse_iso_epoch_ms(raw.get("absolute_start_time")), parse_iso_epoch_ms(raw.get("absolute_end_time"))),
    )
    fallback_start: Optional[float] = None
    fallback_end: Optional[float] = None
    for st, en in candidates:
        if st is not None and fallback_start is None:
            fallback_start = st
            fallback_end = en
        if st is not None and en is not None:
            st_epoch = _is_epoch_ms(st)
            en_epoch = _is_epoch_ms(en)
            if st_epoch == en_epoch and en > st:
                clamped_end = min(en, st + MAX_SEGMENT_DURATION_MS)
                return st, clamped_end, (st, clamped_end, st_epoch)
    return fallback_start, fallback_end, None


def _extract_speaker_id(raw: Dict[str, Any]) -> str:
    for key in ("speaker_id", "speakerId", "speaker_key", "speakerKey"):
        val = raw.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def _normalize_segment(raw: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    if raw.get("completed") is False:
        return None

    text = raw.get("text") if isinstance(raw.get("text"), str) else ""
    words = count_words(text)
    raw_rev = raw.get("revision")
    revision = int(raw_rev) if isinstance(raw_rev, (int, float)) and not isinstance(raw_rev, bool) and math.isfinite(raw_rev) else 0

    # Mirror `fetchDurableTranscript` (liveMeetings.ts): ignore blank segments with no revision.
    if words == 0 and revision <= 0:
        return None

    start_ms, end_ms, interval = _resolve_timestamp_pair(raw)
    if words == 0 and interval is None:
        return None

    raw_speaker = raw.get("speaker")
    speaker = _clip_label(raw_speaker) if isinstance(raw_speaker, str) and raw_speaker.strip() else ""
    has_speaker_label = bool(speaker)
    speaker_id = _extract_speaker_id(raw)
    group_key = f"id:{speaker_id}" if speaker_id else f"name:{(speaker or 'Speaker').lower()}"
    seg_id = raw.get("segment_id") or raw.get("id")
    seg_id_str = str(seg_id).strip() if seg_id is not None and str(seg_id).strip() else None

    return {
        "id": seg_id_str,
        "speaker": speaker or "Speaker",
        "has_speaker_label": has_speaker_label,
        "group_key": group_key,
        "text": text,
        "words": words,
        "start_ms": start_ms,
        "end_ms": end_ms,
        "interval": interval,
    }


def _dominant_clock_is_epoch(measured: List[Dict[str, Any]]) -> bool:
    """Choose the majority clock across measured intervals (ties favor epoch)."""
    epoch_count = sum(1 for seg in measured if seg["interval"][2])
    rel_count = len(measured) - epoch_count
    return epoch_count >= rel_count and epoch_count > 0


def _sum_merged_intervals(intervals: List[Tuple[float, float]]) -> float:
    if not intervals:
        return 0.0
    ordered = sorted(intervals, key=lambda pair: (pair[0], pair[1]))
    total = 0.0
    cur_start, cur_end = ordered[0]
    for start, end in ordered[1:]:
        if start <= cur_end:
            if end > cur_end:
                cur_end = end
        else:
            total += cur_end - cur_start
            cur_start, cur_end = start, end
    total += cur_end - cur_start
    return total


def _compute_window_duration_and_words(
    slices: List[Tuple[float, float, float]],
) -> Tuple[float, float]:
    """Merge overlapping spans while scaling words proportionally to newly covered duration."""
    if not slices:
        return 0.0, 0.0
    ordered = sorted(slices, key=lambda row: (row[0], row[1]))
    duration_ms = 0.0
    words = 0.0
    covered_end = float("-inf")
    for start, end, seg_words in ordered:
        span_dur = end - start
        if span_dur <= 0:
            continue
        eff_start = max(start, covered_end)
        if end <= eff_start:
            continue
        added_dur = end - eff_start
        duration_ms += added_dur
        words += seg_words * (added_dur / span_dur)
        covered_end = end
    return duration_ms, words


def _estimate_fallback_duration_ms(words: int) -> float:
    if words <= 0:
        return 0.0
    return float(max(1200, _round_half_up((words / FALLBACK_WPM) * 60_000.0)))


def _rate_per_minute(count: int, duration_ms: float) -> float:
    if count <= 0 or duration_ms < 15_000:
        return 0.0
    return _round_half_up((count / (duration_ms / 60_000.0)) * 10.0) / 10.0


def _top_fillers(counts: Dict[str, int], limit: int = 4) -> List[Dict[str, Any]]:
    ordered = sorted(counts.items(), key=lambda item: (-item[1], _locale_sort_key(item[0])))
    return [{"term": term, "count": cnt} for term, cnt in ordered[:limit]]


def _tail_text_for_words(text: str, keep_words: int) -> str:
    if keep_words <= 0:
        return ""
    tokens = text.split()
    if keep_words >= len(tokens):
        return text
    return " ".join(tokens[-keep_words:])


def _slice_segments_to_window(
    normalized: List[Dict[str, Any]],
    window_sec: int,
) -> Tuple[List[Dict[str, Any]], bool]:
    if window_sec <= 0:
        return normalized, False
    measured = [seg for seg in normalized if seg["interval"] is not None]
    if not measured:
        return normalized, False

    use_epoch = _dominant_clock_is_epoch(measured)
    pool = [seg for seg in measured if seg["interval"][2] == use_epoch]
    window_end = max(seg["interval"][1] for seg in pool)
    window_start = window_end - (window_sec * 1000.0)

    sliced: List[Dict[str, Any]] = []
    for seg in normalized:
        interval = seg["interval"]
        if interval is None or interval[2] != use_epoch:
            continue
        start, end, is_epoch = interval
        if end <= window_start or start >= window_end:
            continue
        clip_start = max(start, window_start)
        clip_end = min(end, window_end)
        orig_dur = end - start
        if clip_end <= clip_start or orig_dur <= 0:
            continue
        ratio = (clip_end - clip_start) / orig_dur
        if ratio >= 0.999:
            sliced.append(seg)
        else:
            scaled_words = _round_half_up(seg["words"] * ratio) if seg["words"] > 0 else 0
            sliced_text = _tail_text_for_words(seg["text"], scaled_words) if clip_start > start else seg["text"]
            sliced.append({
                **seg,
                # Clear segment id when clipped from the left so pre-window question IDs are not re-credited.
                "id": None if clip_start > start else seg["id"],
                "text": sliced_text,
                "start_ms": clip_start,
                "end_ms": clip_end,
                "interval": (clip_start, clip_end, is_epoch),
                "words": scaled_words,
            })
    return sliced, True


def resolve_item_age_ms(
    start_ms: Any,
    now_ms: float,
    first_epoch_ms: Optional[float] = None,
    tail_relative_ms: Optional[float] = None,
) -> Optional[float]:
    if not _is_finite_number(start_ms) or float(start_ms) < 0:
        return None
    start_val = float(start_ms)
    if _is_epoch_ms(start_val):
        if not _is_epoch_ms(now_ms):
            return None
        if start_val - now_ms > FUTURE_CLOCK_SKEW_TOLERANCE_MS:
            return None
        age = max(0.0, now_ms - start_val)
        return age if age <= OPEN_QUESTION_MAX_AGE_MS else None
    if first_epoch_ms is not None and _is_epoch_ms(first_epoch_ms) and _is_epoch_ms(now_ms):
        anchored = first_epoch_ms + start_val
        if anchored - now_ms > FUTURE_CLOCK_SKEW_TOLERANCE_MS:
            return None
        age = max(0.0, now_ms - anchored)
        return age if age <= OPEN_QUESTION_MAX_AGE_MS else None
    if tail_relative_ms is not None and _is_finite_number(tail_relative_ms) and not _is_epoch_ms(tail_relative_ms):
        age = tail_relative_ms - start_val
        return age if 0 <= age <= OPEN_QUESTION_MAX_AGE_MS else None
    return None


def resolve_item_age_sec(
    start_ms: Any,
    now_ms: Optional[float] = None,
    first_epoch_ms: Optional[float] = None,
    tail_relative_ms: Optional[float] = None,
) -> Optional[int]:
    ref_now = float(now_ms) if now_ms is not None else time.time() * 1000.0
    age_ms = resolve_item_age_ms(start_ms, ref_now, first_epoch_ms, tail_relative_ms)
    if age_ms is None:
        return None
    return max(0, _round_half_up(age_ms / 1000.0))


def _talk_heavy_target_max(speaker_count: int, meeting_type: Optional[str]) -> int:
    """Mirror ``assessTalkToListen`` targetMax presets from ``SpeakerTalkTime.tsx``."""
    equal_share = _round_half_up(100.0 / speaker_count)
    preset = (meeting_type or "").strip().lower()
    if preset == "client":
        return 50
    if preset == "one_on_one":
        return 55
    if preset == "standup":
        return min(60, equal_share + 15)
    return min(65, equal_share + 15)


# ── Core stats & live nudges computation ────────────────────────────────────────────────────────

def _order_for_runs(normalized: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Keep untimed segments in place while ensuring timed segments are processed chronologically."""
    timed = [seg for seg in normalized if seg["interval"] is not None]
    if len(timed) < 2:
        return normalized
    timed_sorted = iter(sorted(timed, key=lambda s: (s["interval"][2], s["interval"][0], s["interval"][1])))
    return [next(timed_sorted) if seg["interval"] is not None else seg for seg in normalized]


def _compute_stats_from_normalized(
    normalized: List[Dict[str, Any]],
    *,
    question_segment_ids: Optional[Set[str]] = None,
    lang: PaceLang = "auto",
) -> Dict[str, Any]:
    ordered = _order_for_runs(normalized)
    by_speaker: Dict[str, Dict[str, Any]] = {}
    measured_spans: List[Tuple[str, float, float, bool]] = []
    meeting_filler_map: Dict[str, int] = {}
    all_sample_texts: List[str] = []
    active_run: Optional[Dict[str, Any]] = None

    def finalize_run(run: Optional[Dict[str, Any]]) -> None:
        if not run:
            return
        acc = by_speaker.get(run["group_key"])
        if not acc:
            return
        run_dur = (
            _sum_merged_intervals(run["epoch_intervals"])
            + _sum_merged_intervals(run["rel_intervals"])
            + run["estimated_ms"]
        )
        acc["conversation_turns"] += 1
        cand_dur = _round_half_up(run_dur)
        cand_words = run["words"]
        if (
            cand_dur > acc["longest_monologue_ms"]
            or (cand_dur == acc["longest_monologue_ms"] and cand_words > acc["longest_monologue_words"])
        ):
            acc["longest_monologue_ms"] = cand_dur
            acc["longest_monologue_words"] = cand_words

    for seg in ordered:
        words = seg["words"]
        interval = seg["interval"]
        est_ms = 0.0 if interval is not None else _estimate_fallback_duration_ms(words)
        if words == 0 and interval is None and est_ms == 0.0:
            continue

        group_key = seg["group_key"]
        label = seg["speaker"]
        acc = by_speaker.get(group_key)
        if acc is None:
            acc = {
                "key": group_key,
                "label": label,
                "epoch_intervals": [],
                "rel_intervals": [],
                "estimated_ms": 0.0,
                "measured_words": 0,
                "words": 0,
                "turns": 0,
                "conversation_turns": 0,
                "longest_monologue_ms": 0,
                "longest_monologue_words": 0,
                "questions_asked": 0,
                "filler_count": 0,
                "filler_map": {},
                "overlaps_initiated": 0,
                "sample_texts": [],
            }
            by_speaker[group_key] = acc

        if label and (acc["label"] == "Speaker" or label.lower() != "speaker"):
            acc["label"] = label

        if interval is not None:
            start, end, is_epoch = interval
            if is_epoch:
                acc["epoch_intervals"].append((start, end))
            else:
                acc["rel_intervals"].append((start, end))
            acc["measured_words"] += words
            measured_spans.append((group_key, start, end, is_epoch))
        else:
            acc["estimated_ms"] += est_ms

        acc["words"] += words
        acc["turns"] += 1
        if seg["text"]:
            acc["sample_texts"].append(seg["text"])
            all_sample_texts.append(seg["text"])

        punctuated_qs = count_meaningful_questions(seg["text"])
        if punctuated_qs > 0:
            acc["questions_asked"] += punctuated_qs
        elif seg["id"] and question_segment_ids and seg["id"] in question_segment_ids:
            acc["questions_asked"] += 1

        seg_fillers = extract_filler_counts(seg["text"])
        for term, cnt in seg_fillers.items():
            acc["filler_map"][term] = acc["filler_map"].get(term, 0) + cnt
            meeting_filler_map[term] = meeting_filler_map.get(term, 0) + cnt
            acc["filler_count"] += cnt

        can_continue = False
        if active_run is not None and active_run["group_key"] == group_key:
            can_continue = True
            run_epoch = active_run["run_epoch"]
            if interval is not None and run_epoch is not None:
                if run_epoch != interval[2]:
                    can_continue = False
                elif (
                    interval[0] - active_run["run_max_end"] > MONOLOGUE_MAX_GAP_MS
                    or active_run["run_min_start"] - interval[1] > MONOLOGUE_MAX_GAP_MS
                ):
                    can_continue = False

        if not can_continue:
            finalize_run(active_run)
            active_run = {
                "group_key": group_key,
                "epoch_intervals": [(interval[0], interval[1])] if (interval and interval[2]) else [],
                "rel_intervals": [(interval[0], interval[1])] if (interval and not interval[2]) else [],
                "estimated_ms": est_ms,
                "words": words,
                "run_epoch": interval[2] if interval is not None else None,
                "run_min_start": interval[0] if interval is not None else None,
                "run_max_end": interval[1] if interval is not None else None,
            }
        else:
            assert active_run is not None
            if interval is not None:
                if interval[2]:
                    active_run["epoch_intervals"].append((interval[0], interval[1]))
                else:
                    active_run["rel_intervals"].append((interval[0], interval[1]))
                if active_run["run_epoch"] is None:
                    active_run["run_epoch"] = interval[2]
                    active_run["run_min_start"] = interval[0]
                    active_run["run_max_end"] = interval[1]
                else:
                    if interval[0] < active_run["run_min_start"]:
                        active_run["run_min_start"] = interval[0]
                    if interval[1] > active_run["run_max_end"]:
                        active_run["run_max_end"] = interval[1]
            else:
                active_run["estimated_ms"] += est_ms
            active_run["words"] += words

    finalize_run(active_run)

    # Detect cross-speaker overlaps using measured timestamps only (same clock)
    overlap_count = 0

    def count_overlaps(spans: List[Tuple[str, float, float]]) -> None:
        nonlocal overlap_count
        if len(spans) < 2:
            return
        ordered_spans = sorted(spans, key=lambda row: (row[1], row[2]))
        for i in range(1, len(ordered_spans)):
            inc_key, inc_start, inc_end = ordered_spans[i]
            overlapped = False
            for j in range(i - 1, -1, -1):
                prev_key, _prev_start, prev_end = ordered_spans[j]
                if prev_end <= inc_start:
                    continue
                if prev_key == inc_key:
                    continue
                ov_ms = min(prev_end, inc_end) - inc_start
                if ov_ms >= OVERLAP_MIN_MS and inc_start <= prev_end - OVERLAP_MIN_MS:
                    overlapped = True
                    break
            if overlapped:
                overlap_count += 1
                by_speaker[inc_key]["overlaps_initiated"] += 1

    if len(by_speaker) >= 2:
        count_overlaps([(k, s, e) for k, s, e, is_ep in measured_spans if is_ep])
        count_overlaps([(k, s, e) for k, s, e, is_ep in measured_spans if not is_ep])

    computed = []
    for acc in by_speaker.values():
        measured_ms = _sum_merged_intervals(acc["epoch_intervals"]) + _sum_merged_intervals(acc["rel_intervals"])
        duration_ms = measured_ms + acc["estimated_ms"]
        computed.append({**acc, "measured_ms": measured_ms, "duration_ms": duration_ms})

    computed.sort(key=lambda row: (-row["duration_ms"], -row["words"], row["label"].lower()))

    total_duration_ms = sum(row["duration_ms"] for row in computed)
    total_measured_ms = sum(row["measured_ms"] for row in computed)
    total_measured_words = sum(row["measured_words"] for row in computed)
    total_words = sum(row["words"] for row in computed)
    total_segments = sum(row["turns"] for row in computed)
    total_questions_asked = sum(row["questions_asked"] for row in computed)
    total_filler_count = sum(row["filler_count"] for row in computed)
    longest_monologue_ms = max((row["longest_monologue_ms"] for row in computed), default=0)

    overall_sample = " ".join(all_sample_texts[:200])
    resolved_lang: Literal["en", "vi"] = (
        lang if lang in ("en", "vi") else detect_text_lang(overall_sample)
    )

    speakers_out: List[Dict[str, Any]] = []
    for row in computed:
        if total_duration_ms > 0:
            share_pct = _round_half_up((row["duration_ms"] / total_duration_ms) * 100.0)
        elif total_words > 0:
            share_pct = _round_half_up((row["words"] / total_words) * 100.0)
        else:
            share_pct = 0

        measured_mins = row["measured_ms"] / 60_000.0
        wpm = (
            _round_half_up(row["measured_words"] / measured_mins)
            if (measured_mins >= 0.05 and row["measured_words"] > 0)
            else 0
        )
        speaker_sample = " ".join(row["sample_texts"][:100])
        badge = pace_coaching_badge(wpm, lang=lang, sample_text=speaker_sample)
        conv_turns = row["conversation_turns"]
        speakers_out.append({
            "speaker": row["label"],
            "duration_ms": _round_half_up(row["duration_ms"]),
            "share_pct": share_pct,
            "words": row["words"],
            "wpm": wpm,
            "pace_badge": badge["label"] if badge else None,
            "turns": row["turns"],
            "conversation_turns": conv_turns,
            "avg_turn_ms": _round_half_up(row["duration_ms"] / conv_turns) if conv_turns > 0 else 0,
            "longest_monologue_ms": row["longest_monologue_ms"],
            "questions_asked": row["questions_asked"],
            "filler_count": row["filler_count"],
            "fillers_per_min": _rate_per_minute(row["filler_count"], row["duration_ms"]),
            "top_fillers": _top_fillers(row["filler_map"], limit=4),
            "overlaps_initiated": row["overlaps_initiated"],
        })

    total_measured_mins = total_measured_ms / 60_000.0
    avg_wpm = (
        _round_half_up(total_measured_words / total_measured_mins)
        if (total_measured_mins >= 0.05 and total_measured_words > 0)
        else 0
    )
    avg_badge = pace_coaching_badge(avg_wpm, lang=lang, sample_text=overall_sample)

    return {
        "lang": resolved_lang,
        "total_duration_ms": _round_half_up(total_duration_ms),
        "total_words": total_words,
        "total_segments": total_segments,
        "avg_wpm": avg_wpm,
        "avg_pace_badge": avg_badge["label"] if avg_badge else None,
        "longest_monologue_ms": longest_monologue_ms,
        "total_questions_asked": total_questions_asked,
        "total_filler_count": total_filler_count,
        "fillers_per_min": _rate_per_minute(total_filler_count, total_duration_ms),
        "top_fillers": _top_fillers(meeting_filler_map, limit=5),
        "overlap_count": overlap_count,
        "speakers": speakers_out,
    }


def _evaluate_active_nudges(
    normalized: List[Dict[str, Any]],
    stats: Dict[str, Any],
    *,
    state_items: Optional[List[Dict[str, Any]]] = None,
    meeting_type: Optional[str] = None,
    meeting_start_epoch_ms: Optional[float] = None,
    lang: PaceLang = "auto",
    now_ms: Optional[float] = None,
    is_live: bool = True,
) -> List[Dict[str, Any]]:
    if not is_live:
        return []

    ref_now_ms = float(now_ms) if now_ms is not None else time.time() * 1000.0

    first_epoch_ms: Optional[float] = (
        meeting_start_epoch_ms if (meeting_start_epoch_ms is not None and _is_epoch_ms(meeting_start_epoch_ms)) else None
    )
    for seg in normalized:
        s_ms = seg["start_ms"]
        if s_ms is not None and _is_epoch_ms(s_ms):
            if first_epoch_ms is None or s_ms < first_epoch_ms:
                first_epoch_ms = s_ms

    measured = [seg for seg in normalized if seg["interval"] is not None]
    tail_relative_ms: Optional[float] = max(
        (seg["interval"][1] for seg in measured if not seg["interval"][2]),
        default=None,
    )

    nudges: List[Dict[str, Any]] = []

    # 1. Open question stale (> 75s)
    oldest_q: Optional[Tuple[Dict[str, Any], float, Optional[float], Optional[str]]] = None
    for item in state_items or []:
        if not isinstance(item, dict):
            continue
        if item.get("type") != "question" or item.get("status") != "open" or item.get("stale"):
            continue
        ev_list = item.get("evidence") if isinstance(item.get("evidence"), list) else []
        ev = next(
            (e for e in ev_list if isinstance(e, dict) and _is_finite_number(e.get("start_ms")) and float(e["start_ms"]) >= 0),
            None,
        )
        if ev is None:
            continue
        age_ms = resolve_item_age_ms(ev.get("start_ms"), ref_now_ms, first_epoch_ms, tail_relative_ms)
        if age_ms is None or age_ms <= OPEN_QUESTION_STALE_MS:
            continue
        if oldest_q is None or age_ms > oldest_q[1]:
            oldest_q = (item, age_ms, float(ev["start_ms"]), ev.get("segment_id"))

    if oldest_q is not None:
        item, age_ms, q_start_ms, q_seg_id = oldest_q
        q_text = re.sub(r"\s+", " ", str(item.get("text") or "")).strip()
        short_q = q_text if len(q_text) <= 72 else q_text[:71].rstrip() + "\u2026"
        nudges.append({
            "kind": "open_question_stale",
            "severity": "warn",
            "item_id": item.get("id"),
            "segment_id": q_seg_id,
            "start_ms": _round_half_up(q_start_ms) if q_start_ms is not None else None,
            "metric": format_talk_duration(age_ms),
            "message": f'Unanswered open question ({format_talk_duration(age_ms)}): "{short_q}"',
        })

    # Choose dominant clock for trailing monologue & fast-pace nudges so 1 stray segment cannot hijack them.
    named_measured = [seg for seg in measured if seg.get("has_speaker_label")]
    if named_measured:
        use_epoch = _dominant_clock_is_epoch(named_measured)
        dom_measured = [seg for seg in named_measured if seg["interval"][2] == use_epoch]
    else:
        dom_measured = []

    if dom_measured:
        # Sort by (end, start) descending so contained shorter segments never shadow the real tail.
        by_end_desc = sorted(dom_measured, key=lambda s: (s["interval"][1], s["interval"][0]), reverse=True)
        last = by_end_desc[0]
        last_start, last_end, last_epoch = last["interval"]

        # 2. Active trailing monologue (> 150s, gap <= 8s, fresh against now_ms)
        is_fresh = (
            not last_epoch
            or not _is_epoch_ms(ref_now_ms)
            or (
                ref_now_ms - last_end <= MONOLOGUE_MAX_GAP_MS
                and last_start - ref_now_ms <= FUTURE_CLOCK_SKEW_TOLERANCE_MS
            )
        )
        if is_fresh:
            run_spans = [last]
            earliest_start = last_start
            latest_end = last_end
            for prev in by_end_desc[1:]:
                p_start, p_end, _ = prev["interval"]
                if prev["group_key"] != last["group_key"]:
                    break
                if earliest_start - p_end > MONOLOGUE_MAX_GAP_MS or p_start - latest_end > MONOLOGUE_MAX_GAP_MS:
                    break
                run_spans.append(prev)
                if p_start < earliest_start:
                    earliest_start = p_start
                if p_end > latest_end:
                    latest_end = p_end
            run_dur = _sum_merged_intervals([(s["interval"][0], s["interval"][1]) for s in run_spans])
            if run_dur > LONG_MONOLOGUE_MS:
                first_in_run = min(run_spans, key=lambda s: s["interval"][0])
                dur_label = format_talk_duration(run_dur)
                nudges.append({
                    "kind": "monologue_long",
                    "severity": "warn",
                    "speaker": last["speaker"],
                    "segment_id": first_in_run["id"],
                    "start_ms": _round_half_up(first_in_run["interval"][0]),
                    "metric": dur_label,
                    "message": f"{last['speaker']} has spoken continuously for {dur_label} — consider pausing to check alignment.",
                })

        # 3. Fast pace in trailing 60s window across all fresh named speakers
        use_now = last_epoch and _is_epoch_ms(ref_now_ms)
        window_end = ref_now_ms if use_now else last_end
        window_start = window_end - PACE_WINDOW_MS
        by_speaker_spans: Dict[str, List[Dict[str, Any]]] = {}
        for sp in dom_measured:
            by_speaker_spans.setdefault(sp["group_key"], []).append(sp)

        best_pace_candidate: Optional[Tuple[bool, int, Dict[str, Any]]] = None
        for sp_key, sp_list in by_speaker_spans.items():
            sp_last = max(sp_list, key=lambda s: (s["interval"][1], s["interval"][0]))
            sp_last_start, sp_last_end, _ = sp_last["interval"]
            fresh_pace = (
                not use_now
                or (
                    ref_now_ms - sp_last_end <= PACE_WINDOW_MS
                    and sp_last_start - ref_now_ms <= FUTURE_CLOCK_SKEW_TOLERANCE_MS
                )
            )
            if not fresh_pace:
                continue
            slices: List[Tuple[float, float, float]] = []
            sample_parts: List[str] = []
            first_win_span: Optional[Dict[str, Any]] = None
            for sp in sp_list:
                sp_start, sp_end, _ = sp["interval"]
                if sp_end <= window_start or sp_start >= window_end:
                    continue
                ov_start = max(sp_start, window_start)
                ov_end = min(sp_end, window_end)
                sp_dur = sp_end - sp_start
                if ov_end <= ov_start or sp_dur <= 0:
                    continue
                slices.append((ov_start, ov_end, sp["words"] * ((ov_end - ov_start) / sp_dur)))
                if sp["text"]:
                    sample_parts.append(sp["text"])
                if first_win_span is None or sp_start < first_win_span["interval"][0]:
                    first_win_span = sp
            win_dur, win_words = _compute_window_duration_and_words(slices)
            if _round_half_up(win_words) >= PACE_MIN_WORDS and win_dur >= PACE_MIN_DURATION_MS:
                wpm = _round_half_up(win_words / (win_dur / 60_000.0))
                sample_text = " ".join(sample_parts)
                badge = pace_coaching_badge(wpm, lang=lang, sample_text=sample_text)
                if badge and badge["tone"] == "warn":
                    nudge = {
                        "kind": "pace_fast",
                        "severity": "warn",
                        "speaker": sp_last["speaker"],
                        "segment_id": first_win_span["id"] if first_win_span else None,
                        "start_ms": _round_half_up(first_win_span["interval"][0]) if first_win_span else None,
                        "metric": f"{wpm} WPM",
                        "message": f"{sp_last['speaker']} is speaking fast ({wpm} WPM) — pause briefly between points.",
                    }
                    rank = (sp_key == last["group_key"], wpm)
                    if best_pace_candidate is None or rank > (best_pace_candidate[0], best_pace_candidate[1]):
                        best_pace_candidate = (rank[0], rank[1], nudge)

        if best_pace_candidate is not None:
            nudges.append(best_pace_candidate[2])

    # 4. Talk-heavy balance (>= 2 speakers, >= 3m total speech, preset-aware)
    speakers = stats.get("speakers") or []
    speaker_count = len(speakers)
    if speaker_count >= 2 and stats.get("total_duration_ms", 0) >= TALK_HEAVY_MIN_TOTAL_MS:
        target_max = _talk_heavy_target_max(speaker_count, meeting_type)
        top_speaker = speakers[0]
        talk_pct = int(top_speaker.get("share_pct", 0))
        if talk_pct > target_max:
            nudges.append({
                "kind": "talk_heavy",
                "severity": "info",
                "speaker": top_speaker["speaker"],
                "metric": f"{talk_pct}%",
                "message": (
                    f"{top_speaker['speaker']} holds {talk_pct}% of talk time "
                    f"(target <= {target_max}% across {speaker_count} speakers)."
                ),
            })

    priority = {kind: idx for idx, kind in enumerate(NUDGE_PRIORITY)}
    nudges.sort(key=lambda item: priority.get(item.get("kind", ""), 99))
    return nudges


def compute_live_metrics(
    raw_segments: Iterable[Dict[str, Any]],
    *,
    state_items: Optional[List[Dict[str, Any]]] = None,
    nudge_state_items: Optional[List[Dict[str, Any]]] = None,
    meeting_type: Optional[str] = None,
    meeting_start_epoch_ms: Optional[float] = None,
    window_sec: Optional[int] = None,
    lang: PaceLang = "auto",
    now_ms: Optional[float] = None,
    is_live: bool = True,
) -> Dict[str, Any]:
    """Compute per-speaker talk metrics and active live coaching nudges from raw transcript segments."""
    normalized = [
        seg for seg in (_normalize_segment(raw) for raw in raw_segments)
        if seg is not None
    ]

    question_seg_ids: Set[str] = set()
    for item in state_items or []:
        if not isinstance(item, dict) or item.get("type") != "question" or item.get("stale"):
            continue
        for ev in item.get("evidence") or []:
            if isinstance(ev, dict) and isinstance(ev.get("segment_id"), str) and ev["segment_id"].strip():
                question_seg_ids.add(ev["segment_id"].strip())

    # Full-meeting stats/segments power live nudges (monologue/pace/talk-heavy/stale-question),
    # while optional `window_sec` scopes the returned summary & per-speaker breakdown.
    full_stats = _compute_stats_from_normalized(
        normalized, question_segment_ids=question_seg_ids, lang=lang
    )

    window_applied = False
    if window_sec is not None:
        windowed, window_applied = _slice_segments_to_window(normalized, window_sec)
        stats = _compute_stats_from_normalized(
            windowed, question_segment_ids=question_seg_ids, lang=lang
        )
    else:
        stats = full_stats

    active_state_items = nudge_state_items if nudge_state_items is not None else state_items
    nudges = _evaluate_active_nudges(
        normalized,
        full_stats,
        state_items=active_state_items,
        meeting_type=meeting_type,
        meeting_start_epoch_ms=meeting_start_epoch_ms,
        lang=lang,
        now_ms=now_ms,
        is_live=is_live,
    )

    return {
        **stats,
        "window_sec": window_sec,
        "window_applied": window_applied if window_sec is not None else False,
        "active_nudges": nudges,
    }
