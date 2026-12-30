"""End-to-end tests for Closed-Loop Domain ASR Flywheel (#3).

Covers:
  1. Harvesting ``(heard -> canonical)`` pairs from canonical ``transcript_edits`` while strictly
     quarantining Off-the-Record / restored / numeric-only / stopword / secret edits.
  2. Fail-closed Replay Verification Gate (real WER drop + term recall improvement + 0 regressions
     on negative Vietnamese-English holdouts; blocks false-positive rules).
  3. Deterministic <1ms ``apply_learned_asr_lexicon``, dynamic ``voice_asr_repair`` gate & prompt,
     and BM25 ``voice_lexical.merge_learned_aliases`` retrieval boost without quote mutation.
  4. Owner-scoped SQLite store + FastAPI routes (``/status``, ``/harvest``, ``/evaluate``,
     ``/promote``, ``/reject``, ``/rollback``) with ``Cache-Control: no-store``, Word List sync,
     and canonical-only VieGem KenLM token extraction.
  5. Glass-Box Flight Recorder CLI & ``tina.py replay --flywheel-lexicon --strict-flywheel``.
"""
from __future__ import annotations

from copy import deepcopy
import importlib.util
import io
import json
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
import pytest

from control_plane.asr_flywheel import register_asr_flywheel
from eval.replay.ablation import render_ablation_markdown
from eval.replay.cli import main as replay_cli_main
from eval.replay.engine import compare_profiles
from shared.asr_flywheel import (
    evaluate_flywheel_candidates,
    extract_canonical_kenlm_tokens,
    extract_correction_candidates,
    validate_flywheel_rule,
)
from shared.voice_asr_repair import (
    apply_learned_asr_lexicon,
    build_asr_repair_system_prompt,
    parse_glossary_mapping,
    should_repair_question,
)
from shared.voice_knowledge import voice_sources
from shared.voice_lexical import DEFAULT_DOMAIN, merge_learned_aliases


def _sample_canonical_doc(meeting_id: int = 42) -> dict:
    return {
        'version': 'transcript-document.v1',
        'meeting_id': meeting_id,
        'status': 'completed',
        'segments': [
            {
                'segment_id': 'seg-1',
                'speaker': 'Nam',
                'raw_text': 'Anh Nam kiểm tra lại kê tám ét với vây ki trên staging nhé.',
                'text': 'Anh Nam kiểm tra lại K8s với Valkey trên staging nhé.',
                'revision': 1,
                'history': [{'revision': 1, 'kind': 'manual', 'text': 'Anh Nam kiểm tra lại K8s với Valkey trên staging nhé.'}],
            },
            {
                'segment_id': 'seg-2',
                'speaker': 'Lan',
                'raw_text': 'Bên phít cô yêu cầu chạy vây ki cụm riêng cho khách hàng.',
                'text': 'Bên Fisco yêu cầu chạy Valkey cụm riêng cho khách hàng.',
                'revision': 1,
                'history': [{'revision': 1, 'kind': 'manual', 'text': 'Bên Fisco yêu cầu chạy Valkey cụm riêng cho khách hàng.'}],
            },
            # Off-the-Record segment MUST NEVER be harvested even if it had a manual edit earlier.
            {
                'segment_id': 'seg-otr',
                'speaker': 'CFO',
                'raw_text': '[10:01–10:02 · Redacted off-the-record]',
                'text': '[10:01–10:02 · Redacted off-the-record]',
                'revision': 2,
                'history': [
                    {'revision': 1, 'kind': 'manual', 'text': '[10:01–10:02 · Redacted off-the-record]'},
                    {'revision': 2, 'kind': 'off_the_record', 'text': '[10:01–10:02 · Redacted off-the-record]'},
                ],
            },
            # Restored segment (reverted back to raw) MUST NOT be harvested.
            {
                'segment_id': 'seg-restored',
                'speaker': 'Minh',
                'raw_text': 'Kiểm tra lại bản nháp này nhé.',
                'text': 'Kiểm tra lại bản nháp này nhé.',
                'revision': 2,
                'history': [
                    {'revision': 1, 'kind': 'manual', 'text': 'Kiểm tra lại KubeFlow này nhé.'},
                    {'revision': 2, 'kind': 'restore', 'text': 'Kiểm tra lại bản nháp này nhé.'},
                ],
            },
            # Pure numeric factual edit MUST NOT be harvested as ASR vocabulary.
            {
                'segment_id': 'seg-num',
                'speaker': 'PM',
                'raw_text': 'Ngân sách quý này là 200 triệu đồng.',
                'text': 'Ngân sách quý này là 350 triệu đồng.',
                'revision': 1,
                'history': [{'revision': 1, 'kind': 'manual', 'text': 'Ngân sách quý này là 350 triệu đồng.'}],
            },
            # Negation flip edit MUST NOT be harvested.
            {
                'segment_id': 'seg-neg',
                'speaker': 'PM',
                'raw_text': 'Hệ thống không bật tính năng đó đâu.',
                'text': 'Hệ thống đã bật tính năng đó đâu.',
                'revision': 1,
                'history': [{'revision': 1, 'kind': 'manual', 'text': 'Hệ thống đã bật tính năng đó đâu.'}],
            },
            # Automated machine refinement without human verification MUST NOT enter Flywheel.
            {
                'segment_id': 'seg-refine-only',
                'speaker': 'PM',
                'raw_text': 'Bên zed ta kiểm tra cụm rồi nhé.',
                'text': 'Bên ZetaAI kiểm tra cụm rồi nhé.',
                'revision': 1,
                'history': [{'revision': 1, 'kind': 'refinement', 'text': 'Bên ZetaAI kiểm tra cụm rồi nhé.'}],
            },
        ],
    }


