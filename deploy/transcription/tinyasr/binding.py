"""ctypes bindings for TinyASR C API v10 (tinyasr.h + tinylid.h)."""
from __future__ import annotations

import ctypes
import json
import math
import os
import platform
import threading
from pathlib import Path
from typing import Any, Sequence

import numpy as np

MIN_API_VERSION = 10
ERR_BUF_LEN = 512
LANG_BUF_LEN = 64

# Map model files to the primary TINA language codes they serve.
DEFAULT_MODEL_FILES = (
    ('vi.tzf', ('vi',)),
    ('en-ru-uk.tzf', ('en',)),
)


class TinyAsrError(RuntimeError):
    """Raised when the native TinyASR library reports a load or session error."""


def _candidate_library_paths() -> list[Path]:
    env_path = (os.getenv('TINA_TINYASR_LIB') or '').strip()
    here = Path(__file__).resolve().parent
    ext = '.dylib' if platform.system() == 'Darwin' else '.so'
    candidates: list[Path] = []
    if env_path:
        candidates.append(Path(env_path))
    candidates.extend([
        here / f'libtinyasr{ext}',
        here.parent / 'models/tinyasr' / f'libtinyasr{ext}',
        Path('/usr/local/lib') / f'libtinyasr{ext}',
        Path('/app/tinyasr') / f'libtinyasr{ext}',
    ])
    return candidates


def load_native_library(lib_path: str | Path | None = None) -> ctypes.CDLL:
    if lib_path is not None:
        lib = ctypes.CDLL(str(lib_path))
    else:
        chosen: Path | None = None
        for candidate in _candidate_library_paths():
            if candidate.is_file():
                chosen = candidate
                break
        if chosen is None:
            searched = ', '.join(str(p) for p in _candidate_library_paths())
            raise TinyAsrError(f'libtinyasr shared library not found (searched: {searched})')
        lib = ctypes.CDLL(str(chosen))
    _configure_prototypes(lib)
    version = int(lib.tinyasr_version())
    if version < MIN_API_VERSION:
        raise TinyAsrError(f'Unsupported libtinyasr API version {version} (need >= {MIN_API_VERSION})')
    return lib


