import hashlib
import hmac
import json
import time
from types import SimpleNamespace

import httpx
import pytest

from llm.openai_compat import OpenAICompatCompletion
from llm.ports import CompletionResult
from shared.units import MEETING_STATE_PREFIX, is_private_transcript_job, make_dispatch, entrypoint
from worker.live_assist import run
from control_plane import live_assist as control


class Stream:
    def __init__(self):
        self.rows = []

    def xadd(self, key, value, **kwargs):
        self.rows.append((key, json.loads(value['payload'])))


def job(text='Should we test retries?'):
    return {'role': 'fast', 'generation': 'abc', 'meeting_id': 1, 'user_id': 7, 'model': 'fast-model',
            'attempts': 1, 'queued_at': time.time(), 'segments': [{'segment_id': 's1', 'revision': 0,
            'speaker_revision': 0, 'speaker_name': 'A', 'start_ms': 0, 'text': text}], 'context': {}, 'policy': {}, 'config': {}}


def test_fast_worker_is_toolless_and_preserves_usage(monkeypatch):
    monkeypatch.setenv('TINA_OWNER', '7')
    stream = Stream()
    class Completion:
        name = 'fake'
        def complete(self, prompt, *, system, model):
            assert model == 'fast-model' and 'Do not call tools' in system
            return CompletionResult(text='{"items":[],"links":[]}', model=model, usage={'input_tokens': 100})
    output = run(stream, MEETING_STATE_PREFIX + json.dumps(job()), completion=Completion())
    assert not output.get('error') and output['output']['items'] == []
    assert any(row.get('input_tokens') == 100 for key, row in stream.rows if key == 'meeting_state_spans')
    assert all('prompt' not in row for key, row in stream.rows if key == 'meeting_state_spans')


def test_oversized_segment_is_atomic_on_second_chunk_failure(monkeypatch):
    monkeypatch.setenv('TINA_OWNER', '7')
    stream = Stream()
    class Completion:
        name = 'fake'
        n = 0
        def complete(self, *args, **kwargs):
            self.n += 1
            if self.n > 1:
                raise RuntimeError('private provider failure body')
            return CompletionResult(text='{"items":[],"links":[]}', model='fast')
    output = run(stream, MEETING_STATE_PREFIX + json.dumps(job('x' * 15000)), completion=Completion())
    assert output.get('error') == 'RuntimeError' and 'output' not in output
    assert len([r for key, r in stream.rows if key == 'meeting_state_results' and not r.get('heartbeat')]) == 1
    assert 'private provider' not in json.dumps(stream.rows)


@pytest.mark.parametrize('role', ['fast', 'reason'])
@pytest.mark.parametrize(('fault', 'category', 'status'), [
    (401, 'auth', 401), (429, 'rate_limit', 429), (503, 'http_error', 503),
    ('timeout', 'timeout', None), ('transport', 'transport', None), ('malformed', 'malformed_response', None),
])
def test_model_request_failures_keep_only_safe_diagnostics(monkeypatch, role, fault, category, status):
    monkeypatch.setenv('TINA_OWNER', '7')
    def respond(request):
        if fault == 'timeout':
            raise httpx.ReadTimeout('private provider information', request=request)
        if fault == 'transport':
            raise httpx.ConnectError('private provider information', request=request)
        if fault == 'malformed':
            return httpx.Response(200, json={'private provider information': True})
        return httpx.Response(fault, text='private provider information')

    stream = Stream()
    completion = OpenAICompatCompletion(base_url='https://fixture.invalid', api_key='private credential',
                                         transport=httpx.MockTransport(respond))
    result = run(stream, MEETING_STATE_PREFIX + json.dumps(dict(job(), role=role)), completion=completion)
    assert 'output' not in result
    span = next(row for key, row in stream.rows if key == 'meeting_state_spans' and row['stage'] == 'model_request')
    control.record(span)
    record = control.traces(1)['spans'][-1]
    assert record['role'] == role and record['status'] == 'error' and record['failure_code'] == category
    assert record.get('http_status') == status
    assert 'private ' not in json.dumps([stream.rows, record])