def test_harvest_extracts_clean_domain_pairs_and_quarantines_otr_numeric_and_negation():
    harvested = extract_correction_candidates(_sample_canonical_doc(42))
    assert harvested['meeting_id'] == 42
    assert harvested['skipped_otr_segments'] == 1

    pairs = {(c['heard'], c['canonical']): c for c in harvested['candidates']}
    assert ('kê tám ét', 'K8s') in pairs
    assert ('vây ki', 'Valkey') in pairs
    assert ('phít cô', 'Fisco') in pairs
    assert ('zed ta', 'ZetaAI') not in pairs
    assert pairs[('vây ki', 'Valkey')]['occurrences'] == 2
    assert pairs[('kê tám ét', 'K8s')]['kenlm_tokens'] == ['k8s']
    assert pairs[('vây ki', 'Valkey')]['kenlm_tokens'] == ['valkey']
    assert pairs[('phít cô', 'Fisco')]['kenlm_tokens'] == ['fisco']

    # Quarantine assertions
    all_heard = {c['heard'].lower() for c in harvested['candidates']}
    assert '200' not in all_heard
    assert 'không' not in all_heard
    assert not any('redacted' in h for h in all_heard)

    # Dense multi-garble Vietnamese-to-acronym sentence still harvests cleanly,
    # whereas a wholesale sentence rewrite with 0 anchor words is rejected.
    dense_doc = {
        'meeting_id': 43,
        'segments': [
            {
                'segment_id': 'd1',
                'raw_text': 'Chạy kê tám ét và vây ki cho phít cô',
                'text': 'Chạy K8s và Valkey cho Fisco',
                'history': [{'revision': 1, 'kind': 'manual', 'text': 'Chạy K8s và Valkey cho Fisco'}],
            },
            {
                'segment_id': 'd2',
                'raw_text': 'Hôm nay họp dự án mới rất hiệu quả',
                'text': 'Ngày mai nhóm thiết kế sẽ bàn giao file',
                'history': [{'revision': 1, 'kind': 'manual', 'text': 'Ngày mai nhóm thiết kế sẽ bàn giao file'}],
            },
        ],
    }
    dense_res = extract_correction_candidates(dense_doc)
    dense_pairs = {(c['heard'], c['canonical']) for c in dense_res['candidates']}
    assert dense_pairs == {('kê tám ét', 'K8s'), ('vây ki', 'Valkey'), ('phít cô', 'Fisco')}


