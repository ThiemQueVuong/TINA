"""Closed-Loop Domain ASR Flywheel: harvest, safety-filter, replay-verify, and promote vocabulary.

Turns manual transcript corrections (``transcript_edits``) into a verified, regression-gated
domain adaptation loop across all 5 TINA ASR/voice layers without mutating stored quotes:
  1. VieGem KenLM dynamic hot-reload (canonical target tokens only, never misheard LHS)
  2. Deterministic <1ms post-ASR domain rewrite (guarded by ``validate_asr_repair``)
  3. Dynamic LLM ``voice_asr_repair`` glossary & heuristic trigger gate
  4. Hybrid BM25 retrieval alias view (``voice_lexical``)
  5. Owner Word List (``/api/translation-glossary``)

Core safety invariants:
  - **OTR/Redaction Quarantine:** Any segment touched by ``off_the_record`` or containing
    ``Redacted off-the-record`` is strictly skipped during harvesting.
  - **No Factual/Numeric Drift:** Pure numeric/budget/date edits (e.g. ``200 -> 300``) and
    negation edits are never harvested as ASR vocabulary rules.
  - **Fail-Closed Replay Verification Gate:** Candidates cannot be promoted if they regress
    any clean holdout utterance (``regressions > 0``) or worsen aggregate WER on harvested
    paired utterances (``wer_delta_pct > 0``).
"""
from __future__ import annotations

from difflib import SequenceMatcher
import hashlib
import json
import re
from typing import Any, Sequence
import unicodedata

from .voice_asr_repair import (
    apply_learned_asr_lexicon,
    parse_glossary_mapping,
    validate_asr_repair,
)

# Common Vietnamese & English stopwords / high-frequency single syllables that must NEVER become
# standalone unconditional rewrite triggers (high false-positive risk on clean prose).
_FORBIDDEN_SINGLE_HEARD = frozenset({
    # Vietnamese function words & common syllables
    'ai', 'anh', 'ba', 'ban', 'bao', 'bay', 'ben', 'bi', 'biet', 'bon', 'cac', 'cai', 'can',
    'cao', 'chi', 'chin', 'cho', 'chua', 'chung', 'chuyen', 'co', 'con', 'cong', 'cua', 'cung',
    'da', 'dang', 'dao', 'dat', 'dau', 'day', 'de', 'dem', 'den', 'deu', 'di', 'diem', 'do',
    'doi', 'don', 'dung', 'duoc', 'em', 'gap', 'gia', 'giao', 'gio', 'gi', 'giua', 'hai', 'hang',
    'hay', 'het', 'hieu', 'hoa', 'hoac', 'hoat', 'hoc', 'hom', 'hon', 'hop', 'it', 'ket', 'khi',
    'kho', 'khoa', 'khong', 'kieu', 'la', 'lai', 'lam', 'lan', 'len', 'lich', 'lien', 'loai',
    'luc', 'luong', 'ma', 'mang', 'mau', 'may', 'minh', 'moi', 'mot', 'muc', 'muon', 'nam',
    'nao', 'nay', 'nen', 'neu', 'nganh', 'ngay', 'nghe', 'nguoi', 'nha', 'nhau', 'nhe', 'nhieu',
    'nhom', 'nhu', 'nhung', 'noi', 'nop', 'nuoc', 'oi', 'ong', 'phai', 'phan', 'phong', 'phu',
    'qua', 'quan', 'quoc', 'quy', 'ra', 'rat', 'roi', 'san', 'sang', 'sao', 'sau', 'se', 'sinh',
    'song', 'tai', 'tam', 'tao', 'tap', 'tat', 'ten', 'tham', 'than', 'thanh', 'thao', 'thay',
    'the', 'them', 'theo', 'thi', 'thich', 'thoi', 'thong', 'thu', 'thuc', 'tien', 'tieu', 'tim',
    'tina', 'tinh', 'toan', 'toi', 'tot', 'tra', 'trang', 'tren', 'trinh', 'trong', 'trung',
    'truoc', 'tu', 'tuan', 'tuoi', 'tuy', 'va', 'van', 'vao', 'vay', 've', 'vi', 'viec', 'vien',
    'viet', 'voi', 'vong', 'vua', 'xem', 'xong', 'yeu',
    # Negations & common English words
    'chang', 'dung', 'not', 'never', 'no', 'yes', 'the', 'and', 'for', 'with', 'from', 'that',
    'this', 'have', 'will', 'into', 'about', 'are', 'was', 'were', 'been', 'being', 'has', 'had',
    'can', 'could', 'should', 'would', 'may', 'might', 'must', 'red', 'run', 'set', 'get', 'put',
    'new', 'old', 'one', 'two', 'three', 'four', 'five', 'day', 'time', 'work', 'test', 'code',
    'data', 'user', 'name', 'file', 'line', 'list', 'mode', 'plan', 'team', 'call', 'chat',
})

