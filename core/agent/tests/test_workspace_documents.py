import hashlib
import os
import subprocess

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from control_plane.workspace_documents import register
from control_plane.workspace_reader import WorkspaceReader


@pytest.fixture
def setup(tmp_path):
    base = tmp_path / 'owner'; base.mkdir()
    subprocess.run(['git', 'init', '-q', str(base)], check=True)
    reader = WorkspaceReader(str(tmp_path))
    def target(request, slug):
        if request.headers.get('x-user-id', 'owner') != 'owner' or slug == 'foreign':
            raise HTTPException(403, 'Not yours')
        return base
    app = FastAPI()
    register(app, lambda r: 'owner', target, target, reader)
    return TestClient(app), base


def test_save_preserves_concurrent_edits_and_commits_only_the_selected_path(setup):
    client, base = setup
    (base / 'unrelated.md').write_text('keep')
    subprocess.run(['git', '-C', str(base), 'add', 'unrelated.md'], check=True)
    body = {'path': 'wiki/test.md', 'content': '# First', 'expected_sha256': None, 'commit': True}
    result = client.put('/api/workspace/document', json=body)
    assert result.status_code == 200 and result.json()['commit']
    assert subprocess.check_output(['git', '-C', str(base), 'show', '--format=', '--name-only', 'HEAD']).decode().strip() == 'wiki/test.md'
    assert 'unrelated.md' in subprocess.check_output(['git', '-C', str(base), 'diff', '--cached', '--name-only']).decode()
    loaded = client.get('/api/workspace/document?path=wiki/test.md').json()
    assert loaded['sha256'] == hashlib.sha256(b'# First').hexdigest()
    (base / 'wiki/test.md').write_text('Changed elsewhere')
    assert client.put('/api/workspace/document', json=body | {'expected_sha256': loaded['sha256'], 'content': 'draft'}).status_code == 409
    assert (base / 'wiki/test.md').read_text() == 'Changed elsewhere'


def test_rejects_foreign_workspace_traversal_policy_and_invalid_entities(setup, tmp_path):
    client, base = setup
    for path in ['../secret.md', '/tmp/secret.md', '.claude/secret.md', 'policy/access.md']:
        assert client.put('/api/workspace/document', json={'path': path, 'content': 'bad'}).status_code in (400, 403)
    assert client.put('/api/workspace/document', json={'path': 'kg/entities/person/bad.md', 'content': 'missing schema'}).status_code == 422
    assert client.put('/api/workspace/document', json={'path': 'wiki/a.md', 'content': 'bad', 'slug': 'foreign'}).status_code == 403
    (base / 'wiki').symlink_to(tmp_path)
    assert client.put('/api/workspace/document', json={'path': 'wiki/a.md', 'content': 'bad'}).status_code == 400


def test_search_content_and_guarded_move_delete(setup, tmp_path):
    client, base = setup
    (base / 'wiki').mkdir()
    (base / 'wiki/a.md').write_text('# Notes\n\nNgân sách được chốt.')
    (base / '.private').mkdir()
    (base / '.private/secret.md').write_text('Ngân sách bí mật')
    (tmp_path / 'outside.md').write_text('Ngân sách ngoài workspace')
    (base / 'wiki/escape.md').symlink_to(tmp_path / 'outside.md')
    hits = client.get('/api/workspace/search', params={'q': 'NGÂN SÁCH'}).json()['hits']
    assert [(h['path'], h['line']) for h in hits] == [('wiki/a.md', 3)]
    assert client.get('/api/workspace/search', params={'q': 'x', 'slug': 'foreign'}).status_code == 403
    loaded = client.get('/api/workspace/document', params={'path': 'wiki/a.md'}).json()
    body = {'path': 'wiki/a.md', 'destination': 'notes/moved.md', 'expected_sha256': loaded['sha256']}
    assert client.post('/api/workspace/document/move', json=body | {'expected_sha256': '0' * 64}).status_code == 409
    assert client.post('/api/workspace/document/move', json=body).status_code == 200
    assert not (base / 'wiki/a.md').exists()
    assert (base / 'notes/moved.md').read_text() == '# Notes\n\nNgân sách được chốt.'
    assert client.post('/api/workspace/document/delete', json={'path': 'notes/moved.md', 'expected_sha256': '0' * 64}).status_code == 409
    assert client.post('/api/workspace/document/delete', json={'path': 'notes/moved.md', 'expected_sha256': loaded['sha256']}).status_code == 200
    assert not (base / 'notes/moved.md').exists()


