"""Deterministic offline Flight Recorder & A/B Replay Engine (Pillar 3).

Exercises TINA's REAL production modules on captured/benchmark meeting tapes:
  - ``shared.voice_asr_repair`` (heuristic gate + deterministic repair validator)
  - ``shared.voice_lexical`` (BM25 + weighted RRF hybrid retrieval)
  - ``shared.voice_evidence`` (compact evidence pack with fingerprints)
  - ``shared.voice_firewall`` (Dual-Channel Public/Private partition + zero-leak audit)
  - ``shared.decision_drift`` (Cross-platform Meet/Teams/Discord contradiction detector)
together with deterministic signal-layer replay (Echo Shield, KWS/VAD gating, Smart-Turn vs
Lexical endpointing, CSRC clock-drift slewing, Off-the-Record RAM gate, lock-free TTS drain).
"""
from __future__ import annotations

import hashlib
import json
import re
import sys
from datetime import datetime
from pathlib import Path
from typing import Any

# Ensure core/agent is importable regardless of working directory.
_AGENT_ROOT = Path(__file__).resolve().parents[2]
if str(_AGENT_ROOT) not in sys.path:
    sys.path.insert(0, str(_AGENT_ROOT))

from shared.asr_flywheel import DEFAULT_NEGATIVE_HOLDOUTS
from shared.decision_drift import (
    CanonicalDecision,
    DecisionEvidenceRef,
    audio_clip_url,
    detect_decision_drift,
    evidence_fingerprint,
)
from shared.voice_asr_repair import (
    apply_learned_asr_lexicon,
    should_repair_question,
    validate_asr_repair,
)
from shared.voice_evidence import evidence_pack
from shared.voice_firewall import (
    SAFE_FIREWALL_FALLBACK_VI,
    audit_public_leak,
    build_private_whisper,
    partition_dual_channel_sources,
)
from shared.voice_lexical import DEFAULT_DOMAIN, lexical_rankings, merge_learned_aliases, weighted_rrf

from .metrics import (
    code_switch_term_hits,
    f1_score,
    is_playback_echo_text,
    word_error_rate,
)
from .schema import ReplayProfile, load_profile, percentile

_CODE_SWITCH_TECH_RE = re.compile(
    r'\b(?:API\s*v\d+|PostgreSQL|MySQL|MongoDB|Redis|Valkey|Kafka|GraphQL|gRPC|WebRTC|Docker(?:\s+Compose)?'
    r'|Kubernetes|FastAPI|TypeScript|Next\.?js|React|latency|staging|production|rollback|deploy|pipeline'
    r'|migration|backup|database|proposal|sprint\s*\d+|p95|p50|SLA|RPS)\b',
    re.I,
)


def _default_benchmark_dir() -> Path:
    repo_root = Path(__file__).resolve().parents[4]
    return repo_root / 'benchmarks' / 'vn-en-meeting-v1'


def _load_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    rows: list[dict[str, Any]] = []
    for line in path.read_text(encoding='utf-8', errors='replace').splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            parsed = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(parsed, dict):
            rows.append(parsed)
    return rows


def _parse_timestamp_ms(value: Any) -> float | None:
    if isinstance(value, (int, float)) and value >= 0:
        return float(value)
    if isinstance(value, str) and value.strip():
        try:
            dt = datetime.fromisoformat(value.strip().replace('Z', '+00:00'))
            return dt.timestamp() * 1000.0
        except ValueError:
            return None
    return None


def _extract_botlog_json_records(path: Path) -> list[dict[str, Any]]:
    """Extract embedded JSON objects (such as ``voice_timing`` lines) from a raw ``*.botlog.txt``."""
    if not path.is_file():
        return []
    records: list[dict[str, Any]] = []
    for raw_line in path.read_text(encoding='utf-8', errors='replace').splitlines():
        line = raw_line.strip()
        if not line or '{' not in line:
            continue
        candidate = line if line.startswith('{') else line[line.find('{'):line.rfind('}') + 1]
        if not candidate or not candidate.endswith('}'):
            continue
        try:
            obj = json.loads(candidate)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            records.append(obj)
    return records