def test_safety_validator_rejects_stopwords_numbers_secrets_and_negations():
    assert validate_flywheel_rule('kê tám ét', 'K8s')[0] is True
    assert validate_flywheel_rule('vây ki', 'Valkey')[0] is True

    for bad_h, bad_c in [
        ('red', 'Redis'),                 # ambiguous common word
        ('anh', 'Ann'),                   # Vietnamese common syllable
        ('và của', 'Docker'),             # stopword-only span
        ('200', '300'),                   # numeric only
        ('không bật', 'đã bật'),          # negation mismatch
        ('token sk-abcdefgh12345', 'API'),# secret pattern
        ('http://evil.test', 'API'),      # URL
        ('a -> b', 'K8s'),                # arrow injection
        ('Valkey', 'valkey'),             # identical case-only
    ]:
        ok, reason, _, _ = validate_flywheel_rule(bad_h, bad_c)
        assert ok is False, f'Expected rejection for {bad_h!r} -> {bad_c!r}, got ok=True'
        assert reason is not None


def test_canonical_kenlm_extraction_never_leaks_misheard_lhs_and_keeps_3char_targets():
    tokens = extract_canonical_kenlm_tokens([
        'kê tám ét -> K8s',
        'vây ki => Valkey',
        'Ti na → TINA',
        'redis -> Valkey',
        'ây pi ai -> API',
        'phít cô -> Fisco',
        'một hai -> CI/CD',
    ])
    assert tokens == ['api', 'fisco', 'k8s', 'valkey']
    assert 'redis' not in tokens
    assert 'tina' not in tokens


def test_replay_gate_passes_valid_domain_rules_and_blocks_holdout_regressions():
    harvested = extract_correction_candidates(_sample_canonical_doc(42))
    result = evaluate_flywheel_candidates(
        harvested['candidates'],
        utterances=harvested['paired_utterances'],
    )
    assert result['passed'] is True
    assert result['block_reasons'] == []
    m = result['metrics']
    assert m['regressions'] == 0
    assert m['holdout_regressions'] == 0
    assert m['wer_before_pct'] is not None and m['wer_after_pct'] is not None
    assert m['wer_after_pct'] < m['wer_before_pct']
    assert m['wer_delta_pct'] < 0.0
    assert m['term_accuracy_before_pct'] == 0.0
    assert m['term_accuracy_after_pct'] == 100.0
    assert len(result['sha256_receipt']) == 64

    # Adversarial rule that would corrupt clean Vietnamese holdout ("Lịch công tác tuần sau ở Hà Nội")
    bad_eval = evaluate_flywheel_candidates(
        [{'heard': 'công tác', 'canonical': 'tóm tắt'}],
        utterances=[{'raw_text': 'công tác giúp tôi cuộc họp này', 'corrected_text': 'tóm tắt giúp tôi cuộc họp này'}],
    )
    assert bad_eval['passed'] is False
    assert bad_eval['metrics']['holdout_regressions'] >= 1
    assert any('holdout_regression' in r for r in bad_eval['block_reasons'])