@pytest.mark.parametrize(('reply', 'fields'), [
    ('{"items":\nprivate response}', {'error_kind': 'invalid_json', 'json_line': 2, 'json_column': 1}),
    ('{"items":[{"type":"private response","text":"private response","evidence":[]}]}',
     {'error_kind': 'schema_invalid', 'schema_keyword': 'enum', 'schema_path': 'properties/items/items/properties/type/enum'}),
    ('["private response"]', {'error_kind': 'non_object'}),
])
def test_invalid_reply_produces_only_scrubbed_diagnostics(monkeypatch, reply, fields):
    monkeypatch.setenv('TINA_OWNER', '7')
    stream = Stream()

    class Completion:
        name = 'fake'

        def complete(self, *args, **kwargs):
            return CompletionResult(text=reply, model='fast-model')

    result = run(stream, MEETING_STATE_PREFIX + json.dumps(job()), completion=Completion())
    assert 'output' not in result
    span = next(row for key, row in stream.rows if key == 'meeting_state_spans' and row['stage'] == 'parse_and_schema')
    assert span['status'] == 'error'
    span['meeting_id'] = 9002
    control.record(span)
    exported = control.traces(9002)['spans'][-1]
    assert {key: exported[key] for key in fields} == fields
    assert 'private response' not in json.dumps([stream.rows, exported])


def test_owner_check_before_completion(monkeypatch):
    monkeypatch.setenv('TINA_OWNER', '8')
    with pytest.raises(ValueError, match='owner mismatch'):
        run(Stream(), MEETING_STATE_PREFIX + json.dumps(job()))


def test_unsigned_dispatch_rejected_before_network():
    dispatcher = SimpleNamespace(settings=SimpleNamespace(internal_api_secret=SimpleNamespace(get_secret_value=lambda: 'secret')))
    with pytest.raises(ValueError, match='Unsigned'):
        control.dispatch_request(dispatcher, job())


def test_signed_dispatch_is_private_and_independent(monkeypatch):
    settings = SimpleNamespace(internal_api_secret=SimpleNamespace(get_secret_value=lambda: 'secret'),
                               state_fast_model='fast', state_reason_model='reason', model_allowlist='fast,reason')
    calls = []
    dispatcher = SimpleNamespace(settings=settings, dispatch=lambda inv, **kwargs: calls.append((inv, kwargs)))
    monkeypatch.setattr(control, 'meeting_post', lambda *args: {'valid': True})
    value = job()
    value.update(epoch=1, fingerprint='a' * 64, lease_until=time.time() + 180)
    value['proof'] = hmac.new(b'secret', json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode(), hashlib.sha256).hexdigest()
    control.dispatch_request(dispatcher, value)
    invocation, trusted = calls[0]
    assert trusted == {'trusted_meeting_state': True}
    assert is_private_transcript_job(invocation)
    assert 'tools' not in invocation


def test_ordinary_transcript_job_cannot_select_trusted_worker():
    from control_plane.dispatch import build_unit_env
    from shared.config import Settings
    inv = make_dispatch(subject='7', trigger='transcription', start=entrypoint(inline='not trusted'))
    with pytest.raises(ValueError, match='Invalid meeting-state dispatch'):
        build_unit_env(Settings(), inv, unit_id='test', token='t', trusted_meeting_state=True)


def test_profile_cache_scrubs_unknown_fields_and_reports_best_effort():
    control.record({'meeting_id': 9001, 'stage': 'model', 'duration_ms': 10, 'prompt': 'secret text', 'key': 'secret'})
    view = control.traces(9001)
    assert view['best_effort'] and 'secret' not in json.dumps(view)
    assert view['timings']['model']['p95_ms'] == 10


def test_profile_keeps_only_known_commit_rejection_codes():
    for reason in ('invalid_citation_or_item', 'private response'):
        control.record({'meeting_id': 9003, 'stage': 'validate_and_commit', 'status': 'rejected', 'rejection_reason': reason})
    known, unknown = control.traces(9003)['spans']
    assert known['rejection_reason'] == 'invalid_citation_or_item'
    assert 'rejection_reason' not in unknown