_NEGATION_WORDS = frozenset({'không', 'chưa', 'chẳng', 'đừng', 'not', 'never', 'no'})
_WORD_TOKEN_RE = re.compile(r'[^\W_]+(?:[./-][^\W_]+)*', re.UNICODE)
_UNSAFE_RULE_TEXT_RE = re.compile(
    r'(?:https?://|www\.|@|```|\x00|[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]|sk-[a-z0-9]{10,}|tina_[a-z0-9]{8,})',
    re.I,
)
_PURE_NUMERIC_SPAN_RE = re.compile(r'^[\d\s.,:%$/+\-–—]+$')
_ASCII_KENLM_TOKEN_RE = re.compile(r'^[a-z][a-z0-9]{2,31}$')
_VI_KENLM_COLLISIONS = frozenset({
    'anh', 'app', 'ban', 'bao', 'cai', 'can', 'chi', 'cho', 'com', 'con', 'cong', 'cua', 'cung',
    'dan', 'dao', 'dat', 'dau', 'day', 'den', 'deu', 'diem', 'doi', 'don', 'dung', 'duoc',
    'gap', 'gia', 'giao', 'gio', 'hai', 'hang', 'hay', 'het', 'hieu', 'hoa', 'hoat', 'hoc',
    'hon', 'hop', 'ket', 'khi', 'kho', 'khoa', 'khong', 'kieu', 'lam', 'lan', 'len', 'lich',
    'lien', 'loai', 'luc', 'luong', 'mang', 'mau', 'may', 'minh', 'moi', 'mot', 'muc', 'muon',
    'nam', 'nay', 'nen', 'neu', 'nganh', 'ngay', 'nghe', 'nguoi', 'nha', 'nhau', 'nhieu',
    'nhom', 'nhu', 'nhung', 'noi', 'nop', 'nuoc', 'ong', 'phai', 'phan', 'phong', 'phu',
    'qua', 'quan', 'quoc', 'quy', 'rat', 'roi', 'san', 'sang', 'sau', 'sinh', 'song', 'tai',
    'tao', 'tap', 'tat', 'ten', 'tham', 'than', 'thanh', 'thao', 'thay', 'the', 'them', 'theo',
    'thi', 'thich', 'thoi', 'thong', 'thu', 'thuc', 'tien', 'tieu', 'tim', 'tinh', 'toan',
    'toi', 'tot', 'tra', 'trang', 'tren', 'trinh', 'trong', 'trung', 'truoc', 'tuan', 'tuoi',
    'tuy', 'van', 'vao', 'vay', 'viec', 'vien', 'viet', 'vong', 'vua', 'xem', 'xong', 'yeu',
    'tina',
})

# Built-in clean Vietnamese & English negative holdout utterances that a valid domain ASR rule
# MUST NEVER corrupt (prevents false-positive substitutions like "red -> Redis" or "công tác -> tóm tắt").
DEFAULT_NEGATIVE_HOLDOUTS: tuple[str, ...] = (
    'Lịch công tác tuần sau ở Hà Nội đã được xác nhận.',
    'Buổi đêm hôm qua trời mưa rất to nên đường ngập.',
    'Chiếc áo màu red này trông rất nổi bật.',
    'Ngân sách 200 triệu đồng cho quý ba giữ nguyên không đổi.',
    'Nhóm kỹ thuật đã chốt chuyển lịch bàn giao sang thứ Sáu.',
    'Chúng ta chưa kích hoạt tính năng này trên môi trường khách hàng.',
    'Anh Minh và chị Lan sẽ rà soát tài liệu trước buổi họp ngày mai.',
    'Hệ thống hiện tại dùng PostgreSQL và Redis ổn định trên production.',
    'Please review the meeting summary and share the release notes today.',
    'Do not modify the database schema before running the backup check.',
    'Giá vàng và tỷ giá hôm nay biến động nhẹ so với đầu tuần.',
    'Các bạn kiểm tra lại danh sách công việc còn tồn đọng trong tuần.',
)