def _configure_prototypes(lib: ctypes.CDLL) -> None:
    c_void_p = ctypes.c_void_p
    c_char_p = ctypes.c_char_p
    c_uint8_p = ctypes.POINTER(ctypes.c_uint8)
    c_float_p = ctypes.POINTER(ctypes.c_float)
    c_size_t = ctypes.c_size_t
    c_uint32 = ctypes.c_uint32
    c_int32 = ctypes.c_int32
    c_int = ctypes.c_int
    c_float = ctypes.c_float

    lib.tinyasr_version.argtypes = []
    lib.tinyasr_version.restype = c_uint32

    lib.tinyasr_load_file.argtypes = [c_char_p, c_char_p, c_char_p, c_size_t]
    lib.tinyasr_load_file.restype = c_void_p

    lib.tinyasr_set_para_file.argtypes = [c_void_p, c_char_p, c_char_p, c_size_t]
    lib.tinyasr_set_para_file.restype = c_int

    lib.tinyasr_free.argtypes = [c_void_p]
    lib.tinyasr_free.restype = None

    lib.tinyasr_chunk_ms.argtypes = [c_void_p]
    lib.tinyasr_chunk_ms.restype = c_uint32

    lib.tinyasr_lang_count.argtypes = [c_void_p]
    lib.tinyasr_lang_count.restype = c_uint32

    lib.tinyasr_lang.argtypes = [c_void_p, c_uint32]
    lib.tinyasr_lang.restype = c_char_p

    lib.tinyasr_set_threads.argtypes = [c_void_p, c_uint32]
    lib.tinyasr_set_threads.restype = None

    lib.tinyasr_session_new.argtypes = [c_void_p, c_char_p, c_void_p, c_uint32, c_int, c_char_p, c_size_t]
    lib.tinyasr_session_new.restype = c_void_p

    lib.tinyasr_session_push.argtypes = [c_void_p, c_float_p, c_size_t]
    lib.tinyasr_session_push.restype = c_char_p

    lib.tinyasr_session_finish.argtypes = [c_void_p]
    lib.tinyasr_session_finish.restype = c_char_p

    lib.tinyasr_session_lang.argtypes = [c_void_p]
    lib.tinyasr_session_lang.restype = c_char_p

    lib.tinyasr_session_set_context.argtypes = [c_void_p, c_char_p, c_char_p, c_char_p, c_float]
    lib.tinyasr_session_set_context.restype = None

    lib.tinyasr_session_free.argtypes = [c_void_p]
    lib.tinyasr_session_free.restype = None

    lib.tinyasr_file_new.argtypes = [c_void_p, c_char_p, c_uint32, c_char_p, c_size_t]
    lib.tinyasr_file_new.restype = c_void_p

    lib.tinyasr_file_set_context.argtypes = [c_void_p, c_char_p, c_char_p, c_char_p, c_float]
    lib.tinyasr_file_set_context.restype = None

    lib.tinyasr_file_push.argtypes = [c_void_p, c_float_p, c_size_t]
    lib.tinyasr_file_push.restype = None

    lib.tinyasr_file_finish.argtypes = [c_void_p]
    lib.tinyasr_file_finish.restype = None

    lib.tinyasr_file_next.argtypes = [c_void_p]
    lib.tinyasr_file_next.restype = c_char_p

    lib.tinyasr_file_free.argtypes = [c_void_p]
    lib.tinyasr_file_free.restype = None

    # tinylid (optional symbols if compiled into the same cdylib)
    if hasattr(lib, 'tinylid_load'):
        lib.tinylid_load.argtypes = [c_uint8_p, c_size_t]
        lib.tinylid_load.restype = c_void_p

        lib.tinylid_free.argtypes = [c_void_p]
        lib.tinylid_free.restype = None

        lib.tinylid_set_threads.argtypes = [c_void_p, c_uint32]
        lib.tinylid_set_threads.restype = None

        lib.tinylid_set_vad.argtypes = [c_void_p, c_uint8_p, c_size_t]
        lib.tinylid_set_vad.restype = c_int32

        lib.tinylid_detect.argtypes = [
            c_void_p, c_float_p, c_size_t, c_char_p, c_char_p, c_size_t, c_float_p,
        ]
        lib.tinylid_detect.restype = c_int32


def _as_contiguous_f32(pcm: np.ndarray) -> np.ndarray:
    arr = np.ascontiguousarray(pcm, dtype=np.float32)
    if arr.ndim != 1:
        arr = arr.reshape(-1)
    return arr


def _decode_err(buf: ctypes.Array[ctypes.c_char]) -> str:
    return buf.value.decode('utf-8', errors='replace').strip() or 'unknown native error'


def _opt_bytes(value: str | None) -> bytes | None:
    if not value:
        return None
    stripped = value.strip()
    return stripped.encode('utf-8') if stripped else None


class TinyAsrSession:
    """Thread-safe wrapper around a single live `tinyasr_session` pointer."""

    def __init__(
        self,
        lib: ctypes.CDLL,
        ptr: int,
        language: str,
        *,
        on_release: Any = None,
    ) -> None:
        self._lib = lib
        self._ptr = ptr
        self._language = language
        self._on_release = on_release
        self._lock = threading.Lock()
        self._closed = False

    @property
    def language(self) -> str:
        return self._language

    def set_context(
        self,
        *,
        title: str | None = None,
        description: str | None = None,
        caption: str | None = None,
        score: float = 1.5,
    ) -> None:
        with self._lock:
            if self._closed or not self._ptr:
                return
            self._lib.tinyasr_session_set_context(
                self._ptr,
                _opt_bytes(title),
                _opt_bytes(description),
                _opt_bytes(caption),
                ctypes.c_float(float(score)),
            )

    def push(self, pcm: np.ndarray) -> list[dict[str, Any]]:
        arr = _as_contiguous_f32(pcm)
        if arr.size == 0:
            return []
        with self._lock:
            if self._closed or not self._ptr:
                return []
            raw = self._lib.tinyasr_session_push(
                self._ptr,
                arr.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
                arr.size,
            )
            if not raw:
                return []
            return _parse_events(raw)

    def finish(self) -> list[dict[str, Any]]:
        with self._lock:
            if self._closed or not self._ptr:
                return []
            raw = self._lib.tinyasr_session_finish(self._ptr)
            events = _parse_events(raw) if raw else []
            self._free_locked()
            return events

    def discard(self) -> None:
        """Drop session immediately without running finish() (for Off-the-Record / abort)."""
        with self._lock:
            self._free_locked()

    def close(self) -> None:
        self.discard()

    def _free_locked(self) -> None:
        if not self._closed:
            self._closed = True
            if self._ptr:
                self._lib.tinyasr_session_free(self._ptr)
                self._ptr = 0
            release = self._on_release
            self._on_release = None
            if callable(release):
                release()

    def __del__(self) -> None:
        try:
            self.discard()
        except Exception:
            pass