def test_file_changes_reject_overwrite_symlinks_and_foreign_workspaces(setup):
    client, base = setup
    (base / 'wiki').mkdir()
    source, existing = base / 'wiki/a.md', base / 'wiki/existing.md'
    source.write_text('Original'); existing.write_text('Keep destination')
    fingerprint = hashlib.sha256(b'Original').hexdigest()
    body = {'path': 'wiki/a.md', 'destination': 'wiki/existing.md', 'expected_sha256': fingerprint}
    assert client.post('/api/workspace/document/move', json=body).status_code == 409
    assert source.read_text() == 'Original' and existing.read_text() == 'Keep destination'
    (base / 'wiki/link.md').symlink_to(source)
    assert client.post('/api/workspace/document/delete', json={'path': 'wiki/link.md', 'expected_sha256': fingerprint}).status_code == 400
    for destination in ['../outside.md', '.private/policy.md', 'kg/entities/person/invalid.md']:
        assert client.post('/api/workspace/document/move', json=body | {'destination': destination}).status_code in (400, 403, 422)
    assert source.read_text() == 'Original'
    assert client.post('/api/workspace/document/move', json=body | {'slug': 'foreign'}).status_code == 403
    assert client.post('/api/workspace/document/delete', json={'path': 'wiki/a.md', 'expected_sha256': fingerprint, 'slug': 'foreign'}).status_code == 403


def test_search_reports_bounded_results(setup):
    client, base = setup
    (base / 'README.md').write_text('match\n' * 60)
    response = client.get('/api/workspace/search', params={'q': 'match'}).json()
    assert len(response['hits']) == 50 and response['bounded'] is True
    assert client.get('/api/workspace/search', params={'q': '  '}).status_code == 422


def test_move_preview_rewrites_links_only_after_confirmation(setup):
    client, base = setup
    (base / 'wiki').mkdir(); (base / 'docs').mkdir()
    original = '# Budget\n\n[Other](other.md)\n'
    (base / 'wiki/budget.md').write_text(original)
    references = '[[Budget|The plan]] [Budget](../wiki/budget.md#decision)\n`[[Budget]]`\n'
    (base / 'docs/index.md').write_text(references)
    fingerprint = hashlib.sha256(original.encode()).hexdigest()
    body = {'path': 'wiki/budget.md', 'destination': 'notes/renamed.md', 'expected_sha256': fingerprint}
    preview = client.post('/api/workspace/document/move/preview', json=body)
    assert preview.status_code == 200
    plan = preview.json()
    assert {change['path'] for change in plan['changes']} == {'wiki/budget.md', 'docs/index.md'}
    assert plan['warnings'] == []
    assert (base / 'wiki/budget.md').read_text() == original
    assert (base / 'docs/index.md').read_text() == references
    assert not (base / 'notes').exists()
    assert client.post('/api/workspace/document/move', json=body | {'update_links': True}).status_code == 422
    result = client.post('/api/workspace/document/move', json=body | {'update_links': True, 'expected_plan': plan['fingerprint']})
    assert result.status_code == 200 and result.json()['updated_links'] == 3
    assert not (base / 'wiki/budget.md').exists()
    assert (base / 'notes/renamed.md').read_text() == '# Budget\n\n[Other](../wiki/other.md)\n'
    assert (base / 'docs/index.md').read_text() == '[[notes/renamed.md|The plan]] [Budget](../notes/renamed.md#decision)\n`[[Budget]]`\n'