def fold_vi(text: str) -> str:
    nfd = unicodedata.normalize('NFD', unicodedata.normalize('NFKC', text or '').lower())
    stripped = ''.join(ch for ch in nfd if unicodedata.category(ch) != 'Mn')
    return stripped.replace('đ', 'd')


def normalize_rule_key(text: str) -> str:
    return ' '.join(unicodedata.normalize('NFKC', text or '').casefold().split())


def clean_phrase(text: str) -> str:
    cleaned = ' '.join(unicodedata.normalize('NFC', text or '').split())
    return cleaned.strip(' ,;:.!?()[]{}"\'`')


def _tokenize_words(text: str) -> list[str]:
    return _WORD_TOKEN_RE.findall(unicodedata.normalize('NFC', text or ''))


def _normalize_wer_tokens(text: str) -> list[str]:
    cleaned = unicodedata.normalize('NFKC', text or '').lower()
    cleaned = re.sub(r'[^\w\s]', ' ', cleaned)
    return [tok for tok in cleaned.split() if tok]


def _word_error_stats(reference: str, hypothesis: str) -> tuple[int, int]:
    ref = _normalize_wer_tokens(reference)
    hyp = _normalize_wer_tokens(hypothesis)
    if not ref:
        return (len(hyp), 0)
    prev = list(range(len(hyp) + 1))
    for i, r_tok in enumerate(ref, 1):
        curr = [i]
        for j, h_tok in enumerate(hyp, 1):
            cost = 0 if r_tok == h_tok else 1
            curr.append(min(curr[-1] + 1, prev[j] + 1, prev[j - 1] + cost))
        prev = curr
    return prev[-1], len(ref)


def extract_canonical_kenlm_tokens(raw_entries: Sequence[str], *, max_words: int = 256) -> list[str]:
    """Extract safe ASCII VieGem KenLM tokens strictly from the canonical target side of entries.

    For ``heard -> canonical`` mappings, the misheard left-hand side is NEVER sent to KenLM,
    preventing VieGem from biasing garbled phrases and preserving short 3-char targets like ``K8s``
    or ``API``.
    """
    tokens: list[str] = []
    seen: set[str] = set()
    limit = max(0, min(512, int(max_words)))
    for entry in raw_entries or ():
        if not isinstance(entry, str) or not entry.strip():
            continue
        _heard, canonical = parse_glossary_mapping(entry)
        target = (canonical or '').strip().lower()
        if not target:
            continue
        pieces = target.split()
        min_len = 4 if len(pieces) > 1 else 3
        for piece in pieces:
            if len(tokens) >= limit:
                return sorted(tokens)
            if (
                len(piece) >= min_len
                and _ASCII_KENLM_TOKEN_RE.fullmatch(piece)
                and piece not in _VI_KENLM_COLLISIONS
                and piece not in seen
            ):
                seen.add(piece)
                tokens.append(piece)
    return sorted(tokens)


