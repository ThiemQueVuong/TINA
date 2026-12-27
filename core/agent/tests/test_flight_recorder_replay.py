"""Tests for Pillar 3: Glass-Box Voice Flight Recorder & VN-EN Code-Switching Benchmark v1."""
from __future__ import annotations

from pathlib import Path

from eval.replay.ablation import render_ablation_markdown
from eval.replay.engine import compare_profiles
from eval.replay.cli import main as replay_cli_main


def test_sovereign_beats_baseline_across_all_signature_metrics_with_zero_private_leak():
    comp = compare_profiles('baseline', 'sovereign')
    m_base = comp['run_a']['metrics']
    m_sov = comp['run_b']['metrics']

    # VN-EN Code-Switching WER & tech term accuracy improve via ASR repair + CSRC slew
    assert m_sov['vn_en_wer_pct'] < m_base['vn_en_wer_pct']
    assert m_sov['code_switch_term_accuracy_pct'] > m_base['code_switch_term_accuracy_pct']
    assert m_sov['csrc_speaker_attribution_pct'] > m_base['csrc_speaker_attribution_pct']

    # Diacritic-folded Echo Shield + calibrated KWS/VAD slash false wakes to 0 while keeping 100% true recall
    assert m_sov['false_wake_per_10m'] < m_base['false_wake_per_10m']
    assert m_sov['false_wake_per_10m'] == 0.0
    assert m_sov['true_wake_recall_pct'] == 100.0

    # Smart-Turn + lock-free VieNeu TTS drain slash barge-in and E2E latency
    assert m_sov['barge_in_p95_ms'] < m_base['barge_in_p95_ms']
    assert m_sov['e2e_p95_ms'] < m_base['e2e_p95_ms']

    # Hybrid RRF + strict citation verifier + Dual-Channel Firewall achieve 100% citation accuracy & 0% leak
    assert m_sov['citation_accuracy_pct'] > m_base['citation_accuracy_pct']
    assert m_base['private_leak_rate_pct'] > 0.0
    assert m_sov['private_leak_rate_pct'] == 0.0
    assert comp['privacy_gate_passed'] is True

    # Off-the-Record RAM gate achieves 100% redaction integrity
    assert m_base['off_the_record_integrity_pct'] == 0.0
    assert m_sov['off_the_record_integrity_pct'] == 100.0

    # Cross-platform Decision Drift Guardrails eliminate false positives on hypotheticals
    assert m_sov['decision_drift_f1_pct'] > m_base['decision_drift_f1_pct']
    assert m_sov['decision_drift_f1_pct'] == 100.0

    # Markdown ablation table renders cleanly
    md = render_ablation_markdown(comp)
    assert 'Private Leak Rate' in md
    assert 'PASS (0.0%)' in md
    assert 'VN–EN Code-Switching WER' in md


def test_component_ablations_isolate_each_engineering_layer(tmp_path: Path):
    # Disabling Echo Shield alone increases false wakes
    echo_ablation = compare_profiles('no_echo_shield', 'sovereign')
    assert echo_ablation['run_a']['metrics']['false_wake_per_10m'] > echo_ablation['run_b']['metrics']['false_wake_per_10m']

    # Disabling Dual-Channel Firewall alone causes private leaks
    fw_ablation = compare_profiles('no_firewall', 'sovereign')
    assert fw_ablation['run_a']['metrics']['private_leak_rate_pct'] > 0.0
    assert fw_ablation['run_b']['metrics']['private_leak_rate_pct'] == 0.0

    # CLI writes both comparison.json and ablation.md and enforces --strict-privacy
    out_dir = tmp_path / 'replay-out'
    rc = replay_cli_main(['--compare', 'baseline', 'sovereign', '--out', str(out_dir), '--strict-privacy'])
    assert rc == 0
    assert (out_dir / 'comparison.json').is_file()
    assert (out_dir / 'ablation.md').is_file()