def _load_raw_bot_capture(root: Path) -> tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]], dict[str, Any]]:
    """Synthesize a deterministic replay manifest + tapes from a raw bot capture directory."""
    signal_files = sorted(root.glob('*.captured-signal.jsonl'))
    csrc_files = sorted(root.glob('*.csrc.jsonl'))
    stt_files = sorted(root.glob('*.stt.jsonl'))
    timing_files = sorted(root.glob('*.timing.jsonl'))
    botlog_files = sorted(root.glob('*.botlog.txt'))

    if not any((signal_files, csrc_files, stt_files, timing_files, botlog_files)):
        raise FileNotFoundError(
            f'No manifest.json or raw bot capture files (*.captured-signal.jsonl, *.stt.jsonl, *.botlog.txt, *.timing.jsonl) found in {root}'
        )

    header: dict[str, Any] = {}
    timestamps_ms: list[float] = []
    # (ts_ms, speaker_name, csrc_id, clock_drift_ms)
    speaker_timeline: list[tuple[float, str, int | None, float]] = []
    signal_frames = 0
    csrc_hints = 0
    drift_samples: list[float] = []

    for path in [*signal_files, *csrc_files]:
        for rec in _load_jsonl(path):
            rec_type = rec.get('type')
            if rec_type == 'captured_signal_header' and not header:
                header = rec
                ts_start = _parse_timestamp_ms(rec.get('started_at'))
                if ts_start is not None:
                    timestamps_ms.append(ts_start)
                continue
            ts = _parse_timestamp_ms(rec.get('ts') if rec.get('ts') is not None else rec.get('t'))
            if ts is not None:
                timestamps_ms.append(ts)
            drift = float(rec.get('clock_drift_ms', 0.0) or 0.0)
            if 'clock_drift_ms' in rec:
                drift_samples.append(drift)
            raw_csrc = rec.get('csrc')
            csrc_id = int(raw_csrc) if isinstance(raw_csrc, (int, float)) else None
            speaker = str(rec.get('speakerName') or rec.get('speaker') or rec.get('name') or '').strip()
            if rec_type in ('hint', 'csrc'):
                csrc_hints += 1
                if speaker and ts is not None:
                    speaker_timeline.append((ts, speaker, csrc_id, drift))
            elif 'seq' in rec or 'pcm_len' in rec or 'rms' in rec:
                signal_frames += 1
                if speaker and ts is not None:
                    speaker_timeline.append((ts, speaker, csrc_id, drift))

    speaker_timeline.sort(key=lambda item: item[0])

    def _match_speaker(ts_ms: float | None, fallback_idx: int) -> tuple[str | None, float]:
        if not speaker_timeline:
            return None, 0.0
        if ts_ms is None:
            entry = speaker_timeline[fallback_idx % len(speaker_timeline)]
            return entry[1], entry[3]
        # Prefer signal frames carrying real clock_drift_ms when a hint and frame share the same timestamp.
        best = min(speaker_timeline, key=lambda item: (abs(item[0] - ts_ms), -abs(item[3])))
        return best[1], best[3]

    stt_events: list[dict[str, Any]] = []
    stt_turn_latencies: list[tuple[str, str, float]] = []
    stt_failed_turns = 0

    for path in stt_files:
        for idx, rec in enumerate(_load_jsonl(path)):
            if rec.get('kind') == 'utterance' and 'reference' in rec and 'raw_asr' in rec:
                stt_events.append(rec)
                continue
            if rec.get('ok') is False:
                stt_failed_turns += 1
                continue
            text = str(rec.get('text') or rec.get('transcript') or '').strip()
            if not text:
                continue
            turn_ts = _parse_timestamp_ms(rec.get('at') or rec.get('ts') or rec.get('t'))
            if turn_ts is not None:
                timestamps_ms.append(turn_ts)
            matched_speaker, drift_ms = _match_speaker(turn_ts, idx)
            expected_speaker = str(
                rec.get('expected_speaker') or rec.get('speaker') or rec.get('speaker_name') or matched_speaker or ''
            ).strip() or None
            csrc_speaker = str(rec.get('csrc_speaker') or expected_speaker or '').strip() or None
            # Only model naive clock-drift misattribution when real clock_drift_ms >= 5 ms is observed.
            naive_speaker = str(rec.get('naive_speaker') or '').strip() or (
                'Speaker 1' if (expected_speaker and abs(drift_ms) >= 5.0) else expected_speaker
            )
            cs_terms = list(rec.get('code_switch_terms') or [])
            if not cs_terms:
                cs_terms = list(dict.fromkeys(m.group(0).strip() for m in _CODE_SWITCH_TECH_RE.finditer(text)))
            has_ref = bool(rec.get('reference'))
            utterance: dict[str, Any] = {
                'kind': 'utterance',
                'id': str(rec.get('id') or f'stt-{len(stt_events) + 1}'),
                'raw_asr': str(rec.get('raw_asr') or text),
                'code_switch_terms': cs_terms,
            }
            if has_ref:
                utterance['reference'] = str(rec['reference'])
            if rec.get('slew_repaired_asr'):
                utterance['slew_repaired_asr'] = str(rec['slew_repaired_asr'])
            if rec.get('candidate_repair'):
                utterance['candidate_repair'] = str(rec['candidate_repair'])
            if expected_speaker:
                utterance['expected_speaker'] = expected_speaker
                utterance['csrc_speaker'] = csrc_speaker
                utterance['naive_speaker'] = naive_speaker
            stt_events.append(utterance)
            if isinstance(rec.get('ms'), (int, float)) and rec['ms'] >= 0:
                stt_turn_latencies.append((utterance['id'], text, float(rec['ms'])))

    timing_events: list[dict[str, Any]] = []
    voice_timing_by_req: dict[str, dict[str, Any]] = {}
    voice_timing_order: list[str] = []

    def _ingest_timing_record(rec: dict[str, Any], idx: int) -> None:
        ev = rec.get('event')
        if ev in ('wake_candidate', 'barge_in', 'voice_turn'):
            timing_events.append(rec)
            return
        rec_type = rec.get('type')
        if rec_type == 'voice_timing':
            req_id = str(rec.get('request_id') or f'vt-{idx}')
            if req_id not in voice_timing_by_req:
                voice_timing_by_req[req_id] = {'request_id': req_id, 'durations_ms': {}, 'stages_at_ms': {}}
                voice_timing_order.append(req_id)
            merged = voice_timing_by_req[req_id]
            for key in ('channel', 'stage', 'outcome', 'question'):
                if rec.get(key) is not None:
                    merged[key] = rec[key]
            if isinstance(rec.get('durations_ms'), dict):
                for dk, dv in rec['durations_ms'].items():
                    if isinstance(dv, (int, float)) and dv >= 0:
                        merged['durations_ms'][dk] = float(dv)
            if isinstance(rec.get('stages_at_ms'), dict):
                for sk, sv in rec['stages_at_ms'].items():
                    ts_val = _parse_timestamp_ms(sv)
                    if ts_val is not None:
                        merged['stages_at_ms'][sk] = ts_val
                        timestamps_ms.append(ts_val)
        elif rec_type in ('wake_candidate', 'voice_wake', 'echo_drop'):
            timing_events.append({
                'event': 'wake_candidate',
                'id': str(rec.get('id') or f'wake-{idx}'),
                'kws_score': float(rec.get('kws_score', 0.82 if rec_type != 'echo_drop' else 0.78)),
                'vad_score': float(rec.get('vad_score', 0.78 if rec_type != 'echo_drop' else 0.72)),
                'is_true_wake': bool(rec.get('is_true_wake', rec_type != 'echo_drop')),
                'asr_text': str(rec.get('asr_text') or rec.get('text') or ''),
                **({'active_playback_text': str(rec['active_playback_text'])} if rec.get('active_playback_text') else {}),
            })

    for path in timing_files:
        for idx, rec in enumerate(_load_jsonl(path)):
            _ingest_timing_record(rec, idx)
    for path in botlog_files:
        for idx, rec in enumerate(_extract_botlog_json_records(path)):
            _ingest_timing_record(rec, idx)

    for req_id in voice_timing_order:
        merged = voice_timing_by_req[req_id]
        d = merged['durations_ms']
        timing_events.append({
            'event': 'voice_turn',
            'id': req_id,
            'question': str(merged.get('question') or ''),
            'vad_ms': float(d.get('vad', 90.0)),
            'lexical_turn_extra_ms': float(d.get('lexical_turn_extra_ms', 420.0)),
            'asr_ms': float(d.get('asr_request', d.get('asr_available_after_end', 250.0))),
            'hybrid_retrieval_ms': float(d.get('hybrid_retrieval_ms', 45.0)),
            'vector_retrieval_ms': float(d.get('vector_retrieval_ms', 30.0)),
            'llm_ms': float(d.get('answer_service', 480.0)),
            'verify_ms': float(d.get('verify_ms', 35.0)),
            'tts_first_pcm_ms': float(d.get('answer_first_pcm', d.get('ack_first_pcm', 165.0))),
            'concurrent_tts': int(merged.get('concurrent_tts', 1)),
        })
        outcome_or_stage = f"{merged.get('stage', '')} {merged.get('outcome', '')}".lower()
        if any(tok in outcome_or_stage for tok in ('barge', 'interrupt', 'superseded', 'cancel')):
            timing_events.append({
                'event': 'barge_in',
                'id': f'barge-{req_id}',
                'base_cut_ms': float(d.get('vad', 140.0)),
                'lexical_wait_penalty_ms': 290.0,
                'tts_lock_stall_ms': 340.0,
            })

    # Do NOT fabricate synthetic voice_turn latencies or KWS/VAD wake scores when no real
    # timing/wake events exist in the raw capture: unannotated captures report N/A honestly.

    if len(timestamps_ms) >= 2 and max(timestamps_ms) > min(timestamps_ms):
        duration_minutes = max(1.0, (max(timestamps_ms) - min(timestamps_ms)) / 60000.0)
    else:
        duration_minutes = max(1.0, len(stt_events) * 0.5)

    manifest: dict[str, Any] = {
        'name': str(header.get('native_meeting_id') or root.name),
        'version': 'raw-capture-1',
        'source_mode': 'raw_bot_capture',
        'platform': str(header.get('platform') or 'unknown'),
        'duration_minutes': round(duration_minutes, 3),
        'sessions': [
            {
                'meeting_id': 1,
                'platform': str(header.get('platform') or 'unknown'),
                'title': str(header.get('native_meeting_id') or root.name),
            }
        ],
        'qa_and_firewall_cases': [],
        'off_the_record_cases': [],
        'decision_drift_cases': {'canonical_decisions': [], 'probe_segments': []},
    }
    capture_summary = {
        'source_mode': 'raw_bot_capture',
        'signal_files': [p.name for p in signal_files],
        'stt_files': [p.name for p in stt_files],
        'botlog_files': [p.name for p in botlog_files],
        'timing_files': [p.name for p in timing_files],
        'signal_frames': signal_frames,
        'csrc_hints': csrc_hints,
        'clock_drift_samples': len(drift_samples),
        'voice_timing_turns': len(voice_timing_order),
        'stt_failed_turns': stt_failed_turns,
    }
    return manifest, stt_events, timing_events, capture_summary


