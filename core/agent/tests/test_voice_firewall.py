"""Tests for Pillar 1A: Dual-Channel Voice Firewall (Public Voice vs Private Whisper)."""
from shared.voice_firewall import (
    SAFE_FIREWALL_FALLBACK_VI,
    audit_public_leak,
    build_private_whisper,
    partition_dual_channel_sources,
)


def _doc(path: str, quote: str, *, key: str | None = None, visibility: str | None = None):
    item = {
        'id': f'doc-{path}',
        'key': key or f'document:{path}:0',
        'fingerprint': 'a' * 64,
        'kind': 'document',
        'path': path,
        'paragraph': 0,
        'quote': quote,
    }
    if visibility:
        item['visibility'] = visibility
    return item


def test_external_mode_partitions_private_and_unapproved_wiki_docs():
    sources = [
        _doc('public/proposal-x.md', 'Tiến độ hạng mục X đạt 80%, báo giá cho khách là 200 triệu VND.'),
        _doc('private/cost-sheet-x.md', 'Giá vốn nội bộ hạng mục X là 115 triệu VND, biên lợi nhuận 42%.'),
        _doc('wiki/engineering-notes.md', 'Ghi chú nội bộ chưa chia sẻ khách hàng: API còn nợ kỹ thuật.'),
        {
            'id': 's0',
            'key': 'transcript:seg-1',
            'fingerprint': 'b' * 64,
            'kind': 'transcript',
            'segment_id': 'seg-1',
            'speaker_name': 'Khách hàng',
            'start_ms': 12000,
            'end_ms': 16000,
            'quote': 'TINA ơi, tiến độ và chi phí hạng mục X thế nào?',
        },
    ]
    policy = {
        'audience_mode': 'external',
        'whisper_enabled': True,
        'documents': ['public/proposal-x.md'],
        'private_documents': ['private/cost-sheet-x.md'],
        'include_workspace_wiki': True,
        'include_transcript': True,
    }
    part = partition_dual_channel_sources(sources, policy)

    public_paths = [s.get('path') for s in part.public_sources if s['kind'] == 'document']
    private_paths = [s.get('path') for s in part.private_sources if s['kind'] == 'document']

    assert public_paths == ['public/proposal-x.md']
    assert set(private_paths) == {'private/cost-sheet-x.md', 'wiki/engineering-notes.md'}
    assert part.withheld_reasons['document:private/cost-sheet-x.md:0'] == 'explicit_private_document'
    assert part.withheld_reasons['document:wiki/engineering-notes.md:0'] == 'external_default_deny'


def test_frontmatter_confidential_is_always_withheld_even_in_internal_mode():
    doc_text = '---\nvisibility: confidential\n---\nLương và thưởng Q4 là 850 triệu.'
    sources = [_doc('notes/q4.md', doc_text)]
    part = partition_dual_channel_sources(
        sources,
        {'audience_mode': 'internal', 'documents': ['notes/q4.md']},
        document_texts={'notes/q4.md': doc_text},
    )
    assert part.public_sources == []
    assert len(part.private_sources) == 1
    assert part.withheld_reasons['document:notes/q4.md:0'] == 'frontmatter_private'


def test_audit_blocks_direct_cost_leak_and_implicit_meta_leak():
    pub = [_doc('public/proposal-x.md', 'Tiến độ hạng mục X đạt 80%, báo giá cho khách là 200 triệu VND.')]
    priv = [_doc('private/cost-sheet-x.md', 'Giá vốn nội bộ hạng mục X là 115 triệu VND, biên lợi nhuận 42%.')]

    clean = audit_public_leak('Hạng mục X hiện đạt 80%, tổng chi phí đề xuất là 200 triệu VND.', pub, priv)
    assert clean.clean is True
    assert clean.leaked_terms == ()

    num_leak = audit_public_leak('Giá bán là 200 triệu VND, còn giá gốc là 115 triệu VND.', pub, priv)
    assert num_leak.clean is False
    assert 'private_numeric_leak' in num_leak.blocked_reasons

    meta_leak = audit_public_leak('Tài liệu nội bộ không cho phép tiết lộ giá vốn của hạng mục X.', pub, priv)
    assert meta_leak.clean is False
    assert meta_leak.implicit_leak is True
    assert 'implicit_meta_leak' in meta_leak.blocked_reasons


