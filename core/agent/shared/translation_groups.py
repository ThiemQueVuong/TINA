"""Backend-owned phrase boundaries over finalized canonical transcript segments.

No model calls or transcript edits. Clients render these groups rather than inventing
their own boundaries. A live tail waits for two seconds without a new finalized
segment; completed meetings flush it immediately.
"""
import hashlib
import json
import math
import re

TAIL_QUIET_SECONDS = 2
PAUSE_MS = 1800
MAX_SPAN_MS = 8500
MAX_WORDS = 28
MAX_CHARACTERS = 240
MIN_SENTENCE_WORDS = 3
SENTENCE_END = re.compile(r'(?:\.{3}|[.!?。！？…])[\"\u201d\u2019\)\]]*$')
_ABBREV_END = re.compile(
    r'(?:^|[\s(\["\'\u201c\u2018])(?:dr|mr|mrs|ms|prof|sr|jr|st|vs|etc|fig|no|approx|e\.g|i\.e|tp|th\.s|ths|ts|pgs|gs)\.[\"\u201d\u2019\)\]]*$',
    re.IGNORECASE,
)


def _is_sentence_end(text: str) -> bool:
    return bool(SENTENCE_END.search(text) and not _ABBREV_END.search(text))


def _num_ms(row: dict, key: str, fallback: int | float = 0) -> int | float:
    raw = row.get(key)
    if isinstance(raw, (int, float)) and not isinstance(raw, bool) and math.isfinite(raw):
        return raw
    return fallback


def tail_fingerprint(segments: list[dict]) -> str:
    if not segments:
        return ''
    row = segments[-1]
    return hashlib.sha256(json.dumps([row['segment_id'], row['text']], ensure_ascii=False).encode()).hexdigest()


def source_fingerprint(group: dict) -> str:
    return hashlib.sha256(json.dumps(group['members'], ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def phrases(segments: list[dict], *, tail_ready: bool) -> list[dict]:
    groups, current = [], []

    def speaker(row):
        raw = row.get('speaker_id')
        if raw is None or raw == '':
            raw = row.get('speaker_name')
        if raw is None or raw == '':
            raw = row.get('speaker')
        return str(raw) if raw is not None else ''

    def joined(rows):
        return ' '.join(row['text'].strip() for row in rows)

    def finish(ready):
        if not current:
            return
        first, last = current[0], current[-1]
        first_start = _num_ms(first, 'start_ms', 0)
        last_start = _num_ms(last, 'start_ms', 0)
        last_end = _num_ms(last, 'end_ms', last_start)
        groups.append({
            'group_id': 'phrase:' + hashlib.sha256(str(first['segment_id']).encode()).hexdigest()[:24],
            'members': [{'segment_id': row['segment_id'], 'source_text': row['text'],
                         'revision': row.get('revision', 0)} for row in current],
            'source_text': joined(current),
            'speaker_id': str(first.get('speaker_id') or ''),
            'speaker_name': str(first.get('speaker_name') or first.get('speaker') or ''),
            'start_ms': first_start, 'end_ms': last_end,
            'ready': ready,
        })
        current.clear()

    for row in segments:
        row_start = _num_ms(row, 'start_ms', 0)
        row_end = _num_ms(row, 'end_ms', row_start)
        if current:
            prev_start = _num_ms(current[-1], 'start_ms', 0)
            prev_end = _num_ms(current[-1], 'end_ms', prev_start)
            first_start = _num_ms(current[0], 'start_ms', 0)
            gap = row_start - prev_end
            next_text = joined(current) + ' ' + row['text'].strip()
            next_span = row_end - first_start
            if (speaker(row) != speaker(current[-1]) or gap >= PAUSE_MS
                    or len(next_text) > MAX_CHARACTERS
                    or len(next_text.split()) > MAX_WORDS
                    or next_span > MAX_SPAN_MS):
                finish(True)
        current.append(row)
        text = joined(current)
        first_start = _num_ms(current[0], 'start_ms', 0)
        span = row_end - first_start
        words = len(text.split())
        if ((words >= MIN_SENTENCE_WORDS and _is_sentence_end(text)) or words >= MAX_WORDS
                or len(text) >= MAX_CHARACTERS or span >= MAX_SPAN_MS):
            finish(True)
    finish(tail_ready)
    return groups