def validate_flywheel_rule(heard: str, canonical: str) -> tuple[bool, str | None, str, str]:
    """Deterministically validate whether ``heard -> canonical`` is safe as a learned ASR rule."""
    h = clean_phrase(heard)
    c = clean_phrase(canonical)
    if not h or not c:
        return False, 'empty_term', h, c
    if len(h) < 2 or len(h) > 48 or len(c) < 2 or len(c) > 48:
        return False, 'invalid_length', h, c
    if len(h) + len(c) + 4 > 96:
        return False, 'mapping_too_long', h, c
    if _UNSAFE_RULE_TEXT_RE.search(h) or _UNSAFE_RULE_TEXT_RE.search(c):
        return False, 'unsafe_or_secret_pattern', h, c
    if 'Redacted off-the-record' in h or 'Redacted off-the-record' in c:
        return False, 'otr_redacted_content', h, c
    if '->' in h or '=>' in h or '→' in h or '->' in c or '=>' in c or '→' in c:
        return False, 'arrow_in_term', h, c

    h_words = _tokenize_words(h)
    c_words = _tokenize_words(c)
    if not (1 <= len(h_words) <= 4) or not (1 <= len(c_words) <= 4):
        return False, 'span_out_of_bounds', h, c

    if h.casefold() == c.casefold():
        return False, 'identical_case_only', h, c

    if _PURE_NUMERIC_SPAN_RE.fullmatch(h) or _PURE_NUMERIC_SPAN_RE.fullmatch(c):
        return False, 'numeric_only_edit', h, c

    # Reject rules that introduce or remove negation tokens.
    h_neg = {w.casefold() for w in h_words if w.casefold() in _NEGATION_WORDS}
    c_neg = {w.casefold() for w in c_words if w.casefold() in _NEGATION_WORDS}
    if h_neg != c_neg:
        return False, 'negation_mismatch', h, c

    # Reject single-token common Vietnamese/English stopwords/syllables as unconditional triggers.
    h_folded = [fold_vi(w) for w in h_words]
    if len(h_words) == 1:
        tok = h_folded[0]
        if len(tok) < 3 or tok in _FORBIDDEN_SINGLE_HEARD:
            return False, 'ambiguous_common_word', h, c
    else:
        # Reject multi-word spans composed exclusively of stopwords (e.g., "của và", "anh này").
        if all(tok in _FORBIDDEN_SINGLE_HEARD for tok in h_folded):
            return False, 'stopword_only_span', h, c

    return True, None, h, c


def _segment_is_otr_or_restored(segment: dict[str, Any]) -> bool:
    raw = str(segment.get('raw_text') or '')
    text = str(segment.get('text') or '')
    if 'Redacted off-the-record' in raw or 'Redacted off-the-record' in text:
        return True
    history = segment.get('history')
    if not isinstance(history, list) or not history:
        return True
    for item in history:
        if isinstance(item, dict) and item.get('kind') == 'off_the_record':
            return True
    latest = history[-1]
    # Only learn from human-verified manual edits; skip restores and unreviewed machine refinements.
    if not isinstance(latest, dict) or latest.get('kind') not in ('manual', 'edit'):
        return True
    return False


def _extract_spans_from_pair(raw_text: str, edited_text: str) -> list[tuple[str, str]]:
    """Extract minimal word-aligned ``(heard, canonical)`` replacement spans from one edit pair."""
    raw_words = _tokenize_words(raw_text)
    edit_words = _tokenize_words(edited_text)
    if not raw_words or not edit_words:
        return []
    raw_cf = [w.casefold() for w in raw_words]
    edit_cf = [w.casefold() for w in edit_words]
    sm = SequenceMatcher(a=raw_cf, b=edit_cf, autojunk=False)
    opcodes = sm.get_opcodes()
    equal_words = sum((i2 - i1) for tag, i1, i2, _, _ in opcodes if tag == 'equal')
    shorter = min(len(raw_words), len(edit_words))
    # Skip wholesale rewrites where the user rephrased the whole sentence instead of fixing ASR
    # spans, while still allowing dense VN-EN phonetic compression (e.g. 3 multi-syllable garbles
    # collapsing into short English acronyms inside one sentence when >=2 anchor words stay intact).
    if max(len(raw_words), len(edit_words)) > 4:
        if equal_words < 2 or (equal_words / max(1, shorter)) < 0.35:
            return []

    spans: list[tuple[str, str]] = []
    for tag, i1, i2, j1, j2 in opcodes:
        if tag != 'replace':
            continue
        h_slice = raw_words[i1:i2]
        c_slice = edit_words[j1:j2]
        if not (1 <= len(h_slice) <= 4 and 1 <= len(c_slice) <= 4):
            continue
        heard = ' '.join(h_slice)
        canonical = ' '.join(c_slice)
        ok, _reason, clean_h, clean_c = validate_flywheel_rule(heard, canonical)
        if ok:
            spans.append((clean_h, clean_c))
    return spans


