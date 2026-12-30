"""Cross-Platform Git Decision Ledger & Contradiction / Decision Drift Detector (Pillar 2B).

Every meeting platform (Google Meet, Microsoft Teams, Discord, Zoom) flows into ONE canonical
Git-backed Markdown decision registry under ``kg/entities/decision/*.md``.

Design principles aligned with TINA's zero-hallucination DNA:
1. **Only decided canonical records trigger Drift alerts** (never N×N comparisons across casual
   brainstorming chatter).
2. **Strict Guardrail Filter** (mirroring ``voice_decision_flow.checked_evidence``): questions,
   hypotheticals ("nếu", "giả sử", "if", "what if"), and tentative suggestions ("có thể",
   "đề xuất", "maybe") are rejected unless paired with an explicit change/override assertion.
3. **Typed Conflict Axes** (schedule shift, numeric/budget change, owner change, polarity/stack
   reversal) produce verifiable ``DecisionDriftAlert`` cards carrying exact 5-second audio clip
   URLs for BOTH the prior meeting and the current meeting.
"""
from __future__ import annotations

import hashlib
import re
import unicodedata
from datetime import datetime, timezone
from typing import Any, Literal
from urllib.parse import quote
import yaml

from pydantic import BaseModel, ConfigDict, Field, model_validator

from shared.okf import (
    TrustTier,
    append_verification,
    build_generated,
    build_source_entry,
    extract_okf_metadata,
    format_rfc3339_utc,
    human_actor,
    is_reserved_okf_path,
    normalize_verified_entries,
    parse_rfc3339,
    resolve_bundle_path,
)

RESERVED_DECISION_IDS = frozenset({'index', 'log'})

PlatformName = Literal['google_meet', 'teams', 'discord', 'zoom', 'local', 'unknown']
DecisionStatus = Literal['proposed', 'decided', 'superseded', 'contested']
ConflictKind = Literal['schedule_shift', 'budget_or_number_change', 'owner_change', 'polarity_reversal']

PLATFORM_LABELS: dict[str, str] = {
    'google_meet': 'Google Meet',
    'teams': 'Microsoft Teams',
    'discord': 'Discord',
    'zoom': 'Zoom',
    'local': 'Cuộc họp cục bộ',
    'unknown': 'Cuộc họp',
}

_STOPWORDS = frozenset({
    'va', 'cua', 'cho', 'voi', 'trong', 'duoc', 'khong', 'nay', 'do', 'mot', 'cac', 'nhung',
    'thi', 'la', 'nha', 'nhe', 'roi', 'anh', 'chi', 'em', 'minh', 'ban', 'chot', 'quyet', 'dinh',
    'sang', 'vao', 'tu', 'den', 'lai', 'hay', 'se', 'da', 'dang', 'vua', 'hom', 'nay', 'ngay',
    'the', 'and', 'for', 'with', 'from', 'that', 'this', 'have', 'will', 'into', 'about', 'are',
    'was', 'were', 'been', 'being', 'has', 'had', 'our', 'your', 'their', 'let', 'move', 'push',
})

# Hypothetical / question guardrails to eliminate False Positive Hell during brainstorming.
_HYPOTHETICAL_RE = re.compile(
    r'\?|\b(?:nếu|giả sử|nhỡ|lỡ|có thể thử|ví dụ như|what if|suppose|hypothetically|maybe we could|could we|should we)\b',
    re.I,
)
_EXPLICIT_CHANGE_RE = re.compile(
    r'\b(?:dời|đổi|chuyển|hoãn|lùi|hủy|huỷ|bỏ|không dùng|ngưng|dừng|tăng lên|giảm xuống|cập nhật lại'
    r'|chốt lại|thống nhất lại|move(?:d)?\s+to|push(?:ed)?\s+(?:to|back)|delay(?:ed)?|postpone(?:d)?'
    r'|cancel(?:led)?|switch(?:ed)?\s+to|replace(?:d)?|drop(?:ped)?|change(?:d)?\s+to|reassigned)\b',
    re.I,
)
_NEGATIVE_RE = re.compile(r'\b(?:không|chưa|hủy|huỷ|bỏ|ngưng|dừng|hoãn|not|no longer|cancel|drop|delay|postpone)\b', re.I)
_KEEP_OR_NEGATED_CHANGE_RE = re.compile(
    r'\b(?:không|khong|chưa|chua|đừng|dung)\s+(?:(?:nên|nen|cần|can|muốn|muon|phải|phai)\s+)?(?:dời|doi|đổi|chuyển|chuyen|hoãn|hoan|lùi|lui|hủy|huỷ|huy|bỏ|bo|ngưng|ngung|dừng|thay\s+đổi|thay\s+doi)'
    r'|\b(?:giữ\s+nguyên|giu\s+nguyen|vẫn\s+giữ|van\s+giu|keep\s+original'
    r'|do\s+not\s+(?:move|change|delay|cancel|drop)|don\'?t\s+(?:move|change|delay|cancel|drop)|no\s+change)\b',
    re.I,
)

