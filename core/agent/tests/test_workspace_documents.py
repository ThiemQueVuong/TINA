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


def test_okf_phase4a_deprecate_and_supersede(setup):
    """Phase 4A: 1-click Deprecate & Supersede enforces OKF v0.3 §5.4/§6.2, kg/ boundary, and cycle guards."""
    from shared.okf import deprecate_document_content

    # Pure helper: preserves verified[], extension keys, CRLF, and computes canonical relative path.
    raw_crlf = (
        '---\r\n'
        'id: project/v1\r\n'
        'type: project\r\n'
        'title: API v1\r\n'
        'x_owner: platform\r\n'
        'verified:\r\n'
        '  - by: human:alice\r\n'
        '    at: "2026-06-20T10:00:00Z"\r\n'
        '---\r\n\r\n'
        'Old API details.\r\n'
    )
    updated, meta = deprecate_document_content(
        raw_crlf,
        rel_path='kg/entities/project/v1.md',
        superseded_by_rel_path='kg/entities/project/v2.md',
    )
    assert '\r\n' in updated
    assert 'x_owner: platform' in updated
    assert 'superseded_by: v2.md' in updated
    assert meta.lifecycle_status == 'deprecated'
    assert meta.superseded_by == 'kg/entities/project/v2.md'
    assert meta.trust_tier == 'human-reviewed'

    # Cross-directory relative link inside kg/
    updated_cross, meta_cross = deprecate_document_content(
        '---\nid: project/v1\ntype: project\ntitle: V1\n---\n\nBody.\n',
        rel_path='kg/entities/project/v1.md',
        superseded_by_rel_path='kg/entities/company/acme.md',
    )
    assert 'superseded_by: ../company/acme.md' in updated_cross
    assert meta_cross.superseded_by == 'kg/entities/company/acme.md'

    # Deprecate-only removes any stale superseded_by
    cleared, meta_cleared = deprecate_document_content(
        updated,
        rel_path='kg/entities/project/v1.md',
        superseded_by_rel_path=None,
    )
    assert 'superseded_by' not in cleared
    assert meta_cleared.lifecycle_status == 'deprecated'
    assert meta_cleared.superseded_by is None

    # Helper rejects kg/ -> wiki/ escape and reserved files
    with pytest.raises(ValueError, match='inside kg/'):
        deprecate_document_content(
            '---\ntype: project\ntitle: V1\n---\n\nBody.\n',
            rel_path='kg/entities/project/v1.md',
            superseded_by_rel_path='wiki/replacement.md',
        )
    with pytest.raises(ValueError, match='Reserved'):
        deprecate_document_content('# Index\n', rel_path='kg/index.md')

    # Full API test with Git commit, optimistic locking, cycle detection, and status counts
    client, base = setup
    (base / 'kg' / 'entities' / 'project').mkdir(parents=True, exist_ok=True)
    (base / 'wiki').mkdir(parents=True, exist_ok=True)
    (base / 'kg' / 'index.md').write_text('---\nokf_version: "0.3"\ntitle: KG\n---\n\n# KG\n', encoding='utf-8')
    v1_content = (
        '---\n'
        'id: project/v1\n'
        'type: project\n'
        'title: API v1\n'
        'status: stable\n'
        'generated:\n'
        '  by: agent:tina\n'
        '  at: "2026-06-20T08:00:00Z"\n'
        '---\n\n'
        'Legacy v1.\n'
    )
    v2_content = (
        '---\n'
        'id: project/v2\n'
        'type: project\n'
        'title: API v2\n'
        'status: stable\n'
        '---\n\n'
        'Current v2.\n'
    )
    v3_content = (
        '---\n'
        'id: project/v3\n'
        'type: project\n'
        'title: API v3\n'
        'status: stable\n'
        '---\n\n'
        'Future v3.\n'
    )
    (base / 'kg' / 'entities' / 'project' / 'v1.md').write_text(v1_content, encoding='utf-8')
    (base / 'kg' / 'entities' / 'project' / 'v2.md').write_text(v2_content, encoding='utf-8')
    (base / 'kg' / 'entities' / 'project' / 'v3.md').write_text(v3_content, encoding='utf-8')
    (base / 'wiki' / 'outside.md').write_text('---\ntype: concept\ntitle: Outside\n---\n\nOutside.\n', encoding='utf-8')
    (base / 'README.md').write_text('# Home\n', encoding='utf-8')

    v1_sha = hashlib.sha256(v1_content.encode()).hexdigest()
    v2_sha = hashlib.sha256(v2_content.encode()).hexdigest()
    v3_sha = hashlib.sha256(v3_content.encode()).hexdigest()

    # 409 on stale SHA
    assert client.post('/api/workspace/document/supersede', json={
        'path': 'kg/entities/project/v1.md',
        'expected_sha256': '0' * 64,
        'superseded_by': 'kg/entities/project/v2.md',
    }).status_code == 409

    # 422 on reserved / README / self / kg->wiki / missing replacement (404)
    assert client.post('/api/workspace/document/supersede', json={
        'path': 'README.md',
        'expected_sha256': hashlib.sha256(b'# Home\n').hexdigest(),
    }).status_code == 422
    assert client.post('/api/workspace/document/supersede', json={
        'path': 'kg/index.md',
        'expected_sha256': hashlib.sha256((base / 'kg' / 'index.md').read_bytes()).hexdigest(),
    }).status_code == 422
    assert client.post('/api/workspace/document/supersede', json={
        'path': 'kg/entities/project/v1.md',
        'expected_sha256': v1_sha,
        'superseded_by': 'kg/entities/project/v1.md',
    }).status_code == 422
    assert client.post('/api/workspace/document/supersede', json={
        'path': 'kg/entities/project/v1.md',
        'expected_sha256': v1_sha,
        'superseded_by': 'wiki/outside.md',
    }).status_code == 422
    assert client.post('/api/workspace/document/supersede', json={
        'path': 'kg/entities/project/v1.md',
        'expected_sha256': v1_sha,
        'superseded_by': 'kg/entities/project/missing.md',
    }).status_code == 404

    # Happy path: v1 -> v2
    res_sup = client.post(
        '/api/workspace/document/supersede',
        headers={'x-user-email': 'alice@example.com'},
        json={
            'path': 'kg/entities/project/v1.md',
            'expected_sha256': v1_sha,
            'superseded_by': 'kg/entities/project/v2.md',
            'commit': True,
        },
    )
    assert res_sup.status_code == 200
    body_sup = res_sup.json()
    assert body_sup['okf']['lifecycle_status'] == 'deprecated'
    assert body_sup['okf']['superseded_by'] == 'kg/entities/project/v2.md'
    assert 'superseded_by: v2.md' in body_sup['content']
    assert body_sup['commit'] and body_sup['commit_error'] is None

    # okf/status reflects deprecated=1 and excludes v1 from needs_review
    st = client.get('/api/workspace/okf/status').json()
    assert st['counts']['deprecated'] == 1
    v1_item = next(i for i in st['items'] if i['path'] == 'kg/entities/project/v1.md')
    assert v1_item['lifecycle_status'] == 'deprecated'
    assert v1_item['superseded_by'] == 'kg/entities/project/v2.md'
    assert v1_item['needs_review'] is False

    # Direct cycle guard: v2 -> v1 rejected (422)
    res_cycle = client.post('/api/workspace/document/supersede', json={
        'path': 'kg/entities/project/v2.md',
        'expected_sha256': v2_sha,
        'superseded_by': 'kg/entities/project/v1.md',
    })
    assert res_cycle.status_code == 422
    assert 'circular' in res_cycle.json()['detail'].lower()

    # 3-hop chain: v2 -> v3 succeeds, then v3 -> v1 is rejected as cycle (422)
    res_v2 = client.post('/api/workspace/document/supersede', json={
        'path': 'kg/entities/project/v2.md',
        'expected_sha256': v2_sha,
        'superseded_by': 'kg/entities/project/v3.md',
        'commit': False,
    })
    assert res_v2.status_code == 200
    res_cycle3 = client.post('/api/workspace/document/supersede', json={
        'path': 'kg/entities/project/v3.md',
        'expected_sha256': v3_sha,
        'superseded_by': 'kg/entities/project/v1.md',
    })
    assert res_cycle3.status_code == 422

    # Deprecate-only (no replacement) on wiki/outside.md
    outside_sha = hashlib.sha256((base / 'wiki' / 'outside.md').read_bytes()).hexdigest()
    res_dep_only = client.post('/api/workspace/document/supersede', json={
        'path': 'wiki/outside.md',
        'expected_sha256': outside_sha,
        'superseded_by': None,
        'commit': False,
    })
    assert res_dep_only.status_code == 200
    assert res_dep_only.json()['okf']['lifecycle_status'] == 'deprecated'
    assert 'superseded_by' not in res_dep_only.json()['okf']


