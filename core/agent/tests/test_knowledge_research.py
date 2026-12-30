from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from control_plane.knowledge_research import research_instructions


def test_research_uses_private_destination_and_distinguishes_evidence(tmp_path):
    mounts = [
        SimpleNamespace(slug='team', path=str(tmp_path / 'team'), role='shared', write=True, primary=True),
        SimpleNamespace(slug='personal', path=str(tmp_path / 'personal'), role='private', write=True, primary=False),
    ]
    result = research_instructions(mounts)
    assert str(tmp_path / 'personal' / 'notes' / 'research') in result
    assert 'meeting | repo | web' in result
    assert 'verified_at' in result and 'revision' in result and 'commit' in result
    assert 'Do not send private workspace or meeting content to public web search' in result
    assert 'canonical transcript' in result
    assert 'OKF v0.3' in result
    assert 'stale_after' in result and 'sources:' in result and 'Never fabricate `verified:`' in result
    assert not (tmp_path / 'personal').exists()


def test_research_requires_private_write_mount(tmp_path):
    with pytest.raises(HTTPException) as error:
        research_instructions([SimpleNamespace(slug='viewer', path=str(tmp_path), role='shared', write=False)])
    assert error.value.status_code == 409


def test_research_refuses_symlinked_destination_outside_workspace(tmp_path):
    workspace = tmp_path / 'workspace'
    outside = tmp_path / 'outside'
    workspace.mkdir(); outside.mkdir()
    (workspace / 'notes').symlink_to(outside, target_is_directory=True)
    with pytest.raises(HTTPException):
        research_instructions([SimpleNamespace(slug='personal', path=str(workspace), role='private', write=True)])


def test_research_instructions_roundtrips_through_parse_research_request_and_specifies_root_relative_sources(tmp_path):
    """Regression for P1-1 & P1-12: quoted created_at parses cleanly and prompt specifies `/kg/...` sources."""
    from llm.strands_harness.multiagent.router import parse_research_request
    from llm.workspace_tools import CONTEXT_SENTINEL

    personal = tmp_path / 'personal'
    mounts = [SimpleNamespace(slug='personal', path=str(personal), role='private', write=True, primary=True)]
    instructions = research_instructions(mounts)
    assert 'root-relative workspace path' in instructions
    assert 'resource: "/kg/entities/..."' in instructions

    full_prompt = f"{instructions}\n\n{CONTEXT_SENTINEL}\nCompare OKF v0.3 vs v0.1 governance."
    mounts_map = {'personal': {'slug': 'personal', 'path': str(personal), 'role': 'private', 'write': True}}
    req = parse_research_request(full_prompt, mounts=mounts_map)
    assert req is not None
    assert req.workspace_slug == 'personal'
    assert req.destination_rel.startswith('notes/research/') and req.destination_rel.endswith('.md')
    assert req.created_at and '"' not in req.created_at and "'" not in req.created_at