def test_final_wiki_publication_is_shared_create_only_and_idempotent(tmp_path, monkeypatch):
    from contextlib import nullcontext
    from control_plane import workspace_membership as membership
    monkeypatch.setattr('shared.adapters.workspace_write_lock', lambda *args: nullcontext())
    monkeypatch.setattr('llm.ports.commit_workspace_paths', lambda *args, **kwargs: 'sha')
    monkeypatch.setattr(control, 'meeting_post', lambda *args, **kwargs: {'valid': True})
    (tmp_path / '.git').mkdir()
    (tmp_path / 'policy').mkdir()
    (tmp_path / 'policy' / 'members.json').write_text(json.dumps([{'subject': '7', 'role': 'owner'}]), encoding='utf-8')
    monkeypatch.setattr(membership, 'require_role', lambda *args: 'contributor')
    monkeypatch.setattr(membership, '_ws_dir', lambda *args: tmp_path)
    settings = SimpleNamespace(workspaces_dir=str(tmp_path))
    value = {'meeting_id': 1, 'user_id': 7, 'workspace_id': 'team', 'markdown': '# Final state\n',
             'generation': '00000000-0000-0000-0000-000000000001', 'audience_stamp': 'a'*64,
             'publication_revision': 3, 'source_keys': {}}
    assert control.publish_snapshot(settings, value) == 'published'
    assert control.publish_snapshot(settings, value) == 'published'
    target = tmp_path / 'wiki' / 'meetings' / '1' / 'state.md'
    target.write_text('Human Wiki edits', encoding='utf-8')
    assert control.publish_snapshot(settings, value) == 'conflict'
    assert target.read_text(encoding='utf-8') == 'Human Wiki edits'
    assert control.publish_snapshot(settings, dict(value, workspace_id=None)) == 'export_only'


def test_worker_fetches_only_owner_bound_payload_reference(monkeypatch):
    monkeypatch.setenv('TINA_OWNER', '7')
    key = 'meeting_state_job:1:00000000-0000-0000-0000-000000000001'
    class PayloadStream(Stream):
        def get(self, requested):
            assert requested == key
            return json.dumps(job())
        def delete(self, requested):
            assert requested == key
    completion = SimpleNamespace(name='fake', complete=lambda *args, **kwargs: CompletionResult(text='{"items":[]}'))
    value = run(PayloadStream(), MEETING_STATE_PREFIX + json.dumps({'user_id': 7, 'meeting_id': 1, 'job_key': key}), completion=completion)
    assert value.get('output') == {'items': [], 'links': [], 'explicit_transition': False}


def test_worker_aborts_before_call_when_cancellation_signal_is_revoked(monkeypatch):
    monkeypatch.setenv('TINA_OWNER', '7')
    job_value = job(); job_value['execution_key'] = 'meeting_state_lease:1:fast:00000000-0000-0000-0000-000000000001'
    job_key = 'meeting_state_job:1:00000000-0000-0000-0000-000000000001'
    class PayloadStream(Stream):
        def get(self, requested):
            return json.dumps(job_value) if requested == job_key else None
        def delete(self, _requested):
            pass
    called = []
    completion = SimpleNamespace(name='fake', complete=lambda *args, **kwargs: called.append(True))
    value = run(PayloadStream(), MEETING_STATE_PREFIX + json.dumps({'user_id': 7, 'meeting_id': 1, 'job_key': job_key}), completion=completion)
    assert value.get('error') == 'InterruptedError' and not called


def test_internal_roster_requires_secret_and_rejects_corrupt_authority(tmp_path):
    from fastapi.testclient import TestClient
    from control_plane.api import create_app
    from control_plane.dispatch import Dispatcher
    from shared.config import load_settings
    from .test_api import _FakeIdentity, _FakeRuntime
    folder = tmp_path / 'team' / 'policy'
    folder.mkdir(parents=True)
    path = folder / 'members.json'
    path.write_text(json.dumps([{'subject': '7', 'role': 'owner'}, {'subject': '8', 'role': 'contributor'}]), encoding='utf-8')
    settings = load_settings(internal_api_secret='test-roster-secret', workspaces_dir=str(tmp_path))
    client = TestClient(create_app(Dispatcher(settings, _FakeRuntime(), _FakeIdentity())))
    route = '/api/internal/meeting-state-roster?workspace_id=team'
    assert client.get(route).status_code == 403
    headers = {'X-Internal-Secret': 'test-roster-secret'}
    assert client.get(route, headers=headers).json() == {'subjects': [7, 8]}
    path.write_text('not JSON', encoding='utf-8')
    assert client.get(route, headers=headers).status_code == 503