def test_deterministic_lexicon_rewrite_dynamic_prompt_and_bm25_alias_boost():
    rules = [
        {'heard': 'kê tám ét', 'canonical': 'K8s'},
        {'heard': 'vây ki', 'canonical': 'Valkey'},
        {'heard': 'phít cô', 'canonical': 'Fisco'},
    ]
    assert parse_glossary_mapping('vây ki -> Valkey') == ('vây ki', 'Valkey')
    assert parse_glossary_mapping('Valkey') == (None, 'Valkey')

    rewritten, applied = apply_learned_asr_lexicon(
        'Bên phít cô kiểm tra lại kê tám ét với vây ki chưa?',
        rules,
    )
    assert rewritten == 'Bên Fisco kiểm tra lại K8s với Valkey chưa?'
    assert len(applied) == 3

    # Non-cascading check: rule A output ('Alpha') must NOT trigger rule B ('Alpha' -> 'Beta')
    nc_out, nc_applied = apply_learned_asr_lexicon(
        'Kiểm tra cụm zulu trên server nhé.',
        [{'heard': 'zulu', 'canonical': 'Alpha'}, {'heard': 'Alpha', 'canonical': 'Beta'}],
    )
    assert nc_out == 'Kiểm tra cụm Alpha trên server nhé.'
    assert len(nc_applied) == 1

    # Dynamic heuristic gate & prompt enrichment
    assert should_repair_question('hệ thống vây ki đang chạy thế nào', learned_rules=rules) is True
    assert should_repair_question('so sánh giữa Fisco và xyz123', extra_glossary=['Fisco']) is True
    prompt = build_asr_repair_system_prompt(
        extra_glossary=['phít cô -> Fisco', 'Valkey', '```bad```'],
        learned_rules=rules,
    )
    assert 'Fisco' in prompt and 'Valkey' in prompt and '"kê tám ét" -> "K8s"' in prompt
    assert '```bad```' not in prompt

    # Layer 1 BM25 retrieval boost on unedited old transcript WITHOUT mutating original quote!
    rows = [
        {
            'key': 's-old',
            'fingerprint': 's-old',
            'kind': 'transcript',
            'quote': 'Nam bảo bên phít cô chạy vây ki rất ổn định.',
            'meeting_id': 7,
            'speaker_id': 's1',
            'revision': 0,
            'start_ms': 1000,
            'end_ms': 3000,
        },
        {
            'key': 's-noise',
            'fingerprint': 's-noise',
            'kind': 'transcript',
            'quote': 'Trưa nay ăn phở hay bún chả?',
            'meeting_id': 7,
            'speaker_id': 's2',
            'revision': 0,
            'start_ms': 4000,
            'end_ms': 5000,
        },
    ]
    before = deepcopy(rows)
    merged_dict = merge_learned_aliases(DEFAULT_DOMAIN, rules)
    selected, _ = voice_sources(rows, 'Fisco chạy Valkey ổn định không?', [], 0, dictionary=merged_dict)
    assert selected and selected[0]['key'] == 's-old'
    assert selected[0]['quote'] == before[0]['quote']
    assert rows == before


class _FakeGlossaryStore:
    """Platform-independent double matching TranslationStore glossary methods on Windows."""

    def __init__(self) -> None:
        self._terms: dict[str, list[str]] = {}

    def get_glossary(self, owner: str) -> tuple[list[str], float | None]:
        return list(self._terms.get(owner, [])), 1.0 if owner in self._terms else None

    def save_glossary(self, owner: str, raw: list[str] | str | None) -> tuple[list[str], float]:
        from shared.translation_prompt import normalize_glossary_terms
        terms = normalize_glossary_terms(raw)
        self._terms[owner] = terms
        return list(terms), 2.0

    def add_glossary_terms(self, owner: str, raw: list[str] | str | None) -> tuple[list[str], float, int]:
        from shared.translation_prompt import normalize_glossary_terms
        existing = self._terms.get(owner, [])
        merged = normalize_glossary_terms(existing + normalize_glossary_terms(raw))
        added = max(0, len(merged) - len(existing))
        self._terms[owner] = merged
        return list(merged), 2.0, added


