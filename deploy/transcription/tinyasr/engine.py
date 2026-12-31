"""TinyASR true-streaming turn engine + OpenAI-compatible HTTP file transcription."""
from __future__ import annotations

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
MIN_LID_SAMPLES = int(RATE * 1.2)
LID_RETRY_STEP_SAMPLES = int(RATE * 0.4)
MAX_LID_SAMPLES = int(RATE * 3.2)
MAX_STREAM_SECONDS = 300.0
MAX_STREAM_SAMPLES = int(RATE * MAX_STREAM_SECONDS)
_PUNCT_ONLY_RE = re.compile(r'^[\.,!?;:\)\]\}\u2026]+$')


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


def _merge_context(base_caption: str | None, override: dict[str, Any] | None) -> dict[str, Any] | None:
    title = (override or {}).get('title')
    description = (override or {}).get('description')
    caption = (override or {}).get('caption') or base_caption
    raw_score = (override or {}).get('score', 1.5)
    safe_score = (
        max(0.2, min(5.0, float(raw_score)))
        if type(raw_score) in (int, float) and math.isfinite(raw_score)
        else 1.5
    )
    if not any(isinstance(v, str) and v.strip() for v in (title, description, caption)):
        return None
    return {
        'title': title.strip()[:256] if isinstance(title, str) and title.strip() else None,
        'description': description.strip()[:512] if isinstance(description, str) and description.strip() else None,
        'caption': caption.strip()[:2048] if isinstance(caption, str) and caption.strip() else None,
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
        lid_candidates: Sequence[str] = DEFAULT_PRIMARY_LANGUAGES,
        beam: int = 4,
        low_cpu: bool = False,
        context: dict[str, Any] | None = None,
    ) -> None:
        self._runtime = runtime
        self.stream_id = stream_id
        self.origin_ms = int(origin_ms)
        self._requested_language = language
        self._default_language = default_language if default_language in runtime.languages else runtime.languages[0]
        self._lid_candidates = tuple(c for c in lid_candidates if c in runtime.languages) or runtime.languages
        self._beam = beam
        self._low_cpu = low_cpu
        self._context = context
        self._lock = threading.Lock()
        self._session: SessionLike | None = None
        self._resolved_language: str | None = None
        self._pending_chunks: list[np.ndarray] = []
        self._pending_samples = 0
        self._next_lid_at = MIN_LID_SAMPLES
        self._committed_raw: list[dict[str, Any]] = []
        self._total_samples = 0
        self._finished = False
        self._discarded = False
        self.last_activity_mono = time.monotonic()

        if language != 'auto':
            self._open_session_locked(language)
        elif not runtime.has_lid or len(self._lid_candidates) <= 1:
            self._open_session_locked(self._lid_candidates[0] if self._lid_candidates else self._default_language)

    @property
    def language(self) -> str:
        return self._resolved_language or self._default_language

    @property
    def duration_seconds(self) -> float:
        return self._total_samples / float(RATE)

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

    def _end_ms_locked(self, words: Sequence[dict[str, Any]]) -> int:
        if words:
            return int(words[-1]['end_ms'])
        return self.origin_ms + int(round((self._total_samples / float(RATE)) * 1000.0))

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
                    out.append({
                        'type': 'commit',
                        'stream': self.stream_id,
                        'language': lang,
                        'delta_text': format_words_text(delta_raw),
                        'delta_words': delta_words,
                        'text': format_words_text(self._committed_raw),
                        'words': all_words,
                        'origin_ms': self.origin_ms,
                        'end_ms': self._end_ms_locked(all_words),
                    })
            elif kind == 'replace':
                replaced_raw = ev.get('words') or []
                if isinstance(replaced_raw, list):
                    self._committed_raw = list(replaced_raw)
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
                detected, _ = self._runtime.detect_language(buffered, candidates=self._lid_candidates)
                if detected is None and self._pending_samples < MAX_LID_SAMPLES:
                    self._next_lid_at = self._pending_samples + LID_RETRY_STEP_SAMPLES
                    return []
                chosen = detected or self._default_language
                self._open_session_locked(chosen)
                self._clear_pending_locked()
                # Replay buffered PCM in 0.5s chunks so incremental commits/partials stay smooth.
                events: list[dict[str, Any]] = []
                step = RATE // 2
                for offset in range(0, buffered.size, step):
                    raw = self._session.push(buffered[offset:offset + step])
                    events.extend(self._translate_events_locked(raw))
                buffered.fill(0.0)
                return events

            raw = self._session.push(arr)
            return self._translate_events_locked(raw)

    def end(self) -> list[dict[str, Any]]:
        with self._lock:
            if self._finished or self._discarded:
                return []
            self._finished = True
            self.last_activity_mono = time.monotonic()
            emitted: list[dict[str, Any]] = []
            if self._session is None and self._pending_samples > 0:
                buffered = np.concatenate(self._pending_chunks)
                self._clear_pending_locked()
                detected, _ = self._runtime.detect_language(buffered, candidates=self._lid_candidates)
                chosen = detected or self._default_language
                self._open_session_locked(chosen)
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

            final_words = anchor_words(self._committed_raw, self.origin_ms)
            final_text = format_words_text(self._committed_raw)
            emitted.append({
                'type': 'final',
                'stream': self.stream_id,
                'language': self.language,
                'text': final_text,
                'words': final_words,
                'origin_ms': self.origin_ms,
                'end_ms': self._end_ms_locked(final_words),
                'replaced': replaced,
            })
            return emitted

    def discard(self) -> None:
        with self._lock:
            self._discarded = True
            self._finished = True
            self._clear_pending_locked()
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
    ) -> None:
        self.runtime = runtime
        self.default_language = (
            default_language if default_language in runtime.languages else runtime.languages[0]
        )
        self.beam = max(1, min(8, int(beam)))
        self.low_cpu = bool(low_cpu)
        self._custom_words_lock = threading.Lock()
        self._custom_words_by_scope: dict[str, list[str]] = {}

    @classmethod
    def load(cls, directory: Path) -> 'TinyAsrEngine':
        runtime = TinyAsrRuntime.load(directory)
        default_lang = os.getenv('TINA_TINYASR_DEFAULT_LANG', 'vi').strip().lower() or 'vi'
        beam = int(os.getenv('TINA_TINYASR_BEAM', '4'))
        low_cpu = os.getenv('TINA_TINYASR_LOW_CPU', '0').strip().lower() in ('1', 'true', 'yes')
        return cls(runtime, default_language=default_lang, beam=beam, low_cpu=low_cpu)

    @property
    def languages(self) -> tuple[str, ...]:
        primary = tuple(code for code in DEFAULT_PRIMARY_LANGUAGES if code in self.runtime.languages)
        return primary or self.runtime.languages

    def _default_caption(self) -> str | None:
        with self._custom_words_lock:
            words: list[str] = []
            seen: set[str] = set()
            for bucket in self._custom_words_by_scope.values():
                for word in bucket:
                    key = word.casefold()
                    if key not in seen:
                        seen.add(key)
                        words.append(word)
        return ', '.join(words) if words else None

    def set_extra_custom_words(self, raw_words: Sequence[str], *, scope: str = 'default') -> dict[str, int]:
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
                self._custom_words_by_scope[scope] = cleaned
            else:
                self._custom_words_by_scope.pop(scope, None)
            total = sum(len(v) for v in self._custom_words_by_scope.values())
        return {'extra_count': len(cleaned), 'total_custom_words': total}

    def create_turn(
        self,
        stream_id: str,
        *,
        origin_ms: int,
        language: str | None = None,
        context: dict[str, Any] | None = None,
    ) -> StreamingTurn:
        norm_lang = normalize_language(language, self.runtime.languages)
        merged_ctx = _merge_context(self._default_caption(), context)
        return StreamingTurn(
            self.runtime,
            stream_id,
            origin_ms=origin_ms,
            language=norm_lang,
            default_language=self.default_language,
            lid_candidates=self.languages,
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
    ) -> dict[str, Any]:
        pcm, audio_duration = _read_audio(content)
        norm_lang = normalize_language(language, self.runtime.languages)
        ctx = _merge_context(self._default_caption(), {'caption': prompt} if prompt else None)
        detected, raw_words = self.runtime.transcribe_file(
            pcm,
            language=norm_lang,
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