_WEEKDAY_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ('monday', re.compile(r'\b(?:thứ\s*(?:2|hai)|monday|mon)\b', re.I)),
    ('tuesday', re.compile(r'\b(?:thứ\s*(?:3|ba)|tuesday|tue)\b', re.I)),
    ('wednesday', re.compile(r'\b(?:thứ\s*(?:4|tư|tu)|wednesday|wed)\b', re.I)),
    ('thursday', re.compile(r'\b(?:thứ\s*(?:5|năm|nam)|thursday|thu)\b', re.I)),
    ('friday', re.compile(r'\b(?:thứ\s*(?:6|sáu|sau)|friday|fri)\b', re.I)),
    ('saturday', re.compile(r'\b(?:thứ\s*(?:7|bảy|bay)|saturday|sat)\b', re.I)),
    ('sunday', re.compile(r'\b(?:chủ\s*nhật|chu\s*nhat|sunday|sun)\b', re.I)),
]
_WEEKDAY_VI = {
    'monday': 'thứ Hai',
    'tuesday': 'thứ Ba',
    'wednesday': 'thứ Tư',
    'thursday': 'thứ Năm',
    'friday': 'thứ Sáu',
    'saturday': 'thứ Bảy',
    'sunday': 'Chủ Nhật',
}
_DATE_RE = re.compile(r'\b(?:\d{1,2}/\d{1,2}(?:/\d{2,4})?|\d{4}-\d{2}-\d{2}|sprint\s*\d+|q[1-4])\b', re.I)
_SCHEDULE_ASSIGN_RE = re.compile(
    r'\b(?:sang|vào|vao|đến|den|tới|toi|chốt|chot|deadline|release|ra mắt|ra mat|deliver|launch|on|by|to|for|until|scheduled(?:\s+for)?)\s+'
    r'(?:ngày\s+|ngay\s+)?(?:thứ\s*(?:2|3|4|5|6|7|hai|ba|tư|tu|năm|nam|sáu|sau|bảy|bay)|chủ\s*nhật|chu\s*nhat|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun|\d{1,2}/\d{1,2}(?:/\d{2,4})?|\d{4}-\d{2}-\d{2}|sprint\s*\d+|q[1-4])\b',
    re.I,
)
_TODAY_ANCHOR_RE = re.compile(
    r'\b(?:hôm\s+nay|hom\s+nay|sáng\s+nay|chiều\s+nay|today(?:\s+is)?)\s+(?:là\s+)?(?:thứ\s*(?:2|3|4|5|6|7|hai|ba|tư|tu|năm|nam|sáu|sau|bảy|bay)|chủ\s*nhật|chu\s*nhat|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b',
    re.I,
)
_AUDIO_CLIP_URL_RE = re.compile(r'^/api/transcripts/by-id/[1-9]\d*/segments/[^?#\s/]+/audio$')
_NUMBER_RE = re.compile(
    r'(?:(?:\$|€|£|₫)\s*\d+(?:[.,]\d+)*(?:\s*(?:k|m|b|triệu|tỷ|ty|ngàn|nghìn|tr)\b)?'
    r'|\d+(?:[.,]\d+)*\s*(?:%|(?:triệu|tỷ|ty|ngàn|nghìn|k|m|b|tr|vnd|usd|đồng|dong)\b))',
    re.I,
)
_OWNER_RE = re.compile(
    r'(?i:(?:giao(?:\s+cho)?|chuyển(?:\s+cho|\s+sang)?|phụ trách(?:\s+là)?|owner(?:\s+is)?|assigned\s+to))\s+'
    r'(?:(?i:anh|chị|chi|em|bạn|ban|mr\.?|ms\.?|mrs\.?)\s+)?([A-ZÀ-Ỹ][a-zà-ỹA-ZÀ-Ỹ0-9_-]{0,30})',
)
_TECH_STACK_TOKENS = frozenset({
    'postgresql', 'postgres', 'mysql', 'mongodb', 'mongo', 'redis', 'valkey', 'kafka', 'sqs',
    'graphql', 'rest', 'grpc', 'nextjs', 'react', 'vue', 'aws', 'gcp', 'azure', 'kubernetes', 'ecs',
})


def fold_vi(text: str) -> str:
    nfd = unicodedata.normalize('NFD', unicodedata.normalize('NFKC', text or '').lower())
    return ''.join(ch for ch in nfd if unicodedata.category(ch) != 'Mn').replace('đ', 'd')


def topic_tokens(text: str) -> set[str]:
    return {t for t in re.findall(r'[a-z0-9]+', fold_vi(text)) if len(t) >= 2 and t not in _STOPWORDS}


def evidence_fingerprint(meeting_id: int, segment_id: str | None, quote: str) -> str:
    clean_seg = (segment_id or '').strip()
    return hashlib.sha256(f'{meeting_id}:{clean_seg}:{quote.strip()}'.encode('utf-8')).hexdigest()


def audio_clip_url(meeting_id: int, segment_id: str | None) -> str | None:
    clean_seg = (segment_id or '').strip()
    if not isinstance(meeting_id, int) or meeting_id <= 0 or not clean_seg:
        return None
    return f"/api/transcripts/by-id/{meeting_id}/segments/{quote(clean_seg, safe='')}/audio"


def drift_fingerprint(
    decision_id: str,
    current_meeting_id: int,
    current_segment_id: str | None,
    current_value: str,
) -> str:
    token = (current_segment_id or '').strip() or current_value.strip()
    return hashlib.sha256(f'{decision_id}|{current_meeting_id}|{token}'.encode('utf-8')).hexdigest()[:16]


class DecisionEvidenceRef(BaseModel):
    model_config = ConfigDict(extra='forbid')
    meeting_id: int = Field(gt=0)
    platform: PlatformName = 'unknown'
    meeting_title: str = Field(default='', max_length=300)
    segment_id: str | None = Field(default=None, max_length=512)
    speaker: str = Field(default='', max_length=256)
    start_ms: float = Field(default=0.0, ge=0)
    end_ms: float = Field(default=0.0, ge=0)
    quote: str = Field(min_length=1, max_length=1200)
    fingerprint: str = Field(pattern=r'^[0-9a-f]{64}$')
    audio_url: str | None = Field(default=None, max_length=1024)

    @model_validator(mode='after')
    def _enforce_real_audio_url(self) -> 'DecisionEvidenceRef':
        clean_seg = (self.segment_id or '').strip()
        if not clean_seg or self.meeting_id <= 0:
            self.segment_id = None
            self.audio_url = None
        else:
            self.segment_id = clean_seg
            if self.audio_url is not None:
                trimmed = self.audio_url.strip()
                if not trimmed:
                    self.audio_url = None
                elif not _AUDIO_CLIP_URL_RE.fullmatch(trimmed) or '..' in trimmed:
                    raise ValueError('audio_url must be a canonical TINA transcript segment audio path')
                else:
                    self.audio_url = trimmed
        return self