def test_flywheel_fastapi_end_to_end_harvest_promote_rollback_and_isolation(tmp_path: Path):
    app = FastAPI()
    try:
        from control_plane.meeting_translation import TranslationStore
        translation_store = TranslationStore(tmp_path / '.meeting-translations' / 'translations.sqlite3')
    except ModuleNotFoundError:
        translation_store = _FakeGlossaryStore()
    sync_calls: list[str] = []

    def _subject(req: Request) -> str:
        return req.headers.get('x-user-id', 'alice')

    def _fetch_canonical(subject: str, mid: int) -> dict:
        assert mid == 42
        return _sample_canonical_doc(mid)

    store = register_asr_flywheel(
        app,
        _subject,
        tmp_path,
        'http://meeting-api:8080',
        translation_store=translation_store,
        on_lexicon_change=lambda subj: sync_calls.append(subj),
        last_viegem_sync_lookup=lambda subj: 1700000000.0 if subj in sync_calls else None,
        canonical_fetcher=_fetch_canonical,
    )
    client = TestClient(app)
    alice_h = {'x-user-id': 'alice'}
    bob_h = {'x-user-id': 'bob'}

    # 1. Harvest from meeting 42
    r_harv = client.post('/api/asr-flywheel/harvest', headers=alice_h, json={'meeting_id': 42})
    assert r_harv.status_code == 200
    assert 'no-store' in r_harv.headers.get('cache-control', '').lower()
    harv_body = r_harv.json()
    assert harv_body['skipped_otr_segments'] == 1
    assert len(harv_body['candidates']) == 3
    assert harv_body['evaluation']['passed'] is True
    assert harv_body['evaluation']['metrics']['wer_delta_pct'] < 0.0

    # 2. Tenant isolation: Bob sees zero rules and gets 404 trying to promote Alice's rule
    r_bob = client.get('/api/asr-flywheel/status', headers=bob_h)
    assert r_bob.status_code == 200 and r_bob.json()['candidates'] == []
    first_id = harv_body['candidates'][0]['id']
    assert client.post('/api/asr-flywheel/promote', headers=bob_h, json={'rule_ids': [first_id]}).status_code == 404

    # 3. Replay Gate blocks unsafe manual promotion (422)
    r_bad = client.post('/api/asr-flywheel/promote', headers=alice_h, json={'heard': 'công tác', 'canonical': 'tóm tắt'})
    assert r_bad.status_code == 422

    # 4. Promote all 3 verified candidates -> syncs Word List + triggers VieGem KenLM sync
    all_ids = [c['id'] for c in harv_body['candidates']]
    r_prom = client.post('/api/asr-flywheel/promote', headers=alice_h, json={'rule_ids': all_ids})
    assert r_prom.status_code == 200
    assert 'no-store' in r_prom.headers.get('cache-control', '').lower()
    prom_body = r_prom.json()
    assert prom_body['version'] == 1
    assert prom_body['glossary_synced'] is True
    assert prom_body['viegem_sync_enqueued'] is True
    assert sync_calls == ['alice']

    glossary_terms, _ = translation_store.get_glossary('alice')
    assert any('Valkey' in t for t in glossary_terms)
    assert any('K8s' in t for t in glossary_terms)

    active_rules, ver = store.active_lexicon('alice')
    assert ver == 1 and len(active_rules) == 3

    # 5. Status reflects promoted rules, KenLM tokens, and WER improvement
    r_stat = client.get('/api/asr-flywheel/status', headers=alice_h)
    assert r_stat.status_code == 200
    stat = r_stat.json()
    assert stat['summary']['promoted_count'] == 3
    assert stat['summary']['kenlm_tokens'] == ['fisco', 'k8s', 'valkey']
    assert stat['summary']['last_wer_delta_pct'] < 0.0
    assert stat['summary']['last_viegem_sync_at'] == 1700000000.0

    # 6. Rollback 1 rule -> removes from active lexicon & Word List and re-syncs VieGem
    valkey_rule = next(r for r in prom_body['promoted'] if r['canonical'] == 'Valkey')
    r_rb = client.post(f"/api/asr-flywheel/rules/{valkey_rule['id']}/rollback", headers=alice_h)
    assert r_rb.status_code == 200
    assert r_rb.json()['version'] == 2
    assert r_rb.json()['glossary_updated'] is True
    assert len(sync_calls) == 2

    active_after, ver_after = store.active_lexicon('alice')
    assert ver_after == 2 and all(r['canonical'] != 'Valkey' for r in active_after)
    glossary_after, _ = translation_store.get_glossary('alice')
    assert not any('vây ki -> Valkey' == t for t in glossary_after)


