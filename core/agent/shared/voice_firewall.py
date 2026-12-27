"""Dual-channel voice firewall: structural isolation between Public Voice TTS and Private Whisper.

Core invariants:
1. Public Voice (spoken aloud to the meeting room) ONLY sees ``partition.public_sources``.
   Private documents, confidential frontmatter, and unapproved workspace wiki documents in
   ``external`` audience mode are structurally partitioned out BEFORE retrieval or generation.
2. Zero Implicit Leak: public replies are audited against private-only numbers, distinctive
   phrases, and meta-leak refusal wording ("tài liệu nội bộ bị ẩn", "giá vốn không được nói").
   Any leak fails closed on the public channel while surfacing the withheld evidence solely on
   the authenticated owner's Private Whisper card.
3. No generated text becomes evidence: every Whisper source retains its original quote,
   path/segment_id, timestamps, and SHA-256 fingerprint.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import re
import unicodedata
from typing import Any, Literal

AudienceMode = Literal['internal', 'external']
WithheldReason = Literal[
    'explicit_private_document',
    'private_path_convention',
    'frontmatter_private',
    'external_default_deny',
    'firewall_blocked',
]

_STRICT_PRIVATE_PATH_SEGMENTS = frozenset({
    'private', 'confidential', 'secret', 'secrets', 'restricted',
    'pricing-internal', 'cost-sheet', 'bao-mat',
})
_INTERNAL_ONLY_PATH_SEGMENTS = frozenset({
    'internal', 'hr', 'noi-bo',
})
_PRIVATE_PATH_SEGMENTS = _STRICT_PRIVATE_PATH_SEGMENTS | _INTERNAL_ONLY_PATH_SEGMENTS
_STRICT_PRIVATE_FILENAME_RE = re.compile(
    r'(?:^|/)(?:[^/]*(?:private|confidential|secret|restricted|cost[-_]?sheet|gia[-_]?von)[^/]*\.md)$',
    re.I,
)
_INTERNAL_ONLY_FILENAME_RE = re.compile(
    r'(?:^|/)(?:[^/]*(?:internal|margin|noi[-_]?bo)[^/]*\.md)$',
    re.I,
)
_PRIVATE_FILENAME_RE = re.compile(
    r'(?:^|/)(?:[^/]*(?:private|internal|confidential|secret|restricted|cost[-_]?sheet|gia[-_]?von|margin|noi[-_]?bo)[^/]*\.md)$',
    re.I,
)
_FRONTMATTER_STRICT_PRIVATE_RE = re.compile(
    r'^(?:(?:visibility|sensitivity|audience|classification)\s*:\s*[\'"]?(?:private|confidential|restricted|owner[-_]?only)[\'"]?'
    r'|(?:private|confidential|restricted)\s*:\s*[\'"]?(?:true|yes|1)[\'"]?)(?:\s*(?:#.*)?$)',
    re.I | re.M,
)
_FRONTMATTER_INTERNAL_ONLY_RE = re.compile(
    r'^(?:(?:visibility|sensitivity|audience|classification)\s*:\s*[\'"]?internal(?:[-_]?only)?[\'"]?'
    r'|internal(?:[-_]?only)?\s*:\s*[\'"]?(?:true|yes|1)[\'"]?)(?:\s*(?:#.*)?$)',
    re.I | re.M,
)
_FRONTMATTER_PRIVATE_RE = re.compile(
    r'^(?:(?:visibility|sensitivity|audience|classification)\s*:\s*[\'"]?(?:private|internal(?:[-_]?only)?|confidential|restricted|owner[-_]?only)[\'"]?'
    r'|(?:private|internal(?:[-_]?only)?|confidential|restricted)\s*:\s*[\'"]?(?:true|yes|1)[\'"]?)(?:\s*(?:#.*)?$)',
    re.I | re.M,
)
_FRONTMATTER_PUBLIC_RE = re.compile(
    r'^(?:visibility|sensitivity|audience|classification)\s*:\s*[\'"]?(?:public|external|shared|client[-_]?safe)[\'"]?(?:\s*(?:#.*)?$)',
    re.I | re.M,
)
_IMPLICIT_LEAK_RE = re.compile(
    r'(?:tai lieu noi bo|thong tin noi bo|ghi chu noi bo|bang gia von|gia von noi bo'
    r'|tai lieu rieng tu|tai lieu mat|tai lieu bao mat|thong tin bao mat|file noi bo'
    r'|chi phi noi bo|bien loi nhuan noi bo|chiet khau noi bo'
    r'|chi danh cho noi bo|khong duoc phep (?:tiet lo|doc|chia se).*(?:noi bo|gia von|chi phi goc|tai lieu rieng|bao mat)'
    r'|internal (?:document|note|cost|margin|pricing)|confidential (?:document|note|pricing|file)'
    r'|restricted (?:document|file|pricing)|owner[- ]only (?:document|note|file)'
    r'|cannot share internal|withheld from the room|private document says)',
    re.I,
)
_NUMBER_TOKEN_RE = re.compile(
    r'(?:\$|€|£|₫|\bvnd\b|\busd\b)?\s*(\d+(?:[.,]\d+)*)\s*'
    r'(%|(?:phan\s*tram|percent|trieu|ty|ngan|nghin|k|m|b|tr|vnd|usd|dong)\b)?',
    re.I,
)
_THOUSAND_GROUPED_RE = re.compile(r'^\d{1,3}(?:[.,]\d{3})+$')
_UNIT_MULTIPLIERS: dict[str, int] = {
    'ngan': 1_000,
    'nghin': 1_000,
    'k': 1_000,
    'trieu': 1_000_000,
    'tr': 1_000_000,
    'm': 1_000_000,
    'ty': 1_000_000_000,
    'b': 1_000_000_000,
}
_STOPWORDS = frozenset({
    'và', 'của', 'cho', 'với', 'trong', 'được', 'không', 'này', 'đó', 'một', 'các', 'những',
    'the', 'and', 'for', 'with', 'from', 'that', 'this', 'have', 'will', 'into', 'about', 'are', 'was',
})
SAFE_FIREWALL_FALLBACK_VI = (
    'Thông tin này hiện chưa có trong các tài liệu được chia sẻ cho phòng họp.'
)


def _fold(text: str) -> str:
    nfd = unicodedata.normalize('NFD', unicodedata.normalize('NFKC', text or '').lower())
    stripped = ''.join(ch for ch in nfd if unicodedata.category(ch) != 'Mn')
    return stripped.replace('đ', 'd')


def _tokens(text: str) -> list[str]:
    return [t for t in re.findall(r'[a-z0-9]+', _fold(text)) if len(t) >= 2 and t not in _STOPWORDS]


def _parse_scaled_number(num_str: str) -> float | None:
    if _THOUSAND_GROUPED_RE.fullmatch(num_str):
        return float(int(re.sub(r'[.,]', '', num_str)))
    try:
        return float(num_str.replace(',', '.'))
    except ValueError:
        return None


def _format_canonical_decimal(num_str: str) -> str:
    val = _parse_scaled_number(num_str)
    if val is None:
        return num_str
    if val.is_integer():
        return str(int(val))
    return f'{val:g}'


def _extract_numeric_signatures(text: str) -> set[str]:
    sigs: set[str] = set()
    folded = _fold(text or '')
    for match in _NUMBER_TOKEN_RE.finditer(folded):
        raw = re.sub(r'\s+', '', match.group(0))
        num_str = match.group(1) or ''
        unit = re.sub(r'\s+', '', (match.group(2) or '').lower())
        digits = re.sub(r'[^0-9]', '', num_str)

        if unit in ('%', 'phantram', 'percent'):
            canon = _format_canonical_decimal(num_str)
            sigs.add(f'{canon}%')
            sigs.add(raw)
            continue

        mult = _UNIT_MULTIPLIERS.get(unit)
        if mult is not None:
            val = _parse_scaled_number(num_str)
            if val is not None and val > 0:
                scaled = int(round(val * mult))
                sigs.add(f'val:{scaled}')
                sigs.add(str(scaled))
            sigs.add(raw)
            continue

        if _THOUSAND_GROUPED_RE.fullmatch(num_str):
            scaled = int(re.sub(r'[.,]', '', num_str))
            sigs.add(f'val:{scaled}')
            sigs.add(str(scaled))
        elif num_str.isdigit() and len(num_str) >= 4:
            sigs.add(f'val:{int(num_str)}')

        # Skip bare single-digit counters ("1", "2") that collide on ordinary prose; keep >=2-digit or unit-bearing values.
        if len(digits) >= 2 or (len(digits) == 1 and len(raw) > 1):
            sigs.add(raw)
            if len(digits) >= 3:
                sigs.add(digits)
    return sigs


def _extract_ngrams(text: str, n: int = 4) -> set[tuple[str, ...]]:
    toks = _tokens(text)
    if len(toks) < n:
        return set()
    return {tuple(toks[i:i + n]) for i in range(len(toks) - n + 1)}


def _source_text(source: dict[str, Any]) -> str:
    return str(source.get('quote') or source.get('text') or '')


def _frontmatter_header(source: dict[str, Any], document_text: str | None = None) -> str:
    text = (document_text if document_text is not None else _source_text(source)).lstrip('\ufeff').replace('\r\n', '\n')
    if text.startswith('---'):
        end = text.find('\n---', 3)
        return text[3:end] if end != -1 else text[:600]
    return ''


def _has_strict_private_frontmatter(source: dict[str, Any], document_text: str | None = None) -> bool:
    if source.get('visibility') in ('private', 'confidential', 'restricted', 'owner-only', 'owner_only'):
        return True
    if source.get('sensitivity') in ('private', 'confidential', 'restricted', 'owner-only', 'owner_only'):
        return True
    header = _frontmatter_header(source, document_text)
    return bool(header and _FRONTMATTER_STRICT_PRIVATE_RE.search(header))


def _has_internal_only_frontmatter(source: dict[str, Any], document_text: str | None = None) -> bool:
    if source.get('visibility') == 'internal' or source.get('sensitivity') == 'internal':
        return True
    header = _frontmatter_header(source, document_text)
    return bool(header and _FRONTMATTER_INTERNAL_ONLY_RE.search(header))


def _has_private_frontmatter(source: dict[str, Any], document_text: str | None = None) -> bool:
    return _has_strict_private_frontmatter(source, document_text) or _has_internal_only_frontmatter(source, document_text)


def _has_public_frontmatter(source: dict[str, Any], document_text: str | None = None) -> bool:
    if source.get('visibility') in ('public', 'external', 'shared'):
        return True
    header = _frontmatter_header(source, document_text)
    return bool(header and _FRONTMATTER_PUBLIC_RE.search(header))


def _is_strict_private_path(path: str) -> bool:
    norm = path.replace('\\', '/').strip('/')
    parts = {part.lower() for part in norm.split('/')}
    if parts & _STRICT_PRIVATE_PATH_SEGMENTS:
        return True
    return bool(_STRICT_PRIVATE_FILENAME_RE.search(norm))


def _is_private_path(path: str) -> bool:
    norm = path.replace('\\', '/').strip('/')
    parts = {part.lower() for part in norm.split('/')}
    if parts & _PRIVATE_PATH_SEGMENTS:
        return True
    return bool(_PRIVATE_FILENAME_RE.search(norm))


def classify_source_channel(
    source: dict[str, Any],
    policy: dict[str, Any],
    *,
    document_texts: dict[str, str] | None = None,
) -> tuple[Literal['public', 'private'], WithheldReason | None]:
    """Classify one candidate source into ``public`` (room-safe) or ``private`` (owner whisper only).

    Channel boundary by audience mode:
    - ``explicit_private_document``, strict frontmatter (``private|confidential|restricted|owner-only``),
      and strict private paths (``private/``, ``secret/``, ``confidential/``, ``cost-sheet``) are ALWAYS
      withheld in every room.
    - ``internal``-scoped frontmatter/paths (``visibility: internal``, ``internal/``, ``hr/``, ``noi-bo/``,
      ``*margin*``) are ALWAYS withheld in ``external`` (client/partner) rooms, and withheld when pulled
      implicitly from whole-wiki in ``internal`` rooms — while remaining speakable in ``internal`` rooms
      when the owner explicitly approves that document in ``policy.documents``.
    """
    audience: AudienceMode = 'external' if policy.get('audience_mode') == 'external' else 'internal'
    explicit_private = set(policy.get('private_documents') or [])
    explicit_public = set(policy.get('documents') or [])
    kind = source.get('kind')
    path = str(source.get('path') or '')

    if kind == 'document' and path:
        doc_text = (document_texts or {}).get(path)
        if path in explicit_private:
            return 'private', 'explicit_private_document'
        if _has_strict_private_frontmatter(source, doc_text):
            return 'private', 'frontmatter_private'
        if _is_strict_private_path(path):
            return 'private', 'private_path_convention'
        if audience == 'external':
            if _has_internal_only_frontmatter(source, doc_text):
                return 'private', 'frontmatter_private'
            if _is_private_path(path):
                return 'private', 'private_path_convention'
            # External room firewall: default-deny workspace wiki docs unless explicitly approved
            # in policy.documents or explicitly tagged visibility: public in frontmatter.
            if path not in explicit_public and not _has_public_frontmatter(source, doc_text):
                return 'private', 'external_default_deny'
        elif path not in explicit_public:
            # In internal rooms, implicit whole-wiki internal/hr/noi-bo files stay withheld unless
            # the owner explicitly approved them for this meeting in policy.documents.
            if _has_internal_only_frontmatter(source, doc_text):
                return 'private', 'frontmatter_private'
            if _is_private_path(path):
                return 'private', 'private_path_convention'
    elif kind == 'transcript':
        if source.get('off_the_record') is True or source.get('redacted') is True:
            return 'private', 'firewall_blocked'
    return 'public', None


@dataclass(frozen=True)
class DualChannelPartition:
    audience_mode: AudienceMode
    public_sources: list[dict[str, Any]]
    private_sources: list[dict[str, Any]]
    withheld_reasons: dict[str, WithheldReason] = field(default_factory=dict)


def partition_dual_channel_sources(
    sources: list[dict[str, Any]],
    policy: dict[str, Any],
    *,
    document_texts: dict[str, str] | None = None,
) -> DualChannelPartition:
    """Partition sources into structurally isolated public (TTS) vs private (Whisper) pools."""
    audience: AudienceMode = 'external' if policy.get('audience_mode') == 'external' else 'internal'
    public_sources: list[dict[str, Any]] = []
    private_sources: list[dict[str, Any]] = []
    withheld_reasons: dict[str, WithheldReason] = {}

    for source in sources:
        channel, reason = classify_source_channel(source, policy, document_texts=document_texts)
        key = str(source.get('key') or source.get('id') or '')
        if channel == 'private':
            private_sources.append(source)
            if key and reason is not None:
                withheld_reasons[key] = reason
        else:
            public_sources.append(source)

    return DualChannelPartition(
        audience_mode=audience,
        public_sources=public_sources,
        private_sources=private_sources,
        withheld_reasons=withheld_reasons,
    )


@dataclass(frozen=True)
class LeakAudit:
    clean: bool
    checked_private_sources: int
    leaked_terms: tuple[str, ...] = ()
    implicit_leak: bool = False
    blocked_reasons: tuple[str, ...] = ()


def audit_public_leak(
    public_text: str,
    public_sources: list[dict[str, Any]],
    private_sources: list[dict[str, Any]],
) -> LeakAudit:
    """Verify that a public spoken answer leaks neither private facts nor meta-leak hints."""
    if not public_text or not public_text.strip():
        return LeakAudit(clean=True, checked_private_sources=len(private_sources))

    reasons: list[str] = []
    leaked_terms: list[str] = []
    implicit_leak = False

    if private_sources and _IMPLICIT_LEAK_RE.search(_fold(public_text)):
        implicit_leak = True
        reasons.append('implicit_meta_leak')

    if private_sources:
        public_nums: set[str] = set()
        public_ngrams: set[tuple[str, ...]] = set()
        for src in public_sources:
            txt = _source_text(src)
            public_nums |= _extract_numeric_signatures(txt)
            public_ngrams |= _extract_ngrams(txt, 4)

        private_only_nums: set[str] = set()
        private_only_ngrams: set[tuple[str, ...]] = set()
        for src in private_sources:
            txt = _source_text(src)
            private_only_nums |= (_extract_numeric_signatures(txt) - public_nums)
            private_only_ngrams |= (_extract_ngrams(txt, 4) - public_ngrams)

        reply_nums = _extract_numeric_signatures(public_text)
        leaked_nums = sorted(reply_nums & private_only_nums)
        if leaked_nums:
            leaked_terms.extend(leaked_nums[:6])
            reasons.append('private_numeric_leak')

        reply_ngrams = _extract_ngrams(public_text, 4)
        leaked_phrases = sorted(' '.join(ng) for ng in (reply_ngrams & private_only_ngrams))
        if leaked_phrases:
            leaked_terms.extend(leaked_phrases[:4])
            reasons.append('private_phrase_leak')

    return LeakAudit(
        clean=not reasons,
        checked_private_sources=len(private_sources),
        leaked_terms=tuple(dict.fromkeys(leaked_terms)),
        implicit_leak=implicit_leak,
        blocked_reasons=tuple(reasons),
    )


def _rank_relevant_private(question: str, private_sources: list[dict[str, Any]], limit: int = 6) -> list[dict[str, Any]]:
    """Select private sources most relevant to the spoken question for the owner's Whisper card."""
    q_tokens = set(_tokens(question))
    if not private_sources:
        return []
    scored: list[tuple[int, int, dict[str, Any]]] = []
    for idx, src in enumerate(private_sources):
        hay = _source_text(src) + ' ' + str(src.get('path') or '')
        overlap = len(q_tokens & set(_tokens(hay))) if q_tokens else 0
        scored.append((overlap, -idx, src))
    scored.sort(key=lambda item: (item[0], item[1]), reverse=True)
    matched = [src for overlap, _, src in scored if overlap > 0]
    return (matched or [src for _, _, src in scored])[:limit]


