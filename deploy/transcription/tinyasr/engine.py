"""TinyASR true-streaming turn engine + OpenAI-compatible HTTP file transcription."""
from __future__ import annotations

from collections import OrderedDict
import io
import math
import os
import re
import sys
import threading
import time
import wave
from pathlib import Path
from typing import Any, Protocol, Sequence

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
try:
    from asr_audio import AudioInputError, RATE, read_audio as _asr_read_audio
except ImportError:
    RATE = 16000
    _asr_read_audio = None

    class AudioInputError(ValueError):
        pass

from binding import TinyAsrRuntime


def _read_audio(content: bytes) -> tuple[np.ndarray, float]:
    if _asr_read_audio is not None:
        try:
            return _asr_read_audio(content)
        except Exception as exc:
            raise AudioInputError(str(exc)) from exc
    try:
        with wave.open(io.BytesIO(content), 'rb') as wav:
            channels = wav.getnchannels()
            sampwidth = wav.getsampwidth()
            rate = wav.getframerate()
            frames = wav.getnframes()
            raw = wav.readframes(frames)
    except (wave.Error, EOFError) as exc:
        raise AudioInputError('Unsupported or malformed WAV audio') from exc
    if not (1 <= channels <= 8) or not (8000 <= rate <= 192000) or frames <= 0 or frames > 300 * rate:
        raise AudioInputError('Expected 0–300 seconds of audio, 1–8 channels, 8–192 kHz')
    if sampwidth != 2:
        raise AudioInputError('Fallback WAV decoder requires 16-bit PCM')
    pcm = np.frombuffer(raw, dtype='<i2').astype(np.float32) / 32768.0
    if channels > 1:
        pcm = pcm.reshape(-1, channels).mean(axis=1)
    if rate != RATE:
        new_len = max(1, int(round(pcm.size * RATE / float(rate))))
        x_old = np.linspace(0.0, 1.0, num=pcm.size, endpoint=False)
        x_new = np.linspace(0.0, 1.0, num=new_len, endpoint=False)
        pcm = np.interp(x_new, x_old, pcm).astype(np.float32)
    return np.ascontiguousarray(pcm, dtype=np.float32), frames / float(rate)

MODEL_ID = 'TelegramMessenger/TinyASR'
DEFAULT_PRIMARY_LANGUAGES = ('vi', 'en')
MAX_CUSTOM_WORD_SCOPES = 256
MIN_LID_SAMPLES = int(RATE * 1.2)
LID_RETRY_STEP_SAMPLES = int(RATE * 0.4)
MAX_LID_SAMPLES = int(RATE * 2.0)
DEFAULT_LID_MIN_CONFIDENCE = 0.50
STICKY_LID_MIN_CONFIDENCE = 0.60
SELF_HEAL_MAX_SECONDS = 15.0
SELF_HEAL_MAX_SAMPLES = int(RATE * SELF_HEAL_MAX_SECONDS)
SELF_HEAL_HOTSWAP_SAMPLES = int(RATE * 6.0)
SELF_HEAL_HOTSWAP_RETRY_STEP_SAMPLES = int(RATE * 2.0)
SELF_HEAL_MIN_VOICED_SAMPLES = int(RATE * 1.2)
SELF_HEAL_MIN_RMS = 0.005
MAX_STREAM_SECONDS = 300.0
MAX_STREAM_SAMPLES = int(RATE * MAX_STREAM_SECONDS)
DEFAULT_CONTEXT_SCORE = 1.5
_PUNCT_ONLY_RE = re.compile(r'^[\.,!?;:\)\]\}\u2026]+$')
# Vietnamese-specific diacritic characters that do not occur in English text.
_VI_DIACRITIC_RE = re.compile(
    r'[ăâđêôơưĂÂĐÊÔƠƯ'
    r'áàảãạấầẩẫậắằẳẵặ'
    r'éèẻẽẹếềểễệ'
    r'íìỉĩị'
    r'óòỏõọốồổỗộớờởỡợ'
    r'úùủũụứừửữự'
    r'ýỳỷỹỵ'
    r'ÁÀẢÃẠẤẦẨẪẬẮẰẲẴẶ'
    r'ÉÈẺẼẸẾỀỂỄỆ'
    r'ÍÌỈĨỊ'
    r'ÓÒỎÕỌỐỒỔỖỘỚỜỞỠỢ'
    r'ÚÙỦŨỤỨỪỬỮỰ'
    r'ÝỲỶỸỴ]'
)


def _parse_lid_min_confidence(raw: str | None) -> float:
    if raw is None or not raw.strip():
        return DEFAULT_LID_MIN_CONFIDENCE
    try:
        val = float(raw.strip())
    except ValueError:
        return DEFAULT_LID_MIN_CONFIDENCE
    if not math.isfinite(val):
        return DEFAULT_LID_MIN_CONFIDENCE
    return max(0.0, min(0.99, val))