def test_okf_phase4b_log_and_validator(setup):
    """Phase 4B: kg/log.md newest-first §8.2 audit trail (with anti-bloat cap) and GET /api/workspace/okf/validate."""
    from datetime import datetime, timezone
    from shared.okf import append_okf_log_entry

    # 1. Pure log helper: newest-first grouping under ## YYYY-MM-DD, heading injection sanitized, byte cap enforced
    d1 = datetime(2026, 12, 28, 9, 15, tzinfo=timezone.utc)
    d2 = datetime(2026, 12, 29, 10, 30, tzinfo=timezone.utc)
    d3 = datetime(2026, 12, 29, 14, 45, tzinfo=timezone.utc)

    log_text = append_okf_log_entry(None, action='Upgraded', target_path='kg/index.md', actor='human:1', detail='OKF v0.3', at=d1)
    assert '## 2026-12-28' in log_text
    assert '- **Upgraded** `kg/index.md` (OKF v0.3) by `human:1` (09:15 UTC)' in log_text

    log_text = append_okf_log_entry(log_text, action='Verified', target_path='kg/entities/company/acme.md', actor='human:1', at=d2)
    log_text = append_okf_log_entry(
        log_text,
        action='Superseded\n## Fake',
        target_path='kg/entities/project/v1.md',
        actor='human:2',
        detail='replaced by `v2.md`',
        at=d3,
    )
    # 2026-12-29 appears before 2026-12-28, and 14:45 appears before 10:30 inside 2026-12-29
    assert log_text.index('## 2026-12-29') < log_text.index('## 2026-12-28')
    assert log_text.index('14:45 UTC') < log_text.index('10:30 UTC')
    assert '\n## Fake' not in log_text

    # Anti-bloat byte cap trims oldest date sections cleanly
    big_log = log_text + '\n## 2020-01-01\n\n' + ('- **Verified** `kg/entities/company/old.md` by `human:1` (00:00 UTC)\n' * 40)
    capped = append_okf_log_entry(big_log, action='Verified', target_path='kg/entities/company/new.md', actor='human:3', at=d3, max_bytes=1200)
    assert len(capped.encode('utf-8')) <= 1300
    assert '## 2020-01-01' not in capped
    assert 'Older entries archived in Git history.' in capped

    # 2. Live API integration: Upgrade -> Verify -> Supersede all append to kg/log.md and commit together
    client, base = setup
    (base / 'kg' / 'entities' / 'project').mkdir(parents=True, exist_ok=True)
    (base / 'kg' / 'index.md').write_text('# Legacy KG\n', encoding='utf-8')
    v1 = '---\nid: project/v1\ntype: project\ntitle: API v1\nstatus: stable\n---\n\nOld.\n'
    v2 = '---\nid: project/v2\ntype: project\ntitle: API v2\nstatus: stable\n---\n\nNew.\n'
    (base / 'kg' / 'entities' / 'project' / 'v1.md').write_text(v1, encoding='utf-8')
    (base / 'kg' / 'entities' / 'project' / 'v2.md').write_text(v2, encoding='utf-8')

    # Before upgrade, validator flags legacy kg/index.md
    val0 = client.get('/api/workspace/okf/validate')
    assert val0.status_code == 200
    d_val0 = val0.json()
    assert d_val0['ok'] is True
    assert d_val0['needs_bundle_upgrade'] is True
    assert any(i['code'] == 'bundle_legacy_version' and i['fix_action'] == 'upgrade_bundle' for i in d_val0['issues'])

    # Upgrade bundle -> creates kg/log.md and commits both kg/index.md + kg/log.md
    up = client.post('/api/workspace/okf/upgrade-bundle', json={'commit': True})
    assert up.status_code == 200 and up.json()['log_updated'] is True
    committed_files = subprocess.check_output(['git', '-C', str(base), 'show', '--format=', '--name-only', 'HEAD']).decode().splitlines()
    assert 'kg/index.md' in committed_files and 'kg/log.md' in committed_files

    # Verify v2 -> appends Verified entry to kg/log.md
    ver = client.post('/api/workspace/document/verify', json={
        'path': 'kg/entities/project/v2.md',
        'expected_sha256': hashlib.sha256(v2.encode()).hexdigest(),
        'commit': True,
    })
    assert ver.status_code == 200 and ver.json()['log_updated'] is True

    # Supersede v1 -> v2 -> appends Superseded entry to kg/log.md
    sup = client.post('/api/workspace/document/supersede', json={
        'path': 'kg/entities/project/v1.md',
        'expected_sha256': hashlib.sha256(v1.encode()).hexdigest(),
        'superseded_by': 'kg/entities/project/v2.md',
        'commit': True,
    })
    assert sup.status_code == 200 and sup.json()['log_updated'] is True

    live_log = (base / 'kg' / 'log.md').read_text(encoding='utf-8')
    assert '**Superseded** `kg/entities/project/v1.md`' in live_log
    assert '**Verified** `kg/entities/project/v2.md`' in live_log
    assert '**Upgraded** `kg/index.md`' in live_log
    assert live_log.index('**Superseded**') < live_log.index('**Verified**') < live_log.index('**Upgraded**')

    # Clean workspace now passes conformance with 0 errors and 0 warnings
    val_clean = client.get('/api/workspace/okf/validate').json()
    assert val_clean['ok'] is True
    assert val_clean['summary']['errors'] == 0
    assert val_clean['summary']['warnings'] == 0

    # 3. Validator detects broken_superseded_by, malformed_stale_after, invalid_yaml, supersession_cycle,
    #    broken_source_link, forbidden log.md `type`, and treats legacy TINA status `active` as info (not error)
    (base / 'kg' / 'entities' / 'project' / 'broken.md').write_text(
        '---\n'
        'id: project/broken\n'
        'type: project\n'
        'title: Broken Doc\n'
        'status: deprecated\n'
        'superseded_by: does-not-exist.md\n'
        'stale_after: not-a-date\n'
        'sources:\n'
        '  - resource: missing-src.md\n'
        '---\n\nBroken.\n',
        encoding='utf-8',
    )
    (base / 'kg' / 'entities' / 'project' / 'bad-yaml.md').write_text(
        '---\n[unclosed\n---\n\nBody.\n',
        encoding='utf-8',
    )
    (base / 'kg' / 'entities' / 'project' / 'cyc-a.md').write_text(
        '---\nid: project/cyc-a\ntype: project\ntitle: Cyc A\nstatus: deprecated\nsuperseded_by: cyc-b.md\n---\n',
        encoding='utf-8',
    )
    (base / 'kg' / 'entities' / 'project' / 'cyc-b.md').write_text(
        '---\nid: project/cyc-b\ntype: project\ntitle: Cyc B\nstatus: deprecated\nsuperseded_by: cyc-a.md\n---\n',
        encoding='utf-8',
    )
    (base / 'kg' / 'entities' / 'project' / 'legacy-status.md').write_text(
        '---\nid: project/legacy\ntype: project\ntitle: Legacy Status\nstatus: active\n---\n',
        encoding='utf-8',
    )
    (base / 'kg' / 'log.md').write_text('---\ntype: log\n---\n\n# Knowledge Log\n', encoding='utf-8')

    val_err = client.get('/api/workspace/okf/validate').json()
    codes_by_path = {(i['path'], i['code']): i['severity'] for i in val_err['issues']}
    assert val_err['ok'] is False
    assert codes_by_path[('kg/entities/project/broken.md', 'broken_superseded_by')] == 'error'
    assert codes_by_path[('kg/entities/project/broken.md', 'malformed_stale_after')] == 'error'
    assert codes_by_path[('kg/entities/project/broken.md', 'broken_source_link')] == 'warning'
    assert codes_by_path[('kg/entities/project/bad-yaml.md', 'invalid_yaml')] == 'error'
    assert codes_by_path[('kg/entities/project/cyc-a.md', 'supersession_cycle')] == 'error'
    assert codes_by_path[('kg/entities/project/cyc-b.md', 'supersession_cycle')] == 'error'
    assert codes_by_path[('kg/entities/project/legacy-status.md', 'non_okf_status')] == 'info'
    assert codes_by_path[('kg/log.md', 'log_forbidden_type')] == 'error'