class CanonicalDecision(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: str = Field(min_length=1, max_length=120, pattern=r'^[a-z0-9][a-z0-9_-]*$')
    title: str = Field(min_length=1, max_length=240)
    topic_key: str = Field(min_length=1, max_length=200)
    value: str | None = Field(default=None, max_length=240)
    status: DecisionStatus = 'decided'
    platform: PlatformName = 'unknown'
    meeting_id: int = Field(gt=0)
    meeting_title: str = Field(default='', max_length=300)
    decided_at: str
    owner: str = Field(min_length=1, max_length=128)
    evidence: list[DecisionEvidenceRef] = Field(default_factory=list, max_length=8)
    dismissed_drift_fingerprints: list[str] = Field(default_factory=list, max_length=200)
    supersedes: str | None = None
    superseded_by: str | None = Field(default=None, max_length=240)
    generated: dict[str, str] | None = None
    generated_raw: Any = Field(default=None, exclude=True)
    verified: list[dict[str, Any]] = Field(default_factory=list, max_length=32)
    stale_after: str | None = Field(default=None, max_length=64)
    extra_sources: list[dict[str, Any]] = Field(default_factory=list, exclude=True)
    extra_frontmatter: dict[str, Any] = Field(default_factory=dict, exclude=True)
    path: str | None = None

    @model_validator(mode='after')
    def _validate_superseded_by(self) -> 'CanonicalDecision':
        if self.id.lower() in RESERVED_DECISION_IDS or is_reserved_okf_path(f'{self.id}.md'):
            raise ValueError('Decision ID cannot be a reserved OKF filename (index, log)')
        if self.superseded_by is not None:
            cleaned = self.superseded_by.strip()
            if not cleaned:
                self.superseded_by = None
            else:
                source_rel = self.path or f'kg/entities/decision/{self.id}.md'
                clean_self = source_rel.replace('\\', '/').lstrip('/')
                resolved = resolve_bundle_path(cleaned, source_rel_path=source_rel)
                if (
                    resolved is None
                    or not resolved.endswith('.md')
                    or is_reserved_okf_path(resolved)
                    or resolved == clean_self
                ):
                    raise ValueError('superseded_by must be a safe, non-reserved, non-self in-bundle Markdown path')
                self.superseded_by = cleaned
        return self


class DecisionDriftAlert(BaseModel):
    model_config = ConfigDict(extra='forbid')
    alert_id: str
    fingerprint: str
    decision_id: str
    decision_title: str
    decision_path: str | None = None
    decision_trust_tier: TrustTier = 'unverified'
    decision_stale: bool = False
    decision_verified_before_last_change: bool = False
    conflict_kind: ConflictKind
    confidence: float = Field(ge=0.0, le=1.0)
    summary: str
    prior_value: str
    current_value: str
    prior_evidence: DecisionEvidenceRef
    current_evidence: DecisionEvidenceRef
    original_audio_url: str | None = None
    current_audio_url: str | None = None
    cross_platform: bool


class DriftResolutionRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    action: Literal['update_decision', 'keep_original', 'mark_contested', 'supersede_decision']
    new_decision_id: str | None = Field(default=None, pattern=r'^[a-z0-9][a-z0-9_-]{0,119}$')
    new_title: str | None = Field(default=None, max_length=240)
    new_value: str | None = Field(default=None, max_length=240)
    alert_fingerprint: str | None = Field(default=None, max_length=128)
    note: str | None = Field(default=None, max_length=1000)
    current_evidence: DecisionEvidenceRef | None = None

    @model_validator(mode='after')
    def _reject_reserved_new_id(self) -> 'DriftResolutionRequest':
        if self.new_decision_id and (
            self.new_decision_id.lower() in RESERVED_DECISION_IDS
            or is_reserved_okf_path(f'{self.new_decision_id}.md')
        ):
            raise ValueError('new_decision_id cannot be a reserved OKF filename (index, log)')
        return self


def slugify_decision_id(title: str) -> str:
    slug = re.sub(r'[^a-z0-9]+', '-', fold_vi(title)).strip('-')[:64]
    return f'dec-{slug or "item"}'


_KNOWN_DECISION_FM_KEYS = frozenset({
    'type', 'id', 'title', 'topic_key', 'value', 'status', 'x-tina-decision-status',
    'platform', 'meeting_id', 'meeting_title', 'decided_at', 'owner', 'source',
    'reviewed_by', 'created', 'generated', 'verified', 'sources', 'evidence',
    'dismissed_drift_fingerprints', 'supersedes', 'superseded_by', 'stale_after',
})


def _okf_status_for_decision(status: DecisionStatus) -> str:
    if status == 'superseded':
        return 'deprecated'
    if status == 'proposed':
        return 'draft'
    if status == 'contested':
        return 'contested'
    return 'stable'


def render_decision_markdown(decision: CanonicalDecision, *, extra_notes: str = '') -> str:
    """Render a Git-diffable Markdown decision document with structured YAML frontmatter."""
    gen = (
        dict(decision.generated)
        if isinstance(decision.generated, dict) and decision.generated.get('by')
        else build_generated(human_actor(decision.owner), at=decision.decided_at)
    )
    # Never fabricate human verification when `decision.verified` is empty (OKF v0.3 §5.3 & §7).
    ver = normalize_verified_entries(decision.verified)
    sources: list[dict[str, Any]] = []
    seen_source_resources: set[str] = set()
    seen_source_ids: set[str] = set()
    for ev in decision.evidence:
        res_str = ev.audio_url or f'/meetings/{ev.meeting_id}'
        src_id = f'mtg-{ev.meeting_id}-{ev.fingerprint[:8]}'
        sources.append(
            build_source_entry(
                res_str,
                source_id=src_id,
                title=ev.meeting_title or f'Meeting #{ev.meeting_id}',
                author=human_actor(ev.speaker) if ev.speaker.strip() else None,
                last_modified=decision.decided_at if ev.meeting_id == decision.meeting_id else None,
                description=ev.quote[:160] if ev.quote.strip() else None,
            )
        )
        seen_source_resources.add(res_str)
        seen_source_ids.add(src_id)
    if not sources:
        fallback_res = f'/meetings/{decision.meeting_id}'
        fallback_id = f'mtg-{decision.meeting_id}'
        sources.append(
            build_source_entry(
                fallback_res,
                source_id=fallback_id,
                title=decision.meeting_title or f'Meeting #{decision.meeting_id}',
                last_modified=decision.decided_at,
            )
        )
        seen_source_resources.add(fallback_res)
        seen_source_ids.add(fallback_id)
    # Preserve non-generated custom `sources[]` entries across round-trip edits (OKF v0.3 §5.1).
    for extra_src in (decision.extra_sources or []):
        if not isinstance(extra_src, dict):
            continue
        res_val = extra_src.get('resource')
        if not isinstance(res_val, str) or not res_val.strip():
            continue
        res_clean = res_val.strip()
        extra_id = extra_src.get('id') if isinstance(extra_src.get('id'), str) else None
        if res_clean in seen_source_resources or (extra_id and extra_id in seen_source_ids):
            continue
        sources.append(dict(extra_src))
        seen_source_resources.add(res_clean)
        if extra_id:
            seen_source_ids.add(extra_id)
    fm_status = _okf_status_for_decision(decision.status)
    fm: dict[str, Any] = {
        'type': 'decision',
        'id': decision.id,
        'title': decision.title,
        'topic_key': decision.topic_key,
        'status': fm_status,
        'x-tina-decision-status': decision.status,
        'platform': decision.platform,
        'meeting_id': decision.meeting_id,
        'meeting_title': decision.meeting_title,
        'decided_at': decision.decided_at,
        'owner': decision.owner,
        'source': 'meeting',
        'reviewed_by': decision.owner,
        'created': decision.decided_at,
        'generated': gen,
        'sources': sources,
        'evidence': [ev.model_dump(mode='json') for ev in decision.evidence],
    }
    if ver:
        fm['verified'] = ver
    if decision.value:
        fm['value'] = decision.value
    if decision.dismissed_drift_fingerprints:
        fm['dismissed_drift_fingerprints'] = list(dict.fromkeys(decision.dismissed_drift_fingerprints))
    if decision.supersedes:
        fm['supersedes'] = decision.supersedes
    if decision.superseded_by:
        fm['superseded_by'] = decision.superseded_by
    if decision.stale_after:
        fm['stale_after'] = decision.stale_after
    # Preserve unknown/extension frontmatter keys on round-trip (OKF v0.3 §4.1).
    for ext_key, ext_val in (decision.extra_frontmatter or {}).items():
        if isinstance(ext_key, str) and ext_key not in fm and ext_key not in _KNOWN_DECISION_FM_KEYS:
            fm[ext_key] = ext_val
    header = yaml.safe_dump(fm, allow_unicode=True, sort_keys=False, width=10_000).strip()
    lines = [
        '---',
        header,
        '---',
        '',
        f'# {decision.title}',
        '',
        f'- **Trạng thái:** `{decision.status}`',
        f'- **Nền tảng:** {PLATFORM_LABELS.get(decision.platform, decision.platform)} (Meeting #{decision.meeting_id})',
        f'- **Thời điểm chốt:** {decision.decided_at}',
    ]
    if decision.value:
        lines.append(f'- **Giá trị hiện tại:** {decision.value}')
    lines.extend([
        '',
        '## Bằng chứng gốc (Audio / Transcript)',
        '',
    ])
    for ev in decision.evidence:
        sec_start = int(ev.start_ms // 1000)
        sec_end = int(ev.end_ms // 1000)
        audio_part = f' · [Nghe audio]({ev.audio_url})' if ev.audio_url else ''
        lines.append(
            f'- **{ev.speaker or "Speaker"}** ({PLATFORM_LABELS.get(ev.platform, ev.platform)} · '
            f'`{sec_start}s–{sec_end}s`{audio_part})'
        )
        lines.append(f'  > {ev.quote}')
    if extra_notes.strip():
        lines.extend(['', '## Ghi chú cập nhật', '', extra_notes.strip()])
    lines.append('')
    return '\n'.join(lines)


def _extract_legacy_body_quote(body: str) -> str:
    """Extract meaningful prose or blockquotes from legacy ``voice-*.md`` decision bodies."""
    quotes: list[str] = []
    prose: list[str] = []
    for raw_line in body.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith('#'):
            continue
        if re.match(r'^Source:\s*\[Meeting\s+\d+\]\(/meetings/\d+\)\.?\s*$', line, re.I):
            continue
        if re.match(r'^-\s+\*\*(?:Trạng thái|Nền tảng|Thời điểm chốt|Giá trị hiện tại):\*\*', line):
            continue
        if line.startswith('>'):
            cleaned = line.lstrip('>').strip()
            if cleaned:
                quotes.append(cleaned)
        else:
            prose.append(line)
    extracted = ' '.join(quotes if quotes else prose).strip()
    return extracted[:1200]


def parse_decision_markdown(text: str, *, path: str | None = None) -> CanonicalDecision | None:
    """Parse a Markdown file under ``kg/entities/decision/`` into a ``CanonicalDecision``.

    Supports both canonical Git ledger entries (with structured ``evidence`` YAML lists) and
    legacy ``kg/entities/decision/voice-*.md`` files generated by ``voice_actions.py``.
    """
    normalized = text.replace('\r\n', '\n')
    if not normalized.startswith('---\n'):
        return None
    end = normalized.find('\n---', 3)
    if end == -1:
        return None
    try:
        fm = yaml.safe_load(normalized[4:end])
    except yaml.YAMLError:
        return None
    if not isinstance(fm, dict) or fm.get('type') != 'decision':
        return None
    if not fm.get('id') or not fm.get('title') or fm.get('meeting_id') is None:
        return None
    try:
        meeting_id = int(fm['meeting_id'])
    except (TypeError, ValueError):
        return None
    if meeting_id <= 0:
        return None

    platform: PlatformName = fm.get('platform') if fm.get('platform') in PLATFORM_LABELS else 'unknown'
    meeting_title = str(fm.get('meeting_title') or '')
    raw_ev = fm.get('evidence') or []
    evidence: list[DecisionEvidenceRef] = []
    if isinstance(raw_ev, list):
        for item in raw_ev:
            if isinstance(item, dict):
                try:
                    evidence.append(DecisionEvidenceRef.model_validate(item))
                except Exception:
                    continue

    # Legacy voice-*.md files have no structured YAML `evidence`; extract body text/quotes safely
    # without synthesizing fake segment_ids or audio URLs.
    if not evidence:
        after_end = normalized[end + 4:]
        if after_end.startswith('\n'):
            after_end = after_end[1:]
        body_quote = _extract_legacy_body_quote(after_end)
        if body_quote:
            evidence.append(
                DecisionEvidenceRef(
                    meeting_id=meeting_id,
                    platform=platform,
                    meeting_title=meeting_title,
                    segment_id=None,
                    speaker=str(fm.get('speaker') or ''),
                    start_ms=0.0,
                    end_ms=0.0,
                    quote=body_quote,
                    fingerprint=evidence_fingerprint(meeting_id, None, body_quote),
                    audio_url=None,
                )
            )

    raw_dismissed = fm.get('dismissed_drift_fingerprints') or []
    dismissed: list[str] = []
    if isinstance(raw_dismissed, list):
        dismissed = list(dict.fromkeys(str(item).strip() for item in raw_dismissed if isinstance(item, str) and item.strip()))

    raw_value = fm.get('value')
    value = str(raw_value).strip()[:240] if isinstance(raw_value, (str, int, float)) and str(raw_value).strip() else None

    raw_gen = fm.get('generated')
    has_raw_gen = raw_gen is not None and not (isinstance(raw_gen, str) and not raw_gen.strip())
    parsed_gen: dict[str, str] | None = None
    if isinstance(raw_gen, dict) and isinstance(raw_gen.get('by'), str) and raw_gen['by'].strip():
        parsed_gen = {'by': raw_gen['by'].strip()}
        raw_gen_at = raw_gen.get('at')
        if raw_gen_at is not None and not (isinstance(raw_gen_at, str) and not raw_gen_at.strip()):
            gen_dt = parse_rfc3339(raw_gen_at)
            if gen_dt is not None:
                parsed_gen['at'] = (
                    raw_gen_at.strip()
                    if isinstance(raw_gen_at, str)
                    else format_rfc3339_utc(gen_dt, keep_microseconds=bool(gen_dt.microsecond))
                )
            else:
                # Preserve malformed timestamp string so fail-closed trust semantics survive round-trip.
                parsed_gen['at'] = str(raw_gen_at).strip()
    generated_raw = raw_gen if (parsed_gen is None and has_raw_gen) else None
    parsed_ver = normalize_verified_entries(fm.get('verified'))[:32]
    clean_id = str(fm['id']).strip().lower()
    source_rel = path or f'kg/entities/decision/{clean_id}.md'
    clean_self = source_rel.replace('\\', '/').lstrip('/')
    raw_sup_by = fm.get('superseded_by')
    superseded_by = str(raw_sup_by).strip()[:240] if isinstance(raw_sup_by, str) and raw_sup_by.strip() else None
    if superseded_by:
        resolved_sup = resolve_bundle_path(superseded_by, source_rel_path=source_rel)
        if (
            resolved_sup is None
            or not resolved_sup.endswith('.md')
            or is_reserved_okf_path(resolved_sup)
            or resolved_sup == clean_self
        ):
            superseded_by = None
    raw_stale = fm.get('stale_after')
    stale_after: str | None = None
    if raw_stale is not None and not isinstance(raw_stale, bool):
        if isinstance(raw_stale, str):
            stale_after = raw_stale.strip()[:64] or None
        else:
            stale_dt = parse_rfc3339(raw_stale)
            if stale_dt is not None:
                stale_after = (
                    raw_stale.isoformat()
                    if not isinstance(raw_stale, datetime) and hasattr(raw_stale, 'isoformat')
                    else format_rfc3339_utc(stale_dt, keep_microseconds=bool(stale_dt.microsecond))
                )
            else:
                stale_after = str(raw_stale).strip()[:64] or None
    top_status = str(fm.get('status') or '').strip().lower()
    ext_status = str(fm.get('x-tina-decision-status') or '').strip().lower()
    if top_status == 'deprecated':
        mapped_status: DecisionStatus = 'superseded'
    elif ext_status in ('proposed', 'decided', 'superseded', 'contested'):
        mapped_status = ext_status  # type: ignore[assignment]
    elif top_status in ('proposed', 'decided', 'superseded', 'contested'):
        mapped_status = top_status  # type: ignore[assignment]
    elif top_status == 'draft':
        mapped_status = 'proposed'
    else:
        mapped_status = 'decided'

    # Preserve non-evidence custom `sources[]` entries across round-trip edits (OKF v0.3 §5.1).
    ev_slice = evidence[:8]
    ev_resources = {(ev.audio_url or f'/meetings/{ev.meeting_id}').strip() for ev in ev_slice}
    ev_ids = {f'mtg-{ev.meeting_id}-{ev.fingerprint[:8]}' for ev in ev_slice}
    if not ev_slice:
        ev_resources.add(f'/meetings/{meeting_id}')
        ev_ids.add(f'mtg-{meeting_id}')
    raw_sources = fm.get('sources')
    source_candidates = (
        [raw_sources] if isinstance(raw_sources, dict) else (raw_sources if isinstance(raw_sources, list) else [])
    )
    extra_sources: list[dict[str, Any]] = []
    for item in source_candidates:
        if not isinstance(item, dict):
            continue
        res_val = item.get('resource')
        if not isinstance(res_val, str) or not res_val.strip():
            continue
        res_clean = res_val.strip()
        src_id = item.get('id') if isinstance(item.get('id'), str) else None
        if res_clean in ev_resources or (src_id and src_id in ev_ids):
            continue
        extra_sources.append(dict(item))
        if len(extra_sources) >= 20:
            break

    extra_fm = {
        k: v for k, v in fm.items()
        if isinstance(k, str) and k not in _KNOWN_DECISION_FM_KEYS
    }

    try:
        return CanonicalDecision(
            id=clean_id,
            title=str(fm['title']).strip(),
            topic_key=str(fm.get('topic_key') or fm['title']).strip(),
            value=value,
            status=mapped_status,
            platform=platform,
            meeting_id=meeting_id,
            meeting_title=meeting_title,
            decided_at=str(fm.get('decided_at') or fm.get('created') or format_rfc3339_utc()),
            owner=str(fm.get('owner') or '0'),
            evidence=ev_slice,
            dismissed_drift_fingerprints=dismissed[:200],
            supersedes=str(fm['supersedes']) if fm.get('supersedes') else None,
            superseded_by=superseded_by,
            generated=parsed_gen,
            generated_raw=generated_raw,
            verified=parsed_ver,
            stale_after=stale_after,
            extra_sources=extra_sources,
            extra_frontmatter=extra_fm,
            path=path,
        )
    except Exception:
        return None


def _extract_schedule(text: str) -> list[str]:
    hits: list[tuple[int, str]] = []
    for key, pat in _WEEKDAY_PATTERNS:
        for match in pat.finditer(text):
            hits.append((match.start(), _WEEKDAY_VI[key]))
    for match in _DATE_RE.finditer(text):
        hits.append((match.start(), match.group(0).strip()))
    hits.sort(key=lambda item: item[0])
    return list(dict.fromkeys(label for _, label in hits))


_THOUSAND_GROUPED_NUM_RE = re.compile(r'^\d{1,3}(?:[.,]\d{3})+$')
_NUM_PARTS_RE = re.compile(
    r'^(?:\$|€|£|₫)?\s*(\d+(?:[.,]\d+)*)\s*(%|(?:trieu|ty|ngan|nghin|k|m|b|tr|vnd|usd|dong))?$',
    re.I,
)
_NUM_UNIT_SCALE: dict[str, int] = {
    'ngan': 1_000,
    'nghin': 1_000,
    'k': 1_000,
    'trieu': 1_000_000,
    'tr': 1_000_000,
    'm': 1_000_000,
    'ty': 1_000_000_000,
    'b': 1_000_000_000,
}


def _canonical_number_key(raw: str) -> str:
    folded = re.sub(r'\s+', '', fold_vi(raw))
    m = _NUM_PARTS_RE.match(folded)
    if not m:
        return folded
    num_str = m.group(1) or ''
    unit = (m.group(2) or '').lower()
    if _THOUSAND_GROUPED_NUM_RE.fullmatch(num_str):
        val = float(int(re.sub(r'[.,]', '', num_str)))
    else:
        try:
            val = float(num_str.replace(',', '.'))
        except ValueError:
            return folded
    if unit == '%':
        return f'{val:g}%'
    scale = _NUM_UNIT_SCALE.get(unit, 1)
    scaled = val * scale
    if scaled.is_integer():
        return f'val:{int(scaled)}'
    return f'val:{scaled:g}'


def _extract_numbers(text: str) -> list[str]:
    return list(dict.fromkeys(re.sub(r'\s+', ' ', m.group(0).strip()) for m in _NUMBER_RE.finditer(text)))


def _extract_owners(text: str) -> list[str]:
    return list(dict.fromkeys(m.group(1).strip() for m in _OWNER_RE.finditer(text)))


def _extract_stack(text: str) -> set[str]:
    return topic_tokens(text) & _TECH_STACK_TOKENS


def _topic_overlap_score(decision: CanonicalDecision, text: str) -> float:
    base_text = f"{decision.title} {decision.topic_key} {decision.value or ''} " + ' '.join(e.quote for e in decision.evidence)
    # Strip schedule/weekday words from topic alignment so different dates don't penalize topic match.
    d_toks = topic_tokens(base_text) - {'thu', 'hai', 'ba', 'tu', 'nam', 'sau', 'bay', 'chu', 'nhat',
                                        'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'}
    t_toks = topic_tokens(text)
    if not d_toks or not t_toks:
        return 0.0
    shared = d_toks & t_toks
    if not shared:
        return 0.0
    # Require >=2 shared topic tokens OR a distinctive version/tech token (e.g. "v2", "postgresql", "redis").
    distinctive = any(any(ch.isdigit() for ch in tok) or tok in _TECH_STACK_TOKENS or len(tok) >= 6 for tok in shared)
    if len(shared) < 2 and not distinctive:
        return 0.0
    return len(shared) / min(len(d_toks), max(2, len(t_toks)))


def _current_prior_axis(extractor, decision: CanonicalDecision):
    """Resolve the active state of a decision on one conflict axis without leaking superseded evidence.

    Precedence: explicit ``decision.value`` > latest accepted ``evidence[0].quote`` > ``decision.title``.
    Historical ``evidence[1:]`` is intentionally excluded so reverting back to a superseded value
    is still detected as a real drift.
    """
    if decision.value:
        vals = extractor(decision.value)
        if vals:
            return vals
    if decision.evidence:
        vals = extractor(decision.evidence[0].quote)
        if vals:
            return vals
    return extractor(decision.title)


def _detect_conflict(decision: CanonicalDecision, utterance: str) -> tuple[ConflictKind, str, str, float] | None:
    has_explicit_change = bool(_EXPLICIT_CHANGE_RE.search(utterance))

    # Guardrail: filter out hypotheticals / questions unless paired with an unmistakable override.
    if _HYPOTHETICAL_RE.search(utterance) and not re.search(r'\b(?:chốt lại|đã dời|vừa dời|officially moved|decided to move)\b', utterance, re.I):
        return None

    # Guardrail: explicit reaffirmation / negated-change ("không dời", "không đổi", "giữ nguyên", "keep original")
    # must not false-positive as a schedule shift or polarity reversal.
    if _KEEP_OR_NEGATED_CHANGE_RE.search(utterance) and not re.search(
        r'\b(?:nhưng\s+(?:đổi|dời|chuyển)|chốt\s+lại\s+sang|instead\s+move)\b',
        utterance,
        re.I,
    ):
        return None

    # 1. Schedule / deadline shift (e.g. Friday -> Tuesday, or reverting Tuesday -> Friday)
    prior_sched = _current_prior_axis(_extract_schedule, decision)
    curr_sched = _extract_schedule(utterance)
    if prior_sched and curr_sched:
        new_dates = [d for d in curr_sched if d not in prior_sched]
        if new_dates:
            # Strip bare "hôm nay thứ Ba ..." / "today is Tuesday ..." anchors when there is no
            # explicit change verb so ordinary status updates do not false-positive as deadline shifts.
            sched_without_today = _extract_schedule(_TODAY_ANCHOR_RE.sub('', utterance)) if not has_explicit_change else curr_sched
            assigned_new = [d for d in sched_without_today if d not in prior_sched]
            if has_explicit_change or (assigned_new and _SCHEDULE_ASSIGN_RE.search(utterance)):
                return 'schedule_shift', prior_sched[-1], (new_dates[-1] if has_explicit_change else assigned_new[-1]), 0.92 if has_explicit_change else 0.82

    # 2. Tech stack / polarity reversal (e.g. PostgreSQL -> MongoDB, or "hủy release API v2")
    prior_stack = _current_prior_axis(_extract_stack, decision)
    curr_stack = _extract_stack(utterance)
    if prior_stack and curr_stack and (curr_stack - prior_stack) and has_explicit_change:
        return 'polarity_reversal', ', '.join(sorted(prior_stack)), ', '.join(sorted(curr_stack - prior_stack)), 0.90

    # 3. Budget / numeric commitment shift
    prior_nums = _current_prior_axis(_extract_numbers, decision)
    curr_nums = _extract_numbers(utterance)
    if prior_nums and curr_nums:
        prior_num_keys = {_canonical_number_key(p) for p in prior_nums}
        new_nums = [n for n in curr_nums if _canonical_number_key(n) not in prior_num_keys]
        if new_nums and has_explicit_change:
            return 'budget_or_number_change', prior_nums[-1], new_nums[-1], 0.88

    # 4. Owner reassignment
    prior_owners = _current_prior_axis(_extract_owners, decision)
    curr_owners = _extract_owners(utterance)
    if prior_owners and curr_owners:
        new_owners = [o for o in curr_owners if o.casefold() not in {p.casefold() for p in prior_owners}]
        if new_owners and has_explicit_change:
            return 'owner_change', prior_owners[-1], new_owners[-1], 0.85

    # 5. Direct cancellation / negation of a decided item
    if has_explicit_change and _NEGATIVE_RE.search(utterance) and not _NEGATIVE_RE.search(decision.title):
        return 'polarity_reversal', decision.title, utterance.strip()[:120], 0.82

    return None


def _safe_nonneg_ms(value: Any, *, scale: float = 1.0) -> float:
    import math
    if value is None or isinstance(value, bool):
        return 0.0
    try:
        parsed = float(value) * scale
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(parsed) or parsed < 0.0:
        return 0.0
    return parsed


def _decision_okf_state(
    decision: CanonicalDecision,
    *,
    now: datetime | None = None,
) -> tuple[TrustTier, bool, bool]:
    """Compute OKF v0.3 `(trust_tier, is_stale, verified_before_last_change)` for a canonical decision."""
    fm: dict[str, Any] = {
        'type': 'decision',
        'status': _okf_status_for_decision(decision.status),
    }
    if decision.generated is not None:
        fm['generated'] = dict(decision.generated)
    elif decision.generated_raw is not None:
        fm['generated'] = decision.generated_raw
    if decision.verified:
        fm['verified'] = list(decision.verified)
    if decision.stale_after:
        fm['stale_after'] = decision.stale_after
    if decision.superseded_by:
        fm['superseded_by'] = decision.superseded_by
    meta = extract_okf_metadata(
        fm,
        rel_path=decision.path or f'kg/entities/decision/{decision.id}.md',
        now=now,
    )
    return (
        meta.trust_tier,
        meta.is_stale,
        bool(meta.stale_verifications_count > 0 and not meta.current_verifications),
    )


def detect_decision_drift(
    canonical_decisions: list[CanonicalDecision],
    *,
    current_meeting_id: int,
    current_platform: PlatformName,
    current_meeting_title: str,
    transcript_segments: list[dict[str, Any]],
    dismissed_fingerprints: set[str] | None = None,
) -> list[DecisionDriftAlert]:
    """Detect verifiable cross-meeting contradictions against active canonical ``decided`` Git records.

    Skips deprecated/superseded records (OKF v0.3 §5.4) and prioritizes alerts contradicting
    ``human-reviewed`` decisions ahead of ``machine-confirmed`` and ``unverified`` ones.
    """
    decided = [
        d for d in canonical_decisions
        if d.status == 'decided' and not d.superseded_by and d.meeting_id != current_meeting_id
    ]
    if not decided or not transcript_segments:
        return []

    now_dt = datetime.now(timezone.utc)
    okf_by_obj = {id(d): _decision_okf_state(d, now=now_dt) for d in decided}
    global_dismissed = set(dismissed_fingerprints or ())
    alerts: list[DecisionDriftAlert] = []
    seen_decision_ids: set[str] = set()

    for seg in transcript_segments:
        text = str(seg.get('text') or seg.get('quote') or '').strip()
        raw_seg_id = str(seg.get('segment_id') or '').strip()
        seg_id: str | None = raw_seg_id or None
        if not text or 'Redacted off-the-record' in text:
            continue
        start_ms = (
            _safe_nonneg_ms(seg.get('start_ms'))
            if seg.get('start_ms') is not None
            else _safe_nonneg_ms(seg.get('start'), scale=1000.0)
        )
        end_ms = (
            _safe_nonneg_ms(seg.get('end_ms'))
            if seg.get('end_ms') is not None
            else _safe_nonneg_ms(seg.get('end'), scale=1000.0)
        )
        if end_ms < start_ms:
            end_ms = start_ms + 5000.0
        speaker = str(seg.get('speaker') or seg.get('speaker_name') or 'Speaker')

        for decision in decided:
            if decision.id in seen_decision_ids:
                continue
            overlap = _topic_overlap_score(decision, text)
            if overlap < 0.25:
                continue
            conflict = _detect_conflict(decision, text)
            if conflict is None:
                continue
            conflict_kind, prior_val, curr_val, confidence = conflict
            fp = drift_fingerprint(decision.id, current_meeting_id, seg_id, curr_val)
            if fp in global_dismissed or fp in decision.dismissed_drift_fingerprints:
                continue

            if decision.evidence:
                prior_ev = decision.evidence[0]
            else:
                fallback_quote = (decision.value or decision.title)[:1200]
                prior_ev = DecisionEvidenceRef(
                    meeting_id=decision.meeting_id,
                    platform=decision.platform,
                    meeting_title=decision.meeting_title,
                    segment_id=None,
                    speaker='',
                    start_ms=0.0,
                    end_ms=0.0,
                    quote=fallback_quote,
                    fingerprint=evidence_fingerprint(decision.meeting_id, None, fallback_quote),
                    audio_url=None,
                )

            curr_audio = audio_clip_url(current_meeting_id, seg_id)
            curr_ev = DecisionEvidenceRef(
                meeting_id=current_meeting_id,
                platform=current_platform,
                meeting_title=current_meeting_title,
                segment_id=seg_id,
                speaker=speaker,
                start_ms=start_ms,
                end_ms=end_ms,
                quote=text[:1200],
                fingerprint=evidence_fingerprint(current_meeting_id, seg_id, text[:1200]),
                audio_url=curr_audio,
            )
            prior_plat = PLATFORM_LABELS.get(prior_ev.platform, prior_ev.platform)
            curr_plat = PLATFORM_LABELS.get(current_platform, current_platform)
            prior_date = decision.decided_at[:10]
            summary = (
                f'Ở {prior_plat} ({prior_date}) đã chốt "{decision.title}" ({prior_val}), '
                f'nhưng ở {curr_plat} hôm nay {speaker} vừa nhắc tới "{curr_val}" — cập nhật Decision Log?'
            )
            trust_tier, is_stale, ver_before = okf_by_obj[id(decision)]
            alert_id = hashlib.sha256(f'{decision.id}:{current_meeting_id}:{seg_id or curr_val}'.encode('utf-8')).hexdigest()[:16]
            alerts.append(
                DecisionDriftAlert(
                    alert_id=alert_id,
                    fingerprint=fp,
                    decision_id=decision.id,
                    decision_title=decision.title,
                    decision_path=decision.path,
                    decision_trust_tier=trust_tier,
                    decision_stale=is_stale,
                    decision_verified_before_last_change=ver_before,
                    conflict_kind=conflict_kind,
                    confidence=confidence,
                    summary=summary,
                    prior_value=prior_val,
                    current_value=curr_val,
                    prior_evidence=prior_ev,
                    current_evidence=curr_ev,
                    original_audio_url=prior_ev.audio_url,
                    current_audio_url=curr_ev.audio_url,
                    cross_platform=(prior_ev.platform != current_platform),
                )
            )
            seen_decision_ids.add(decision.id)

    _tier_rank = {'human-reviewed': 0, 'machine-confirmed': 1, 'unverified': 2}
    alerts.sort(
        key=lambda a: (
            _tier_rank.get(a.decision_trust_tier, 2),
            1 if a.decision_stale else 0,
            -a.confidence,
            0 if a.cross_platform else 1,
            a.decision_id,
        )
    )
    return alerts