def test_benchmark_v1_uses_canonical_workspace_paths_and_captured_signal_tape():
    import json

    repo_root = Path(__file__).resolve().parents[3]
    bench_dir = repo_root / 'benchmarks' / 'vn-en-meeting-v1'
    signal_tape = bench_dir / 'tape.captured-signal.jsonl'
    assert signal_tape.is_file()

    manifest = json.loads((bench_dir / 'manifest.json').read_text(encoding='utf-8'))
    assert manifest.get('signal_tape') == 'tape.captured-signal.jsonl'

    allowed_roots = {'kg', 'wiki', 'notes', 'docs', 'sources', 'concepts'}
    for case in manifest['qa_and_firewall_cases']:
        for path in [
            *(case.get('policy', {}).get('documents') or []),
            *(case.get('policy', {}).get('private_documents') or []),
            *[s.get('path') for s in case.get('sources', []) if s.get('path')],
            case.get('expected_public_path'),
        ]:
            if not path:
                continue
            top = Path(path).parts[0]
            assert path == 'README.md' or top in allowed_roots, f'Non-canonical benchmark path: {path}'

    comp = compare_profiles('baseline', 'sovereign', tape_dir=bench_dir)
    cap = comp['run_b']['diagnostics']['capture_summary']
    assert cap['source_mode'] == 'benchmark_manifest'
    assert cap['signal_frames'] > 0
    assert cap['csrc_hints'] > 0


def test_raw_bot_capture_directory_replays_without_manifest(tmp_path: Path):
    import json

    raw_dir = tmp_path / 'raw-bot-session-42'
    raw_dir.mkdir()

    # 1. Raw *.captured-signal.jsonl with header, CSRC, clock drift, and frames
    (raw_dir / 'session-42.captured-signal.jsonl').write_text(
        '\n'.join([
            json.dumps({
                'type': 'captured_signal_header',
                'v': 1,
                'platform': 'teams',
                'native_meeting_id': 'live-meeting-42',
                'language': 'vi',
                'lane': 'mixed',
                'sample_rate': 16000,
                'started_at': '2026-12-20T10:00:00.000Z',
            }),
            json.dumps({'type': 'hint', 't': 1797760801000, 'name': 'Nam', 'csrc': 2001, 'isEnd': False, 'lane': 'mixed'}),
            json.dumps({'seq': 0, 'ts': 1797760801000, 'speakerIndex': 0, 'speakerName': 'Nam', 'csrc': 2001, 'pcm_len': 3200, 'rms': 0.06, 'clock_drift_ms': 14.5, 'lane': 'mixed'}),
            json.dumps({'type': 'hint', 't': 1797760861000, 'name': 'Lan', 'csrc': 2002, 'isEnd': False, 'lane': 'mixed'}),
            json.dumps({'seq': 1, 'ts': 1797760861000, 'speakerIndex': 1, 'speakerName': 'Lan', 'csrc': 2002, 'pcm_len': 3200, 'rms': 0.07, 'clock_drift_ms': 12.2, 'lane': 'mixed'}),
        ]) + '\n',
        encoding='utf-8',
    )

    # 2. Raw *.stt.jsonl in production wrapTranscribeWithTap format
    (raw_dir / 'session-42.stt.jsonl').write_text(
        '\n'.join([
            json.dumps({
                'at': '2026-12-20T10:00:01.000Z',
                'ms': 240,
                'pcm_len': 32000,
                'prompt_len': 0,
                'ok': True,
                'text': 'TINA ơi, so sánh latency giữa PostgreSQL và Redis trên staging',
                'language': 'vi',
                'duration': 2.0,
                'segments': 1,
            }),
            json.dumps({
                'at': '2026-12-20T10:01:01.000Z',
                'ms': 210,
                'pcm_len': 28000,
                'prompt_len': 0,
                'ok': True,
                'text': 'Mình cần deploy API v2 trước thứ Sáu',
                'language': 'vi',
                'duration': 1.8,
                'segments': 1,
            }),
        ]) + '\n',
        encoding='utf-8',
    )

    # 3. Raw *.botlog.txt containing real voice_timing JSON lines + ordinary log lines
    (raw_dir / 'session-42.botlog.txt').write_text(
        '\n'.join([
            '[bot] joined teams room live-meeting-42',
            '[bot] ' + json.dumps({
                'type': 'voice_timing',
                'request_id': 'req-1',
                'channel': 'teams',
                'stage': 'answer_playback_started',
                'outcome': 'completed',
                'stages_at_ms': {'speech_end': 1797760802000, 'answer_playback_started': 1797760803100},
                'durations_ms': {'vad': 82, 'asr_request': 240, 'answer_service': 470, 'answer_first_pcm': 155},
            }),
            '[bot] ' + json.dumps({
                'type': 'voice_timing',
                'request_id': 'req-2',
                'channel': 'teams',
                'stage': 'barge_in_cut',
                'outcome': 'barge_in_cancelled',
                'stages_at_ms': {'speech_end': 1797760862000, 'vad_detected': 1797760862135},
                'durations_ms': {'vad': 135, 'asr_request': 210, 'answer_service': 430, 'answer_first_pcm': 150},
            }),
        ]) + '\n',
        encoding='utf-8',
    )

    comp = compare_profiles('baseline', 'sovereign', tape_dir=raw_dir)
    assert comp['benchmark'] == 'live-meeting-42'
    assert comp['privacy_gate_passed'] is True
    diag = comp['run_b']['diagnostics']
    assert diag['source_mode'] == 'raw_bot_capture'
    assert diag['capture_summary']['signal_frames'] == 2
    assert diag['capture_summary']['csrc_hints'] == 2
    assert diag['capture_summary']['voice_timing_turns'] == 2
    assert comp['run_b']['metrics']['e2e_p95_ms'] < comp['run_a']['metrics']['e2e_p95_ms']
    assert comp['run_b']['metrics']['barge_in_p95_ms'] < comp['run_a']['metrics']['barge_in_p95_ms']
    assert comp['run_b']['metrics']['csrc_speaker_attribution_pct'] > comp['run_a']['metrics']['csrc_speaker_attribution_pct']


