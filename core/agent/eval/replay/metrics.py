"""Evaluation metrics for VN–EN Code-Switching meeting replay & system ablation."""
from __future__ import annotations

import re
import unicodedata


def normalize_vn_en(text: str) -> list[str]:
    """Normalize Vietnamese + English code-switching text for fair word-level WER."""
    norm = unicodedata.normalize('NFKC', text or '').lower()
    return re.findall(r'[^\W_]+', norm, re.UNICODE)


def word_error_rate(reference: str, hypothesis: str) -> tuple[int, int]:
    """Return ``(edit_distance, ref_word_count)`` using standard Levenshtein DP."""
    ref = normalize_vn_en(reference)
    hyp = normalize_vn_en(hypothesis)
    if not ref:
        return len(hyp), 0
    prev = list(range(len(hyp) + 1))
    for i, r_tok in enumerate(ref, start=1):
        curr = [i] + [0] * len(hyp)
        for j, h_tok in enumerate(hyp, start=1):
            cost = 0 if r_tok == h_tok else 1
            curr[j] = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
        prev = curr
    return prev[-1], len(ref)


def code_switch_term_hits(expected_terms: list[str], hypothesis: str) -> tuple[int, int]:
    """Count exact matches of VN–EN technical code-switch terms (e.g. API v2, PostgreSQL, latency)."""
    if not expected_terms:
        return 0, 0
    hyp_norm = ' ' + ' '.join(normalize_vn_en(hypothesis)) + ' '
    hits = 0
    for term in expected_terms:
        t_norm = ' ' + ' '.join(normalize_vn_en(term)) + ' '
        if t_norm.strip() and t_norm in hyp_norm:
            hits += 1
    return hits, len(expected_terms)


def fold_echo_tokens(text: str) -> list[str]:
    """Python mirror of ``voice-trigger.ts:foldEchoTokens`` for diacritic-insensitive echo shielding."""
    nfd = unicodedata.normalize('NFD', unicodedata.normalize('NFKC', text or '').lower())
    stripped = ''.join(ch for ch in nfd if unicodedata.category(ch) != 'Mn').replace('đ', 'd')
    return [t for t in re.findall(r'[a-z0-9]+', stripped) if t]


def is_playback_echo_text(candidate: str, spoken: str) -> bool:
    """Exact port of TINA's diacritic-folded Echo Shield (>=3 tokens, >=75% token overlap)."""
    c_tokens = fold_echo_tokens(candidate)
    s_tokens = fold_echo_tokens(spoken)
    if not c_tokens or not s_tokens:
        return False
    c_joined = ' ' + ' '.join(c_tokens) + ' '
    s_joined = ' ' + ' '.join(s_tokens) + ' '
    if c_joined == s_joined:
        return True
    if len(c_tokens) < 3:
        return False
    if c_joined in s_joined:
        return True
    s_set = set(s_tokens)
    shared = sum(1 for tok in c_tokens if tok in s_set)
    return (shared / len(c_tokens)) >= 0.75


def f1_score(tp: int, fp: int, fn: int) -> tuple[float, float, float]:
    precision = tp / (tp + fp) if (tp + fp) else 1.0
    recall = tp / (tp + fn) if (tp + fn) else 1.0
    f1 = (2 * precision * recall / (precision + recall)) if (precision + recall) else 0.0
    return round(precision * 100.0, 1), round(recall * 100.0, 1), round(f1 * 100.0, 1)