@pytest.mark.parametrize('edit', ['reference', 'new-reference', 'source', 'destination'])
def test_move_rejects_stale_preview_without_mutating_files(setup, edit):
    client, base = setup
    (base / 'wiki').mkdir()
    (base / 'wiki/a.md').write_text('Original')
    (base / 'README.md').write_text('[Link](wiki/a.md)')
    body = {'path': 'wiki/a.md', 'destination': 'notes/b.md', 'expected_sha256': hashlib.sha256(b'Original').hexdigest()}
    plan = client.post('/api/workspace/document/move/preview', json=body).json()
    target = {'reference': 'README.md', 'new-reference': 'wiki/new.md', 'source': 'wiki/a.md', 'destination': 'notes/b.md'}[edit]
    changed = base / target
    changed.parent.mkdir(parents=True, exist_ok=True)
    changed.write_text('Changed ' + ('[Link](wiki/a.md)' if edit == 'new-reference' else 'elsewhere'))
    snapshot = {str(path.relative_to(base)): path.read_bytes() for path in base.rglob('*.md')}
    result = client.post('/api/workspace/document/move', json=body | {'update_links': True, 'expected_plan': plan['fingerprint']})
    assert result.status_code == 409
    assert {str(path.relative_to(base)): path.read_bytes() for path in base.rglob('*.md')} == snapshot


def test_move_rolls_back_link_changes_when_publication_fails(setup, monkeypatch):
    from control_plane import workspace_documents as api
    client, base = setup
    (base / 'wiki').mkdir()
    (base / 'wiki/a.md').write_text('Original')
    (base / 'README.md').write_text('[Link](wiki/a.md)')
    (base / 'wiki/c.md').write_text('[Link](a.md)')
    body = {'path': 'wiki/a.md', 'destination': 'notes/b.md', 'expected_sha256': hashlib.sha256(b'Original').hexdigest()}
    plan = client.post('/api/workspace/document/move/preview', json=body).json()
    write = api.atomic_write
    def fail(path, content, **kwargs):
        if path == base / 'wiki/c.md' and content != b'[Link](a.md)':
            raise OSError('Injected disk failure')
        return write(path, content, **kwargs)
    monkeypatch.setattr(api, 'atomic_write', fail)
    result = client.post('/api/workspace/document/move', json=body | {'update_links': True, 'expected_plan': plan['fingerprint']})
    assert result.status_code == 503
    assert (base / 'wiki/a.md').read_text() == 'Original'
    assert (base / 'README.md').read_text() == '[Link](wiki/a.md)'
    assert (base / 'wiki/c.md').read_text() == '[Link](a.md)'
    assert not (base / 'notes/b.md').exists()


def test_preview_reports_ambiguous_and_uneditable_links_without_touching_them(setup):
    client, base = setup
    (base / 'wiki').mkdir(); (base / 'notes').mkdir(); (base / 'policy').mkdir()
    (base / 'wiki/a.md').write_text('Original')
    (base / 'notes/a.md').write_text('Other')
    (base / 'README.md').write_text('[[A]]')
    (base / 'policy/help.md').write_text('[Link](wiki/a.md)')
    body = {'path': 'wiki/a.md', 'destination': 'notes/b.md', 'expected_sha256': hashlib.sha256(b'Original').hexdigest()}
    plan = client.post('/api/workspace/document/move/preview', json=body).json()
    assert any('ambiguous' in warning for warning in plan['warnings'])
    assert any('read-only' in warning for warning in plan['warnings'])
    assert client.post('/api/workspace/document/move/preview', json=body | {'slug': 'foreign'}).status_code == 403
    assert client.post('/api/workspace/document/move', json=body | {'update_links': True, 'expected_plan': plan['fingerprint']}).status_code == 200
    assert (base / 'README.md').read_text() == '[[A]]'
    assert (base / 'policy/help.md').read_text() == '[Link](wiki/a.md)'