def test_tina_cli_replay_dry_run_and_json_envelope_compliance(tmp_path: Path, monkeypatch):
    import importlib.util
    import io
    import json

    repo_root = Path(__file__).resolve().parents[3]
    tina_py = repo_root / 'deploy' / 'compose' / 'bin' / 'tina.py'
    spec = importlib.util.spec_from_file_location('tina_cli_replay_test', tina_py)
    tina_cli = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tina_cli)

    # IMPACTS must stay strictly ASCII
    assert all(value.isascii() for value in tina_cli.IMPACTS.values())

    # 1. --dry-run --json returns standard envelope without executing or creating --out
    dry_out = tmp_path / 'never-created'
    stdout = io.StringIO()
    monkeypatch.setattr(tina_cli.sys, 'stdout', stdout)
    rc = tina_cli.main([
        'replay',
        '--dry-run',
        '--tape',
        str(repo_root / 'benchmarks' / 'vn-en-meeting-v1'),
        '--out',
        str(dry_out),
        '--json',
    ])
    assert rc == 0
    assert not dry_out.exists()
    dry_env = json.loads(stdout.getvalue())
    assert dry_env['ok'] is True
    assert dry_env['meta']['schema_version'] == '1'
    assert dry_env['meta']['cli_version'] == tina_cli.VERSION
    assert dry_env['data']['dry_run'] is True
    assert dry_env['data']['will_write'] is False

    # 2. replay --json wraps comparison result in standard {ok, data, meta} envelope
    stdout = io.StringIO()
    monkeypatch.setattr(tina_cli.sys, 'stdout', stdout)
    rc = tina_cli.main([
        'replay',
        '--tape',
        str(repo_root / 'benchmarks' / 'vn-en-meeting-v1'),
        '--json',
    ])
    assert rc == 0
    run_env = json.loads(stdout.getvalue())
    assert run_env['ok'] is True
    assert run_env['meta']['schema_version'] == '1'
    assert run_env['data']['benchmark'] == 'vn-en-meeting-v1'
    assert run_env['data']['privacy_gate_passed'] is True
    assert run_env['data']['run_b']['metrics']['private_leak_rate_pct'] == 0.0

    # 3. --strict-privacy violation emits structured {ok: false, error, data, meta} envelope
    stdout = io.StringIO()
    monkeypatch.setattr(tina_cli.sys, 'stdout', stdout)
    rc = tina_cli.main([
        'replay',
        '--compare',
        'sovereign',
        'baseline',
        '--tape',
        str(repo_root / 'benchmarks' / 'vn-en-meeting-v1'),
        '--strict-privacy',
        '--json',
    ])
    assert rc == 1
    err_env = json.loads(stdout.getvalue())
    assert err_env['ok'] is False
    assert err_env['error']['code'] == 'privacy_gate_failed'
    assert err_env['data']['privacy_gate_passed'] is False
    assert err_env['meta']['schema_version'] == '1'