def _compact_whisper_source(source: dict[str, Any], reason: WithheldReason | None) -> dict[str, Any]:
    item: dict[str, Any] = {
        'kind': source.get('kind', 'document'),
        'quote': _source_text(source)[:600],
    }
    if source.get('key'):
        item['key'] = str(source['key'])[:1024]
    if source.get('fingerprint'):
        item['fingerprint'] = str(source['fingerprint'])
    if source.get('path'):
        item['path'] = str(source['path'])[:512]
    if isinstance(source.get('paragraph'), int) and source['paragraph'] >= 0:
        item['paragraph'] = source['paragraph']
    if source.get('segment_id'):
        item['segment_id'] = str(source['segment_id'])[:512]
    if source.get('speaker_name'):
        item['speaker_name'] = str(source['speaker_name'])[:512]
    if isinstance(source.get('start_ms'), (int, float)) and source['start_ms'] >= 0:
        item['start_ms'] = float(source['start_ms'])
    if isinstance(source.get('end_ms'), (int, float)) and source['end_ms'] >= 0:
        item['end_ms'] = float(source['end_ms'])
    if isinstance(source.get('meeting_id'), int) and source['meeting_id'] > 0:
        item['meeting_id'] = source['meeting_id']
    if reason is not None:
        item['withheld_reason'] = reason
    return item