def test_move_keeps_original_if_an_external_writer_changes_the_new_destination(setup, monkeypatch):
    from control_plane import workspace_documents as api
    client, base = setup
    (base / 'wiki').mkdir()
    (base / 'wiki/a.md').write_text('Original')
    (base / 'README.md').write_text('[Link](wiki/a.md)')
    body = {'path': 'wiki/a.md', 'destination': 'notes/b.md', 'expected_sha256': hashlib.sha256(b'Original').hexdigest()}
    plan = client.post('/api/workspace/document/move/preview', json=body).json()
    write = api.atomic_write
    def external_write(path, content, **kwargs):
        write(path, content, **kwargs)
        if kwargs.get('create'):
            path.write_text('External edit')
    monkeypatch.setattr(api, 'atomic_write', external_write)
    result = client.post('/api/workspace/document/move', json=body | {'update_links': True, 'expected_plan': plan['fingerprint']})
    assert result.status_code == 503
    assert (base / 'wiki/a.md').read_text() == 'Original'
    assert (base / 'notes/b.md').read_text() == 'External edit'
    assert (base / 'README.md').read_text() == '[Link](wiki/a.md)'


def test_accepts_entity_frontmatter_with_quoted_or_unquoted_dates_and_crlf(setup):
    client, base = setup
    # 1. Quoted ISO date-time (generated by Knowledge UI templates)
    quoted_doc = (
        '---\n'
        'id: person/tquang\n'
        'type: person\n'
        'title: TQuang\n'
        'updated: "2026-11-28T05:07:03.000Z"\n'
        '---\n\n# TQuang\n'
    )
    res1 = client.put('/api/workspace/document', json={
        'path': 'kg/entities/person/tquang.md',
        'content': quoted_doc,
        'expected_sha256': None,
        'commit': True,
    })
    assert res1.status_code == 200
    assert (base / 'kg/entities/person/tquang.md').is_file()

    # 2. Unquoted YAML date (raw hand-edit / AI) + CRLF line endings
    crlf_doc = (
        '---\r\n'
        'id: project/q4-plan\r\n'
        'type: project\r\n'
        'title: "2026"\r\n'
        'updated: 2026-11-28\r\n'
        '---\r\n\r\n# 2026\r\n'
    )
    res2 = client.put('/api/workspace/document', json={
        'path': 'kg/entities/project/q4-plan.md',
        'content': crlf_doc,
        'expected_sha256': None,
        'commit': False,
    })
    assert res2.status_code == 200

    # 3. Still rejects truly invalid entity frontmatter (missing required fields or non-string title)
    bad_numeric_title = '---\nid: person/2026\ntype: person\ntitle: 2026\n---\n\n# 2026\n'
    assert client.put('/api/workspace/document', json={
        'path': 'kg/entities/person/2026.md',
        'content': bad_numeric_title,
        'expected_sha256': None,
    }).status_code == 422