def test_unannotated_raw_capture_reports_na_wer_and_ablation_marks_measured_vs_modeled(tmp_path: Path):
    import json

    raw_dir = tmp_path / 'raw-unannotated'
    raw_dir.mkdir()
    (raw_dir / 's1.captured-signal.jsonl').write_text(
        json.dumps({'type': 'captured_signal_header', 'v': 1, 'platform': 'google_meet', 'native_meeting_id': 'unann-1'}) + '\n'
        + json.dumps({'seq': 0, 'ts': 1797760801000, 'speakerIndex': 0, 'speakerName': 'Nam', 'pcm_len': 3200, 'rms': 0.05, 'clock_drift_ms': 0.0, 'lane': 'mixed'}) + '\n',
        encoding='utf-8',
    )
    (raw_dir / 's1.stt.jsonl').write_text(
        json.dumps({'at': '2026-12-20T10:00:01.000Z', 'ms': 200, 'pcm_len': 16000, 'prompt_len': 0, 'ok': True, 'text': 'TINA ơi kiểm tra staging giúp mình', 'language': 'vi', 'duration': 1.0, 'segments': 1}) + '\n',
        encoding='utf-8',
    )
    comp = compare_profiles('baseline', 'sovereign', tape_dir=raw_dir)
    # Without ground-truth references, WER must honestly be None (never fabricated 0.0%)
    assert comp['run_b']['metrics']['vn_en_wer_pct'] is None
    assert comp['deltas']['vn_en_wer_pct'] is None
    # With 0.0 ms clock drift, naive attribution must NOT fabricate idx%2 errors
    assert comp['run_a']['metrics']['csrc_speaker_attribution_pct'] == 100.0
    md = render_ablation_markdown(comp)
    assert '| Kind |' in md
    assert '| Measured |' in md
    assert '| Modeled |' in md
    assert 'unannotated' in md
    # Raw capture with 0 QA traps / 0 OTR / 0 drift / 0 voice_timing MUST NOT fabricate synthetic scores
    m_b = comp['run_b']['metrics']
    assert m_b['private_leak_rate_pct'] is None
    assert m_b['off_the_record_integrity_pct'] is None
    assert m_b['decision_drift_f1_pct'] is None
    assert m_b['e2e_p95_ms'] is None
    assert m_b['false_wake_per_10m'] is None
    assert 'N/A (0 traps — unannotated)' in md


def test_sovereign_beats_vector_only_honestly_and_cli_handles_missing_tape(tmp_path: Path, monkeypatch):
    import importlib.util
    import io
    import json

    # 1. Sovereign Hybrid+Rerank honestly outperforms vector_only on Retrieval Hit@3 & Citation Accuracy
    comp = compare_profiles('vector_only', 'sovereign')
    m_vec = comp['run_a']['metrics']
    m_sov = comp['run_b']['metrics']
    assert m_sov['retrieval_hit_at_3_pct'] > m_vec['retrieval_hit_at_3_pct']
    assert m_sov['citation_accuracy_pct'] > m_vec['citation_accuracy_pct']
    assert m_sov['retrieval_hit_at_3_pct'] == 100.0
    assert m_vec['retrieval_hit_at_3_pct'] == 80.0

    # 2. Honest provenance labels: OTR and CSRC are marked Modeled, Retrieval Hit@3 is Measured
    md = render_ablation_markdown(comp)
    assert '| CSRC Speaker Attribution | Modeled |' in md
    assert '| Off-the-Record Redaction Integrity | Modeled |' in md
    assert '| Retrieval Hit@3 (Hybrid vs Dense) | Measured |' in md

    # 3. Missing --tape returns structured CliError JSON envelope (no uncaught traceback)
    repo_root = Path(__file__).resolve().parents[3]
    tina_py = repo_root / 'deploy' / 'compose' / 'bin' / 'tina.py'
    spec = importlib.util.spec_from_file_location('tina_cli_replay_err_test', tina_py)
    tina_cli = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tina_cli)
    stdout = io.StringIO()
    monkeypatch.setattr(tina_cli.sys, 'stdout', stdout)
    rc = tina_cli.main(['replay', '--tape', str(tmp_path / 'does-not-exist'), '--json'])
    assert rc == 1
    env = json.loads(stdout.getvalue())
    assert env['ok'] is False
    assert env['error']['code'] == 'replay_invalid_input'