def _parse_context_score(raw: str | None) -> float:
    if raw is None or not raw.strip():
        return DEFAULT_CONTEXT_SCORE
    try:
        val = float(raw.strip())
    except ValueError:
        return DEFAULT_CONTEXT_SCORE
    if not math.isfinite(val):
        return DEFAULT_CONTEXT_SCORE
    return max(0.2, min(5.0, val))


def load_custom_words(path: Path | None = None) -> list[str]:
    target = path or (Path(__file__).resolve().parent / 'custom_words.txt')
    if not target.is_file():
        return []
    words: list[str] = []
    seen: set[str] = set()
    try:
        for line in target.read_text(encoding='utf-8').splitlines():
            term = line.strip()
            if not term or term.startswith('#'):
                continue
            key = term.casefold()
            if key in seen:
                continue
            seen.add(key)
            words.append(term[:128])
    except OSError:
        return []
    return words


class SessionLike(Protocol):
    @property
    def language(self) -> str: ...
    def set_context(
        self,
        *,
        title: str | None = None,
        description: str | None = None,
        caption: str | None = None,
        score: float = 1.5,
    ) -> None: ...
    def push(self, pcm: np.ndarray) -> list[dict[str, Any]]: ...
    def finish(self) -> list[dict[str, Any]]: ...
    def discard(self) -> None: ...


class RuntimeLike(Protocol):
    @property
    def languages(self) -> tuple[str, ...]: ...
    @property
    def has_lid(self) -> bool: ...
    @property
    def has_para(self) -> bool: ...
    @property
    def chunk_ms(self) -> int: ...
    def detect_language(
        self,
        pcm: np.ndarray,
        candidates: Sequence[str] | None = None,
    ) -> tuple[str | None, float]: ...
    def open_session(
        self,
        language: str,
        *,
        beam: int = 4,
        low_cpu: bool = False,
        context: dict[str, Any] | None = None,
    ) -> SessionLike: ...
    def transcribe_file(
        self,
        pcm: np.ndarray,
        *,
        language: str = 'auto',
        beam: int = 4,
        context: dict[str, Any] | None = None,
        default_language: str = 'vi',
        candidates: Sequence[str] | None = None,
    ) -> tuple[str, list[dict[str, Any]]]: ...
    def warmup(self) -> None: ...
    def close(self) -> None: ...


def normalize_language(raw: str | None, supported: Sequence[str]) -> str:
    value = (raw or '').strip().lower()
    if not value or value in ('auto', 'detect'):
        return 'auto'
    aliases = {'vietnamese': 'vi', 'english': 'en', 'russian': 'ru', 'ukrainian': 'uk'}
    value = aliases.get(value, value)
    if value in supported:
        return value
    if '-' in value or '_' in value:
        base = re.split(r'[-_]', value, maxsplit=1)[0]
        base = aliases.get(base, base)
        if base in supported:
            return base
    raise ValueError(f'Unsupported language: {raw}')


def format_words_text(words: Sequence[dict[str, Any]]) -> str:
    parts: list[str] = []
    after_break = False
    for item in words:
        raw = item.get('text') if isinstance(item, dict) else None
        if not isinstance(raw, str):
            continue
        if raw in ('\n', '\n\n'):
            if parts:
                after_break = True
            continue
        token = raw.strip()
        if not token:
            continue
        # TinyASR marks both paragraph breaks (`\n`/`\n\n`) and the word immediately after them
        # with `join=True` so the word hugs the newline. When flattening newlines to spaces for
        # transcript lines, only suppress the space for punctuation-only tokens.
        is_punct = bool(_PUNCT_ONLY_RE.match(token))
        join_prev = (bool(item.get('join')) and not after_break) or is_punct
        if not parts:
            parts.append(token)
        elif join_prev:
            parts[-1] = parts[-1].rstrip() + token
        else:
            parts.append(' ' + token)
        after_break = False
    return ''.join(parts).strip()


def anchor_words(words: Sequence[dict[str, Any]], origin_ms: int) -> list[dict[str, Any]]:
    anchored: list[dict[str, Any]] = []
    for item in words:
        if not isinstance(item, dict):
            continue
        raw = item.get('text')
        if not isinstance(raw, str):
            continue
        token = raw.strip()
        if not token:
            continue
        start_s = float(item.get('start', 0.0) or 0.0)
        end_s = float(item.get('end', start_s) or start_s)
        if not math.isfinite(start_s) or start_s < 0:
            start_s = 0.0
        if not math.isfinite(end_s) or end_s < start_s:
            end_s = start_s
        start_ms = int(round(origin_ms + start_s * 1000.0))
        end_ms = max(start_ms, int(round(origin_ms + end_s * 1000.0)))
        anchored.append({
            'word': token,
            'start': round(start_s, 3),
            'end': round(end_s, 3),
            'start_ms': start_ms,
            'end_ms': end_ms,
        })
    return anchored