def test_flight_recorder_replay_and_tina_cli_flywheel_gate(tmp_path: Path, monkeypatch):
    # Create a domain-specific tape with VN-EN code-switching errors that baseline misses
    tape_dir = tmp_path / 'domain-tape'
    tape_dir.mkdir()
    (tape_dir / 'manifest.json').write_text(
        json.dumps({
            'name': 'domain-flywheel-tape',
            'version': '1.0.0',
            'duration_minutes': 5.0,
            'stt_tape': 'tape.stt.jsonl',
            'timing_tape': 'tape.timing.jsonl',
            'qa_and_firewall_cases': [],
            'off_the_record_cases': [],
            'decision_drift_cases': {'canonical_decisions': [], 'probe_segments': []},
        }),
        encoding='utf-8',
    )
    (tape_dir / 'tape.stt.jsonl').write_text(
        '\n'.join([
            json.dumps({
                'kind': 'utterance',
                'id': 'u1',
                'raw_asr': 'Bên phít cô kiểm tra kê tám ét và vây ki trên staging',
                'reference': 'Bên Fisco kiểm tra K8s và Valkey trên staging',
                'code_switch_terms': ['Fisco', 'K8s', 'Valkey', 'staging'],
            }),
        ]) + '\n',
        encoding='utf-8',
    )
    (tape_dir / 'tape.timing.jsonl').write_text('', encoding='utf-8')

    good_lexicon = tmp_path / 'good-lexicon.json'
    good_lexicon.write_text(
        json.dumps({'rules': [
            {'heard': 'phít cô', 'canonical': 'Fisco'},
            {'heard': 'kê tám ét', 'canonical': 'K8s'},
            {'heard': 'vây ki', 'canonical': 'Valkey'},
        ]}),
        encoding='utf-8',
    )
    bad_lexicon = tmp_path / 'bad-lexicon.json'
    bad_lexicon.write_text(
        json.dumps({'rules': [{'heard': 'công tác', 'canonical': 'tóm tắt'}]}),
        encoding='utf-8',
    )

    comp = compare_profiles(
        'sovereign',
        'sovereign',
        tape_dir=tape_dir,
        flywheel_lexicon=json.loads(good_lexicon.read_text('utf-8'))['rules'],
    )
    comp_bad = compare_profiles(
        'sovereign',
        'sovereign',
        tape_dir=tape_dir,
        flywheel_lexicon=json.loads(bad_lexicon.read_text('utf-8'))['rules'],
    )
    assert comp['flywheel_gate_passed'] is True
    assert comp_bad['flywheel_gate_passed'] is False
    assert comp['run_b']['run_digest'] != comp_bad['run_b']['run_digest']
    assert comp['run_b']['run_digest'] != comp['run_a']['run_digest']
    assert comp['run_b']['metrics']['vn_en_wer_pct'] == 0.0
    assert comp['run_a']['metrics']['vn_en_wer_pct'] > 0.0
    assert comp['run_b']['metrics']['code_switch_term_accuracy_pct'] == 100.0
    assert comp['run_b']['diagnostics']['flywheel_repaired_turns'] == 1
    assert comp['run_b']['diagnostics']['repaired_asr_turns'] == 1
    assert comp['run_b']['diagnostics']['flywheel_holdout_regressions'] == 0
    md = render_ablation_markdown(comp)
    assert 'Closed-Loop ASR Flywheel' in md and 'PASS' in md

    # Whitespace-tolerant <1ms matching + standalone-number guard in merge_learned_aliases
    ws_fixed, ws_applied = apply_learned_asr_lexicon(
        'Bên  phít   cô\nkiểm tra kê   tám ét',
        json.loads(good_lexicon.read_text('utf-8'))['rules'],
    )
    assert ws_fixed == 'Bên Fisco kiểm tra K8s'
    assert len(ws_applied) == 2

    safe_merged = merge_learned_aliases(DEFAULT_DOMAIN, [
        {'heard': 'kê tám ét', 'canonical': 'K8s'},
        {'heard': 'nhóm 2', 'canonical': 'nhóm 3'},
    ])
    assert 'kê tám ét' in safe_merged.get('k8s', [])
    assert 'nhóm 3' not in safe_merged

    # CLI exit codes: 0 for clean flywheel, 4 for regressing flywheel under --strict-flywheel
    rc_ok = replay_cli_main([
        '--compare', 'sovereign', 'sovereign',
        '--tape', str(tape_dir),
        '--flywheel-lexicon', str(good_lexicon),
        '--strict-flywheel',
    ])
    assert rc_ok == 0

    rc_fail = replay_cli_main([
        '--compare', 'sovereign', 'sovereign',
        '--tape', str(tape_dir),
        '--flywheel-lexicon', str(bad_lexicon),
        '--strict-flywheel',
    ])
    assert rc_fail == 4

    # tina.py replay --dry-run --flywheel-lexicon --strict-flywheel --json envelope check
    repo_root = Path(__file__).resolve().parents[3]
    tina_py = repo_root / 'deploy' / 'compose' / 'bin' / 'tina.py'
    spec = importlib.util.spec_from_file_location('tina_cli_fw_test', tina_py)
    tina_cli = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tina_cli)

    stdout = io.StringIO()
    monkeypatch.setattr(tina_cli.sys, 'stdout', stdout)
    rc_dry = tina_cli.main([
        'replay', '--dry-run', '--json',
        '--tape', str(tape_dir),
        '--flywheel-lexicon', str(good_lexicon),
        '--strict-flywheel',
    ])
    assert rc_dry == 0
    env = json.loads(stdout.getvalue())
    assert env['ok'] is True
    assert env['data']['strict_flywheel'] is True
    assert env['data']['flywheel_lexicon'] == str(good_lexicon.resolve())