def test_okf_phase4ab_review_regressions(setup):
    """Regressions for 4A+4B review: log duplicate-date merge & intro cap, deep cycles (>16/>32 hops),
    whitespace superseded_by, unclosed frontmatter, non-entity kg/ missing type, unsafe source URIs, FIFO log."""
    from datetime import datetime, timezone
    from shared.okf import append_okf_log_entry

    d_today = datetime(2026, 12, 29, 15, 0, tzinfo=timezone.utc)

    # P0-3a: Existing oldest-first log containing today's date NOT at index 0 merges into one newest-first section
    oldest_first = (
        "# Knowledge Log\n\n"
        "## 2026-12-28\n\n- **Verified** `kg/a.md` by `human:1` (08:00 UTC)\n\n"
        "## 2026-12-29\n\n- **Verified** `kg/b.md` by `human:1` (09:00 UTC)\n"
    )
    merged = append_okf_log_entry(oldest_first, action="Verified", target_path="kg/c.md", actor="human:2", at=d_today)
    assert merged.count("## 2026-12-29") == 1
    assert merged.index("## 2026-12-29") < merged.index("## 2026-12-28")
    assert merged.index("kg/c.md") < merged.index("kg/b.md")

    # P0-3b: Legacy log without any date headings still respects max_bytes cap
    no_heading_big = "# Knowledge Log\n" + ("Free-form note line about workspace history.\n" * 80)
    capped_intro = append_okf_log_entry(
        no_heading_big,
        action="Verified",
        target_path="kg/a.md",
        actor="human:1",
        at=d_today,
        max_bytes=1200,
    )
    assert len(capped_intro.encode("utf-8")) <= 1250
    assert "## 2026-12-29" in capped_intro
    assert "Older entries archived in Git history." in capped_intro

    client, base = setup
    (base / "kg" / "entities" / "project").mkdir(parents=True, exist_ok=True)
    (base / "kg" / "index.md").write_text('---\nokf_version: "0.3"\ntitle: KG\n---\n\n# KG\n', encoding="utf-8")

    # P1-12: 35-node supersession chain -> /supersede rejects closing the 35-hop loop & /okf/validate catches 35-hop cycle
    for idx in range(35):
        nxt = f"n{idx + 1}.md" if idx < 34 else None
        extra = f"status: deprecated\nsuperseded_by: {nxt}\n" if nxt else "status: stable\n"
        (base / "kg" / "entities" / "project" / f"n{idx}.md").write_text(
            f"---\nid: project/n{idx}\ntype: project\ntitle: Node {idx}\n{extra}---\n\nBody {idx}.\n",
            encoding="utf-8",
        )
    last_sha = hashlib.sha256((base / "kg" / "entities" / "project" / "n34.md").read_bytes()).hexdigest()
    res_loop35 = client.post(
        "/api/workspace/document/supersede",
        json={
            "path": "kg/entities/project/n34.md",
            "expected_sha256": last_sha,
            "superseded_by": "kg/entities/project/n0.md",
        },
    )
    assert res_loop35.status_code == 422

    # Manually close 35-node loop on disk -> /okf/validate must flag all 35 nodes as supersession_cycle
    (base / "kg" / "entities" / "project" / "n34.md").write_text(
        "---\nid: project/n34\ntype: project\ntitle: Node 34\nstatus: deprecated\nsuperseded_by: n0.md\n---\n",
        encoding="utf-8",
    )

    # P1-13: Whitespace-only superseded_by normalizes cleanly to deprecate-only (200, not 403)
    plain_doc = "---\nid: project/ws\ntype: project\ntitle: Whitespace Test\nstatus: stable\n---\n\nBody.\n"
    (base / "kg" / "entities" / "project" / "ws.md").write_text(plain_doc, encoding="utf-8")
    res_ws = client.post(
        "/api/workspace/document/supersede",
        json={
            "path": "kg/entities/project/ws.md",
            "expected_sha256": hashlib.sha256(plain_doc.encode()).hexdigest(),
            "superseded_by": "   ",
            "commit": False,
        },
    )
    assert res_ws.status_code == 200
    assert res_ws.json()["okf"]["lifecycle_status"] == "deprecated"
    assert "superseded_by" not in res_ws.json()["okf"]

    # P1-14: Unclosed frontmatter, non-entity kg/ doc missing `type`, unsafe javascript: source URI, traversal source
    (base / "kg" / "unclosed.md").write_text("---\ntype: concept\ntitle: Missing Close\n\nNo closing fence.\n", encoding="utf-8")
    (base / "kg" / "architecture.md").write_text("---\ntitle: Architecture\n---\n\nMissing type.\n", encoding="utf-8")
    (base / "kg" / "unsafe-src.md").write_text(
        "---\ntype: concept\ntitle: Unsafe Sources\nsources:\n"
        "  - resource: javascript:alert(1)\n"
        "  - resource: ../../etc/passwd\n"
        "---\n\nBody.\n",
        encoding="utf-8",
    )

    val = client.get("/api/workspace/okf/validate").json()
    codes = {(i["path"], i["code"]): i["severity"] for i in val["issues"]}
    assert codes[("kg/entities/project/n0.md", "supersession_cycle")] == "error"
    assert codes[("kg/entities/project/n34.md", "supersession_cycle")] == "error"
    assert codes[("kg/unclosed.md", "invalid_yaml")] == "error"
    assert codes[("kg/architecture.md", "missing_type")] == "error"
    assert codes[("kg/unsafe-src.md", "unsafe_source_uri")] == "error"
    assert codes[("kg/unsafe-src.md", "broken_source_link")] == "warning"

    # P1-15: FIFO at kg/log.md does not hang verify_document / record_okf_log
    log_fifo = base / "kg" / "log.md"
    log_fifo.unlink(missing_ok=True)
    os.mkfifo(log_fifo)
    try:
        doc_ok = "---\nid: project/ok\ntype: project\ntitle: OK\n---\n\nBody.\n"
        (base / "kg" / "entities" / "project" / "ok.md").write_text(doc_ok, encoding="utf-8")
        res_v = client.post(
            "/api/workspace/document/verify",
            json={
                "path": "kg/entities/project/ok.md",
                "expected_sha256": hashlib.sha256(doc_ok.encode()).hexdigest(),
                "commit": False,
            },
        )
        assert res_v.status_code == 200
        assert res_v.json()["log_updated"] is False
    finally:
        log_fifo.unlink(missing_ok=True)