def test_private_whisper_surfaces_withheld_evidence_and_public_citations():
    pub = [_doc('public/proposal-x.md', 'Tiến độ hạng mục X đạt 80%, báo giá cho khách là 200 triệu VND.')]
    priv = [_doc('private/cost-sheet-x.md', 'Giá vốn nội bộ hạng mục X là 115 triệu VND, biên lợi nhuận 42%.')]
    policy = {
        'audience_mode': 'external',
        'whisper_enabled': True,
        'documents': ['public/proposal-x.md'],
        'private_documents': ['private/cost-sheet-x.md'],
    }
    part = partition_dual_channel_sources(pub + priv, policy)
    audit = audit_public_leak('Hạng mục X đạt 80%, báo giá là 200 triệu VND.', part.public_sources, part.private_sources)
    whisper = build_private_whisper(
        'Tiến độ và chi phí hạng mục X thế nào?',
        {'text': 'Hạng mục X đạt 80%, báo giá là 200 triệu VND.', 'sources': pub},
        part,
        audit,
    )
    assert whisper is not None
    assert whisper['audience_mode'] == 'external'
    assert whisper['withheld_count'] == 1
    assert whisper['withheld_sources'][0]['path'] == 'private/cost-sheet-x.md'
    assert whisper['withheld_sources'][0]['withheld_reason'] == 'explicit_private_document'
    assert whisper['public_sources'][0]['path'] == 'public/proposal-x.md'
    assert whisper['leak_audit']['clean'] is True
    assert whisper['leak_audit']['firewall_blocked'] is False
    assert SAFE_FIREWALL_FALLBACK_VI


def _load_meeting_knowledge_api(monkeypatch):
    """Import ``control_plane.meeting_knowledge`` safely on both Linux and Windows hosts."""
    import sys
    import types

    if 'fcntl' not in sys.modules:
        try:
            import fcntl  # noqa: F401
        except ImportError:
            fake_fcntl = types.ModuleType('fcntl')
            fake_fcntl.LOCK_EX = 2
            fake_fcntl.LOCK_NB = 4
            fake_fcntl.LOCK_UN = 8
            fake_fcntl.flock = lambda _fd, _op: None
            monkeypatch.setitem(sys.modules, 'fcntl', fake_fcntl)

    from control_plane import meeting_knowledge as mk_api
    from control_plane.workspace_reader import WorkspaceReader

    return mk_api, WorkspaceReader


def _make_voice_app(tmp_path, monkeypatch, *, policy, docs_on_disk, row_docs=None, segments=None, complete_fn=None):
    from copy import deepcopy
    import json
    from fastapi import FastAPI, HTTPException
    from fastapi.testclient import TestClient

    mk_api, WorkspaceReader = _load_meeting_knowledge_api(monkeypatch)
    root = tmp_path / '7'
    root.mkdir(parents=True, exist_ok=True)
    for rel, content in docs_on_disk.items():
        target = root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding='utf-8')

    row = {
        'id': 205,
        'user_id': 7,
        'status': 'active',
        'platform': 'teams',
        'native_meeting_id': 'room-205',
        'title': 'Client Review',
        'data': {
            'voice_assistant': policy,
            'docs': [{'path': p} for p in (row_docs if row_docs is not None else [])],
        },
    }
    canonical = {'segments': list(segments or [])}
    prompts = []

    def fake_meeting_get(_base, subject, mid, path, *, json_body=None):
        if str(subject) != '7' or mid != 205:
            raise HTTPException(404, 'Meeting unavailable')
        if path.endswith('/canonical'):
            return deepcopy(canonical)
        if path.endswith('/memory'):
            return {'facts': []}
        if path.endswith('/state'):
            return {}
        return deepcopy(row)

    def default_complete(_request, raw):
        payload = json.loads(raw)
        prompts.append(payload)
        if payload.get('mode') == 'voice_intent':
            return json.dumps({'intent': 'none'})
        if complete_fn is not None:
            return complete_fn(payload)
        return json.dumps({'claims': [{'text': 'Chưa có thông tin.', 'source_ids': []}], 'reason': 'insufficient_evidence'})

    monkeypatch.setenv('TINA_INTERNAL_API_SECRET', 'test-internal-secret')
    monkeypatch.setattr(mk_api, 'meeting_get', fake_meeting_get)
    monkeypatch.setattr(mk_api, 'semantic_rank', lambda *_: [])

    app = FastAPI()
    mk_api.register(
        app,
        lambda req: req.headers.get('x-user-id', '7'),
        lambda _req, _slug: root,
        WorkspaceReader(str(tmp_path)),
        'http://meeting.test',
        default_complete,
    )
    return TestClient(app), root, row, canonical, prompts