def test_asr_flywheel_audit_regressions(tmp_path: Path):
    """Deep-audit regressions: alphanumeric-digit rules, protected spans, empty-RHS glossary, strict replay, strict API models."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from control_plane.asr_flywheel import register_asr_flywheel
    from eval.replay.engine import compare_profiles
    from eval.replay.schema import load_flywheel_lexicon
    from shared.voice_asr_repair import apply_learned_asr_lexicon, parse_glossary_mapping
    from shared.voice_lexical import DEFAULT_DOMAIN, merge_learned_aliases

    # 1. Alphanumeric-digit rules (kê 8 ét -> K8s, ec 2 -> EC2, api v 2 -> API v2) work at runtime while numeric mutations remain blocked
    fixed_num, applied_num = apply_learned_asr_lexicon(
        'Kiểm tra kê 8 ét và ec 2 cho api v 2 với mã 200',
        [
            {'heard': 'kê 8 ét', 'canonical': 'K8s'},
            {'heard': 'ec 2', 'canonical': 'EC2'},
            {'heard': 'api v 2', 'canonical': 'API v2'},
            {'heard': '200', 'canonical': '300'},
            {'heard': 'kê 8 ét', 'canonical': 'K9s'},
        ],
    )
    assert fixed_num == 'Kiểm tra K8s và EC2 cho API v2 với mã 200'
    assert len(applied_num) == 3

    merged_num = merge_learned_aliases(DEFAULT_DOMAIN, [
        {'heard': 'kê 8 ét', 'canonical': 'K8s'},
        {'heard': 'ec 2', 'canonical': 'EC2'},
        {'heard': 'nhóm 2', 'canonical': 'nhóm 3'},
    ])
    assert 'kê 8 ét' in merged_num.get('k8s', [])
    assert 'ec 2' in merged_num.get('ec2', [])
    assert 'nhóm 3' not in merged_num

    # 2. Protected spans (code, URLs, emails, paths, identifiers) untouched while prose alongside URL is still repaired
    prose_with_url, applied_url = apply_learned_asr_lexicon(
        'Chạy valki ở valki_client.py, ops@valki.io, /etc/valki/config.yml, `valki` và xem https://docs.valki.io/guide',
        [{'heard': 'valki', 'canonical': 'Valkey'}],
    )
    assert prose_with_url == 'Chạy Valkey ở valki_client.py, ops@valki.io, /etc/valki/config.yml, `valki` và xem https://docs.valki.io/guide'
    assert len(applied_url) == 1

    # 3. Trailing-arrow glossary entry must not leak misheard LHS into canonical KenLM tokens
    assert parse_glossary_mapping('garbledword -> ') == (None, '')

    # 4. load_flywheel_lexicon respects empty "rules": [] and filters rejected/rolled_back statuses
    lex_path = tmp_path / 'lex.json'
    lex_path.write_text(json.dumps({
        'rules': [],
        'promoted': [{'heard': 'vây ki', 'canonical': 'Valkey'}],
    }), encoding='utf-8')
    assert load_flywheel_lexicon(lex_path) == []

    lex_status_path = tmp_path / 'lex_status.json'
    lex_status_path.write_text(json.dumps({
        'rules': [
            {'heard': 'vây ki', 'canonical': 'Valkey', 'status': 'promoted'},
            {'heard': 'phít cô', 'canonical': 'Fisco', 'status': 'rejected'},
            {'heard': 'rê đít', 'canonical': 'Redis', 'status': 'rolled_back'},
        ],
    }), encoding='utf-8')
    assert load_flywheel_lexicon(lex_status_path) == [{'heard': 'vây ki', 'canonical': 'Valkey'}]

    # 5. Replay --strict-flywheel MUST fail on destructive lexicon or invalid unsafe rules even when comparing baseline -> sovereign
    comp_destructive = compare_profiles(
        'baseline',
        'sovereign',
        flywheel_lexicon=[
            {'heard': 'staging', 'canonical': 'CORRUPTED_GARBAGE_TOKEN_XYZ'},
            {'heard': 'FastAPI', 'canonical': 'WRONG_FW'},
        ],
    )
    assert comp_destructive['flywheel_gate_passed'] is False
    assert (comp_destructive['run_b']['diagnostics'].get('flywheel_wer_delta_vs_profile_b_pct') or 0) > 0.0

    comp_unsafe = compare_profiles(
        'baseline',
        'sovereign',
        flywheel_lexicon=[{'heard': '200', 'canonical': '300'}],
    )
    assert comp_unsafe['flywheel_gate_passed'] is False
    assert len(comp_unsafe['run_b']['diagnostics'].get('flywheel_invalid_rules') or []) == 1

    # 6. Strict Pydantic sample validation prevents HTTP 500 on non-int meeting_id, and duplicate rule_ids do not 404
    app = FastAPI()
    register_asr_flywheel(app, lambda _req: 'u-audit', tmp_path, '')
    client = TestClient(app)

    bad_sample_resp = client.post('/api/asr-flywheel/promote', json={
        'heard': 'vây ki',
        'canonical': 'Valkey',
        'samples': [{'meeting_id': 'abc', 'raw_text': 'dùng vây ki', 'corrected_text': 'dùng Valkey'}],
    })
    assert bad_sample_resp.status_code == 422

    ok_resp = client.post('/api/asr-flywheel/promote', json={
        'heard': 'vây ki',
        'canonical': 'Valkey',
        'samples': [{'meeting_id': 7, 'raw_text': 'dùng vây ki', 'corrected_text': 'dùng Valkey'}],
    })
    assert ok_resp.status_code == 200
    rid = ok_resp.json()['promoted'][0]['id']
    dup_eval = client.post('/api/asr-flywheel/evaluate', json={'rule_ids': [rid, rid]})
    assert dup_eval.status_code == 200