def extract_correction_candidates(
    canonical_doc: dict[str, Any],
    *,
    meeting_id: int | None = None,
) -> dict[str, Any]:
    """Harvest verified non-OTR ``(heard -> canonical)`` candidates from a canonical transcript doc."""
    mid = int(meeting_id or canonical_doc.get('meeting_id') or 0)
    segments = canonical_doc.get('segments') or []
    grouped: dict[tuple[str, str], dict[str, Any]] = {}
    skipped_otr = 0
    inspected_edits = 0
    paired_utterances: list[dict[str, Any]] = []

    for seg in segments:
        if not isinstance(seg, dict):
            continue
        history = seg.get('history')
        if not isinstance(history, list) or not history:
            continue
        if _segment_is_otr_or_restored(seg):
            if any(isinstance(h, dict) and h.get('kind') == 'off_the_record' for h in history):
                skipped_otr += 1
            continue
        raw_text = clean_phrase(str(seg.get('raw_text') or ''))
        edited_text = clean_phrase(str(seg.get('text') or ''))
        if not raw_text or not edited_text or raw_text == edited_text:
            continue
        if _UNSAFE_RULE_TEXT_RE.search(raw_text) or _UNSAFE_RULE_TEXT_RE.search(edited_text):
            continue
        inspected_edits += 1
        seg_id = str(seg.get('segment_id') or '')
        spans = _extract_spans_from_pair(raw_text, edited_text)
        if not spans:
            continue
        paired_utterances.append({
            'meeting_id': mid,
            'segment_id': seg_id,
            'raw_text': raw_text[:300],
            'corrected_text': edited_text[:300],
            'terms': [c for _, c in spans],
        })
        for heard, canonical in spans:
            key = (normalize_rule_key(heard), normalize_rule_key(canonical))
            entry = grouped.get(key)
            if entry is None:
                entry = {
                    'heard': heard,
                    'canonical': canonical,
                    'heard_norm': key[0],
                    'occurrences': 0,
                    'meeting_ids': [],
                    'samples': [],
                    'kenlm_tokens': extract_canonical_kenlm_tokens([canonical]),
                }
                grouped[key] = entry
            entry['occurrences'] += 1
            if mid > 0 and mid not in entry['meeting_ids']:
                entry['meeting_ids'].append(mid)
            if len(entry['samples']) < 6:
                sample = {
                    'meeting_id': mid,
                    'segment_id': seg_id,
                    'raw_text': raw_text[:300],
                    'corrected_text': edited_text[:300],
                }
                if sample not in entry['samples']:
                    entry['samples'].append(sample)

    candidates = sorted(
        grouped.values(),
        key=lambda item: (-item['occurrences'], -len(item['meeting_ids']), item['heard_norm']),
    )
    return {
        'meeting_id': mid,
        'inspected_edits': inspected_edits,
        'skipped_otr_segments': skipped_otr,
        'candidates': candidates,
        'paired_utterances': paired_utterances,
    }


def _term_present(term: str, text: str) -> bool:
    norm_term = normalize_rule_key(term)
    norm_text = normalize_rule_key(text)
    if not norm_term or not norm_text:
        return False
    return bool(re.search(r'(?<![^\W_])' + re.escape(norm_term) + r'(?![^\W_])', norm_text, re.UNICODE))