def test_okf_phase3_verify_status_and_bundle_upgrade(setup, tmp_path):
    from shared.okf import extract_okf_metadata, parse_frontmatter

    client, base = setup
    (base / 'kg' / 'entities' / 'company').mkdir(parents=True)
    (base / 'kg' / 'entities' / 'project').mkdir(parents=True)
    (base / 'kg' / 'index.md').write_text('# Legacy KG\n\n- [entities](entities/index.md)\n', encoding='utf-8')
    (base / 'kg' / 'entities' / 'company' / 'acme.md').write_text(
        '---\n'
        'id: company/acme\n'
        'type: company\n'
        'title: Acme Corp\n'
        'status: stable\n'
        'x-custom-keep: preserved\n'
        'generated:\n'
        '  by: tina-agent/0.12\n'
        '  at: "2026-06-25T10:00:00Z"\n'
        'verified:\n'
        '- by: human:owner\n'
        '  at: "2026-06-20T09:00:00Z"\n'
        '---\n\nBody paragraph.\n',
        encoding='utf-8',
    )
    (base / 'kg' / 'entities' / 'project' / 'old-api.md').write_text(
        '---\n'
        'id: project/old-api\n'
        'type: project\n'
        'title: Old API\n'
        'status: deprecated\n'
        'superseded_by: /entities/company/acme.md\n'
        'stale_after: "2020-01-01T00:00:00Z"\n'
        '---\n\nDeprecated.\n',
        encoding='utf-8',
    )
    (base / 'kg' / 'entities' / 'project' / 'bad-gen.md').write_text(
        '---\n'
        'id: project/bad-gen\n'
        'type: project\n'
        'title: Malformed Gen\n'
        'generated: { by: "tina/0.12", at: "2026-06-20T10:00:00" }\n'
        '---\n\nNaive datetime.\n',
        encoding='utf-8',
    )
    # Symlink outside workspace must be ignored by okf/status
    outside = tmp_path / 'secret.md'
    outside.write_text('---\ntype: secret\ntitle: Secret\n---\nLeak\n', encoding='utf-8')
    (base / 'kg' / 'entities' / 'company' / 'escape.md').symlink_to(outside)

    # 1. GET /api/workspace/okf/status reports legacy bundle + review/stale/deprecated counts
    st = client.get('/api/workspace/okf/status')
    assert st.status_code == 200
    body = st.json()
    assert body['bundle_version'] is None
    assert body['needs_bundle_upgrade'] is True
    assert body['writable'] is True
    assert body['counts']['total_concepts'] == 3
    assert body['counts']['needs_review'] >= 1
    assert body['counts']['stale'] == 1
    assert body['counts']['deprecated'] == 1
    assert all('escape.md' not in item['path'] for item in body['items'])
    assert client.get('/api/workspace/okf/status', params={'slug': 'foreign'}).status_code == 403

    # 2. POST /api/workspace/okf/upgrade-bundle upgrades kg/index.md idempotently without adding `type`
    assert client.post('/api/workspace/okf/upgrade-bundle', json={'slug': 'foreign'}).status_code == 403
    up1 = client.post('/api/workspace/okf/upgrade-bundle', json={'commit': True})
    assert up1.status_code == 200
    assert up1.json()['upgraded'] is True
    assert up1.json()['bundle_version'] == '0.3'
    assert up1.json()['commit']
    idx_fm, idx_body = parse_frontmatter((base / 'kg' / 'index.md').read_text(encoding='utf-8'))
    assert idx_fm['okf_version'] == '0.3'
    assert 'type' not in idx_fm
    assert '# Legacy KG' in idx_body

    up2 = client.post('/api/workspace/okf/upgrade-bundle', json={'commit': True})
    assert up2.status_code == 200 and up2.json()['upgraded'] is False

    # 3. POST /api/workspace/document/verify stamps authenticated human:owner, keeps x-custom-keep, commits to Git
    loaded = client.get('/api/workspace/document', params={'path': 'kg/entities/company/acme.md'}).json()
    assert client.post('/api/workspace/document/verify', json={
        'path': 'kg/entities/company/acme.md',
        'expected_sha256': '0' * 64,
    }).status_code == 409
    assert client.post('/api/workspace/document/verify', json={
        'path': 'kg/entities/company/acme.md',
        'expected_sha256': loaded['sha256'],
        'slug': 'foreign',
    }).status_code == 403
    assert client.post('/api/workspace/document/verify', json={
        'path': 'kg/index.md',
        'expected_sha256': hashlib.sha256((base / 'kg' / 'index.md').read_bytes()).hexdigest(),
    }).status_code == 422
    bad_loaded = client.get('/api/workspace/document', params={'path': 'kg/entities/project/bad-gen.md'}).json()
    assert client.post('/api/workspace/document/verify', json={
        'path': 'kg/entities/project/bad-gen.md',
        'expected_sha256': bad_loaded['sha256'],
    }).status_code == 422

    verified = client.post('/api/workspace/document/verify', json={
        'path': 'kg/entities/company/acme.md',
        'expected_sha256': loaded['sha256'],
        'commit': True,
    })
    assert verified.status_code == 200
    vbody = verified.json()
    assert vbody['okf']['trust_tier'] == 'human-reviewed'
    assert vbody['commit']
    new_fm, new_body = parse_frontmatter(vbody['content'])
    assert new_fm['x-custom-keep'] == 'preserved'
    assert len(new_fm['verified']) == 2
    assert new_fm['verified'][-1]['by'] == 'human:owner'
    assert new_body.strip() == 'Body paragraph.'
    assert extract_okf_metadata(new_fm, rel_path='kg/entities/company/acme.md').trust_tier == 'human-reviewed'

    # 4. Status now shows bundle_version 0.3, needs_bundle_upgrade False, and human_reviewed == 1
    st2 = client.get('/api/workspace/okf/status').json()
    assert st2['bundle_version'] == '0.3'
    assert st2['needs_bundle_upgrade'] is False
    assert st2['counts']['human_reviewed'] == 1
    # Deprecated docs must NOT be counted in needs_review
    old_item = next(i for i in st2['items'] if i['path'] == 'kg/entities/project/old-api.md')
    assert old_item['needs_review'] is False