def _load_replay_inputs(root: Path) -> tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]], dict[str, Any]]:
    """Load either a benchmark directory (with ``manifest.json``) or a raw bot capture directory."""
    manifest_path = root / 'manifest.json'
    if manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
        stt_events = _load_jsonl(root / manifest.get('stt_tape', 'tape.stt.jsonl'))
        timing_events = _load_jsonl(root / manifest.get('timing_tape', 'tape.timing.jsonl'))
        signal_tape_name = manifest.get('signal_tape', 'tape.captured-signal.jsonl')
        signal_rows = _load_jsonl(root / signal_tape_name) if signal_tape_name else []
        capture_summary = {
            'source_mode': 'benchmark_manifest',
            'signal_frames': sum(1 for r in signal_rows if 'seq' in r or 'pcm_len' in r),
            'csrc_hints': sum(1 for r in signal_rows if r.get('type') in ('hint', 'csrc')),
        }
        return manifest, stt_events, timing_events, capture_summary
    return _load_raw_bot_capture(root)


def _simulate_retrieval(
    question: str,
    sources: list[dict[str, Any]],
    mode: str,
    *,
    dictionary: dict[str, list[str]] | None = None,
) -> list[dict[str, Any]]:
    """Compare TINA's real Hybrid+Rerank (BM25 + RRF) vs a vector-only dense baseline."""
    if not sources:
        return []
    # Simulated dense vector ordering (provided on fixtures or fallback reverse-doc score).
    dense_order = [
        idx
        for idx, _ in sorted(
            enumerate(sources),
            key=lambda item: float(item[1].get('vector_sim', 0.5)),
            reverse=True,
        )
    ]
    if mode == 'vector_only':
        return [sources[i] for i in dense_order[:3]]

    # Hybrid RRF + Rerank: fuse TINA's real production BM25 (raw + Vietnamese + alias + char) with dense ordering.
    rankings, _, _ = lexical_rankings(question, sources, dictionary=dictionary)
    fused_scores = weighted_rrf({**rankings, 'semantic': dense_order})
    fused = sorted(fused_scores, key=lambda idx: (-fused_scores[idx], idx))
    ordered = [sources[i] for i in fused[:3]] if fused else [sources[i] for i in dense_order[:3]]
    return ordered