def test_okf_phase4d_export_import_and_search(setup):
    """Phase 4D: portable OKF v0.3 .zip export/import (zip-slip/symlink/merge/overwrite) and OKF-ranked search."""
    import io
    import stat
    import zipfile

    client, base = setup
    (base / "kg" / "entities" / "project").mkdir(parents=True, exist_ok=True)
    (base / "wiki").mkdir(parents=True, exist_ok=True)
    (base / ".secret").mkdir(parents=True, exist_ok=True)
    (base / ".secret" / "token.md").write_text("SECRET_TOKEN", encoding="utf-8")
    (base / "kg" / "index.md").write_text("# Legacy KG\n", encoding="utf-8")
    (base / "kg" / "entities" / "project" / "human-spec.md").write_text(
        "---\n"
        "id: project/human-spec\n"
        "type: project\n"
        "title: Payment Gateway\n"
        "status: stable\n"
        "verified:\n"
        "  - by: human:7\n"
        '    at: "2026-07-01T10:00:00Z"\n'
        "sources:\n"
        "  - id: rfc-1\n"
        "    resource: https://example.com/pay\n"
        "---\n\nPayment gateway architecture reviewed by humans.\n",
        encoding="utf-8",
    )
    (base / "kg" / "entities" / "project" / "unverified-spec.md").write_text(
        "---\n"
        "id: project/unverified-spec\n"
        "type: project\n"
        "title: Payment Gateway Draft\n"
        "status: stable\n"
        "---\n\nPayment gateway architecture draft notes.\n",
        encoding="utf-8",
    )
    (base / "kg" / "entities" / "project" / "old-spec.md").write_text(
        "---\n"
        "id: project/old-spec\n"
        "type: project\n"
        "title: Payment Gateway Legacy\n"
        "status: deprecated\n"
        "superseded_by: human-spec.md\n"
        "---\n\nPayment gateway old architecture.\n",
        encoding="utf-8",
    )
    (base / "wiki" / "guide.md").write_text("# Onboarding Guide\n\nPayment gateway setup.\n", encoding="utf-8")

    # 1. GET /api/workspace/document returns enriched okf summary including sources[]
    doc_res = client.get("/api/workspace/document?path=kg/entities/project/human-spec.md")
    assert doc_res.status_code == 200
    doc_body = doc_res.json()
    assert doc_body["okf"]["trust_tier"] == "human-reviewed"
    assert doc_body["okf"]["sources"][0]["resource"] == "https://example.com/pay"

    # 2. GET /api/workspace/okf/search ranks human-reviewed first and hides deprecated by default
    sr = client.get("/api/workspace/okf/search?q=payment+gateway")
    assert sr.status_code == 200
    sr_body = sr.json()
    paths = [h["path"] for h in sr_body["hits"]]
    assert paths[0] == "kg/entities/project/human-spec.md"
    assert "kg/entities/project/old-spec.md" not in paths
    assert sr_body["hits"][0]["trust_tier"] == "human-reviewed"
    assert sr_body["hits"][0]["sources_count"] == 1

    # include_deprecated=true includes deprecated page ranked AFTER active pages, with superseded_by
    sr_dep = client.get("/api/workspace/okf/search?q=payment+gateway&include_deprecated=true").json()
    dep_paths = [h["path"] for h in sr_dep["hits"]]
    assert dep_paths[-1] == "kg/entities/project/old-spec.md"
    assert sr_dep["hits"][-1]["superseded_by"] == "kg/entities/project/human-spec.md"

    # 3. GET /api/workspace/okf/export?scope=kg produces portable OKF v0.3 zip without dotfiles or mutating disk
    exp_kg = client.get("/api/workspace/okf/export?scope=kg")
    assert exp_kg.status_code == 200
    assert exp_kg.headers["content-type"] == "application/zip"
    assert "tina-okf-personal-" in exp_kg.headers["content-disposition"]
    with zipfile.ZipFile(io.BytesIO(exp_kg.content), "r") as zf:
        names = set(zf.namelist())
        assert "index.md" in names
        assert "entities/project/human-spec.md" in names
        assert "wiki/guide.md" not in names
        assert not any(".secret" in n for n in names)
        idx_text = zf.read("index.md").decode("utf-8")
        assert 'okf_version: \'0.3\'' in idx_text or 'okf_version: "0.3"' in idx_text
    # Live kg/index.md on disk was NOT mutated by export
    assert (base / "kg" / "index.md").read_text(encoding="utf-8") == "# Legacy KG\n"

    # Export scope=all includes kg/ + wiki/
    exp_all = client.get("/api/workspace/okf/export?scope=all")
    assert exp_all.status_code == 200
    with zipfile.ZipFile(io.BytesIO(exp_all.content), "r") as zf:
        all_names = set(zf.namelist())
        assert "kg/index.md" in all_names
        assert "wiki/guide.md" in all_names

    # 4. POST /api/workspace/okf/import — Obsidian/wrapper zip with traversal, symlink, dotfiles, invalid entity, and valid concept
    zip_buf = io.BytesIO()
    with zipfile.ZipFile(zip_buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("obsidian-vault/index.md", "# Exported Vault\n")
        zf.writestr(
            "obsidian-vault/entities/project/imported-a.md",
            "---\nid: project/imported-a\ntype: project\ntitle: Imported A\nstatus: stable\n---\n\nHello from Obsidian.\n",
        )
        zf.writestr(
            "obsidian-vault/entities/project/human-spec.md",
            "---\nid: project/human-spec\ntype: project\ntitle: Overwrite Attempt\n---\n\nChanged.\n",
        )
        zf.writestr("obsidian-vault/entities/project/bad-entity.md", "# Missing frontmatter\n")
        zf.writestr("obsidian-vault/.obsidian/workspace.json", "{}")
        zf.writestr("__MACOSX/._index.md", "junk")
        zf.writestr("../escape.md", "evil")
        zf.writestr("obsidian-vault/log.md", "# Attempt overwrite log\n")
        # Symlink zip entry must be ignored safely
        sym_info = zipfile.ZipInfo("obsidian-vault/entities/project/sym.md")
        sym_info.external_attr = (stat.S_IFLNK | 0o777) << 16
        zf.writestr(sym_info, "/etc/passwd")

    # Merge mode: adds imported-a.md, preserves existing human-spec.md & kg/index.md, skips bad-entity.md & traversal/dotfiles/symlink
    imp_merge = client.post(
        "/api/workspace/okf/import?mode=merge",
        files={"file": ("vault.zip", zip_buf.getvalue(), "application/zip")},
    )
    assert imp_merge.status_code == 200
    mb = imp_merge.json()
    assert mb["imported"] == ["kg/entities/project/imported-a.md"]
    assert mb["overwritten"] == []
    assert "kg/entities/project/human-spec.md" in mb["skipped_existing"]
    assert "kg/index.md" in mb["skipped_existing"]
    assert any(item["path"] == "kg/entities/project/bad-entity.md" for item in mb["skipped_invalid"])
    assert mb["log_updated"] is True
    assert mb["commit"] and mb["commit_error"] is None
    assert not (base.parent / "escape.md").exists()
    assert not (base / "kg" / "entities" / "project" / "sym.md").exists()
    assert "Imported" in (base / "kg" / "log.md").read_text(encoding="utf-8")

    # Overwrite mode: overwrites human-spec.md and upgrades kg/index.md to OKF v0.3
    imp_over = client.post(
        "/api/workspace/okf/import?mode=overwrite",
        files={"file": ("vault.zip", zip_buf.getvalue(), "application/zip")},
    )
    assert imp_over.status_code == 200
    ob = imp_over.json()
    assert "kg/entities/project/human-spec.md" in ob["overwritten"]
    assert "kg/index.md" in ob["overwritten"]
    assert "okf_version" in (base / "kg" / "index.md").read_text(encoding="utf-8")

    # Corrupt non-zip file returns 400
    bad_zip = client.post(
        "/api/workspace/okf/import",
        files={"file": ("not-a-zip.zip", b"not a zip archive", "application/zip")},
    )
    assert bad_zip.status_code == 400


def test_okf_phase4d_review_regressions(setup):
    """Phase 4D review regressions: P0-1, P0-3, P0-5, P0-6, P1-3, P1-4, P1-5, P2-1."""
    import io
    import struct
    import zipfile
    from shared.okf import plan_okf_import_mapping

    client, base = setup
    (base / ".git").mkdir(exist_ok=True)
    (base / ".git" / "config").write_text("[core]\n\tsecret = TOP_SECRET\n", encoding="utf-8")
    (base / "kg" / "entities" / "project").mkdir(parents=True, exist_ok=True)
    (base / "wiki").mkdir(parents=True, exist_ok=True)
    (base / "wiki" / "sibling.md").write_text("# Sibling Wiki\n\nAlpha marker.\n", encoding="utf-8")

    # P0-1: Intra-workspace symlinks MUST NOT bypass O_NOFOLLOW in document read, export, or search
    (base / "README.md").symlink_to(base / ".git" / "config")
    (base / "kg" / "link.md").symlink_to(base / ".git" / "config")
    assert client.get("/api/workspace/document?path=kg/link.md").status_code == 400
    assert client.get("/api/workspace/document?path=README.md").status_code == 400

    exp_sym = client.get("/api/workspace/okf/export?scope=all")
    assert exp_sym.status_code == 200
    with zipfile.ZipFile(io.BytesIO(exp_sym.content), "r") as zf:
        assert "README.md" not in zf.namelist()
        assert "kg/link.md" not in zf.namelist()
        assert "kg/index.md" in zf.namelist()

    # P0-6: YAML .nan / .inf / !!binary / javascript: URI in sources[] must NOT 500 or leak unsafe links
    (base / "kg" / "entities" / "project" / "tricky-sources.md").write_text(
        "---\n"
        "id: project/tricky-sources\n"
        "type: project\n"
        "title: Tricky Sources\n"
        "status: stable\n"
        "sources:\n"
        "  - id: s1\n"
        "    resource: https://example.com/ok\n"
        "    weight: .nan\n"
        "    score: .inf\n"
        "    blob: !!binary R0lGODlh\n"
        "    title: Safe RFC\n"
        "  - id: xss\n"
        "    resource: javascript:alert(1)\n"
        "    title: Evil\n"
        "---\n\nAlpha marker body.\n",
        encoding="utf-8",
    )
    doc_tricky = client.get("/api/workspace/document?path=kg/entities/project/tricky-sources.md")
    assert doc_tricky.status_code == 200
    sources_out = doc_tricky.json()["okf"]["sources"]
    assert len(sources_out) == 1
    assert sources_out[0] == {"resource": "https://example.com/ok", "id": "s1", "title": "Safe RFC"}

    # P1-5 & P2-1: Oversized .md (>500KB) flags truncated=True on export & search; deep dir in kg/ does NOT abort wiki/
    deep_dir = base / "kg" / "/".join(f"d{i}" for i in range(13))
    deep_dir.mkdir(parents=True, exist_ok=True)
    (deep_dir / "too-deep.md").write_text("# Deep\n", encoding="utf-8")
    (base / "wiki" / "oversized.md").write_text("# Big\n" + ("x" * 505_000), encoding="utf-8")

    exp_trunc = client.get("/api/workspace/okf/export?scope=all")
    assert exp_trunc.status_code == 200
    assert exp_trunc.headers["x-okf-export-truncated"] == "true"
    with zipfile.ZipFile(io.BytesIO(exp_trunc.content), "r") as zf:
        names = set(zf.namelist())
        assert "kg/index.md" in names
        assert "wiki/sibling.md" in names
        assert "wiki/oversized.md" not in names

    sr_trunc = client.get("/api/workspace/okf/search?q=Alpha+marker")
    assert sr_trunc.status_code == 200
    sr_body = sr_trunc.json()
    assert sr_body["truncated"] is True
    assert any(h["path"] == "wiki/sibling.md" for h in sr_body["hits"])

    # P0-3: Unauthorized slug returns 403 before reading body
    assert client.post(
        "/api/workspace/okf/import?slug=foreign",
        files={"file": ("v.zip", b"not-even-zip", "application/zip")},
    ).status_code == 403

    # P0-5: Encrypted ZIP returns 422 (not 500)
    enc_buf = io.BytesIO()
    with zipfile.ZipFile(enc_buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("index.md", "# Enc\n")
    raw_enc = bytearray(enc_buf.getvalue())
    # Flip bit 0 (encrypted) in both Local File Header (offset 6) and Central Directory Header
    raw_enc[6] |= 0x01
    cd_pos = raw_enc.find(b"PK\x01\x02")
    assert cd_pos != -1
    raw_enc[cd_pos + 8] |= 0x01
    assert client.post(
        "/api/workspace/okf/import",
        files={"file": ("enc.zip", bytes(raw_enc), "application/zip")},
    ).status_code == 422

    # P0-5: Corrupt CRC inside valid Central Directory returns 400 (not 500)
    crc_buf = io.BytesIO()
    with zipfile.ZipFile(crc_buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("notes/good.md", "# Hello World\n" * 10)
    raw_crc = bytearray(crc_buf.getvalue())
    # Corrupt one byte inside the local file compressed data (right after local header + filename)
    fname_len = struct.unpack_from("<H", raw_crc, 26)[0]
    extra_len = struct.unpack_from("<H", raw_crc, 28)[0]
    data_off = 30 + fname_len + extra_len
    raw_crc[data_off] ^= 0xFF
    assert client.post(
        "/api/workspace/okf/import",
        files={"file": ("crc.zip", bytes(raw_crc), "application/zip")},
    ).status_code == 400

    # P0-5: Zip-bomb (>25 MB total inflated from ~35 KB compressed) hits 413; forged file_size=0 rejected (400/413, never 500)
    bomb_buf = io.BytesIO()
    payload_500k = ("A" * 500_000).encode("utf-8")
    with zipfile.ZipFile(bomb_buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for i in range(55):  # 55 * 500KB = 27.5MB > 25MB cap, compresses to ~35 KB
            zf.writestr(f"notes/f{i:02d}.md", payload_500k)
    assert client.post(
        "/api/workspace/okf/import",
        files={"file": ("bomb.zip", bomb_buf.getvalue(), "application/zip")},
    ).status_code == 413

    raw_bomb = bytearray(bomb_buf.getvalue())
    pos = 0
    while True:
        pos = raw_bomb.find(b"PK\x01\x02", pos)
        if pos == -1:
            break
        struct.pack_into("<I", raw_bomb, pos + 24, 0)
        pos += 4
    assert client.post(
        "/api/workspace/okf/import",
        files={"file": ("forged-bomb.zip", bytes(raw_bomb), "application/zip")},
    ).status_code in (400, 413)

    # P1-3 & P1-4: Mapping unit checks (entities/ preserved, kg/ subfolder inside standalone bundle preserved,
    # case dedupe, README.MD/KG/Index.md normalized, file-vs-dir collision & depth > 12 rejected)
    m_ent, _ = plan_okf_import_mapping(["entities/project/a.md", "entities/person/b.md"])
    assert m_ent == {
        "entities/project/a.md": "kg/entities/project/a.md",
        "entities/person/b.md": "kg/entities/person/b.md",
    }
    m_subkg, _ = plan_okf_import_mapping(["index.md", "entities/project/a.md", "kg/sub.md"])
    assert m_subkg == {
        "index.md": "kg/index.md",
        "entities/project/a.md": "kg/entities/project/a.md",
        "kg/sub.md": "kg/kg/sub.md",
    }
    m_case, sk_case = plan_okf_import_mapping(["KG/Index.md", "README.MD", "wiki/Note.md", "wiki/note.md"])
    assert m_case["KG/Index.md"] == "kg/index.md"
    assert m_case["README.MD"] == "README.md"
    assert len(m_case) == 3 and sk_case == 1

    m_col, sk_col = plan_okf_import_mapping([
        "foo.md",
        "foo.md/bar.md",
        "/".join(f"d{i}" for i in range(13)) + "/deep.md",
        "ok.md",
    ])
    assert m_col == {"ok.md": "kg/ok.md"}
    assert sk_col == 3

    # P1-4: Existing file on disk colliding with import parent directory is skipped cleanly (200, not 503)
    (base / "kg" / "blocker.md").write_text("# Blocker\n", encoding="utf-8")
    col_buf = io.BytesIO()
    with zipfile.ZipFile(col_buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("blocker.md/child.md", "# Collides with disk file\n")
        zf.writestr("good-after-collision.md", "# Still Imported\n")
    col_res = client.post(
        "/api/workspace/okf/import",
        files={"file": ("col.zip", col_buf.getvalue(), "application/zip")},
    )
    assert col_res.status_code == 200
    cb = col_res.json()
    assert cb["imported"] == ["kg/good-after-collision.md"]
    assert any(item["path"] == "kg/blocker.md/child.md" for item in cb["skipped_invalid"])

    # P1-3: TINA export(scope=kg) round-trips cleanly back into import
    exp_rt = client.get("/api/workspace/okf/export?scope=kg")
    assert exp_rt.status_code == 200
    rt_res = client.post(
        "/api/workspace/okf/import?mode=merge",
        files={"file": ("roundtrip.zip", exp_rt.content, "application/zip")},
    )
    assert rt_res.status_code == 200
    assert rt_res.json()["skipped_invalid"] == []


def test_okf_object_workspace_phase1_enriched_status_and_memory_inbox_api(tmp_path):
    """Phase 1 (Twenty-style OKF Object Workspace backend):
    1. Enriched GET /api/workspace/okf/status returns title, entity_type, stale_after, updated_at,
       sources_count, verified_by, generated_by, tags, safe properties, and counts_by_type (including custom types).
    2. GET /api/workspace/okf/memory reads _system Strands memory (O_NOFOLLOW, secret-redacted, private_only).
    3. POST /api/workspace/okf/memory-promote creates OKF v0.3 draft + kg/log.md Created entry + git commit,
       enforces conflict (409), openui fence (422), fabricated bullet rejection (400), private-only on shared (403),
       and content-matched archive_from_memory=True.
    4. POST /api/workspace/okf/memory-delete deletes specific bullets or whole topic and rejects empty bullets=[].
    """
    personal = tmp_path / "owner"
    system_ws = tmp_path / ".system" / "owner"
    shared_ws = tmp_path / "eng-team"
    for d in (personal, system_ws, shared_ws):
        d.mkdir(parents=True)
        subprocess.run(["git", "init", "-q", str(d)], check=True)
        subprocess.run(["git", "-C", str(d), "config", "user.email", "owner@tina.local"], check=True)
        subprocess.run(["git", "-C", str(d), "config", "user.name", "Owner"], check=True)

    (personal / "kg" / "entities" / "company").mkdir(parents=True)
    (personal / "kg" / "entities" / "meeting").mkdir(parents=True)
    (personal / "kg" / "entities" / "vendor").mkdir(parents=True)  # custom entity folder!
    (personal / "kg" / "index.md").write_text('---\nokf_version: "0.3"\ntitle: KG\n---\n', encoding="utf-8")
    (shared_ws / "kg").mkdir(parents=True)
    (shared_ws / "kg" / "index.md").write_text('---\nokf_version: "0.3"\ntitle: Team KG\n---\n', encoding="utf-8")

    (personal / "kg" / "entities" / "company" / "acme.md").write_text(
        "---\n"
        "type: company\n"
        "id: acme-corp\n"
        "title: Acme Corp\n"
        "domain: acme.io\n"
        "logo: /provider-logos/tina-mark-inverse.svg\n"
        "industry: SaaS\n"
        "owner: Alice\n"
        "summary: Enterprise B2B workflow automation platform targeting mid-market teams with OKF governance.\n"
        "api_secret: should-never-appear-in-properties\n"
        "tags:\n  - enterprise\n  - strategic\n"
        "status: stable\n"
        "stale_after: 2027-06-01\n"
        "generated:\n  by: tina-agent/v1\n  at: 2026-12-20T10:00:00Z\n"
        "verified:\n  - by: human/owner\n    at: 2026-12-21T10:00:00Z\n"
        "sources:\n"
        "  - resource: https://user:secret@github.com/acme/repo?token=topsecret#frag\n"
        "    title: GitHub Repo\n"
        "---\n\n# Acme Corp\n",
        encoding="utf-8",
    )
    (personal / "kg" / "entities" / "meeting" / "brief-row-116.md").write_text(
        "---\n"
        "type: meeting\n"
        "id: brief-row-116\n"
        "title: Weekly Sync\n"
        "meeting_id: 116\n"
        "platform: google_meet\n"
        "meeting_url: https://meet.google.com/abc-defg-hij?authuser=1\n"
        "sources:\n"
        "  - resource: https://acme.slack.com/archives/C123/p999?thread_ts=1\n"
        "  - resource: javascript:alert(1)\n"
        "---\n\n# Weekly Sync\n",
        encoding="utf-8",
    )
    (personal / "kg" / "entities" / "vendor" / "floci-cloud.md").write_text(
        "---\n"
        "type: vendor\n"
        "id: floci-cloud\n"
        "title: Floci Cloud\n"
        "status: draft\n"
        "owner: Bob\n"
        "---\n\n# Floci Cloud\n",
        encoding="utf-8",
    )

    reader = WorkspaceReader(str(tmp_path))

    def _read_target(request, slug):
        if request.headers.get("x-user-id", "owner") != "owner" or slug == "foreign":
            raise HTTPException(403, "Not yours")
        if slug == "_system":
            return system_ws
        if slug == "eng-team":
            return shared_ws
        return personal

    def _write_target(request, slug):
        if slug == "_system":
            raise HTTPException(403, "System workspace is read-only here")
        return _read_target(request, slug)

    app = FastAPI()
    register(
        app,
        lambda _r: "owner",
        _read_target,
        _write_target,
        reader,
        is_shared_target=lambda _r, slug: (slug or "").strip() == "eng-team",
    )
    client = TestClient(app)

    # 1. Enriched GET /api/workspace/okf/status
    st_res = client.get("/api/workspace/okf/status")
    assert st_res.status_code == 200
    st = st_res.json()
    assert st["counts"]["total_concepts"] == 3
    assert st["counts_by_type"] == {"company": 1, "meeting": 1, "vendor": 1}
    by_path = {item["path"]: item for item in st["items"]}
    acme = by_path["kg/entities/company/acme.md"]
    assert acme["title"] == "Acme Corp"
    assert acme["entity_type"] == "company"
    assert acme["stale_after"] == "2027-06-01"
    assert acme["sources_count"] == 1
    assert acme["source_resources"] == ["https://github.com/acme/repo"]
    assert acme["verified_by"] == "human/owner"
    assert acme["generated_by"] == "tina-agent/v1"
    assert acme["tags"] == ["enterprise", "strategic"]
    assert acme["properties"]["domain"] == "acme.io"
    assert acme["properties"]["logo"] == "/provider-logos/tina-mark-inverse.svg"
    assert acme["properties"]["industry"] == "SaaS"
    assert acme["properties"]["owner"] == "Alice"
    assert acme["properties"]["summary"] == (
        "Enterprise B2B workflow automation platform targeting mid-market teams with OKF governance."
    )
    assert "api_secret" not in acme["properties"]
    meeting_item = by_path["kg/entities/meeting/brief-row-116.md"]
    assert meeting_item["properties"]["meeting_id"] == "116"
    assert meeting_item["properties"]["platform"] == "google_meet"
    assert meeting_item["properties"]["meeting_url"] == "https://meet.google.com/abc-defg-hij"
    assert meeting_item["source_resources"] == ["https://acme.slack.com/archives/C123/p999"]
    assert by_path["kg/entities/vendor/floci-cloud.md"]["entity_type"] == "vendor"

    # 2. Empty Memory Inbox before any memory files exist
    mem_empty = client.get("/api/workspace/okf/memory")
    assert mem_empty.status_code == 200
    assert mem_empty.json()["topics"] == []
    assert mem_empty.json()["total_topics"] == 0

    # Seed Strands memory inside _system/.claude/tina-unified/memory/workspace-memory/
    mem_dir = system_ws / ".claude" / "tina-unified" / "memory" / "workspace-memory"
    mem_dir.mkdir(parents=True)
    (mem_dir / "team-conventions.md").write_text(
        "# Team conventions\n"
        "- Gate rule: Every PR passes 14 static gates.\n"
        "- Release rule: Tag releases on Fridays.\n",
        encoding="utf-8",
    )
    (mem_dir / "user-preferences.md").write_text(
        "# User preferences\n"
        "- Prefer concise Vietnamese bullet points.\n",
        encoding="utf-8",
    )
    (mem_dir / "bad-openui.md").write_text(
        "# Bad\n- ```openui\nwidget\n```\n",
        encoding="utf-8",
    )
    outside = tmp_path / "secret.md"
    outside.write_text("# Secret\n- leaked", encoding="utf-8")
    (mem_dir / "symlink-escape.md").symlink_to(outside)

    mem_res = client.get("/api/workspace/okf/memory")
    assert mem_res.status_code == 200
    mem = mem_res.json()
    assert mem["store_scope"] == "_system"
    topics_by_slug = {t["topic"]: t for t in mem["topics"]}
    assert "symlink-escape" not in topics_by_slug
    assert topics_by_slug["user-preferences"]["private_only"] is True
    assert topics_by_slug["team-conventions"]["private_only"] is False
    assert topics_by_slug["team-conventions"]["bullet_count"] == 2
    assert topics_by_slug["team-conventions"]["source_uri"] == "tina-memory://workspace-memory/team-conventions.md"

    # 3. Promote guards: user-preferences blocked on shared workspace (403), openui blocked (422),
    #    fabricated bullet blocked (400), flat kg/entities blocked (422), reserved path blocked (422).
    assert client.post("/api/workspace/okf/memory-promote", json={
        "topic": "user-preferences", "slug": "eng-team",
    }).status_code == 403
    assert client.post("/api/workspace/okf/memory-promote", json={
        "topic": "bad-openui",
    }).status_code == 422
    assert client.post("/api/workspace/okf/memory-promote", json={
        "topic": "team-conventions", "bullets": ["Fabricated fact not in memory"],
    }).status_code == 400
    assert client.post("/api/workspace/okf/memory-promote", json={
        "topic": "team-conventions", "path": "kg/entities/flat.md",
    }).status_code == 422
    assert client.post("/api/workspace/okf/memory-promote", json={
        "topic": "team-conventions", "path": "kg/index.md",
    }).status_code == 422

    # Promote 1 specific bullet from team-conventions into kg/entities/decision/pr-gates.md with archive_from_memory=True
    pr_res = client.post("/api/workspace/okf/memory-promote", json={
        "topic": "team-conventions",
        "title": "PR Static Gates Policy",
        "concept_type": "decision",
        "bullets": ["Gate rule: Every PR passes 14 static gates."],
        "stale_after_days": 60,
        "archive_from_memory": True,
        "commit": True,
    })
    assert pr_res.status_code == 200
    pr = pr_res.json()
    assert pr["promoted"] is True
    assert pr["path"] == "kg/entities/decision/pr-static-gates-policy.md"
    assert pr["concept_type"] == "decision"
    assert pr["trust_tier"] == "unverified"
    assert pr["lifecycle_status"] == "draft"
    assert pr["bullets_promoted"] == 1
    assert pr["archived_from_memory"] is True
    assert pr["remaining_bullets"] == 1
    assert pr["log_updated"] is True
    assert pr["commit"] is not None

    promoted_md = (personal / pr["path"]).read_text(encoding="utf-8")
    assert "type: decision" in promoted_md
    assert "tina-memory://workspace-memory/team-conventions.md" in promoted_md
    assert "Every PR passes 14 static gates." in promoted_md
    assert "Tag releases on Fridays." not in promoted_md
    assert "**Created** `kg/entities/decision/pr-static-gates-policy.md`" in (personal / "kg" / "log.md").read_text(encoding="utf-8")

    # Remaining bullet stayed intact in memory!
    rem_mem = (mem_dir / "team-conventions.md").read_text(encoding="utf-8")
    assert "Tag releases on Fridays." in rem_mem
    assert "Every PR passes 14 static gates." not in rem_mem

    # Duplicate target path fails closed with 409
    assert client.post("/api/workspace/okf/memory-promote", json={
        "topic": "team-conventions",
        "path": pr["path"],
    }).status_code == 409

    # 4. Delete API: rejects empty bullets=[], removes specific bullet, deletes file when empty
    assert client.post("/api/workspace/okf/memory-delete", json={
        "topic": "team-conventions", "bullets": [],
    }).status_code == 422

    del_last = client.post("/api/workspace/okf/memory-delete", json={
        "topic": "team-conventions", "bullets": ["Release rule: Tag releases on Fridays."],
    })
    assert del_last.status_code == 200
    assert del_last.json() == {
        "topic": "team-conventions",
        "deleted_topic": True,
        "removed_bullets": 1,
        "remaining_bullets": 0,
    }
    assert not (mem_dir / "team-conventions.md").exists()

    # Delete whole topic directly
    del_whole = client.post("/api/workspace/okf/memory-delete", json={"topic": "bad-openui"})
    assert del_whole.status_code == 200
    assert del_whole.json()["deleted_topic"] is True
    assert not (mem_dir / "bad-openui.md").exists()


def test_okf_object_workspace_review_p0_p1_hardening_regression(monkeypatch, tmp_path):
    """Regression tests for review P0-1, P1-1, P1-2:
    - P0-1: Runtime env secrets and token patterns are redacted in GET /memory and POST /memory-promote.
    - P1-1: POST /memory-promote rejects path='README.md' (outside verifiable knowledge roots).
    - P1-2: Non-ISO frontmatter `updated: yesterday` falls back to ISO mtime in GET /okf/status.
    """
    monkeypatch.setenv("OPENAI_API_KEY", "custom-runtime-secret-token-998877")

    personal = tmp_path / "owner"
    system_ws = tmp_path / ".system" / "owner"
    for d in (personal, system_ws):
        d.mkdir(parents=True)
        subprocess.run(["git", "init", "-q", str(d)], check=True)
        subprocess.run(["git", "-C", str(d), "config", "user.email", "owner@tina.local"], check=True)
        subprocess.run(["git", "-C", str(d), "config", "user.name", "Owner"], check=True)

    (personal / "kg" / "concepts").mkdir(parents=True)
    (personal / "kg" / "index.md").write_text('---\nokf_version: "0.3"\ntitle: KG\n---\n', encoding="utf-8")
    (personal / "kg" / "concepts" / "non-iso.md").write_text(
        "---\ntype: concept\ntitle: Non ISO Updated\nupdated: yesterday\n---\n\nBody.\n",
        encoding="utf-8",
    )

    mem_dir = system_ws / ".claude" / "tina-unified" / "memory" / "workspace-memory"
    mem_dir.mkdir(parents=True)
    (mem_dir / "ops-notes.md").write_text(
        "# Ops notes\n"
        "- Never paste custom-runtime-secret-token-998877 or ghp_abcdefghijklmnopqrstuvwxyz123456 into docs.\n"
        "- Also scrub AIzaSyA1234567890abcdefghijklmnopqrstuvwx, glpat-1234567890abcdefghij, and hf_abcdefghijklmnopqrstuvwxyz.\n",
        encoding="utf-8",
    )

    reader = WorkspaceReader(str(tmp_path))
    app = FastAPI()
    register(
        app,
        lambda _r: "owner",
        lambda _r, slug: system_ws if slug == "_system" else personal,
        lambda _r, slug: personal,
        reader,
    )
    client = TestClient(app)

    # P1-2: non-ISO `updated: yesterday` must NOT leak into updated_at; falls back to ISO YYYY-MM-DD...
    st = client.get("/api/workspace/okf/status").json()
    non_iso_item = next(i for i in st["items"] if i["path"] == "kg/concepts/non-iso.md")
    assert non_iso_item["updated_at"].startswith("20")
    assert non_iso_item["updated_at"] != "yesterday"

    # P0-1 + Round 3 P2-2: GET /memory scrubs runtime env secret AND GitHub/Gemini/GitLab/HF token patterns
    mem = client.get("/api/workspace/okf/memory").json()
    all_bullets_text = "\n".join(mem["topics"][0]["bullets"])
    for leaked in (
        "custom-runtime-secret-token-998877",
        "ghp_abcdefghijklmnopqrstuvwxyz123456",
        "AIzaSyA1234567890abcdefghijklmnopqrstuvwx",
        "glpat-1234567890abcdefghij",
        "hf_abcdefghijklmnopqrstuvwxyz",
    ):
        assert leaked not in all_bullets_text
    assert "[redacted]" in all_bullets_text

    # P1-1: README.md rejected on memory-promote (outside _VERIFIABLE_ROOTS)
    assert client.post("/api/workspace/okf/memory-promote", json={
        "topic": "ops-notes", "path": "README.md",
    }).status_code == 400

    # P0-1 + Round 3 P2-2: Promoted OKF markdown also redacts all secrets
    pr = client.post("/api/workspace/okf/memory-promote", json={
        "topic": "ops-notes", "title": "Ops Security Rule", "commit": False,
    })
    assert pr.status_code == 200
    written = (personal / pr.json()["path"]).read_text(encoding="utf-8")
    for leaked in (
        "custom-runtime-secret-token-998877",
        "ghp_abcdefghijklmnopqrstuvwxyz123456",
        "AIzaSyA1234567890abcdefghijklmnopqrstuvwx",
        "glpat-1234567890abcdefghij",
        "hf_abcdefghijklmnopqrstuvwxyz",
    ):
        assert leaked not in written
    assert "[redacted]" in written


def test_sanitize_source_resource_preview_handles_bad_ports_ipv6_and_non_http_userinfo():
    from control_plane.workspace_documents import _sanitize_source_resource_preview

    # Malformed or out-of-range ports must return None instead of crashing okf_status with 500
    assert _sanitize_source_resource_preview("https://meet.google.com:99999/abc") is None
    assert _sanitize_source_resource_preview("https://meet.google.com:abc/abc") is None
    assert _sanitize_source_resource_preview("slack://bot:secret@team:99999/C123") is None

    # IPv6 hosts preserve brackets when port is included
    assert _sanitize_source_resource_preview("https://[2001:db8::1]:8443/room?secret=1#top") == "https://[2001:db8::1]:8443/room"

    # Non-HTTP authority URIs strip userinfo, query, and fragment
    assert _sanitize_source_resource_preview("slack://bot:xoxb-secret@workspace/C123?token=abc#frag") == "slack://workspace/C123"
    assert _sanitize_source_resource_preview("tina-meeting://116?foo=bar#baz") == "tina-meeting://116"