def _truncate_caption(caption: str, max_chars: int = 2048) -> str:
    if len(caption) <= max_chars:
        return caption
    cut = caption[:max_chars]
    if ',' in cut:
        cut = cut.rsplit(',', 1)[0]
    return cut.strip()


def _merge_context(
    base_caption: str | None,
    override: dict[str, Any] | None,
    *,
    default_score: float = DEFAULT_CONTEXT_SCORE,
) -> dict[str, Any] | None:
    title = (override or {}).get('title')
    description = (override or {}).get('description')
    override_caption = (override or {}).get('caption')
    caption_parts: list[str] = []
    if isinstance(override_caption, str) and override_caption.strip():
        caption_parts.append(override_caption.strip())
    if isinstance(base_caption, str) and base_caption.strip():
        caption_parts.append(base_caption.strip())
    caption = ', '.join(caption_parts) if caption_parts else None
    raw_score = (override or {}).get('score', default_score)
    safe_score = (
        max(0.2, min(5.0, float(raw_score)))
        if type(raw_score) in (int, float) and math.isfinite(raw_score)
        else default_score
    )
    if not any(isinstance(v, str) and v.strip() for v in (title, description, caption)):
        return None
    return {
        'title': title.strip()[:256] if isinstance(title, str) and title.strip() else None,
        'description': description.strip()[:512] if isinstance(description, str) and description.strip() else None,
        'caption': _truncate_caption(caption, 2048) if caption else None,
        'score': safe_score,
    }