def test_document_research_is_shared_bounded_and_revalidates_hashes(tmp_path):
    from control_plane.live_assist_documents import retrieve, validate_sources, document_file
    policy = tmp_path / 'team' / 'policy'
    wiki = tmp_path / 'team' / 'wiki'
    private = tmp_path / 'private' / 'wiki'
    policy.mkdir(parents=True); wiki.mkdir(); private.mkdir(parents=True)
    (policy / 'members.json').write_text(json.dumps([{'subject': '7', 'role': 'owner'}, {'subject': '8', 'role': 'contributor'}]), encoding='utf-8')
    (private / 'secret.md').write_text('retry budget PRIVATE_WORKSPACE_TEXT', encoding='utf-8')
    for i in range(8):
        (wiki / f'retry-{i}.md').write_text(f'Retry budget for service {i}: use exponential backoff.', encoding='utf-8')
    settings = SimpleNamespace(workspaces_dir=str(tmp_path))
    docs = retrieve(settings, 'team', 'retry budget', [7, 8])
    assert len(docs) == 5
    assert 'PRIVATE_WORKSPACE_TEXT' not in json.dumps(docs)
    body = {'workspace_id': 'team', 'viewers': [7, 8], 'documents': [{k: d[k] for k in ('document_id', 'path', 'sha256', 'workspace_id')} for d in docs]}
    assert len(validate_sources(settings, body)['valid_ids']) == 5
    (tmp_path / 'team' / docs[0]['path']).write_text('Changed document', encoding='utf-8')
    assert docs[0]['document_id'] not in validate_sources(settings, body)['valid_ids']
    assert validate_sources(settings, dict(body, viewers=[7, 8, 9]))['valid_ids'] == []
    with pytest.raises(PermissionError):
        retrieve(settings, 'team', 'retry', [7, 9])
    with pytest.raises(ValueError):
        document_file(settings, 'team', '../private/wiki/secret.md')
    with pytest.raises(ValueError):
        document_file(settings, 'team', '.git/config.md')


def test_operator_profile_and_retry_routes_are_internal(monkeypatch):
    from fastapi.testclient import TestClient
    from control_plane.api import create_app
    from control_plane.dispatch import Dispatcher
    from shared.config import load_settings
    from .test_api import _FakeIdentity, _FakeRuntime
    called = []
    monkeypatch.setattr(control, 'meeting_post', lambda settings, job, action, payload: called.append((job, action)) or {'retried': True})
    settings = load_settings(internal_api_secret='ops-secret')
    client = TestClient(create_app(Dispatcher(settings, _FakeRuntime(), _FakeIdentity())))
    path = '/api/admin/meeting-state/42'
    assert client.get(path).status_code == 403
    headers = {'X-Internal-Secret': 'ops-secret'}
    assert client.get(path, headers=headers).json()['best_effort'] is True
    assert client.post(path, headers=headers).json() == {'retried': True}
    assert called == [({'user_id': 0, 'meeting_id': 42}, 'retry')]


def test_reason_worker_accepts_document_citations_without_fabricated_speakers(monkeypatch):
    monkeypatch.setenv('TINA_OWNER', '7')
    source = {'document_id': 'd'*64, 'sha256': 'a'*64, 'workspace_id': 'team', 'path': 'wiki/retries.md', 'text': 'Retry budget is three attempts.'}
    value = job(); value.update(role='reason', segments=[source])
    class Completion:
        name = 'fake'
        def complete(self, prompt, **kwargs):
            assert 'wiki/retries.md' in prompt
            return CompletionResult(text=json.dumps({'patches': [{'id': 'item1', 'text': source['text'],
                'evidence': [{k: source[k] for k in ('document_id', 'sha256')} | {'quote': source['text']}]}],
                'summaries': {'current': source['text'], 'meeting': source['text']}}))
    output = run(Stream(), MEETING_STATE_PREFIX + json.dumps(value), completion=Completion())
    assert not output.get('error')
    assert 'speaker_name' not in output['output']['patches'][0]['evidence'][0]