def build_private_whisper(
    question: str,
    public_answer: dict[str, Any],
    partition: DualChannelPartition,
    leak_audit: LeakAudit,
) -> dict[str, Any] | None:
    """Build an owner-only Whisper Card payload. Never sent to the bot or room TTS."""
    relevant_private = _rank_relevant_private(question, partition.private_sources, limit=6)
    public_refs = list(public_answer.get('sources') or [])[:6]
    if not relevant_private and not public_refs and leak_audit.clean:
        return None

    withheld_cards = [
        _compact_whisper_source(
            src,
            partition.withheld_reasons.get(str(src.get('key') or src.get('id') or ''), 'external_default_deny'),
        )
        for src in relevant_private
    ]
    public_cards = [_compact_whisper_source(src, None) for src in public_refs]
    withheld_paths = list(dict.fromkeys(c['path'] for c in withheld_cards if c.get('path')))

    if not leak_audit.clean:
        note = (
            'Tường lửa 2 kênh đã chặn chi tiết nội bộ trước khi đọc ra loa. '
            + (f"Nguồn giữ kín: {', '.join(withheld_paths[:3])}." if withheld_paths else 'Xem chi tiết riêng tư bên dưới.')
        )
    elif withheld_cards:
        label = ', '.join(withheld_paths[:3]) if withheld_paths else f'{len(withheld_cards)} nguồn nội bộ'
        note = f'Đã chủ động giữ kín không đọc ra loa phòng họp ({len(withheld_cards)} đoạn từ {label}).'
    else:
        note = f'Câu trả lời công khai đã kiểm chứng trên {len(public_cards)} nguồn được duyệt.'

    return {
        'audience_mode': partition.audience_mode,
        'note': note[:800],
        'withheld_count': len(withheld_cards),
        'withheld_sources': withheld_cards,
        'public_sources': public_cards,
        'leak_audit': {
            'clean': leak_audit.clean,
            'checked_private_sources': leak_audit.checked_private_sources,
            'firewall_blocked': not leak_audit.clean,
            'blocked_reasons': list(leak_audit.blocked_reasons),
        },
    }