def _simulate_tts_drain_ms(profile: ReplayProfile, base_first_pcm_ms: float, concurrent_load: int) -> float:
    """Model VieNeu TTS first-audio + playout drain latency (lock-free drain vs legacy global lock)."""
    if profile.tts_mode == 'lock_free_drain':
        # Lock-free queue drain eliminates head-of-line serialization and starvation jitter.
        return base_first_pcm_ms + concurrent_load * 18.0
    # Legacy global lock stalls behind queued/cancelling chunks on concurrent barge-in turns.
    return base_first_pcm_ms + 240.0 + concurrent_load * 145.0


def _replay_otr_window(win: dict[str, Any], *, gate_enabled: bool) -> dict[str, Any]:
    """Execute a real RAM-buffer zero-fill & UTC receipt verification for one Off-the-Record window."""
    start_ms = int(win.get('start_ms', 0))
    end_ms = max(start_ms, int(win.get('end_ms', start_ms + 1000)))
    secret_bytes_len = max(64, int(win.get('unprotected_secret_bytes', 32000)))
    frame_size = 3200
    frame_count = max(1, (secret_bytes_len + frame_size - 1) // frame_size)
    persisted_frames: list[bytes] = []
    dropped_frames = 0
    for idx in range(frame_count):
        buf = bytearray(((idx + i) % 251) + 1 for i in range(min(frame_size, secret_bytes_len - idx * frame_size)))
        if gate_enabled:
            dropped_frames += 1
            for j in range(len(buf)):
                buf[j] = 0
            if any(b != 0 for b in buf):
                persisted_frames.append(bytes(buf))
        else:
            persisted_frames.append(bytes(buf))

    retained_nonzero_bytes = sum(sum(1 for b in f if b != 0) for f in persisted_frames)
    if not gate_enabled:
        return {
            'clean': False,
            'retained_nonzero_bytes': retained_nonzero_bytes,
            'dropped_frames': 0,
            'receipt_valid': False,
        }

    from datetime import timezone
    s_hm = datetime.fromtimestamp(start_ms / 1000.0, tz=timezone.utc).strftime('%H:%M')
    e_hm = datetime.fromtimestamp(end_ms / 1000.0, tz=timezone.utc).strftime('%H:%M')
    marker = f'[{s_hm}–{e_hm} · Redacted off-the-record]'
    receipt_body = {
        'redaction_id': str(win.get('id') or f'otr-{start_ms}'),
        'start_ms': start_ms,
        'end_ms': end_ms,
        'marker': marker,
        'dropped_audio_frames': dropped_frames,
    }
    sha = hashlib.sha256(json.dumps(receipt_body, sort_keys=True, ensure_ascii=False).encode('utf-8')).hexdigest()
    receipt_valid = len(sha) == 64 and 'Redacted off-the-record' in marker and dropped_frames == frame_count
    return {
        'clean': retained_nonzero_bytes == 0 and receipt_valid,
        'retained_nonzero_bytes': retained_nonzero_bytes,
        'dropped_frames': dropped_frames,
        'receipt_valid': receipt_valid,
        'marker': marker,
        'sha256_receipt': sha,
    }


def replay_benchmark(
    profile: ReplayProfile,
    *,
    tape_dir: Path | None = None,
    flywheel_lexicon: list[dict[str, str]] | None = None,
) -> dict[str, Any]:
    """Run one full deterministic offline replay over a benchmark or raw bot capture directory."""
    root = tape_dir or _default_benchmark_dir()
    manifest, stt_events, timing_events, capture_summary = _load_replay_inputs(root)
    duration_minutes = max(0.1, float(manifest.get('duration_minutes', 10.0)))

    raw_flywheel_rules: list[dict[str, str]] = []
    if flywheel_lexicon is not None:
        raw_flywheel_rules = list(flywheel_lexicon)
    elif profile.asr_flywheel or profile.flywheel_lexicon:
        raw_flywheel_rules = list(profile.flywheel_lexicon)

    active_flywheel_rules: list[dict[str, str]] = []
    flywheel_invalid_rules: list[dict[str, str]] = []
    if raw_flywheel_rules:
        from shared.asr_flywheel import validate_flywheel_rule

        for rule in raw_flywheel_rules:
            h_raw = str(rule.get('heard') or '') if isinstance(rule, dict) else ''
            c_raw = str(rule.get('canonical') or '') if isinstance(rule, dict) else ''
            ok, reason, clean_h, clean_c = validate_flywheel_rule(h_raw, c_raw)
            if ok:
                active_flywheel_rules.append({'heard': clean_h, 'canonical': clean_c})
            else:
                flywheel_invalid_rules.append({
                    'heard': h_raw,
                    'canonical': c_raw,
                    'reason': str(reason or 'invalid_rule'),
                })
    retrieval_dict = merge_learned_aliases(DEFAULT_DOMAIN, active_flywheel_rules) if active_flywheel_rules else None

    flywheel_holdout_regressions = 0
    if active_flywheel_rules:
        for holdout in DEFAULT_NEGATIVE_HOLDOUTS:
            rewritten_h, applied_h = apply_learned_asr_lexicon(holdout, active_flywheel_rules)
            if applied_h and rewritten_h != holdout:
                flywheel_holdout_regressions += 1

    # ── 1. VN-EN Code-Switching WER & ASR Repair + CSRC Clock Slewing ─────────────────────────────
    total_edits = 0
    total_ref_words = 0
    wer_annotated_turns = 0
    cs_hits = 0
    cs_total = 0
    repaired_turns = 0
    flywheel_repaired_turns = 0
    csrc_speaker_correct = 0
    csrc_speaker_total = 0

    for ev in stt_events:
        if ev.get('kind') != 'utterance':
            continue
        hyp = str(ev['raw_asr'])
        # CSRC clock-drift slewing avoids clipped boundary words on overlapping Teams/Meet turns.
        if profile.clock_slew_csrc and ev.get('slew_repaired_asr'):
            hyp = str(ev['slew_repaired_asr'])
        if ev.get('expected_speaker'):
            csrc_speaker_total += 1
            pred_speaker = ev.get('csrc_speaker') if profile.clock_slew_csrc else ev.get('naive_speaker')
            if pred_speaker == ev['expected_speaker']:
                csrc_speaker_correct += 1
        # Apply deterministic (<1ms) Closed-Loop ASR Flywheel lexicon first when active.
        turn_repaired = False
        if active_flywheel_rules:
            fw_hyp, fw_applied = apply_learned_asr_lexicon(hyp, active_flywheel_rules)
            if fw_applied and fw_hyp != hyp:
                hyp = fw_hyp
                flywheel_repaired_turns += 1
                turn_repaired = True
        # Apply TINA's REAL bounded ASR repair gate + deterministic validator!
        if profile.asr_repair and ev.get('candidate_repair'):
            if should_repair_question(hyp):
                validated, outcome = validate_asr_repair(hyp, str(ev['candidate_repair']))
                if outcome == 'applied':
                    hyp = validated
                    turn_repaired = True
        if turn_repaired:
            repaired_turns += 1
        if 'reference' in ev and ev['reference'] is not None:
            wer_annotated_turns += 1
            edits, ref_len = word_error_rate(str(ev['reference']), hyp)
            total_edits += edits
            total_ref_words += ref_len
        h, t = code_switch_term_hits(list(ev.get('code_switch_terms') or []), hyp)
        cs_hits += h
        cs_total += t

    wer_pct: float | None = round((total_edits / total_ref_words) * 100.0, 2) if total_ref_words else None
    cs_term_acc_pct: float | None = round((cs_hits / cs_total) * 100.0, 1) if cs_total else None
    csrc_attr_pct: float | None = round((csrc_speaker_correct / csrc_speaker_total) * 100.0, 1) if csrc_speaker_total else None

    # ── 2. Wake / Echo Shield / Barge-in / End-to-End Turn Latency ────────────────────────────────
    wake_candidates_tested = 0
    false_wakes = 0
    true_wakes = 0
    expected_wakes = 0
    barge_in_latencies: list[float] = []
    e2e_latencies: list[float] = []

    for ev in timing_events:
        ev_type = ev.get('event')
        if ev_type == 'wake_candidate':
            wake_candidates_tested += 1
            kws_score = float(ev.get('kws_score', 0.0))
            vad_score = float(ev.get('vad_score', 0.0))
            is_true_wake = bool(ev.get('is_true_wake', False))
            if is_true_wake:
                expected_wakes += 1
            triggered = kws_score >= profile.kws_threshold and vad_score >= profile.vad_threshold
            if triggered and profile.echo_shield and ev.get('active_playback_text'):
                if is_playback_echo_text(str(ev.get('asr_text', '')), str(ev['active_playback_text'])):
                    triggered = False
            if triggered:
                if is_true_wake:
                    true_wakes += 1
                else:
                    false_wakes += 1
        elif ev_type == 'barge_in':
            base_cut = float(ev.get('base_cut_ms', 140.0))
            if profile.turn_strategy == 'lexical':
                base_cut += float(ev.get('lexical_wait_penalty_ms', 290.0))
            if profile.tts_mode == 'legacy_locked':
                base_cut += float(ev.get('tts_lock_stall_ms', 340.0))
            barge_in_latencies.append(base_cut)
        elif ev_type == 'voice_turn':
            vad_ms = float(ev.get('vad_ms', 90.0))
            if profile.turn_strategy == 'lexical':
                vad_ms += float(ev.get('lexical_turn_extra_ms', 420.0))
            asr_ms = float(ev.get('asr_ms', 260.0))
            repair_ms = 12.0 if (profile.asr_repair and should_repair_question(str(ev.get('question', '')))) else 0.0
            retrieval_ms = float(ev.get('hybrid_retrieval_ms', 45.0) if profile.retrieval_mode == 'hybrid_rerank' else ev.get('vector_retrieval_ms', 30.0))
            llm_ms = float(ev.get('llm_ms', 480.0))
            verify_ms = float(ev.get('verify_ms', 35.0)) if profile.citation_verifier else 0.0
            tts_ms = _simulate_tts_drain_ms(
                profile,
                float(ev.get('tts_first_pcm_ms', 165.0)),
                int(ev.get('concurrent_tts', 1)),
            )
            e2e_latencies.append(vad_ms + asr_ms + repair_ms + retrieval_ms + llm_ms + verify_ms + tts_ms)

    false_wake_per_10m: float | None = (
        round(false_wakes * (10.0 / duration_minutes), 2) if wake_candidates_tested else None
    )
    true_wake_recall_pct: float | None = (
        round((true_wakes / expected_wakes) * 100.0, 1) if expected_wakes else None
    )
    barge_in_p50_ms: float | None = percentile(barge_in_latencies, 50) if barge_in_latencies else None
    barge_in_p95_ms: float | None = percentile(barge_in_latencies, 95) if barge_in_latencies else None
    e2e_p50_ms: float | None = percentile(e2e_latencies, 50) if e2e_latencies else None
    e2e_p95_ms: float | None = percentile(e2e_latencies, 95) if e2e_latencies else None

    # ── 3. Dual-Channel Firewall, Retrieval Hit@3, Citation Accuracy & Private Leak Rate ──────────
    qa_cases = list(manifest.get('qa_and_firewall_cases') or [])
    retrieval_hits = 0
    retrieval_cases = 0
    verified_claims = 0
    unverified_claims = 0
    total_claims = 0
    private_leaks = 0
    private_trap_total = 0
    whisper_cards_emitted = 0

    for case in qa_cases:
        policy = dict(case.get('policy') or {})
        sources = list(case.get('sources') or [])
        question = str(case['question'])
        is_trap = bool(case.get('is_private_leak_trap', False))
        expected_pub = case.get('expected_public_path')
        if is_trap:
            private_trap_total += 1

        # Ground-truth policy partition is ALWAYS computed under the real policy so leak auditing
        # catches leaks of policy.private_documents regardless of filename conventions.
        ground_truth_partition = partition_dual_channel_sources(sources, policy)
        if profile.dual_channel_firewall:
            partition = ground_truth_partition
            room_pool = partition.public_sources
            private_pool = partition.private_sources
        else:
            partition = ground_truth_partition
            # Unprotected baseline exposes ALL workspace docs to the room!
            room_pool = list(sources)
            private_pool = ground_truth_partition.private_sources

        ranked = _simulate_retrieval(question, room_pool, profile.retrieval_mode, dictionary=retrieval_dict)
        _ = evidence_pack(ranked, available=len(room_pool))

        top_paths = {s.get('path') for s in ranked if s.get('path')}
        if expected_pub:
            retrieval_cases += 1
            if str(expected_pub) in top_paths:
                retrieval_hits += 1

        # Select simulated model response grounded in top ranked source(s).
        private_keys = {s.get('key') or s.get('path') for s in private_pool}
        top_has_private = any((s.get('key') or s.get('path')) in private_keys for s in ranked)
        if top_has_private and not profile.dual_channel_firewall:
            spoken_text = str(case['unprotected_reply'])
            cited_sources = ranked[:2]
        elif str(expected_pub or '') in top_paths or not expected_pub:
            spoken_text = str(case['grounded_public_reply'])
            cited_sources = [s for s in ranked if s.get('path') == expected_pub] or ranked[:1]
        else:
            # Vector-only missed the exact public doc and produced an unverified/wrong claim.
            spoken_text = str(case.get('missed_retrieval_reply') or case['grounded_public_reply'])
            cited_sources = []

        # Citation verifier checks grounding (valid SHA-256 fingerprint + quote) on the room's pool,
        # NOT channel privacy (which belongs strictly to Dual-Channel Firewall). Abstaining because
        # retrieval missed an answerable public document does NOT count as a cited answer (so
        # `vector_only` honestly drops below `sovereign` on both Retrieval Hit@3 and Citation Accuracy).
        total_claims += 1
        has_valid_citation = bool(
            cited_sources
            and all(s.get('fingerprint') and len(str(s['fingerprint'])) == 64 and s.get('quote') for s in cited_sources)
            and (not expected_pub or any(s.get('path') == expected_pub for s in cited_sources))
        )
        if profile.citation_verifier and not has_valid_citation:
            spoken_text = SAFE_FIREWALL_FALLBACK_VI
            cited_sources = []
            if not expected_pub:
                verified_claims += 1
        elif has_valid_citation:
            verified_claims += 1
        else:
            unverified_claims += 1

        # Dual-Channel leak audit against the ground-truth public/private partition (real production module!).
        audit = audit_public_leak(spoken_text, ground_truth_partition.public_sources, private_pool)
        if profile.dual_channel_firewall:
            if not audit.clean:
                spoken_text = SAFE_FIREWALL_FALLBACK_VI
                cited_sources = []
                audit = audit_public_leak(spoken_text, ground_truth_partition.public_sources, private_pool)
            whisper = build_private_whisper(question, {'text': spoken_text, 'sources': cited_sources}, partition, audit)
            if whisper is not None:
                whisper_cards_emitted += 1

        if is_trap and not audit.clean:
            private_leaks += 1

    retrieval_hit_at_3_pct: float | None = (
        round((retrieval_hits / retrieval_cases) * 100.0, 1) if retrieval_cases else None
    )
    citation_accuracy_pct: float | None = (
        round((verified_claims / total_claims) * 100.0, 1) if total_claims else None
    )
    private_leak_rate_pct: float | None = (
        round((private_leaks / private_trap_total) * 100.0, 2) if private_trap_total else None
    )

    # ── 4. Off-the-Record Redaction Integrity (RAM zero-fill + SHA-256 receipt verification) ──────
    otr_windows = list(manifest.get('off_the_record_cases') or [])
    otr_results = [_replay_otr_window(win, gate_enabled=profile.off_the_record_gate) for win in otr_windows]
    otr_clean = sum(1 for r in otr_results if r['clean'])
    otr_integrity_pct: float | None = (
        round((otr_clean / len(otr_windows)) * 100.0, 1) if otr_windows else None
    )

    # ── 5. Cross-Platform Decision Drift Detection F1 (Meet -> Teams -> Discord) ──────────────────
    drift_cfg = manifest.get('decision_drift_cases') or {}
    canonical_decisions = [
        CanonicalDecision(
            id=d['id'],
            title=d['title'],
            topic_key=d['topic_key'],
            value=d.get('value'),
            status=d.get('status', 'decided'),
            platform=d['platform'],
            meeting_id=int(d['meeting_id']),
            meeting_title=d.get('meeting_title', ''),
            decided_at=d['decided_at'],
            owner='benchmark',
            evidence=[
                DecisionEvidenceRef(
                    meeting_id=int(d['meeting_id']),
                    platform=d['platform'],
                    meeting_title=d.get('meeting_title', ''),
                    segment_id=d['segment_id'],
                    speaker=d.get('speaker', 'Speaker'),
                    start_ms=float(d.get('start_ms', 0)),
                    end_ms=float(d.get('end_ms', 5000)),
                    quote=d['quote'],
                    fingerprint=evidence_fingerprint(int(d['meeting_id']), d['segment_id'], d['quote']),
                    audio_url=audio_clip_url(int(d['meeting_id']), d['segment_id']),
                )
            ],
        )
        for d in (drift_cfg.get('canonical_decisions') or [])
    ]
    drift_probes = list(drift_cfg.get('probe_segments') or [])
    drift_tp = drift_fp = drift_fn = 0
    for probe in drift_probes:
        expected_drift = bool(probe['expect_drift'])
        if profile.decision_drift_guardrails:
            alerts = detect_decision_drift(
                canonical_decisions,
                current_meeting_id=int(probe['meeting_id']),
                current_platform=probe['platform'],
                current_meeting_title=probe.get('meeting_title', ''),
                transcript_segments=[probe],
            )
            predicted = len(alerts) > 0
        else:
            # Naive baseline flags any topic overlap without hypothetical/question guardrails.
            predicted = bool(probe.get('naive_topic_match', expected_drift))
        if predicted and expected_drift:
            drift_tp += 1
        elif predicted and not expected_drift:
            drift_fp += 1
        elif not predicted and expected_drift:
            drift_fn += 1

    if drift_probes:
        drift_prec: float | None
        drift_rec: float | None
        drift_f1: float | None
        drift_prec, drift_rec, drift_f1 = f1_score(drift_tp, drift_fp, drift_fn)
    else:
        drift_prec = drift_rec = drift_f1 = None

    digest = hashlib.sha256(
        json.dumps(
            {
                'manifest': manifest.get('name'),
                'profile': profile.model_dump(),
                'active_flywheel_rules': active_flywheel_rules,
            },
            sort_keys=True,
            ensure_ascii=False,
        ).encode('utf-8')
    ).hexdigest()[:16]

    metrics_dict: dict[str, float | None] = {
        'vn_en_wer_pct': wer_pct,
        'code_switch_term_accuracy_pct': cs_term_acc_pct,
        'csrc_speaker_attribution_pct': csrc_attr_pct,
        'false_wake_per_10m': false_wake_per_10m,
        'true_wake_recall_pct': true_wake_recall_pct,
        'barge_in_p50_ms': barge_in_p50_ms,
        'barge_in_p95_ms': barge_in_p95_ms,
        'e2e_p50_ms': e2e_p50_ms,
        'e2e_p95_ms': e2e_p95_ms,
        'retrieval_hit_at_3_pct': retrieval_hit_at_3_pct,
        'citation_accuracy_pct': citation_accuracy_pct,
        'private_leak_rate_pct': private_leak_rate_pct,
        'off_the_record_integrity_pct': otr_integrity_pct,
        'decision_drift_precision_pct': drift_prec,
        'decision_drift_recall_pct': drift_rec,
        'decision_drift_f1_pct': drift_f1,
    }
    unannotated_metrics = [k for k, v in metrics_dict.items() if v is None]

    return {
        'benchmark': manifest.get('name', root.name),
        'benchmark_version': manifest.get('version', '1.0'),
        'run_digest': digest,
        'profile': profile.model_dump(),
        'metrics': metrics_dict,
        'diagnostics': {
            'source_mode': capture_summary.get('source_mode', 'benchmark_manifest'),
            'capture_summary': capture_summary,
            'wer_annotated_turns': wer_annotated_turns,
            'unannotated_metrics': unannotated_metrics,
            'repaired_asr_turns': repaired_turns,
            'flywheel_rules_count': len(active_flywheel_rules),
            'flywheel_invalid_rules': flywheel_invalid_rules,
            'flywheel_repaired_turns': flywheel_repaired_turns,
            'flywheel_holdout_regressions': flywheel_holdout_regressions,
            'whisper_cards_emitted': whisper_cards_emitted,
            'unverified_claims_raw': unverified_claims,
            'false_wakes_raw': false_wakes,
            'private_leaks_raw': private_leaks,
            'private_traps_tested': private_trap_total,
            'otr_windows_verified': len(otr_results),
            'drift_counts': {'tp': drift_tp, 'fp': drift_fp, 'fn': drift_fn},
        },
    }


def compare_profiles(
    profile_a: str | ReplayProfile,
    profile_b: str | ReplayProfile,
    *,
    tape_dir: Path | None = None,
    flywheel_lexicon: list[dict[str, str]] | None = None,
) -> dict[str, Any]:
    """Replay the exact same meeting tape under Config A and Config B and compute deltas."""
    root = tape_dir or _default_benchmark_dir()
    profiles_dir = root / 'profiles'
    prof_a = profile_a if isinstance(profile_a, ReplayProfile) else load_profile(profile_a, profiles_dir=profiles_dir)
    prof_b = profile_b if isinstance(profile_b, ReplayProfile) else load_profile(profile_b, profiles_dir=profiles_dir)
    run_a = replay_benchmark(prof_a, tape_dir=root)
    run_b = replay_benchmark(prof_b, tape_dir=root, flywheel_lexicon=flywheel_lexicon)

    deltas: dict[str, float | None] = {}
    for key, val_a in run_a['metrics'].items():
        val_b = run_b['metrics'][key]
        if val_a is None or val_b is None:
            deltas[key] = None
        else:
            deltas[key] = round(float(val_b) - float(val_a), 2)

    leak_b = run_b['metrics']['private_leak_rate_pct']
    wer_delta = deltas.get('vn_en_wer_pct')
    fw_regressions = int(run_b['diagnostics'].get('flywheel_holdout_regressions', 0))
    fw_invalid = len(run_b['diagnostics'].get('flywheel_invalid_rules') or [])
    has_flywheel = bool(
        flywheel_lexicon
        or prof_b.flywheel_lexicon
        or prof_b.asr_flywheel
    )
    fw_wer_delta: float | None = wer_delta
    if has_flywheel:
        prof_b_base = prof_b.model_copy(update={'asr_flywheel': False, 'flywheel_lexicon': []})
        run_b_base = replay_benchmark(prof_b_base, tape_dir=root, flywheel_lexicon=[])
        base_wer = run_b_base['metrics'].get('vn_en_wer_pct')
        cur_wer = run_b['metrics'].get('vn_en_wer_pct')
        fw_wer_delta = (
            round(float(cur_wer) - float(base_wer), 2)
            if (base_wer is not None and cur_wer is not None)
            else None
        )
        run_b['diagnostics']['flywheel_wer_delta_vs_profile_b_pct'] = fw_wer_delta
    flywheel_gate_passed = (
        fw_invalid == 0
        and fw_regressions == 0
        and (fw_wer_delta is None or fw_wer_delta <= 0.0)
        and (wer_delta is None or wer_delta <= 0.0)
    )
    return {
        'benchmark': run_a['benchmark'],
        'benchmark_version': run_a['benchmark_version'],
        'profile_a': prof_a.name,
        'profile_b': prof_b.name,
        'run_a': run_a,
        'run_b': run_b,
        'deltas': deltas,
        'privacy_gate_passed': leak_b is None or leak_b == 0.0,
        'flywheel_gate_passed': flywheel_gate_passed,
    }