def test_language_detection_and_vietnamese_prompt_directive(monkeypatch):
    from worker.live_assist import detect_meeting_language, language_directive
    monkeypatch.setenv('TINA_OWNER', '7')

    vi_segments = [
        {'segment_id': 's1', 'revision': 0, 'speaker_revision': 0, 'speaker_name': 'Minh',
         'start_ms': 1000, 'text': 'Mình chốt lịch release thứ Năm nhé, Nam kiểm tra lại script rollback.'},
    ]
    en_segments = [
        {'segment_id': 's1', 'revision': 0, 'speaker_revision': 0, 'speaker_name': 'Alex',
         'start_ms': 1000, 'text': 'Should we test the rollback script before the Thursday release?'},
    ]
    doc_only = [
        {'document_id': 'd' * 64, 'sha256': 'a' * 64, 'path': 'wiki/en.md', 'text': 'The team should verify retries.'},
    ]

    assert detect_meeting_language(vi_segments) == 'vi'
    assert detect_meeting_language(en_segments) == 'en'
    assert detect_meeting_language(doc_only, {'previous': vi_segments}) == 'vi'
    assert detect_meeting_language([]) == 'auto'
    assert 'natural, concise Vietnamese' in language_directive('vi')
    assert 'Do NOT translate Vietnamese speech into English' in language_directive('vi')

    seen = {}
    class Completion:
        name = 'fake'
        def complete(self, prompt, *, system, model):
            seen['prompt'] = prompt
            seen['system'] = system
            return CompletionResult(text=json.dumps({
                'items': [
                    {
                        'key': 'k1',
                        'type': 'claim',
                        'text': 'Anh ơi!',
                        'evidence': [{'segment_id': 's1', 'revision': 0, 'speaker_revision': 0,
                                      'speaker_name': 'Minh', 'start_ms': 1000, 'quote': 'Mình chốt lịch release'}],
                    },
                    {
                        'key': 'k2',
                        'type': 'task',
                        'text': 'Kiểm tra lại script rollback',
                        'details': {'assignees_text': ['Nam'], 'agenda_ids': []},
                        'evidence': [{'segment_id': 's1', 'revision': 0, 'speaker_revision': 0,
                                      'speaker_name': 'Minh', 'start_ms': 1000, 'quote': 'Nam kiểm tra lại script rollback.'}],
                    },
                ],
                'links': [
                    {
                        'from': 'k1', 'to': 'k2', 'rationale': 'phatic',
                        'evidence': [{'segment_id': 's1', 'revision': 0, 'speaker_revision': 0,
                                      'speaker_name': 'Minh', 'start_ms': 1000, 'quote': 'Mình chốt lịch release'}],
                    },
                ],
                'explicit_transition': False,
            }), model=model)

    vi_job = dict(job(), segments=vi_segments)
    result = run(Stream(), MEETING_STATE_PREFIX + json.dumps(vi_job), completion=Completion())
    assert not result.get('error')
    assert 'This meeting is spoken in Vietnamese' in seen['prompt']
    assert 'Signal & Noise Filter' in seen['prompt']
    assert 'predominant spoken language' in seen['system']
    # Pure phatic filler claim ("Anh ơi!") and its dangling link are pruned cleanly; real Vietnamese task stays.
    assert [i['text'] for i in result['output']['items']] == ['Kiểm tra lại script rollback']
    assert result['output']['links'] == []
    assert result['provenance']['prompt_version'] == '4'


def test_reason_worker_injects_vietnamese_directive_and_auto_agenda_rules(monkeypatch):
    monkeypatch.setenv('TINA_OWNER', '7')
    vi_job = dict(
        job(text='Chốt kế hoạch triển khai tuần này và phân công kiểm thử.'),
        role='reason',
        context={'agenda': [], 'items': [], 'summaries': {'current': '', 'meeting': ''}},
    )
    seen = {}
    class Completion:
        name = 'fake'
        def complete(self, prompt, *, system, model):
            seen['prompt'] = prompt
            return CompletionResult(
                text=json.dumps({
                    'patches': [],
                    'summaries': {
                        'current': 'Đang chốt kế hoạch triển khai tuần này.',
                        'meeting': 'Nhóm đang chốt kế hoạch triển khai và phân công kiểm thử.',
                    },
                }),
                model=model,
            )
    result = run(Stream(), MEETING_STATE_PREFIX + json.dumps(vi_job), completion=Completion())
    assert not result.get('error')
    assert 'This meeting is spoken in Vietnamese' in seen['prompt']
    assert 'promote up to 3–5' in seen['prompt']
    assert 'Actively withdraw' in seen['prompt']
    assert result['output']['summaries']['meeting'].startswith('Nhóm đang chốt')


def test_detect_language_preserves_vietnamese_on_short_english_tech_batch():
    from worker.live_assist import detect_meeting_language, FAST

    # Short English/technical utterance during an ongoing Vietnamese meeting must stay 'vi'.
    short_tech = [{'segment_id': 's2', 'text': 'OK, deploy Redis with the new config before Friday.'}]
    vi_summary_ctx = {
        'summaries': {
            'meeting': 'Nhóm đang chốt lịch triển khai Redis trên staging và kiểm thử rollback.',
            'current': 'Thảo luận cấu hình Redis mới.',
        },
        'items': [],
    }
    assert detect_meeting_language(short_tech, vi_summary_ctx) == 'vi'

    # Doc-only segments should also fall back to context.summaries.
    doc_only = [{'document_id': 'd' * 64, 'sha256': 'a' * 64, 'text': 'Redis configuration guide.'}]
    assert detect_meeting_language(doc_only, vi_summary_ctx) == 'vi'

    # Genuine English meeting with a single Vietnamese proper name stays 'en'.
    en_segments = [{'segment_id': 's3', 'text': 'We should test the deployment pipeline with the team tomorrow.'}]
    en_ctx = {'items': [{'text': 'Ask Nguyễn to review the PR'}]}
    assert detect_meeting_language(en_segments, en_ctx) == 'en'

    # FAST prompt must not instruct extraction to emit duplicate agenda items when host agenda is empty.
    assert 'rather than emitting "agenda" items during' in FAST


