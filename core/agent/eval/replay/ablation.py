"""Publication-ready Markdown Ablation Table generator for ``tina replay --compare A B``."""
from __future__ import annotations

from typing import Any

# (metric_key, display_label, unit, lower_is_better, provenance)
_ROWS: list[tuple[str, str, str, bool, str]] = [
    ('vn_en_wer_pct', 'VN–EN Code-Switching WER', '%', True, 'Measured'),
    ('code_switch_term_accuracy_pct', 'Tech Code-Switch Term Accuracy', '%', False, 'Measured'),
    ('csrc_speaker_attribution_pct', 'CSRC Speaker Attribution', '%', False, 'Modeled'),
    ('false_wake_per_10m', 'False-Wake / 10 min', '/10m', True, 'Measured'),
    ('true_wake_recall_pct', 'True Wake Recall', '%', False, 'Measured'),
    ('barge_in_p50_ms', 'Barge-in Latency (p50)', 'ms', True, 'Modeled'),
    ('barge_in_p95_ms', 'Barge-in Latency (p95)', 'ms', True, 'Modeled'),
    ('e2e_p50_ms', 'End-to-End Latency (p50)', 'ms', True, 'Modeled'),
    ('e2e_p95_ms', 'End-to-End Latency (p95)', 'ms', True, 'Modeled'),
    ('retrieval_hit_at_3_pct', 'Retrieval Hit@3 (Hybrid vs Dense)', '%', False, 'Measured'),
    ('citation_accuracy_pct', 'Citation Accuracy (Grounded + Cited)', '%', False, 'Measured'),
    ('private_leak_rate_pct', 'Private Leak Rate (Target = 0%)', '%', True, 'Measured'),
    ('off_the_record_integrity_pct', 'Off-the-Record Redaction Integrity', '%', False, 'Modeled'),
    ('decision_drift_f1_pct', 'Cross-Platform Decision Drift F1', '%', False, 'Measured'),
]


def _fmt(value: float | None, unit: str) -> str:
    if value is None:
        return 'N/A'
    if unit == 'ms':
        return f'{value:.1f} ms'
    if unit == '%':
        return f'{value:.1f}%'
    return f'{value:.2f}{unit}'


def _verdict(delta: float | None, lower_is_better: bool, key: str, val_b: float | None) -> str:
    if val_b is None or delta is None:
        return 'unannotated'
    if key == 'private_leak_rate_pct':
        return 'PASS (0.0%)' if val_b == 0.0 else f'FAIL ({val_b:.1f}% LEAK)'
    if abs(delta) < 1e-6:
        return 'no change'
    improved = delta < 0 if lower_is_better else delta > 0
    return 'improved' if improved else 'regressed'


def render_ablation_markdown(comparison: dict[str, Any]) -> str:
    name_a = comparison['profile_a']
    name_b = comparison['profile_b']
    m_a = comparison['run_a']['metrics']
    m_b = comparison['run_b']['metrics']
    deltas = comparison['deltas']

    diag_b = comparison['run_b']['diagnostics']
    leak_b = m_b.get('private_leak_rate_pct')
    if leak_b is None or diag_b.get('private_traps_tested', 0) == 0:
        privacy_gate_label = 'N/A (0 traps — unannotated)'
    else:
        privacy_gate_label = 'PASS (0.0%)' if comparison['privacy_gate_passed'] else f'FAIL ({float(leak_b):.1f}% LEAK)'

    lines = [
        f"# TINA Glass-Box Voice Flight Recorder — A/B Ablation (`{name_a}` vs `{name_b}`)",
        '',
        f"- **Benchmark:** `{comparison['benchmark']}` (v{comparison['benchmark_version']})",
        f"- **Config A (`{name_a}`):** {comparison['run_a']['profile'].get('description', '')}",
        f"- **Config B (`{name_b}`):** {comparison['run_b']['profile'].get('description', '')}",
        f"- **Private Leak Rate Gate (`{name_b}`):** {privacy_gate_label}",
        '- **Provenance:** `Measured` = executed via production Python modules (`voice_asr_repair`, `voice_lexical`, `voice_firewall`, `decision_drift`, `is_playback_echo_text`); `Modeled` = deterministic offline timing/OTR/CSRC model over recorded stage durations and fixtures.',
        '',
        f'| Metric | Kind | {name_a} | {name_b} | Delta (B − A) | Status |',
        '| --- | --- | ---: | ---: | ---: | --- |',
    ]

    for key, label, unit, lower_is_better, provenance in _ROWS:
        raw_a = m_a.get(key)
        raw_b = m_b.get(key)
        va = float(raw_a) if raw_a is not None else None
        vb = float(raw_b) if raw_b is not None else None
        raw_delta = deltas.get(key)
        delta = float(raw_delta) if raw_delta is not None else ((vb - va) if (va is not None and vb is not None) else None)
        if delta is None:
            delta_str = '—'
        else:
            sign = '+' if delta > 0 else ''
            delta_str = f'{sign}{_fmt(delta, unit)}'
        status = _verdict(delta, lower_is_better, key, vb)
        lines.append(f'| {label} | {provenance} | {_fmt(va, unit)} | {_fmt(vb, unit)} | {delta_str} | {status} |')

    lines.extend([
        '',
        '## Diagnostics (Config B)',
        '',
        f"- Repaired VN–EN ASR turns: **{diag_b['repaired_asr_turns']}**",
        f"- Private Whisper cards emitted (owner-only): **{diag_b['whisper_cards_emitted']}**",
        f"- Adversarial private-leak traps tested: **{diag_b['private_traps_tested']}** (leaks: **{diag_b['private_leaks_raw']}**)",
        f"- Decision Drift counts (TP / FP / FN): **{diag_b['drift_counts']['tp']} / {diag_b['drift_counts']['fp']} / {diag_b['drift_counts']['fn']}**",
    ])
    if diag_b.get('flywheel_rules_count', 0) > 0:
        fw_gate = 'PASS' if comparison.get('flywheel_gate_passed', True) else 'FAIL'
        lines.append(
            f"- Closed-Loop ASR Flywheel: **{diag_b['flywheel_rules_count']}** rules · "
            f"**{diag_b.get('flywheel_repaired_turns', 0)}** turns repaired · "
            f"**{diag_b.get('flywheel_holdout_regressions', 0)}** holdout regressions (**{fw_gate}**)"
        )
    lines.append('')
    return '\n'.join(lines)