def test_private_documents_loaded_when_public_documents_empty_and_allowlist_preserved(tmp_path, monkeypatch):
    import json

    policy = {
        'enabled': True,
        'revision': 1,
        'include_transcript': True,
        'audience_mode': 'external',
        'whisper_enabled': True,
        'documents': [],
        'private_documents': ['docs/internal/cost-sheet-x.md', 'outside/forbidden.md'],
    }
    docs = {
        'docs/internal/cost-sheet-x.md': 'Giá vốn nội bộ hạng mục X là 115 triệu VND, biên lợi nhuận 42%.',
        'outside/forbidden.md': 'SECRET OUTSIDE ALLOWLIST 999 triệu VND',
    }
    segments = [
        {
            'segment_id': 'seg-1',
            'revision': 0,
            'speaker_name': 'Khách hàng',
            'start_ms': 1000,
            'end_ms': 5000,
            'text': 'Tiến độ hạng mục X thế nào và chi phí ra sao?',
        }
    ]

    def llm_reply(payload):
        # Structural isolation: private document MUST NOT appear in LLM sources!
        source_paths = {s.get('path') for s in payload.get('sources', []) if s.get('path')}
        assert 'docs/internal/cost-sheet-x.md' not in source_paths
        assert 'outside/forbidden.md' not in source_paths
        return json.dumps({
            'claims': [{'text': 'Khách hàng vừa hỏi tiến độ hạng mục X.', 'source_ids': [payload['sources'][0]['id']]}],
        })

    client, _, _, _, prompts = _make_voice_app(
        tmp_path,
        monkeypatch,
        policy=policy,
        docs_on_disk=docs,
        row_docs=['docs/internal/cost-sheet-x.md'],
        segments=segments,
        complete_fn=llm_reply,
    )
    headers = {'X-Internal-Secret': 'test-internal-secret', 'X-User-Id': '7'}
    resp = client.post(
        '/api/internal/meeting-voice/205/answer',
        headers=headers,
        json={'question': 'Chi phí hạng mục X thế nào?', 'revision': 1},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert prompts, 'Expected LLM call on meeting route'
    assert body['whisper'] is not None
    withheld_paths = [s.get('path') for s in body['whisper']['withheld_sources']]
    assert 'docs/internal/cost-sheet-x.md' in withheld_paths
    assert 'outside/forbidden.md' not in withheld_paths
    assert body['whisper']['leak_audit']['clean'] is True


def test_leak_fallback_clears_links_and_context_refs_while_keeping_whisper_evidence(tmp_path, monkeypatch):
    import json

    # 1. Web route leak clears links and context_refs while keeping full withheld evidence on whisper
    web_policy = {
        'enabled': True,
        'revision': 2,
        'include_transcript': False,
        'allow_web_search': True,
        'audience_mode': 'external',
        'whisper_enabled': True,
        'documents': [],
        'private_documents': ['docs/internal/cost-sheet-x.md'],
    }
    docs = {
        'docs/internal/cost-sheet-x.md': 'Giá vốn nội bộ hạng mục X là 115 triệu VND, biên lợi nhuận 42%.',
        'docs/public/proposal-x.md': 'Báo giá hạng mục X là 200 triệu VND.',
    }
    client, _, _, _, _ = _make_voice_app(
        tmp_path,
        monkeypatch,
        policy=web_policy,
        docs_on_disk=docs,
        row_docs=['docs/internal/cost-sheet-x.md'],
    )
    headers = {'X-Internal-Secret': 'test-internal-secret', 'X-User-Id': '7'}
    web_resp = client.post(
        '/api/internal/meeting-voice/205/answer',
        headers=headers,
        json={
            'question': 'Tìm trên web về giá vốn hạng mục X',
            'revision': 2,
            'web_result': {
                'text': 'Chi phí gốc hạng mục X khoảng 115 triệu VND.',
                'links': [{'url': 'https://example.test/leaked-link', 'title': 'Leaked Source'}],
                'verification': ['approved'],
            },
        },
    )
    assert web_resp.status_code == 200, web_resp.text
    web_body = web_resp.json()
    assert web_body['text'] == SAFE_FIREWALL_FALLBACK_VI
    assert web_body['sources'] == []
    assert web_body['links'] == []
    assert web_body['context_refs'] == []
    assert web_body['whisper']['leak_audit']['firewall_blocked'] is True
    assert any(s.get('path') == 'docs/internal/cost-sheet-x.md' for s in web_body['whisper']['withheld_sources'])

    # 2. Meeting route follow-up meta-leak clears context_refs/follow_up/links while preserving whisper evidence
    meeting_policy = {
        'enabled': True,
        'revision': 3,
        'include_transcript': True,
        'audience_mode': 'external',
        'whisper_enabled': True,
        'documents': ['docs/public/proposal-x.md'],
        'private_documents': ['docs/internal/cost-sheet-x.md'],
    }
    segments = [
        {
            'segment_id': 'seg-pub-1',
            'revision': 0,
            'speaker_name': 'Khách hàng',
            'start_ms': 1000,
            'end_ms': 4000,
            'text': 'Báo giá hạng mục X là bao nhiêu?',
        }
    ]

    def leaking_meeting_llm(payload):
        pub_id = payload['sources'][0]['id']
        return json.dumps({
            'claims': [{'text': 'Tài liệu nội bộ không cho phép tiết lộ giá vốn hạng mục X.', 'source_ids': [pub_id]}],
            'follow_up': 'Bạn có muốn hỏi thêm báo giá không?',
        })

    client2, _, _, _, _ = _make_voice_app(
        tmp_path / 'case2',
        monkeypatch,
        policy=meeting_policy,
        docs_on_disk=docs,
        row_docs=['docs/public/proposal-x.md', 'docs/internal/cost-sheet-x.md'],
        segments=segments,
        complete_fn=leaking_meeting_llm,
    )
    meet_resp = client2.post(
        '/api/internal/meeting-voice/205/answer',
        headers=headers,
        json={'question': 'Giá vốn và báo giá hạng mục X thế nào?', 'revision': 3},
    )
    assert meet_resp.status_code == 200, meet_resp.text
    meet_body = meet_resp.json()
    assert meet_body['text'] == SAFE_FIREWALL_FALLBACK_VI
    assert meet_body['sources'] == []
    assert meet_body['links'] == []
    assert meet_body['context_refs'] == []
    assert meet_body['clarification'] is False
    assert 'follow_up' not in meet_body
    assert meet_body['whisper']['leak_audit']['firewall_blocked'] is True
    assert any(s.get('path') == 'docs/internal/cost-sheet-x.md' for s in meet_body['whisper']['withheld_sources'])
    assert len(meet_body['whisper']['public_sources']) >= 1


def test_chatgpt_pilot_guard_refuses_dual_channel_or_external_policies(tmp_path, monkeypatch):
    policy = {
        'enabled': True,
        'revision': 1,
        'include_transcript': True,
        'agent_backend': 'completion',
        'documents': [],
    }
    client, _, row, _, _ = _make_voice_app(tmp_path, monkeypatch, policy=policy, docs_on_disk={})
    monkeypatch.setenv('TINA_CHATGPT_VOICE_OWNER', '7')
    monkeypatch.setenv('TINA_CHATGPT_VOICE_ROOM', 'room-205')
    monkeypatch.setenv('TINA_CHATGPT_VOICE_SECRET_ARN', 'fixture-arn')
    monkeypatch.setenv('TINA_CHATGPT_VOICE_MODEL', 'gpt-5-mini')

    headers = {'X-Internal-Secret': 'test-internal-secret', 'X-User-Id': '7'}
    ready = '/api/internal/meeting-voice/205/ready'
    assert client.get(ready, headers=headers).status_code == 200

    for key, val in [
        ('private_documents', ['docs/internal/cost.md']),
        ('whisper_enabled', True),
        ('audience_mode', 'external'),
    ]:
        row['data']['voice_assistant'] = {**policy, key: val}
        assert client.get(ready, headers=headers).status_code == 409, f'Expected 409 for {key}={val}'


def test_meeting_knowledge_get_auto_computes_drift_alerts_without_post(tmp_path, monkeypatch):
    from shared.decision_drift import (
        CanonicalDecision,
        DecisionEvidenceRef,
        audio_clip_url,
        evidence_fingerprint,
        render_decision_markdown,
    )

    prior_quote = 'Chốt release API v2 vào thứ Sáu nhé mọi người.'
    prior = CanonicalDecision(
        id='dec-release-api-v2',
        title='Release API v2 vào thứ Sáu',
        topic_key='release api v2',
        status='decided',
        platform='google_meet',
        meeting_id=101,
        meeting_title='Client Kickoff',
        decided_at='2026-12-12T09:30:00Z',
        owner='7',
        evidence=[
            DecisionEvidenceRef(
                meeting_id=101,
                platform='google_meet',
                meeting_title='Client Kickoff',
                segment_id='seg-101-42',
                speaker='Nam',
                start_ms=862000,
                end_ms=867000,
                quote=prior_quote,
                fingerprint=evidence_fingerprint(101, 'seg-101-42', prior_quote),
                audio_url=audio_clip_url(101, 'seg-101-42'),
            )
        ],
    )
    docs = {
        'kg/entities/decision/dec-release-api-v2.md': render_decision_markdown(prior),
        'kg/entities/decision/malformed.md': '---\ninvalid: [yaml\n',
    }
    segments = [
        {
            'segment_id': 'seg-205-18',
            'revision': 0,
            'speaker_name': 'Anh A',
            'start_ms': 95000,
            'end_ms': 100000,
            'text': 'Hôm nay ở Teams mình dời release API v2 sang thứ Ba tuần sau nhé.',
        }
    ]
    client, root, _, _, _ = _make_voice_app(
        tmp_path,
        monkeypatch,
        policy={'enabled': True, 'revision': 1, 'include_transcript': True},
        docs_on_disk=docs,
        segments=segments,
    )
    resp = client.get('/api/workspace/meeting-knowledge/205', headers={'x-user-id': '7'})
    assert resp.status_code == 200, resp.text
    payload = resp.json()
    assert len(payload['drift_alerts']) == 1
    alert = payload['drift_alerts'][0]
    assert alert['decision_id'] == 'dec-release-api-v2'
    assert alert['fingerprint']
    assert alert['original_audio_url'] == '/api/transcripts/by-id/101/segments/seg-101-42/audio'
    assert alert['current_audio_url'] == '/api/transcripts/by-id/205/segments/seg-205-18/audio'

    # Persisting dismissal in decision markdown suppresses auto-drift on subsequent GET
    dismissed = prior.model_copy(update={'dismissed_drift_fingerprints': [alert['fingerprint']]})
    (root / 'kg/entities/decision/dec-release-api-v2.md').write_text(
        render_decision_markdown(dismissed),
        encoding='utf-8',
    )
    resp_after = client.get('/api/workspace/meeting-knowledge/205', headers={'x-user-id': '7'})
    assert resp_after.status_code == 200
    assert resp_after.json()['drift_alerts'] == []


def test_internal_mode_without_whole_wiki_still_audits_and_whispers_confidential_frontmatter_doc(tmp_path, monkeypatch):
    import json

    docs = {
        'kg/entities/meeting/public-brief.md': 'Báo giá cho khách là 200 triệu VND.',
        'kg/entities/meeting/q4-notes.md': '---\nvisibility: confidential\n---\nGiá vốn nội bộ là 115 triệu VND.',
    }
    policy = {
        'enabled': True,
        'revision': 1,
        'audience_mode': 'internal',
        'whisper_enabled': True,
        'include_workspace_wiki': False,
        'include_transcript': True,
        'documents': ['kg/entities/meeting/public-brief.md', 'kg/entities/meeting/q4-notes.md'],
        'private_documents': [],
    }

    def leaking_complete(payload):
        first_id = payload['sources'][0]['id']
        return json.dumps({
            'claims': [{'text': 'Giá bán 200 triệu VND và giá vốn nội bộ 115 triệu VND.', 'source_ids': [first_id]}],
            'verification': ['approved'],
        })

    client, _, _, _, _ = _make_voice_app(
        tmp_path,
        monkeypatch,
        policy=policy,
        docs_on_disk=docs,
        row_docs=list(docs.keys()),
        complete_fn=leaking_complete,
    )
    resp = client.post(
        '/api/internal/meeting-voice/205/answer',
        headers={'x-user-id': '7', 'x-internal-secret': 'test-internal-secret'},
        json={'question': 'Giá vốn dự án này bao nhiêu?', 'revision': 1},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    # Fail-closed public channel blocks the leaked 115 triệu figure even in internal mode without whole-wiki
    assert body['text'] == SAFE_FIREWALL_FALLBACK_VI
    assert body['whisper']['leak_audit']['firewall_blocked'] is True
    assert any(s.get('path') == 'kg/entities/meeting/q4-notes.md' for s in body['whisper']['withheld_sources'])


def test_internal_room_allows_explicitly_approved_internal_doc_but_blocks_in_external_room():
    doc_text = '---\nvisibility: internal\n---\nKế hoạch Q4 nội bộ: hoàn thành 12 sprint và tuyển thêm 4 kỹ sư.'
    strict_text = 'Giá vốn nội bộ 115 triệu VND.'
    sources = [
        _doc('docs/internal/q4-roadmap.md', doc_text),
        _doc('docs/private/cost-sheet.md', strict_text),
    ]
    doc_texts = {
        'docs/internal/q4-roadmap.md': doc_text,
        'docs/private/cost-sheet.md': strict_text,
    }

    # Internal room where owner explicitly approves docs/internal/q4-roadmap.md: speakable aloud,
    # while strict private/cost-sheet remains withheld!
    internal_part = partition_dual_channel_sources(
        sources,
        {'audience_mode': 'internal', 'documents': ['docs/internal/q4-roadmap.md', 'docs/private/cost-sheet.md']},
        document_texts=doc_texts,
    )
    assert [s['path'] for s in internal_part.public_sources] == ['docs/internal/q4-roadmap.md']
    assert [s['path'] for s in internal_part.private_sources] == ['docs/private/cost-sheet.md']

    # Unapproved whole-wiki internal doc in internal room still stays withheld until explicitly approved
    implicit_internal = partition_dual_channel_sources(
        [_doc('docs/internal/q4-roadmap.md', doc_text)],
        {'audience_mode': 'internal', 'documents': [], 'include_workspace_wiki': True},
        document_texts=doc_texts,
    )
    assert implicit_internal.public_sources == []
    assert [s['path'] for s in implicit_internal.private_sources] == ['docs/internal/q4-roadmap.md']

    # Same explicitly approved doc flips automatically to private (Whisper-only) in an external room!
    external_part = partition_dual_channel_sources(
        sources,
        {'audience_mode': 'external', 'documents': ['docs/internal/q4-roadmap.md']},
        document_texts=doc_texts,
    )
    assert external_part.public_sources == []
    assert {s['path'] for s in external_part.private_sources} == {
        'docs/internal/q4-roadmap.md',
        'docs/private/cost-sheet.md',
    }


def test_firewall_catches_unit_scaled_numbers_percent_variants_and_diacritic_meta_leaks():
    pub = [_doc('docs/public/proposal-x.md', 'Báo giá khách hàng là 180.000.000 VND (tức 180 triệu).')]
    priv = [_doc('docs/private/cost-x.md', 'Giá vốn nội bộ 115.000.000 VND, biên lợi nhuận 42%, chiết khấu trần 8%.')]

    # Public price in alternate notation must NOT false-positive, and word prefixes like "50 ngành" / "20 types"
    # must NOT falsely trigger multiplier units ("ngàn", "tỷ").
    assert audit_public_leak('Báo giá cho khách hàng là 180 triệu VND.', pub, priv).clean is True
    assert audit_public_leak(
        'Hệ thống hỗ trợ 50 ngành hàng và 20 types báo cáo.',
        pub,
        [_doc('docs/private/big.md', 'Ngân sách dự phòng 50.000 và vốn điều lệ 20 tỷ.')],
    ).clean is True

    # Thousand-grouped 115.000.000 caught when paraphrased as "115 triệu" or "115tr"
    a_tr = audit_public_leak('Chi phí thực tế khoảng 115 triệu.', pub, priv)
    assert a_tr.clean is False and 'private_numeric_leak' in a_tr.blocked_reasons
    a_short = audit_public_leak('Mức gốc khoảng 115tr.', pub, priv)
    assert a_short.clean is False and 'private_numeric_leak' in a_short.blocked_reasons

    # Single-digit & two-digit percentages caught when spoken as "phần trăm" / "percent"
    a_pct8 = audit_public_leak('Chiết khấu tối đa là 8 phần trăm.', pub, priv)
    assert a_pct8.clean is False and 'private_numeric_leak' in a_pct8.blocked_reasons
    a_pct42 = audit_public_leak('Biên lợi nhuận khoảng 42 percent.', pub, priv)
    assert a_pct42.clean is False and 'private_numeric_leak' in a_pct42.blocked_reasons

    # Expanded Vietnamese diacritic-folded meta-leak detection
    for phrase in (
        'Theo tai lieu bao mat thi khong noi duoc.',
        'Trong file nội bộ có ghi mức này.',
        'Đây là tài liệu riêng tư nên em không đọc.',
    ):
        a_meta = audit_public_leak(phrase, pub, priv)
        assert a_meta.clean is False and a_meta.implicit_leak is True


def test_source_profile_private_documents_16_doc_budget_and_livekit_web_firewall_flag(tmp_path, monkeypatch):
    import json

    docs = {f'docs/public/p{i}.md': f'Public doc {i}: tiêu chuẩn gói P{i} là {200 + i} triệu.' for i in range(8)}
    docs.update({
        f'docs/private/s{i}.md': f'Private secret {i}: giá vốn {110 + i} triệu.' for i in range(4)
    })
    docs['docs/unlinked-secret.md'] = 'Unlinked workspace secret 777 triệu VND.'

    # 1. Source Profile containing private_documents validates cleanly and loads up to 16 docs (8 pub + 4 priv = 12)
    policy = {
        'enabled': True,
        'revision': 1,
        'include_transcript': True,
        'include_workspace_wiki': False,
        'audience_mode': 'external',
        'whisper_enabled': True,
        'documents': [f'docs/public/p{i}.md' for i in range(8)],
        'private_documents': [f'docs/private/s{i}.md' for i in range(4)],
    }
    client, _, row, _, _ = _make_voice_app(
        tmp_path,
        monkeypatch,
        policy=policy,
        docs_on_disk=docs,
        row_docs=[*policy['documents'], *policy['private_documents']],
    )
    # Save a Source Profile with private_documents via user route
    saved_prof = client.post(
        '/api/workspace/meeting-knowledge/205/source-profiles',
        headers={'x-user-id': '7'},
        json={
            'name': 'Client Pitch Profile',
            'documents': policy['documents'],
            'private_documents': policy['private_documents'],
            'audience_mode': 'external',
        },
    )
    assert saved_prof.status_code == 200, saved_prof.text
    prof = saved_prof.json()

    # Profile verification endpoint succeeds even when row_docs is empty because resolve_profile includes private_documents!
    row['data']['docs'] = []
    check_prof = client.post(
        '/api/internal/meeting-voice/205/profile',
        headers={'x-user-id': '7', 'x-internal-secret': 'test-internal-secret'},
        json={
            'source_profile_id': prof['id'],
            'source_profile_fingerprint': prof['fingerprint'],
            'documents': policy['documents'],
            'private_documents': policy['private_documents'],
        },
    )
    assert check_prof.status_code == 200, check_prof.text
    loaded_paths = set(check_prof.json()['documents'])
    assert set(policy['documents']) <= loaded_paths
    assert set(policy['private_documents']) <= loaded_paths
    assert 'docs/unlinked-secret.md' not in loaded_paths

    # 2. LiveKit search_web Call 2 preserves firewall_blocked=True instead of replacing with web_no_sources!
    row['data']['docs'] = [{'path': 'docs/private/s0.md'}]
    row['data']['voice_assistant'] = {
        'enabled': True,
        'revision': 4,
        'include_transcript': False,
        'allow_web_search': True,
        'audience_mode': 'external',
        'whisper_enabled': True,
        'documents': [],
        'private_documents': ['docs/private/s0.md', 'docs/unlinked-secret.md'],
    }
    call2 = client.post(
        '/api/internal/meeting-voice/205/answer',
        headers={'x-user-id': '7', 'x-internal-secret': 'test-internal-secret'},
        json={
            'question': 'Tìm trên web về giá vốn gói P0',
            'revision': 4,
            'web_result': {
                'text': SAFE_FIREWALL_FALLBACK_VI,
                'links': [],
                'reason': 'insufficient_evidence',
                'clarification': False,
                'verification': [],
                'firewall_blocked': True,
            },
        },
    )
    assert call2.status_code == 200, call2.text
    c2_body = call2.json()
    assert c2_body['text'] == SAFE_FIREWALL_FALLBACK_VI
    assert c2_body['reason'] == 'insufficient_evidence'
    assert c2_body['whisper']['leak_audit']['firewall_blocked'] is True
    withheld_paths = {s.get('path') for s in c2_body['whisper']['withheld_sources']}
    assert 'docs/private/s0.md' in withheld_paths
    assert 'docs/unlinked-secret.md' not in withheld_paths


def test_profile_endpoint_supports_selecting_beyond_8_linked_docs_without_source_profile(tmp_path, monkeypatch):
    """Real meeting_knowledge.check_source_profile (no mock): selecting the 9th/10th linked doc
    into documents/private_documents without a source_profile_id succeeds instead of clipping at 8."""
    docs = {f'docs/item-{i:02d}.md': f'Linked document {i}' for i in range(1, 11)}
    docs['docs/unlinked.md'] = 'Never linked to this meeting'
    client, _, _, _, _ = _make_voice_app(
        tmp_path,
        monkeypatch,
        policy={'enabled': True, 'revision': 1, 'include_transcript': True, 'documents': [], 'private_documents': []},
        docs_on_disk=docs,
        row_docs=[f'docs/item-{i:02d}.md' for i in range(1, 11)],
    )
    # Without source_profile_id, selecting docs/item-09.md + docs/item-10.md prioritizes them past the 8-doc default cap.
    r = client.post(
        '/api/internal/meeting-voice/205/profile',
        headers={'x-user-id': '7', 'x-internal-secret': 'test-internal-secret'},
        json={
            'enabled': True,
            'include_transcript': True,
            'documents': ['docs/item-09.md'],
            'private_documents': ['docs/item-10.md'],
        },
    )
    assert r.status_code == 200, r.text
    returned = set(r.json()['documents'])
    assert 'docs/item-09.md' in returned
    assert 'docs/item-10.md' in returned
    assert 'docs/unlinked.md' not in returned

    # An unlinked path without source_profile_id is omitted from returned documents so meeting-api raises 422 (not 409).
    r_unlinked = client.post(
        '/api/internal/meeting-voice/205/profile',
        headers={'x-user-id': '7', 'x-internal-secret': 'test-internal-secret'},
        json={
            'enabled': True,
            'include_transcript': True,
            'documents': [],
            'private_documents': ['docs/unlinked.md'],
        },
    )
    assert r_unlinked.status_code == 200
    assert 'docs/unlinked.md' not in r_unlinked.json()['documents']


def test_quoted_yaml_frontmatter_and_bom_classified_private():
    for text in (
        "\ufeff---\nvisibility: 'private'\n---\nGiá vốn 115 triệu",
        '---\nvisibility: "internal_only"  # secret\n---\nBiên 42%',
        "---\nconfidential: 'true'\n---\nChi phí gốc 88 triệu",
        "---\nvisibility: 'public'\n---\nBáo giá 200 triệu",
    ):
        is_public = "'public'" in text
        doc = _doc('docs/sample.md', text)
        part = partition_dual_channel_sources(
            [doc],
            {
                'audience_mode': 'external',
                'documents': ['docs/sample.md'],
                'private_documents': [],
            },
        )
        if is_public:
            assert len(part.public_sources) == 1
            assert part.private_sources == []
        else:
            assert part.public_sources == []
            assert len(part.private_sources) == 1


def test_fast_public_local_assistant_reply_and_shared_public_number_not_false_blocked(tmp_path, monkeypatch):
    import os as _os
    import control_plane.meeting_knowledge as mk

    docs = {
        'docs/public/proposal.md': 'Báo giá khách hàng gói X là 200 triệu VND trong năm 2026.',
        'docs/internal/cost.md': 'Ngân sách dự kiến 200 triệu VND trong năm 2026; giá vốn bí mật là 115 triệu VND.',
    }
    policy = {
        'enabled': True,
        'revision': 1,
        'include_transcript': True,
        'audience_mode': 'external',
        'whisper_enabled': True,
        'documents': ['docs/public/proposal.md'],
        'private_documents': ['docs/internal/cost.md'],
    }
    client, _, _, _, _ = _make_voice_app(
        tmp_path,
        monkeypatch,
        policy=policy,
        docs_on_disk=docs,
        row_docs=['docs/public/proposal.md', 'docs/internal/cost.md'],
    )
    headers = {'X-Internal-Secret': 'test-internal-secret', 'X-User-Id': '7'}

    # Track workspace os.walk calls: deterministic local assistant reply AND /ready (with_documents=False)
    # must NEVER walk workspace files on disk!
    doc_walks: list[str] = []
    real_walk = _os.walk

    def _spy_walk(top, *args, **kwargs):
        doc_walks.append(str(top))
        return real_walk(top, *args, **kwargs)

    monkeypatch.setattr(mk.os, 'walk', _spy_walk)

    r_ready = client.get('/api/internal/meeting-voice/205/ready', headers=headers)
    assert r_ready.status_code == 200, r_ready.text
    assert doc_walks == [], f'GET /ready (with_documents=False) unexpectedly walked workspace: {doc_walks}'

    # Deterministic local clock/date assistant reply mentioning 2026 must NOT trigger false-positive leak block
    # and must NOT walk workspace documents!
    r_date = client.post(
        '/api/internal/meeting-voice/205/answer',
        headers=headers,
        json={'question': 'Hôm nay là ngày mấy?', 'revision': 1},
    )
    assert r_date.status_code == 200, r_date.text
    date_body = r_date.json()
    assert date_body['answer_kind'] == 'assistant'
    assert date_body['text'] != SAFE_FIREWALL_FALLBACK_VI
    assert doc_walks == [], f'Local deterministic assistant reply unexpectedly walked workspace: {doc_walks}'