def test_prune_phatic_fast_output_handles_keyless_items_and_orphan_question_id():
    from worker.live_assist import _prune_phatic_fast_output

    raw = {
        'items': [
            {'type': 'claim', 'text': 'Alo!', 'evidence': []},
            {'key': 'q0', 'type': 'question', 'text': 'Mọi người nghe rõ không?', 'evidence': []},
            {
                'key': 't1',
                'type': 'task',
                'text': 'Chạy kiểm thử rollback trên staging',
                'details': {'question_id': 'q0', 'agenda_ids': []},
                'evidence': [],
            },
        ],
        'links': [{'from': 't1', 'to': 'q0', 'rationale': 'reply', 'evidence': []}],
        'explicit_transition': False,
    }
    pruned = _prune_phatic_fast_output(raw)
    assert [i['text'] for i in pruned['items']] == ['Chạy kiểm thử rollback trên staging']
    assert 'question_id' not in pruned['items'][0]['details']
    assert pruned['links'] == []
    # Original input details dict was not mutated in place.
    assert raw['items'][2]['details']['question_id'] == 'q0'


def test_worker_extracts_prose_wrapped_json_without_extra_call(monkeypatch):
    monkeypatch.setenv('TINA_OWNER', '7')
    stream = Stream()
    calls = []

    class Completion:
        name = 'fake'

        def complete(self, prompt, *, system, model):
            calls.append(prompt)
            return CompletionResult(
                text='Dùng {id} từ ngữ cảnh:\n```json\n{"items":[],"links":[],"explicit_transition":false}\n```\nChúc buổi họp tốt đẹp!',
                model=model,
            )

    output = run(stream, MEETING_STATE_PREFIX + json.dumps(job()), completion=Completion())
    assert not output.get('error')
    assert output['output'] == {'items': [], 'links': [], 'explicit_transition': False}
    assert len(calls) == 1


def test_worker_aborts_before_repair_if_execution_key_revoked(monkeypatch):
    monkeypatch.setenv('TINA_OWNER', '7')

    class RevokingStream(Stream):
        def __init__(self):
            super().__init__()
            self.alive = True

        def get(self, key):
            return '1' if self.alive else None

    stream = RevokingStream()
    calls = []

    class Completion:
        name = 'fake'

        def complete(self, prompt, *, system, model):
            calls.append(prompt)
            stream.alive = False  # revoked while attempt 1 ran
            return CompletionResult(text='not json', model=model)

    j = dict(job(), execution_key='meeting_state_lease:1:fast:00000000-0000-0000-0000-000000000001')
    output = run(stream, MEETING_STATE_PREFIX + json.dumps(j), completion=Completion())
    assert output.get('error') == 'InterruptedError'
    assert len(calls) == 1


def test_worker_self_repairs_invalid_json_or_schema_in_one_retry(monkeypatch):
    monkeypatch.setenv('TINA_OWNER', '7')
    stream = Stream()
    replies = iter([
        '{"items":[{"type":"invalid_enum","text":"Broken","evidence":[]}]}',
        '{"items":[],"links":[],"explicit_transition":false}',
    ])
    prompts = []

    class Completion:
        name = 'fake'

        def complete(self, prompt, *, system, model):
            prompts.append(prompt)
            return CompletionResult(text=next(replies), model=model)

    output = run(stream, MEETING_STATE_PREFIX + json.dumps(job()), completion=Completion())
    assert not output.get('error')
    assert output['output'] == {'items': [], 'links': [], 'explicit_transition': False}
    assert len(prompts) == 2
    assert 'CORRECTION:' in prompts[1]
    assert 'schema violation' in prompts[1]
    parse_spans = [row for key, row in stream.rows if key == 'meeting_state_spans' and row['stage'] == 'parse_and_schema']
    assert [s['status'] for s in parse_spans] == ['error', 'ok']