def evaluate_flywheel_candidates(
    candidate_rules: Sequence[dict[str, Any]],
    *,
    active_rules: Sequence[dict[str, Any]] = (),
    utterances: Sequence[dict[str, Any]] = (),
    holdout_sentences: Sequence[str] = DEFAULT_NEGATIVE_HOLDOUTS,
) -> dict[str, Any]:
    """Run the deterministic fail-closed Replay Verification Gate before promoting rules.

    Measures real before-vs-after WER and target term recall over harvested paired utterances AND
    verifies 0 false-positive regressions across clean Vietnamese-English holdout sentences.
    """
    block_reasons: list[str] = []
    valid_candidates: list[dict[str, str]] = []
    per_rule: list[dict[str, Any]] = []

    # Active baseline rules (excluding any existing active rule superseded by a candidate with same heard_norm)
    cand_heard_keys = {normalize_rule_key(str(r.get('heard') or '')) for r in candidate_rules}
    baseline_rules: list[dict[str, str]] = []
    for rule in active_rules:
        h = str(rule.get('heard') or '')
        c = str(rule.get('canonical') or '')
        ok, _, ch, cc = validate_flywheel_rule(h, c)
        if ok and normalize_rule_key(ch) not in cand_heard_keys:
            baseline_rules.append({'heard': ch, 'canonical': cc})

    # Validate each candidate individually and check its own holdout impact.
    seen_cand_keys: set[str] = set()
    for raw_rule in candidate_rules:
        h = str(raw_rule.get('heard') or '')
        c = str(raw_rule.get('canonical') or '')
        ok, reason, ch, cc = validate_flywheel_rule(h, c)
        h_key = normalize_rule_key(ch)
        rule_report: dict[str, Any] = {
            'id': raw_rule.get('id'),
            'heard': ch or h,
            'canonical': cc or c,
            'safety_ok': ok,
            'safety_reason': reason,
            'holdout_regressions': 0,
            'utterances_improved': 0,
            'utterances_regressed': 0,
            'kenlm_tokens': extract_canonical_kenlm_tokens([cc]) if ok else [],
            'passed': False,
        }
        if not ok:
            block_reasons.append(f'safety:{reason}:{h}->{c}')
            per_rule.append(rule_report)
            continue
        if h_key in seen_cand_keys:
            rule_report['safety_ok'] = False
            rule_report['safety_reason'] = 'duplicate_heard_in_batch'
            block_reasons.append(f'duplicate_heard:{ch}')
            per_rule.append(rule_report)
            continue
        seen_cand_keys.add(h_key)

        # Single-rule negative holdout check
        single = [{'heard': ch, 'canonical': cc}]
        reg_count = 0
        reg_samples: list[dict[str, str]] = []
        for sent in holdout_sentences:
            rewritten, applied = apply_learned_asr_lexicon(sent, single)
            if applied and rewritten != sent:
                reg_count += 1
                if len(reg_samples) < 3:
                    reg_samples.append({'before': sent, 'after': rewritten})
        rule_report['holdout_regressions'] = reg_count
        if reg_samples:
            rule_report['regression_samples'] = reg_samples
        if reg_count > 0:
            block_reasons.append(f'holdout_regression:{ch}->{cc}({reg_count})')

        # Single-rule utterance delta check (collect both explicit utterances and rule's own samples)
        rule_samples = list(utterances)
        for sample in raw_rule.get('samples') or []:
            if isinstance(sample, dict) and sample.get('raw_text') and sample.get('corrected_text'):
                if sample not in rule_samples:
                    rule_samples.append(sample)
        imp = 0
        worsened = 0
        for utt in rule_samples:
            raw_u = str(utt.get('raw_text') or '')
            ref_u = str(utt.get('corrected_text') or utt.get('reference') or '')
            if not raw_u or not ref_u:
                continue
            e_before, _ = _word_error_stats(ref_u, raw_u)
            rewritten_u, _ = apply_learned_asr_lexicon(raw_u, single)
            e_after, _ = _word_error_stats(ref_u, rewritten_u)
            if e_after < e_before:
                imp += 1
            elif e_after > e_before:
                worsened += 1
        rule_report['utterances_improved'] = imp
        rule_report['utterances_regressed'] = worsened
        if worsened > 0:
            block_reasons.append(f'utterance_regression:{ch}->{cc}({worsened})')

        rule_report['passed'] = ok and reg_count == 0 and worsened == 0
        if ok:
            valid_candidates.append({'heard': ch, 'canonical': cc})
        per_rule.append(rule_report)

    combined_rules = [*baseline_rules, *valid_candidates]

    # Collect unified deduplicated evaluation utterances
    eval_utterances: list[dict[str, Any]] = []
    seen_utts: set[tuple[str, str]] = set()
    for utt in utterances:
        if not isinstance(utt, dict):
            continue
        raw_u = clean_phrase(str(utt.get('raw_text') or ''))
        ref_u = clean_phrase(str(utt.get('corrected_text') or utt.get('reference') or ''))
        if raw_u and ref_u and (raw_u, ref_u) not in seen_utts:
            seen_utts.add((raw_u, ref_u))
            eval_utterances.append({'raw_text': raw_u, 'corrected_text': ref_u})
    for raw_rule in candidate_rules:
        for sample in raw_rule.get('samples') or []:
            if not isinstance(sample, dict):
                continue
            raw_u = clean_phrase(str(sample.get('raw_text') or ''))
            ref_u = clean_phrase(str(sample.get('corrected_text') or ''))
            if raw_u and ref_u and (raw_u, ref_u) not in seen_utts:
                seen_utts.add((raw_u, ref_u))
                eval_utterances.append({'raw_text': raw_u, 'corrected_text': ref_u})

    # Aggregate before (baseline_rules) vs after (combined_rules) WER & canonical term accuracy
    edits_before = 0
    edits_after = 0
    total_ref_words = 0
    term_hits_before = 0
    term_hits_after = 0
    term_total = 0
    improved_utts = 0
    regressed_utts = 0

    target_canonicals = [r['canonical'] for r in valid_candidates]
    for utt in eval_utterances:
        raw_u = utt['raw_text']
        ref_u = utt['corrected_text']
        hyp_before, _ = apply_learned_asr_lexicon(raw_u, baseline_rules)
        hyp_after, _ = apply_learned_asr_lexicon(raw_u, combined_rules)
        eb, rw = _word_error_stats(ref_u, hyp_before)
        ea, _ = _word_error_stats(ref_u, hyp_after)
        edits_before += eb
        edits_after += ea
        total_ref_words += rw
        if ea < eb:
            improved_utts += 1
        elif ea > eb:
            regressed_utts += 1

        for term in target_canonicals:
            if _term_present(term, ref_u):
                term_total += 1
                if _term_present(term, hyp_before):
                    term_hits_before += 1
                if _term_present(term, hyp_after):
                    term_hits_after += 1

    # Combined negative holdout regression check (catches cross-rule interaction issues)
    holdout_regressions = 0
    for sent in holdout_sentences:
        hyp_b, _ = apply_learned_asr_lexicon(sent, baseline_rules)
        hyp_a, _ = apply_learned_asr_lexicon(sent, combined_rules)
        if hyp_a != hyp_b and hyp_a != sent:
            holdout_regressions += 1
    if holdout_regressions > 0 and not any(r.startswith('holdout_regression:') for r in block_reasons):
        block_reasons.append(f'combined_holdout_regression:{holdout_regressions}')

    wer_before_pct = round((edits_before / total_ref_words) * 100.0, 2) if total_ref_words else None
    wer_after_pct = round((edits_after / total_ref_words) * 100.0, 2) if total_ref_words else None
    wer_delta_pct = (
        round(wer_after_pct - wer_before_pct, 2)
        if (wer_before_pct is not None and wer_after_pct is not None)
        else None
    )
    term_acc_before_pct = round((term_hits_before / term_total) * 100.0, 1) if term_total else None
    term_acc_after_pct = round((term_hits_after / term_total) * 100.0, 1) if term_total else None

    if wer_delta_pct is not None and wer_delta_pct > 0.0:
        block_reasons.append(f'wer_regressed:+{wer_delta_pct:.2f}%')
    if regressed_utts > 0:
        block_reasons.append(f'combined_utterance_regression:{regressed_utts}')
    if not valid_candidates:
        block_reasons.append('no_valid_candidates')

    total_regressions = holdout_regressions + regressed_utts
    passed = len(block_reasons) == 0 and total_regressions == 0
    eval_mode = 'paired_utterances' if eval_utterances else 'holdout_only'

    metrics = {
        'eval_mode': eval_mode,
        'utterances_tested': len(eval_utterances),
        'utterances_improved': improved_utts,
        'utterances_regressed': regressed_utts,
        'holdouts_tested': len(holdout_sentences),
        'holdout_regressions': holdout_regressions,
        'regressions': total_regressions,
        'wer_before_pct': wer_before_pct,
        'wer_after_pct': wer_after_pct,
        'wer_delta_pct': wer_delta_pct,
        'term_accuracy_before_pct': term_acc_before_pct,
        'term_accuracy_after_pct': term_acc_after_pct,
        'kenlm_tokens_added': extract_canonical_kenlm_tokens([r['canonical'] for r in valid_candidates]),
    }
    receipt_payload = {
        'candidates': valid_candidates,
        'metrics': metrics,
        'passed': passed,
        'block_reasons': block_reasons,
    }
    sha256_receipt = hashlib.sha256(
        json.dumps(receipt_payload, sort_keys=True, ensure_ascii=False).encode('utf-8')
    ).hexdigest()

    return {
        'passed': passed,
        'block_reasons': block_reasons,
        'metrics': metrics,
        'per_rule': per_rule,
        'sha256_receipt': sha256_receipt,
    }