def _parse_events(raw: bytes) -> list[dict[str, Any]]:
    text = raw.decode('utf-8', errors='replace')
    if not text:
        return []
    parsed = json.loads(text)
    return parsed if isinstance(parsed, list) else []


class TinyAsrRuntime:
    """Loaded native TinyASR models (vi + en) + optional TinyLID + TinyPar."""

    def __init__(
        self,
        lib: ctypes.CDLL,
        models_by_lang: dict[str, int],
        unique_model_ptrs: list[int],
        *,
        lid_ptr: int = 0,
        chunk_ms: int = 320,
        has_para: bool = False,
        threads: int = 2,
    ) -> None:
        self._lib = lib
        self._models_by_lang = dict(models_by_lang)
        self._unique_model_ptrs = list(unique_model_ptrs)
        self._lid_ptr = lid_ptr
        self._chunk_ms = int(chunk_ms)
        self._has_para = bool(has_para)
        self._threads = int(threads)
        self._closed = False
        self._lifecycle_lock = threading.Lock()
        self._lifecycle_cond = threading.Condition(self._lifecycle_lock)
        self._active_uses = 0

    def _acquire_use(self) -> bool:
        with self._lifecycle_cond:
            if self._closed:
                return False
            self._active_uses += 1
            return True

    def _release_use(self) -> None:
        with self._lifecycle_cond:
            self._active_uses = max(0, self._active_uses - 1)
            if self._active_uses == 0:
                self._lifecycle_cond.notify_all()

    @classmethod
    def load(
        cls,
        directory: Path,
        *,
        lib_path: str | Path | None = None,
        threads: int | None = None,
    ) -> 'TinyAsrRuntime':
        directory = Path(directory)
        vad_path = directory / 'silero_vad.onnx'
        if not vad_path.is_file():
            raise TinyAsrError(f'Missing Silero VAD model: {vad_path}')
        lib = load_native_library(lib_path)
        n_threads = max(1, min(16, int(threads or os.getenv('TINA_TINYASR_THREADS') or min(4, os.cpu_count() or 2))))
        para_path = directory / 'tinypar.tpar'
        has_para = para_path.is_file()

        models_by_lang: dict[str, int] = {}
        unique_ptrs: list[int] = []
        lid_ptr = 0
        chunk_ms = 320
        try:
            for filename, primary_langs in DEFAULT_MODEL_FILES:
                model_path = directory / filename
                if not model_path.is_file():
                    continue
                err = ctypes.create_string_buffer(ERR_BUF_LEN)
                ptr = lib.tinyasr_load_file(
                    str(model_path).encode('utf-8'),
                    str(vad_path).encode('utf-8'),
                    err,
                    ERR_BUF_LEN,
                )
                if not ptr:
                    raise TinyAsrError(f'Failed loading {filename}: {_decode_err(err)}')
                unique_ptrs.append(int(ptr))
                lib.tinyasr_set_threads(ptr, n_threads)
                if has_para:
                    para_err = ctypes.create_string_buffer(ERR_BUF_LEN)
                    ok = lib.tinyasr_set_para_file(ptr, str(para_path).encode('utf-8'), para_err, ERR_BUF_LEN)
                    if ok != 1:
                        has_para = False
                c_ms = int(lib.tinyasr_chunk_ms(ptr))
                if c_ms > 0:
                    chunk_ms = c_ms

                declared: list[str] = []
                count = int(lib.tinyasr_lang_count(ptr))
                for idx in range(count):
                    raw_code = lib.tinyasr_lang(ptr, idx)
                    if raw_code:
                        declared.append(raw_code.decode('utf-8', errors='ignore').strip().lower())
                for code in primary_langs:
                    if code in declared or not declared:
                        models_by_lang[code] = int(ptr)
                for code in declared:
                    if code not in models_by_lang:
                        models_by_lang[code] = int(ptr)

            if not models_by_lang:
                raise TinyAsrError(f'No TinyASR .tzf model files found in {directory}')

            lid_path = directory / 'tinylid.bin'
            if lid_path.is_file() and hasattr(lib, 'tinylid_load'):
                lid_bytes = lid_path.read_bytes()
                lid_buf = (ctypes.c_uint8 * len(lid_bytes)).from_buffer_copy(lid_bytes)
                lid_ptr = int(lib.tinylid_load(lid_buf, len(lid_bytes)) or 0)
                if lid_ptr:
                    lib.tinylid_set_threads(lid_ptr, n_threads)
                    vad_bytes = vad_path.read_bytes()
                    vad_buf = (ctypes.c_uint8 * len(vad_bytes)).from_buffer_copy(vad_bytes)
                    rc_vad = int(lib.tinylid_set_vad(lid_ptr, vad_buf, len(vad_bytes)))
                    if rc_vad != 0:
                        raise TinyAsrError(f'Failed attaching Silero VAD to TinyLID (rc={rc_vad})')

            return cls(
                lib,
                models_by_lang,
                unique_ptrs,
                lid_ptr=lid_ptr,
                chunk_ms=chunk_ms,
                has_para=has_para,
                threads=n_threads,
            )
        except Exception:
            if lid_ptr and hasattr(lib, 'tinylid_free'):
                lib.tinylid_free(lid_ptr)
            for ptr in unique_ptrs:
                lib.tinyasr_free(ptr)
            raise

    @property
    def languages(self) -> tuple[str, ...]:
        preferred = [code for code in ('vi', 'en') if code in self._models_by_lang]
        others = sorted(code for code in self._models_by_lang if code not in preferred)
        return tuple(preferred + others)

    @property
    def has_lid(self) -> bool:
        return bool(self._lid_ptr)

    @property
    def has_para(self) -> bool:
        return self._has_para

    @property
    def chunk_ms(self) -> int:
        return self._chunk_ms

    @property
    def threads(self) -> int:
        return self._threads

    def detect_language(
        self,
        pcm: np.ndarray,
        candidates: Sequence[str] | None = None,
    ) -> tuple[str | None, float]:
        if not self._acquire_use():
            return None, 0.0
        try:
            lid_ptr = self._lid_ptr
            if not lid_ptr:
                return None, 0.0
            arr = _as_contiguous_f32(pcm)
            if arr.size == 0:
                return None, 0.0
            cand_list = [c for c in (candidates or self.languages) if c in self._models_by_lang]
            if not cand_list:
                return None, 0.0
            cand_str = ','.join(cand_list).encode('utf-8')
            lang_out = ctypes.create_string_buffer(LANG_BUF_LEN)
            prob = ctypes.c_float(0.0)
            rc = int(
                self._lib.tinylid_detect(
                    lid_ptr,
                    arr.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
                    arr.size,
                    cand_str,
                    lang_out,
                    LANG_BUF_LEN,
                    ctypes.byref(prob),
                )
            )
            if rc != 1:
                return None, 0.0
            detected = lang_out.value.decode('utf-8', errors='ignore').strip().lower()
            if detected not in self._models_by_lang:
                return None, 0.0
            return detected, float(prob.value)
        finally:
            self._release_use()

    def open_session(
        self,
        language: str,
        *,
        beam: int = 4,
        low_cpu: bool = False,
        context: dict[str, Any] | None = None,
    ) -> TinyAsrSession:
        code = language.strip().lower()
        if not self._acquire_use():
            raise TinyAsrError('TinyASR runtime is closed')
        try:
            ptr_model = self._models_by_lang.get(code)
            if not ptr_model:
                raise TinyAsrError(f'Unsupported TinyASR language: {language}')
            err = ctypes.create_string_buffer(ERR_BUF_LEN)
            sess_ptr = self._lib.tinyasr_session_new(
                ptr_model,
                code.encode('utf-8'),
                None,
                int(beam),
                1 if low_cpu else 0,
                err,
                ERR_BUF_LEN,
            )
            if not sess_ptr:
                raise TinyAsrError(f'Failed to open TinyASR session ({code}): {_decode_err(err)}')
            session = TinyAsrSession(self._lib, int(sess_ptr), code, on_release=self._release_use)
            if context:
                session.set_context(
                    title=context.get('title'),
                    description=context.get('description'),
                    caption=context.get('caption'),
                    score=float(context.get('score', 1.5)),
                )
            return session
        except Exception:
            self._release_use()
            raise

    def transcribe_file(
        self,
        pcm: np.ndarray,
        *,
        language: str = 'auto',
        beam: int = 4,
        context: dict[str, Any] | None = None,
        default_language: str = 'vi',
        candidates: Sequence[str] | None = None,
        lid_min_confidence: float = 0.50,
    ) -> tuple[str, list[dict[str, Any]]]:
        if not self._acquire_use():
            raise TinyAsrError('TinyASR runtime is closed')
        try:
            arr = _as_contiguous_f32(pcm)
            resolved = language.strip().lower()
            if not resolved or resolved == 'auto':
                detected, prob = self.detect_language(arr, candidates=candidates)
                if detected and math.isfinite(prob) and prob >= lid_min_confidence:
                    resolved = detected
                else:
                    resolved = default_language if default_language in self._models_by_lang else self.languages[0]
            ptr_model = self._models_by_lang.get(resolved)
            if not ptr_model:
                raise TinyAsrError(f'Unsupported TinyASR language: {resolved}')
            err = ctypes.create_string_buffer(ERR_BUF_LEN)
            f_ptr = self._lib.tinyasr_file_new(ptr_model, resolved.encode('utf-8'), int(beam), err, ERR_BUF_LEN)
            if not f_ptr:
                raise TinyAsrError(f'Failed to open TinyASR file recognizer ({resolved}): {_decode_err(err)}')
            words: list[dict[str, Any]] = []
            try:
                if context:
                    self._lib.tinyasr_file_set_context(
                        f_ptr,
                        _opt_bytes(context.get('title')),
                        _opt_bytes(context.get('description')),
                        _opt_bytes(context.get('caption')),
                        ctypes.c_float(float(context.get('score', 1.5))),
                    )
                step = 16000 * 4  # 4-second chunks keep bounded sliding-window RAM
                for offset in range(0, arr.size, step):
                    chunk = np.ascontiguousarray(arr[offset:offset + step], dtype=np.float32)
                    self._lib.tinyasr_file_push(
                        f_ptr,
                        chunk.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
                        chunk.size,
                    )
                    while True:
                        piece = self._lib.tinyasr_file_next(f_ptr)
                        if not piece:
                            break
                        words.extend(_parse_events(piece))
                self._lib.tinyasr_file_finish(f_ptr)
                while True:
                    piece = self._lib.tinyasr_file_next(f_ptr)
                    if not piece:
                        break
                    words.extend(_parse_events(piece))
            finally:
                self._lib.tinyasr_file_free(f_ptr)
            return resolved, words
        finally:
            self._release_use()

    def warmup(self) -> None:
        if self._closed:
            return
        lang = 'vi' if 'vi' in self._models_by_lang else self.languages[0]
        sess = self.open_session(lang, beam=1)
        try:
            sess.push(np.zeros(8000, dtype=np.float32))
            sess.finish()
        finally:
            sess.discard()

    def close(self) -> None:
        with self._lifecycle_cond:
            if self._closed:
                return
            self._closed = True
            self._lifecycle_cond.wait_for(lambda: self._active_uses == 0, timeout=5.0)
            if self._active_uses > 0:
                return
            if self._lid_ptr and hasattr(self._lib, 'tinylid_free'):
                self._lib.tinylid_free(self._lid_ptr)
                self._lid_ptr = 0
            for ptr in self._unique_model_ptrs:
                self._lib.tinyasr_free(ptr)
            self._unique_model_ptrs.clear()
            self._models_by_lang.clear()