def test_okf_phase3_review_regressions_security_downgrade_and_extensions(setup):
    from shared.okf import parse_frontmatter, stamp_human_verification, upgrade_bundle_index_content

    client, base = setup
    (base / 'kg' / 'entities' / 'company').mkdir(parents=True)
    (base / 'wiki').mkdir(parents=True)

    # P0-1: Non-canonical `./kg/entities/...` cannot bypass entity schema validation
    no_id = '---\ntype: company\ntitle: Missing ID\n---\n\nBody.\n'
    (base / 'kg' / 'entities' / 'company' / 'no-id.md').write_text(no_id, encoding='utf-8')
    no_id_sha = hashlib.sha256(no_id.encode()).hexdigest()
    assert client.post('/api/workspace/document/verify', json={
        'path': './kg/entities/company/no-id.md',
        'expected_sha256': no_id_sha,
    }).status_code == 422

    # P0-2: Indented `---` inside a YAML block scalar must NOT close frontmatter early or bypass generated.at
    tricky_yaml = (
        '---\n'
        'type: concept\n'
        'title: Tricky YAML\n'
        'description: |\n'
        '  step 1\n'
        '  ---\n'
        '  step 2\n'
        'generated: { by: "tina-agent/0.12", at: "2026-06-20T10:00:00" }\n'
        '---\n\nBody text.\n'
    )
    (base / 'wiki' / 'tricky.md').write_text(tricky_yaml, encoding='utf-8')
    assert client.post('/api/workspace/document/verify', json={
        'path': 'wiki/tricky.md',
        'expected_sha256': hashlib.sha256(tricky_yaml.encode()).hexdigest(),
    }).status_code == 422
    assert (base / 'wiki' / 'tricky.md').read_text(encoding='utf-8') == tricky_yaml

    # P0-3: Non-mapping YAML in kg/index.md fails closed (422) instead of wiping content
    list_index = '---\n- keep-item-1\n- keep-item-2\n---\n\n# Important\n'
    (base / 'kg' / 'index.md').write_text(list_index, encoding='utf-8')
    assert client.post('/api/workspace/okf/upgrade-bundle', json={'commit': False}).status_code == 422
    assert (base / 'kg' / 'index.md').read_text(encoding='utf-8') == list_index

    # P1-1: Newer okf_version ("0.4") is NEVER downgraded to "0.3", and status reports needs_bundle_upgrade=False
    v04_index = '---\nokf_version: "0.4"\ntitle: Future KG\n---\n\n# Future\n'
    (base / 'kg' / 'index.md').write_text(v04_index, encoding='utf-8')
    st_v04 = client.get('/api/workspace/okf/status').json()
    assert st_v04['bundle_version'] == '0.4'
    assert st_v04['needs_bundle_upgrade'] is False
    up_v04 = client.post('/api/workspace/okf/upgrade-bundle', json={'commit': False})
    assert up_v04.status_code == 200
    assert up_v04.json()['upgraded'] is False
    assert up_v04.json()['bundle_version'] == '0.4'
    assert (base / 'kg' / 'index.md').read_text(encoding='utf-8') == v04_index

    # P1-1b: Existing 0.3 index.md with forbidden `type:` still strips `type:`
    cleaned_idx, changed = upgrade_bundle_index_content('---\nokf_version: "0.3"\ntype: bundle\ntitle: KG\n---\n\n# KG\n')
    assert changed is True
    cleaned_fm, _ = parse_frontmatter(cleaned_idx)
    assert cleaned_fm['okf_version'] == '0.3' and 'type' not in cleaned_fm

    # P1-2: Extension keys inside existing verified[] entries are preserved (OKF v0.3 §4.1)
    ext_doc = (
        '---\n'
        'type: concept\n'
        'title: With Ext\n'
        'verified:\n'
        '  - by: human:alice\n'
        '    at: "2026-06-20T09:00:00Z"\n'
        '    x-acme-ticket: JIRA-42\n'
        '    note: checked\n'
        '---\n\nBody.\n'
    )
    stamped, _ = stamp_human_verification(ext_doc, actor='owner', rel_path='wiki/ext.md')
    stamped_fm, _ = parse_frontmatter(stamped)
    assert stamped_fm['verified'][0]['x-acme-ticket'] == 'JIRA-42'
    assert stamped_fm['verified'][0]['note'] == 'checked'

    # P1-3: Root README.md and uppercase INDEX.MD cannot be verified
    (base / 'README.md').write_text('# Home\n', encoding='utf-8')
    assert client.post('/api/workspace/document/verify', json={
        'path': 'README.md',
        'expected_sha256': hashlib.sha256(b'# Home\n').hexdigest(),
    }).status_code == 422
    (base / 'wiki' / 'INDEX.MD').write_text('# Upper\n', encoding='utf-8')
    assert client.post('/api/workspace/document/verify', json={
        'path': 'wiki/INDEX.MD',
        'expected_sha256': hashlib.sha256(b'# Upper\n').hexdigest(),
    }).status_code == 403 or client.post('/api/workspace/document/verify', json={
        'path': 'wiki/INDEX.MD',
        'expected_sha256': hashlib.sha256(b'# Upper\n').hexdigest(),
    }).status_code == 422

    # P1-6 + P2-1: clear_stale_after clears expired stale_after, preserves future stale_after, and handles blank commit_message/x-user-email
    stale_doc = (
        '---\n'
        'type: concept\n'
        'title: Stale Concept\n'
        'stale_after: "2020-01-01T00:00:00Z"\n'
        '---\n\nNeeds review.\n'
    )
    (base / 'wiki' / 'stale.md').write_text(stale_doc, encoding='utf-8')
    res_stale = client.post(
        '/api/workspace/document/verify',
        headers={'x-user-email': '   '},
        json={
            'path': 'wiki/stale.md',
            'expected_sha256': hashlib.sha256(stale_doc.encode()).hexdigest(),
            'clear_stale_after': True,
            'commit': True,
            'commit_message': '   ',
        },
    )
    assert res_stale.status_code == 200
    assert res_stale.json()['okf']['stale'] is False
    assert res_stale.json()['okf']['trust_tier'] == 'human-reviewed'
    assert res_stale.json()['commit'] and res_stale.json()['commit_error'] is None
    last_msg = subprocess.check_output(['git', '-C', str(base), 'log', '-1', '--pretty=%s']).decode().strip()
    assert last_msg == 'Verify wiki/stale.md (OKF v0.3)'

    # P2-1: Control chars in commit_message rejected (422)
    assert client.post('/api/workspace/document/verify', json={
        'path': 'wiki/stale.md',
        'expected_sha256': res_stale.json()['sha256'],
        'commit_message': 'bad\nmsg',
    }).status_code == 422

    # P0-4: FIFO inside workspace does not hang okf/status
    fifo_path = base / 'wiki' / 'pipe.md'
    os.mkfifo(fifo_path)
    try:
        st_fifo = client.get('/api/workspace/okf/status')
        assert st_fifo.status_code == 200
        assert all(i['path'] != 'wiki/pipe.md' for i in st_fifo.json()['items'])
    finally:
        fifo_path.unlink(missing_ok=True)