class StreamingTurn:
    """One incremental streaming turn for a single speaker channel/CSRC."""

    def __init__(
        self,
        runtime: RuntimeLike,
        stream_id: str,
        *,
        origin_ms: int,
        language: str = 'auto',
        default_language: str = 'vi',
        fallback_language: str | None = None,
        sticky_established: bool = False,
        lid_candidates: Sequence[str] = DEFAULT_PRIMARY_LANGUAGES,
        lid_min_confidence: float = DEFAULT_LID_MIN_CONFIDENCE,
        beam: int = 4,
        low_cpu: bool = False,
        context: dict[str, Any] | None = None,
    ) -> None:
        self._runtime = runtime
        self.stream_id = stream_id
        self.origin_ms = int(origin_ms)
        self._requested_language = language
        self._default_language = default_language if default_language in runtime.languages else runtime.languages[0]
        self._fallback_language = (
            fallback_language
            if fallback_language and fallback_language in runtime.languages
            else self._default_language
        )
        self._sticky_established = bool(sticky_established and fallback_language in runtime.languages)
        self._lid_candidates = tuple(c for c in lid_candidates if c in runtime.languages) or runtime.languages
        self._lid_min_confidence = (
            max(0.0, min(0.99, float(lid_min_confidence)))
            if math.isfinite(lid_min_confidence)
            else DEFAULT_LID_MIN_CONFIDENCE
        )
        # When the WS session already has a verified sticky language, only check 1.2s for a
        # confident language switch instead of delaying every turn to MAX_LID_SAMPLES (2.0s).
        self._max_lid_samples = MIN_LID_SAMPLES if self._sticky_established else MAX_LID_SAMPLES
        self._beam = beam
        self._low_cpu = low_cpu
        self._context = context
        self._lock = threading.Lock()
        self._session: SessionLike | None = None
        self._resolved_language: str | None = None
        self._lid_confidence: float = 0.0
        self._lid_confident: bool = False
        self._verified_sticky_lang: str | None = None
        self._pending_chunks: list[np.ndarray] = []
        self._pending_samples = 0
        self._next_lid_at = MIN_LID_SAMPLES
        # Bounded PCM retention ONLY while an `auto` turn chose a non-fallback language and has
        # not yet committed any words; zeroed immediately on first commit, hotswap, end, or OTR discard.
        self._heal_active: bool = False
        self._heal_hotswap_checked: bool = False
        self._next_hotswap_at: int = SELF_HEAL_HOTSWAP_SAMPLES
        self._heal_chunks: list[np.ndarray] = []
        self._heal_samples: int = 0
        self._committed_raw: list[dict[str, Any]] = []
        self._total_samples = 0
        self._finished = False
        self._discarded = False
        self.last_activity_mono = time.monotonic()

        if language != 'auto':
            self._open_session_locked(language)
        elif not runtime.has_lid or len(self._lid_candidates) <= 1:
            self._open_session_locked(self._lid_candidates[0] if self._lid_candidates else self._fallback_language)

    @property
    def language(self) -> str:
        return self._resolved_language or self._fallback_language

    @property
    def lid_confidence(self) -> float:
        return self._lid_confidence

    @property
    def sticky_candidate_language(self) -> str | None:
        if self._requested_language != 'auto' or self._resolved_language is None:
            return None
        if self._verified_sticky_lang == self._resolved_language:
            return self._resolved_language
        if (
            self._lid_confident
            and self._lid_confidence >= max(STICKY_LID_MIN_CONFIDENCE, self._lid_min_confidence)
        ):
            return self._resolved_language
        return None

    @property
    def duration_seconds(self) -> float:
        return self._total_samples / float(RATE)

    def _confident_lid(self, detected: str | None, prob: float) -> str | None:
        if detected is None or detected not in self._runtime.languages:
            return None
        if not math.isfinite(prob) or prob < self._lid_min_confidence:
            return None
        return detected

    def _open_session_locked(self, lang: str) -> None:
        self._resolved_language = lang
        self._session = self._runtime.open_session(
            lang,
            beam=self._beam,
            low_cpu=self._low_cpu,
            context=self._context,
        )

    def _clear_pending_locked(self) -> None:
        for chunk in self._pending_chunks:
            chunk.fill(0.0)
        self._pending_chunks.clear()
        self._pending_samples = 0

    def _clear_heal_locked(self) -> None:
        self._heal_active = False
        for chunk in self._heal_chunks:
            chunk.fill(0.0)
        self._heal_chunks.clear()
        self._heal_samples = 0

    def _append_heal_locked(self, arr: np.ndarray) -> None:
        if not self._heal_active or arr.size == 0:
            return
        remaining = SELF_HEAL_MAX_SAMPLES - self._heal_samples
        if remaining <= 0:
            return
        piece = arr[:remaining].copy()
        self._heal_chunks.append(piece)
        self._heal_samples += int(piece.size)

    def _end_ms_locked(self, words: Sequence[dict[str, Any]]) -> int:
        if words:
            return int(words[-1]['end_ms'])
        return self.origin_ms + int(round((self._total_samples / float(RATE)) * 1000.0))

    def _note_committed_text_locked(self, text: str) -> None:
        if not text:
            return
        if self._heal_active:
            self._clear_heal_locked()
        if (
            self._requested_language == 'auto'
            and self._resolved_language == 'vi'
            and self._verified_sticky_lang is None
            and len(_VI_DIACRITIC_RE.findall(text)) >= 3
        ):
            self._verified_sticky_lang = 'vi'

    def _translate_events_locked(self, raw_events: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        lang = self.language
        for ev in raw_events:
            if not isinstance(ev, dict):
                continue
            kind = ev.get('type')
            if kind == 'commit':
                delta_raw = ev.get('words') or []
                if isinstance(delta_raw, list) and delta_raw:
                    self._committed_raw.extend(delta_raw)
                    all_words = anchor_words(self._committed_raw, self.origin_ms)
                    delta_words = anchor_words(delta_raw, self.origin_ms)
                    text = format_words_text(self._committed_raw)
                    self._note_committed_text_locked(text)
                    out.append({
                        'type': 'commit',
                        'stream': self.stream_id,
                        'language': lang,
                        'delta_text': format_words_text(delta_raw),
                        'delta_words': delta_words,
                        'text': text,
                        'words': all_words,
                        'origin_ms': self.origin_ms,
                        'end_ms': self._end_ms_locked(all_words),
                    })
            elif kind == 'replace':
                replaced_raw = ev.get('words') or []
                if isinstance(replaced_raw, list):
                    self._committed_raw = list(replaced_raw)
                    text = format_words_text(self._committed_raw)
                    self._note_committed_text_locked(text)
                    if text:
                        all_words = anchor_words(self._committed_raw, self.origin_ms)
                        out.append({
                            'type': 'commit',
                            'stream': self.stream_id,
                            'language': lang,
                            'delta_text': text,
                            'delta_words': all_words,
                            'text': text,
                            'words': all_words,
                            'origin_ms': self.origin_ms,
                            'end_ms': self._end_ms_locked(all_words),
                            'replaced': True,
                        })
            elif kind == 'partial':
                open_raw = ev.get('open') if isinstance(ev.get('open'), list) else []
                tail_raw = ev.get('tail') if isinstance(ev.get('tail'), list) else []
                combined_raw = [*self._committed_raw, *open_raw, *tail_raw]
                combined_words = anchor_words(combined_raw, self.origin_ms)
                committed_words = anchor_words(self._committed_raw, self.origin_ms)
                open_text = format_words_text([*open_raw, *tail_raw])
                full_text = format_words_text(combined_raw)
                if full_text or open_text:
                    out.append({
                        'type': 'partial',
                        'stream': self.stream_id,
                        'language': lang,
                        'text': full_text,
                        'committed_text': format_words_text(self._committed_raw),
                        'open_text': open_text,
                        'words': combined_words,
                        'committed_count': len(committed_words),
                        'origin_ms': self.origin_ms,
                        'end_ms': self._end_ms_locked(combined_words),
                    })
            elif kind == 'eou':
                at_s = float(ev.get('at', 0.0) or 0.0)
                prob = float(ev.get('p', 0.0) or 0.0)
                if not math.isfinite(at_s) or at_s < 0:
                    at_s = self.duration_seconds
                if not math.isfinite(prob):
                    prob = 0.0
                out.append({
                    'type': 'eou',
                    'stream': self.stream_id,
                    'language': lang,
                    'at': round(at_s, 3),
                    'at_ms': int(round(self.origin_ms + at_s * 1000.0)),
                    'p': round(prob, 4),
                })
        return out

    def push(self, pcm_f32: np.ndarray) -> list[dict[str, Any]]:
        if pcm_f32.size == 0:
            return []
        with self._lock:
            if self._finished or self._discarded:
                return []
            self.last_activity_mono = time.monotonic()
            remaining = MAX_STREAM_SAMPLES - self._total_samples
            if remaining <= 0:
                raise ValueError('Stream turn exceeded maximum duration')
            arr = np.ascontiguousarray(pcm_f32[:remaining], dtype=np.float32)
            self._total_samples += int(arr.size)

            if self._session is None:
                self._pending_chunks.append(arr.copy())
                self._pending_samples += int(arr.size)
                if self._pending_samples < self._next_lid_at:
                    return []
                buffered = np.concatenate(self._pending_chunks)
                detected, prob = self._runtime.detect_language(buffered, candidates=self._lid_candidates)
                confident = self._confident_lid(detected, prob)
                # Once a sticky language is established on this WS, require >= STICKY_LID_MIN_CONFIDENCE
                # to switch away from it, so loanwords at turn start do not trigger false flips.
                if (
                    self._sticky_established
                    and confident is not None
                    and confident != self._fallback_language
                    and prob < max(STICKY_LID_MIN_CONFIDENCE, self._lid_min_confidence)
                ):
                    confident = None
                if confident is None and self._pending_samples < self._max_lid_samples:
                    self._next_lid_at = self._pending_samples + LID_RETRY_STEP_SAMPLES
                    buffered.fill(0.0)
                    return []
                if confident is not None:
                    chosen = confident
                    self._lid_confidence = float(prob)
                    self._lid_confident = True
                else:
                    chosen = self._fallback_language
                    self._lid_confidence = float(prob) if math.isfinite(prob) else 0.0
                    self._lid_confident = False
                self._open_session_locked(chosen)
                self._clear_pending_locked()
                if self._requested_language == 'auto' and chosen != self._fallback_language:
                    self._heal_active = True
                    self._append_heal_locked(buffered)
                # Replay buffered PCM in 0.5s chunks so incremental commits/partials stay smooth.
                events: list[dict[str, Any]] = []
                step = RATE // 2
                for offset in range(0, buffered.size, step):
                    raw = self._session.push(buffered[offset:offset + step])
                    events.extend(self._translate_events_locked(raw))
                buffered.fill(0.0)
                return events

            if self._heal_active:
                self._append_heal_locked(arr)
            raw = self._session.push(arr)
            events = self._translate_events_locked(raw)
            if (
                self._heal_active
                and not self._heal_hotswap_checked
                and not self._committed_raw
                and self._heal_samples >= self._next_hotswap_at
            ):
                hotswap_events = self._try_midturn_hotswap_locked()
                if hotswap_events is not None:
                    return hotswap_events
            return events

    def _try_midturn_hotswap_locked(self) -> list[dict[str, Any]] | None:
        """If an `auto` non-fallback session (e.g. `en`) still has 0 committed words after 6s of
        voiced speech, switch live to the fallback language mid-turn instead of stalling until end()."""
        if (
            not self._heal_active
            or not self._heal_chunks
            or self._fallback_language == self._resolved_language
        ):
            self._heal_hotswap_checked = True
            return None
        heal_pcm = np.concatenate(self._heal_chunks)
        try:
            rms = float(np.sqrt(np.mean(np.square(heal_pcm, dtype=np.float64)))) if heal_pcm.size else 0.0
            if not math.isfinite(rms) or rms < SELF_HEAL_MIN_RMS:
                # Audio so far is too quiet/silent to judge: retry once more voiced audio arrives
                # up to the bounded SELF_HEAL_MAX_SAMPLES cap instead of disabling hot-swap forever.
                if self._heal_samples >= SELF_HEAL_MAX_SAMPLES:
                    self._heal_hotswap_checked = True
                else:
                    self._next_hotswap_at = min(
                        SELF_HEAL_MAX_SAMPLES,
                        self._heal_samples + SELF_HEAL_HOTSWAP_RETRY_STEP_SAMPLES,
                    )
                return None
            self._heal_hotswap_checked = True
            # Re-check LID over all 6s: if it still strongly confirms the current non-fallback
            # language, keep running it; otherwise switch live to fallback.
            detected, prob = self._runtime.detect_language(heal_pcm, candidates=self._lid_candidates)
            if (
                detected == self._resolved_language
                and math.isfinite(prob)
                and prob >= max(STICKY_LID_MIN_CONFIDENCE, self._lid_min_confidence)
            ):
                return None
            new_sess = self._runtime.open_session(
                self._fallback_language,
                beam=self._beam,
                low_cpu=self._low_cpu,
                context=self._context,
            )
            old_sess = self._session
            self._session = new_sess
            self._resolved_language = self._fallback_language
            self._lid_confident = detected == self._fallback_language and math.isfinite(prob) and prob >= self._lid_min_confidence
            self._lid_confidence = float(prob) if math.isfinite(prob) else 0.0
            self._clear_heal_locked()
            if old_sess is not None:
                old_sess.discard()
            events: list[dict[str, Any]] = []
            step = RATE // 2
            for offset in range(0, heal_pcm.size, step):
                raw = self._session.push(heal_pcm[offset:offset + step])
                events.extend(self._translate_events_locked(raw))
            return events
        finally:
            heal_pcm.fill(0.0)

    def _try_self_heal_locked(self) -> bool:
        if (
            not self._heal_active
            or self._heal_samples < SELF_HEAL_MIN_VOICED_SAMPLES
            or not self._heal_chunks
            or self._fallback_language == self._resolved_language
        ):
            return False
        heal_pcm = np.concatenate(self._heal_chunks)
        try:
            rms = float(np.sqrt(np.mean(np.square(heal_pcm, dtype=np.float64)))) if heal_pcm.size else 0.0
            if not math.isfinite(rms) or rms < SELF_HEAL_MIN_RMS:
                return False
            recovered_raw: list[dict[str, Any]] = []
            sess = self._runtime.open_session(
                self._fallback_language,
                beam=self._beam,
                low_cpu=self._low_cpu,
                context=self._context,
            )
            try:
                step = RATE // 2
                for offset in range(0, heal_pcm.size, step):
                    for ev in sess.push(heal_pcm[offset:offset + step]):
                        if not isinstance(ev, dict):
                            continue
                        kind = ev.get('type')
                        if kind == 'commit' and isinstance(ev.get('words'), list):
                            recovered_raw.extend(ev['words'])
                        elif kind == 'replace' and isinstance(ev.get('words'), list):
                            recovered_raw = list(ev['words'])
                for ev in sess.finish():
                    if not isinstance(ev, dict):
                        continue
                    kind = ev.get('type')
                    if kind == 'commit' and isinstance(ev.get('words'), list):
                        recovered_raw.extend(ev['words'])
                    elif kind == 'replace' and isinstance(ev.get('words'), list):
                        recovered_raw = list(ev['words'])
            except Exception:
                sess.discard()
                return False
            if not format_words_text(recovered_raw):
                return False
            self._committed_raw = recovered_raw
            self._resolved_language = self._fallback_language
            self._lid_confident = False
            self._lid_confidence = 0.0
            return True
        finally:
            heal_pcm.fill(0.0)

    def end(self) -> list[dict[str, Any]]:
        with self._lock:
            if self._finished or self._discarded:
                return []
            self._finished = True
            self.last_activity_mono = time.monotonic()
            emitted: list[dict[str, Any]] = []
            try:
                if self._session is None and self._pending_samples > 0:
                    buffered = np.concatenate(self._pending_chunks)
                    self._clear_pending_locked()
                    detected, prob = self._runtime.detect_language(buffered, candidates=self._lid_candidates)
                    confident = self._confident_lid(detected, prob)
                    if (
                        self._sticky_established
                        and confident is not None
                        and confident != self._fallback_language
                        and prob < max(STICKY_LID_MIN_CONFIDENCE, self._lid_min_confidence)
                    ):
                        confident = None
                    if confident is not None:
                        chosen = confident
                        self._lid_confidence = float(prob)
                        self._lid_confident = True
                    else:
                        chosen = self._fallback_language
                        self._lid_confidence = float(prob) if math.isfinite(prob) else 0.0
                        self._lid_confident = False
                    self._open_session_locked(chosen)
                    if self._requested_language == 'auto' and chosen != self._fallback_language:
                        self._heal_active = True
                        self._append_heal_locked(buffered)
                    raw_push = self._session.push(buffered)
                    buffered.fill(0.0)
                    emitted.extend(self._translate_events_locked(raw_push))
                elif self._session is None:
                    self._clear_pending_locked()
                    return [{
                        'type': 'final',
                        'stream': self.stream_id,
                        'language': self.language,
                        'text': '',
                        'words': [],
                        'origin_ms': self.origin_ms,
                        'end_ms': self.origin_ms,
                        'replaced': False,
                    }]

                raw_finish = self._session.finish()
                self._session = None
                replaced = any(isinstance(ev, dict) and ev.get('type') == 'replace' for ev in raw_finish)
                # Apply commit/replace/eou updates from finish(); suppress stale partials.
                for ev in raw_finish:
                    if not isinstance(ev, dict):
                        continue
                    kind = ev.get('type')
                    if kind == 'commit' and isinstance(ev.get('words'), list):
                        self._committed_raw.extend(ev['words'])
                    elif kind == 'replace' and isinstance(ev.get('words'), list):
                        self._committed_raw = list(ev['words'])
                    elif kind == 'eou':
                        emitted.extend(self._translate_events_locked([ev]))

                final_text = format_words_text(self._committed_raw)
                self._note_committed_text_locked(final_text)
                recovered_language = False
                if not final_text and self._try_self_heal_locked():
                    final_text = format_words_text(self._committed_raw)
                    self._note_committed_text_locked(final_text)
                    recovered_language = True
                    replaced = True

                final_words = anchor_words(self._committed_raw, self.origin_ms)
                final_ev: dict[str, Any] = {
                    'type': 'final',
                    'stream': self.stream_id,
                    'language': self.language,
                    'text': final_text,
                    'words': final_words,
                    'origin_ms': self.origin_ms,
                    'end_ms': self._end_ms_locked(final_words),
                    'replaced': replaced,
                }
                if recovered_language:
                    final_ev['recovered_language'] = True
                emitted.append(final_ev)
                return emitted
            finally:
                self._clear_pending_locked()
                self._clear_heal_locked()

    def discard(self) -> None:
        with self._lock:
            self._discarded = True
            self._finished = True
            self._clear_pending_locked()
            self._clear_heal_locked()
            self._committed_raw.clear()
            if self._session is not None:
                self._session.discard()
                self._session = None


class TinyAsrEngine:
    """High-level TinyASR engine serving both WebSocket streaming and HTTP file fallback."""

    def __init__(
        self,
        runtime: RuntimeLike,
        *,
        default_language: str = 'vi',
        beam: int = 4,
        low_cpu: bool = False,
        lid_min_confidence: float = DEFAULT_LID_MIN_CONFIDENCE,
        base_custom_words: Sequence[str] = (),
        context_score: float = DEFAULT_CONTEXT_SCORE,
    ) -> None:
        self.runtime = runtime
        self.default_language = (
            default_language if default_language in runtime.languages else runtime.languages[0]
        )
        self.beam = max(1, min(8, int(beam)))
        self.low_cpu = bool(low_cpu)
        self.lid_min_confidence = (
            max(0.0, min(0.99, float(lid_min_confidence)))
            if math.isfinite(lid_min_confidence)
            else DEFAULT_LID_MIN_CONFIDENCE
        )
        self.context_score = (
            max(0.2, min(5.0, float(context_score)))
            if math.isfinite(context_score)
            else DEFAULT_CONTEXT_SCORE
        )
        self._base_custom_words: list[str] = [w.strip()[:128] for w in base_custom_words if isinstance(w, str) and w.strip()]
        self._custom_words_lock = threading.Lock()
        self._custom_words_by_scope: OrderedDict[str, list[str]] = OrderedDict()

    @classmethod
    def load(cls, directory: Path) -> 'TinyAsrEngine':
        runtime = TinyAsrRuntime.load(directory)
        default_lang = os.getenv('TINA_TINYASR_DEFAULT_LANG', 'vi').strip().lower() or 'vi'
        beam = int(os.getenv('TINA_TINYASR_BEAM', '4'))
        low_cpu = os.getenv('TINA_TINYASR_LOW_CPU', '0').strip().lower() in ('1', 'true', 'yes')
        lid_min_conf = _parse_lid_min_confidence(os.getenv('TINA_TINYASR_LID_MIN_CONF'))
        context_score = _parse_context_score(os.getenv('TINA_TINYASR_CONTEXT_SCORE'))
        raw_cw_path = (os.getenv('TINA_TINYASR_CUSTOM_WORDS_FILE') or '').strip()
        if raw_cw_path.lower() in ('none', 'off', '0', 'false'):
            base_words: list[str] = []
        elif raw_cw_path:
            base_words = load_custom_words(Path(raw_cw_path))
        else:
            base_words = load_custom_words()
        return cls(
            runtime,
            default_language=default_lang,
            beam=beam,
            low_cpu=low_cpu,
            lid_min_confidence=lid_min_conf,
            base_custom_words=base_words,
            context_score=context_score,
        )

    @property
    def languages(self) -> tuple[str, ...]:
        primary = tuple(code for code in DEFAULT_PRIMARY_LANGUAGES if code in self.runtime.languages)
        return primary or self.runtime.languages

    def _default_caption(self, scope: str | None = None) -> str | None:
        """Build decoder biasing caption strictly scoped to one tenant (or unscoped 'default') + static base words.

        Never merges custom words across distinct tenant scopes (prevents cross-tenant glossary leakage).
        """
        target_scope = scope.strip() if isinstance(scope, str) and scope.strip() else 'default'
        with self._custom_words_lock:
            words: list[str] = []
            seen: set[str] = set()
            scoped_bucket = self._custom_words_by_scope.get(target_scope)
            if scoped_bucket is not None:
                self._custom_words_by_scope.move_to_end(target_scope)
                for word in scoped_bucket:
                    key = word.casefold()
                    if key not in seen:
                        seen.add(key)
                        words.append(word)
            for word in self._base_custom_words:
                key = word.casefold()
                if key not in seen:
                    seen.add(key)
                    words.append(word)
        return ', '.join(words) if words else None

    def set_extra_custom_words(self, raw_words: Sequence[str], *, scope: str = 'default') -> dict[str, int]:
        norm_scope = scope.strip() if isinstance(scope, str) and scope.strip() else 'default'
        cleaned: list[str] = []
        seen: set[str] = set()
        for item in raw_words:
            term = item.strip()
            if not term:
                continue
            key = term.casefold()
            if key in seen:
                continue
            seen.add(key)
            cleaned.append(term[:128])
        with self._custom_words_lock:
            if cleaned:
                self._custom_words_by_scope[norm_scope] = cleaned
                self._custom_words_by_scope.move_to_end(norm_scope)
                while len(self._custom_words_by_scope) > MAX_CUSTOM_WORD_SCOPES:
                    self._custom_words_by_scope.popitem(last=False)
            else:
                self._custom_words_by_scope.pop(norm_scope, None)
            total = len(cleaned) + len(self._base_custom_words)
        return {'extra_count': len(cleaned), 'total_custom_words': total}

    def create_turn(
        self,
        stream_id: str,
        *,
        origin_ms: int,
        language: str | None = None,
        fallback_language: str | None = None,
        sticky_established: bool = False,
        context: dict[str, Any] | None = None,
        scope: str | None = None,
    ) -> StreamingTurn:
        norm_lang = normalize_language(language, self.runtime.languages)
        merged_ctx = _merge_context(self._default_caption(scope=scope), context, default_score=self.context_score)
        return StreamingTurn(
            self.runtime,
            stream_id,
            origin_ms=origin_ms,
            language=norm_lang,
            default_language=self.default_language,
            fallback_language=fallback_language,
            sticky_established=sticky_established,
            lid_candidates=self.languages,
            lid_min_confidence=self.lid_min_confidence,
            beam=self.beam,
            low_cpu=self.low_cpu,
            context=merged_ctx,
        )

    def transcribe(
        self,
        content: bytes,
        *,
        language: str | None = None,
        prompt: str | None = None,
        scope: str | None = None,
    ) -> dict[str, Any]:
        pcm, audio_duration = _read_audio(content)
        norm_lang = normalize_language(language, self.runtime.languages)
        resolved_lang = norm_lang
        if resolved_lang == 'auto':
            if self.runtime.has_lid and len(self.languages) > 1:
                lid_lang, lid_prob = self.runtime.detect_language(pcm, candidates=self.languages)
                if (
                    lid_lang
                    and lid_lang in self.runtime.languages
                    and math.isfinite(lid_prob)
                    and lid_prob >= self.lid_min_confidence
                ):
                    resolved_lang = lid_lang
                else:
                    resolved_lang = self.default_language
            else:
                resolved_lang = self.languages[0] if self.languages else self.default_language
        ctx = _merge_context(
            self._default_caption(scope=scope),
            {'caption': prompt} if prompt else None,
            default_score=self.context_score,
        )
        detected, raw_words = self.runtime.transcribe_file(
            pcm,
            language=resolved_lang,
            beam=self.beam,
            context=ctx,
            default_language=self.default_language,
            candidates=self.languages,
        )
        text = format_words_text(raw_words)
        anchored = anchor_words(raw_words, origin_ms=0)
        segments: list[dict[str, Any]] = []
        if text:
            seg_start = anchored[0]['start'] if anchored else 0.0
            seg_end = anchored[-1]['end'] if anchored else round(audio_duration, 3)
            segments.append({
                'id': 0,
                'start': seg_start,
                'end': max(seg_start, seg_end),
                'text': text,
                'words': [{'word': w['word'], 'start': w['start'], 'end': w['end']} for w in anchored],
            })
        return {
            'text': text,
            'language': detected,
            'duration': round(audio_duration, 3),
            'segments': segments,
        }

    def warmup(self) -> None:
        self.runtime.warmup()

    def close(self) -> None:
        self.runtime.close()
