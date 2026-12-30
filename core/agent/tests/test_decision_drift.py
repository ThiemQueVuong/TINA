"""Tests for Pillar 2B: Cross-Platform Git Decision Memory & Contradiction / Drift Detector."""
from __future__ import annotations

import subprocess
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from control_plane.decision_memory import register_decision_memory
from shared.decision_drift import (
    CanonicalDecision,
    DecisionEvidenceRef,
    audio_clip_url,
    detect_decision_drift,
    evidence_fingerprint,
)


def _init_git_workspace(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    subprocess.run(['git', '-C', str(path), 'init', '-q'], check=True)
    subprocess.run(['git', '-C', str(path), 'config', 'user.email', 'test@tina.local'], check=True)
    subprocess.run(['git', '-C', str(path), 'config', 'user.name', 'Test User'], check=True)


def test_cross_platform_drift_detects_meet_vs_teams_and_ignores_hypotheticals():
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

    # 1. Benign hypothetical question must NOT trigger a false-positive drift alert
    benign_alerts = detect_decision_drift(
        [prior],
        current_meeting_id=205,
        current_platform='teams',
        current_meeting_title='Tech Sync',
        transcript_segments=[
            {
                'segment_id': 'seg-205-10',
                'speaker': 'Anh A',
                'start_ms': 10000,
                'end_ms': 15000,
                'text': 'Nếu release API v2 bị chậm thì có nên dời sang thứ Ba không?',
            }
        ],
    )
    assert benign_alerts == []

    # 2. Explicit cross-platform schedule shift on Teams triggers verifiable alert with dual audio URLs
    alerts = detect_decision_drift(
        [prior],
        current_meeting_id=205,
        current_platform='teams',
        current_meeting_title='Tech Sync',
        transcript_segments=[
            {
                'segment_id': 'seg-205-18',
                'speaker': 'Anh A',
                'start_ms': 95000,
                'end_ms': 100000,
                'text': 'Hôm nay mình dời release API v2 sang thứ Ba tuần sau để test thêm.',
            }
        ],
    )
    assert len(alerts) == 1
    alert = alerts[0]
    assert alert.cross_platform is True
    assert alert.conflict_kind == 'schedule_shift'
    assert alert.prior_value == 'thứ Sáu'
    assert alert.current_value == 'thứ Ba'
    assert alert.prior_evidence.audio_url == '/api/transcripts/by-id/101/segments/seg-101-42/audio'
    assert alert.current_evidence.audio_url == '/api/transcripts/by-id/205/segments/seg-205-18/audio'
    assert 'Google Meet' in alert.summary and 'Microsoft Teams' in alert.summary


def _fake_owned_meeting_fetcher(owned_by: dict[int, str] | None = None):
    def _fetch(subject: str, mid: int, suffix: str):
        owner = (owned_by or {}).get(mid, str(subject))
        return {'id': mid, 'user_id': owner, 'platform': 'teams', 'title': f'Meeting {mid}', 'segments': []}
    return _fetch


def test_git_decision_ledger_commits_and_tracks_diffs_across_platforms(tmp_path: Path):
    ws = tmp_path / 'ws-7'
    _init_git_workspace(ws)

    app = FastAPI()
    register_decision_memory(
        app,
        lambda req: '7',
        lambda req, slug: ws,
        'http://meetings.test',
        meeting_fetcher=_fake_owned_meeting_fetcher(),
    )
    client = TestClient(app)

    # 1. Record decision from Google Meet -> creates Markdown entity + Git commit #1
    created = client.post(
        '/api/workspace/decisions',
        json={
            'id': 'dec-api-v2-release',
            'title': 'Release API v2 vào thứ Sáu',
            'topic_key': 'release api v2',
            'status': 'decided',
            'platform': 'google_meet',
            'meeting_id': 101,
            'meeting_title': 'Client Sync',
            'decided_at': '2026-12-12T09:30:00Z',
            'segment_id': 'seg-101-42',
            'speaker': 'Nam',
            'start_ms': 862000,
            'end_ms': 867000,
            'quote': 'Chốt release API v2 vào thứ Sáu nhé.',
        },
    )
    assert created.status_code == 201, created.text
    assert created.json()['git_commit'] is not None
    assert (ws / 'kg/entities/decision/dec-api-v2-release.md').is_file()

    # 2. Detect drift from MS Teams meeting
    drift = client.post(
        '/api/workspace/meeting-knowledge/205/detect-drift',
        json={
            'platform': 'teams',
            'meeting_title': 'Tech Sync',
            'segments': [
                {
                    'segment_id': 'seg-205-18',
                    'speaker': 'Anh A',
                    'start_ms': 95000,
                    'end_ms': 100000,
                    'text': 'Team kỹ thuật vừa dời release API v2 sang thứ Ba rồi.',
                }
            ],
        },
    )
    assert drift.status_code == 200, drift.text
    alerts = drift.json()['alerts']
    assert len(alerts) == 1
    alert = alerts[0]

    # 3. Resolve drift -> updates Markdown file + creates Git commit #2 with real git diff!
    resolved = client.post(
        '/api/workspace/decisions/dec-api-v2-release/resolve-drift',
        json={
            'action': 'update_decision',
            'new_title': 'Release API v2 vào thứ Ba',
            'current_evidence': alert['current_evidence'],
        },
    )
    assert resolved.status_code == 200, resolved.text
    res_body = resolved.json()
    assert res_body['git_commit'] is not None
    assert res_body['decision']['platform'] == 'teams'
    assert res_body['decision']['supersedes'].startswith('google_meet#101@')

    # 4. Inspect real Git history & diff across Meet -> Teams
    hist = client.get('/api/workspace/decisions/dec-api-v2-release/history')
    assert hist.status_code == 200
    commits = hist.json()['history']
    assert len(commits) == 2
    assert 'teams#205' in commits[0]['subject']
    assert 'google_meet#101' in commits[1]['subject']
    assert '-title: Release API v2 vào thứ Sáu' in commits[0]['diff']
    assert '+title: Release API v2 vào thứ Ba' in commits[0]['diff']


def test_decision_memory_enforces_write_target_authorization(tmp_path: Path):
    from fastapi import HTTPException

    ws = tmp_path / 'team-ws'
    _init_git_workspace(ws)

    def read_target(req, slug):
        return ws

    def document_write_target(req, slug):
        role = req.headers.get('x-role', 'viewer')
        if slug in ('__global__', '__system__'):
            raise HTTPException(403, 'Platform and system workspaces cannot be edited here')
        if role not in ('owner', 'contributor'):
            raise HTTPException(403, 'Only writable personal or owner/contributor shared workspaces can be edited here')
        return ws

    app = FastAPI()
    register_decision_memory(
        app,
        lambda req: req.headers.get('x-user-id', '7'),
        read_target,
        'http://meetings.test',
        write_target=document_write_target,
        meeting_fetcher=_fake_owned_meeting_fetcher(),
    )
    client = TestClient(app)

    create_payload = {
        'id': 'dec-shared-db',
        'title': 'Dùng PostgreSQL làm database chính cho billing',
        'topic_key': 'postgresql database billing',
        'platform': 'google_meet',
        'meeting_id': 101,
        'segment_id': 'seg-101-1',
        'speaker': 'Nam',
        'start_ms': 1000,
        'end_ms': 5000,
        'quote': 'Đã chốt dùng PostgreSQL cho billing.',
    }

    # Read-only viewer and system/global slugs MUST be rejected 403 on write routes
    assert client.post('/api/workspace/decisions', json=create_payload, headers={'x-role': 'viewer'}).status_code == 403
    assert client.post('/api/workspace/decisions?slug=__global__', json=create_payload, headers={'x-role': 'owner'}).status_code == 403
    assert client.post('/api/workspace/decisions?slug=__system__', json=create_payload, headers={'x-role': 'owner'}).status_code == 403

    # Contributor/owner succeeds on writable shared workspace
    created = client.post('/api/workspace/decisions?slug=team-eng', json=create_payload, headers={'x-role': 'contributor'})
    assert created.status_code == 201, created.text

    # Read-only viewer CAN read decisions, history, and detect-drift
    assert client.get('/api/workspace/decisions?slug=team-eng', headers={'x-role': 'viewer'}).status_code == 200
    assert client.get('/api/workspace/decisions/dec-shared-db/history?slug=team-eng', headers={'x-role': 'viewer'}).status_code == 200
    drift = client.post(
        '/api/workspace/meeting-knowledge/205/detect-drift?slug=team-eng',
        headers={'x-role': 'viewer'},
        json={
            'platform': 'teams',
            'segments': [
                {
                    'segment_id': 'seg-205-2',
                    'speaker': 'Huy',
                    'start_ms': 2000,
                    'end_ms': 7000,
                    'text': 'Team vừa chuyển database billing từ PostgreSQL sang MongoDB rồi.',
                }
            ],
        },
    )
    assert drift.status_code == 200
    alert = drift.json()['alerts'][0]

    # Read-only viewer MUST be rejected 403 on resolve-drift
    assert client.post(
        '/api/workspace/decisions/dec-shared-db/resolve-drift?slug=team-eng',
        headers={'x-role': 'viewer'},
        json={'action': 'keep_original', 'alert_fingerprint': alert['fingerprint']},
    ).status_code == 403

    # Contributor CAN resolve-drift
    ok = client.post(
        '/api/workspace/decisions/dec-shared-db/resolve-drift?slug=team-eng',
        headers={'x-role': 'contributor'},
        json={'action': 'keep_original', 'alert_fingerprint': alert['fingerprint']},
    )
    assert ok.status_code == 200


def test_legacy_voice_markdown_parsing_and_no_fake_audio_urls(tmp_path: Path):
    from shared.decision_drift import parse_decision_markdown

    legacy_md = """---
type: decision
id: voice-0123456789abcdef0123456789abcdef
title: Chốt release API v2 vào thứ Sáu
owner: '7'
source: meeting
meeting_id: 101
voice_request_id: 11111111-2222-3333-4444-555555555555
created: '2026-12-12T09:30:00+00:00'
reviewed_by: '7'
---

Cả team thống nhất release API v2 vào thứ Sáu với ngân sách 200 triệu VND.

Source: [Meeting 101](/meetings/101).
"""
    parsed = parse_decision_markdown(legacy_md, path='kg/entities/decision/voice-0123456789abcdef0123456789abcdef.md')
    assert parsed is not None
    assert parsed.id == 'voice-0123456789abcdef0123456789abcdef'
    assert parsed.platform == 'unknown'
    assert parsed.meeting_id == 101
    assert len(parsed.evidence) == 1
    assert '200 triệu VND' in parsed.evidence[0].quote
    assert parsed.evidence[0].segment_id is None
    assert parsed.evidence[0].audio_url is None

    # Trigger drift against legacy decision AND a segment with missing segment_id:
    # NEITHER side may ever synthesize a fake audio URL!
    alerts = detect_decision_drift(
        [parsed],
        current_meeting_id=205,
        current_platform='teams',
        current_meeting_title='Tech Sync',
        transcript_segments=[
            {
                'speaker': 'Anh A',
                'start_ms': 10000,
                'end_ms': 15000,
                'text': 'Hôm nay mình dời release API v2 sang thứ Ba tuần sau.',
            }
        ],
    )
    assert len(alerts) == 1
    alert = alerts[0]
    assert alert.original_audio_url is None
    assert alert.prior_evidence.audio_url is None
    assert alert.prior_evidence.segment_id is None
    assert alert.current_audio_url is None
    assert alert.current_evidence.audio_url is None
    assert alert.current_evidence.segment_id is None
    assert len(alert.fingerprint) == 16

    # When current segment_id IS present, current_audio_url is real while original remains None
    alerts_with_curr_seg = detect_decision_drift(
        [parsed],
        current_meeting_id=205,
        current_platform='teams',
        current_meeting_title='Tech Sync',
        transcript_segments=[
            {
                'segment_id': 'seg-205-99',
                'speaker': 'Anh A',
                'start_ms': 10000,
                'end_ms': 15000,
                'text': 'Hôm nay mình dời release API v2 sang thứ Ba tuần sau.',
            }
        ],
    )
    assert len(alerts_with_curr_seg) == 1
    assert alerts_with_curr_seg[0].original_audio_url is None
    assert alerts_with_curr_seg[0].current_audio_url == '/api/transcripts/by-id/205/segments/seg-205-99/audio'


def test_keep_original_persists_dismissal_and_repeated_updates_never_chain_arrows(tmp_path: Path):
    ws = tmp_path / 'ws-dismiss'
    _init_git_workspace(ws)

    app = FastAPI()
    register_decision_memory(
        app,
        lambda req: '7',
        lambda req, slug: ws,
        'http://meetings.test',
        meeting_fetcher=_fake_owned_meeting_fetcher(),
    )
    client = TestClient(app)

    client.post(
        '/api/workspace/decisions',
        json={
            'id': 'dec-api-v2-schedule',
            'title': 'Release API v2 vào thứ Sáu',
            'topic_key': 'release api v2',
            'platform': 'google_meet',
            'meeting_id': 101,
            'segment_id': 'seg-101-1',
            'speaker': 'Nam',
            'start_ms': 1000,
            'end_ms': 5000,
            'quote': 'Chốt release API v2 vào thứ Sáu nhé.',
        },
    )

    drift_body = {
        'platform': 'teams',
        'meeting_title': 'Sync 1',
        'segments': [
            {
                'segment_id': 'seg-205-18',
                'speaker': 'Anh A',
                'start_ms': 95000,
                'end_ms': 100000,
                'text': 'Team vừa dời release API v2 sang thứ Ba tuần sau.',
            }
        ],
    }
    first_scan = client.post('/api/workspace/meeting-knowledge/205/detect-drift', json=drift_body)
    assert len(first_scan.json()['alerts']) == 1
    alert = first_scan.json()['alerts'][0]

    # 1. keep_original with alert_fingerprint persists dismissal and suppresses on re-scan!
    dismiss = client.post(
        '/api/workspace/decisions/dec-api-v2-schedule/resolve-drift',
        json={'action': 'keep_original', 'alert_fingerprint': alert['fingerprint']},
    )
    assert dismiss.status_code == 200
    assert dismiss.json()['git_commit'] is not None
    assert alert['fingerprint'] in dismiss.json()['decision']['dismissed_drift_fingerprints']

    rescan = client.post('/api/workspace/meeting-knowledge/205/detect-drift', json=drift_body)
    assert rescan.status_code == 200
    assert rescan.json()['alerts'] == []

    # 2. Repeated update_decision with new_value keeps title clean (no chained `→ ... → ...`)
    u1 = client.post(
        '/api/workspace/decisions/dec-api-v2-schedule/resolve-drift',
        json={
            'action': 'update_decision',
            'new_value': 'thứ Ba',
            'current_evidence': alert['current_evidence'],
        },
    )
    assert u1.status_code == 200
    assert u1.json()['decision']['value'] == 'thứ Ba'
    assert u1.json()['decision']['title'] == 'Release API v2 vào thứ Sáu'

    u2 = client.post(
        '/api/workspace/decisions/dec-api-v2-schedule/resolve-drift',
        json={
            'action': 'update_decision',
            'new_value': 'thứ Tư',
            'new_title': 'Release API v2 → thứ Ba → thứ Tư',
            'current_evidence': {
                **alert['current_evidence'],
                'meeting_id': 309,
                'platform': 'discord',
                'segment_id': 'seg-309-1',
                'quote': 'Dời release API v2 sang thứ Tư.',
                'fingerprint': evidence_fingerprint(309, 'seg-309-1', 'Dời release API v2 sang thứ Tư.'),
                'audio_url': audio_clip_url(309, 'seg-309-1'),
            },
        },
    )
    assert u2.status_code == 200
    assert u2.json()['decision']['value'] == 'thứ Tư'
    assert u2.json()['decision']['title'] == 'Release API v2 → thứ Tư'
    assert u2.json()['decision']['title'].count('→') <= 1


def test_decision_drift_blocks_unsafe_audio_urls_and_ignores_casual_today_weekday(tmp_path: Path):
    import pytest
    from pydantic import ValidationError

    # 1. DecisionEvidenceRef rejects javascript: and external URLs
    for bad_url in ('javascript:alert(1)', 'https://evil.example/a.wav', '//evil.example/a.wav', '/api/transcripts/by-id/1/segments/../x/audio'):
        with pytest.raises(ValidationError):
            DecisionEvidenceRef(
                meeting_id=101,
                platform='google_meet',
                segment_id='seg-1',
                quote='Chốt thứ Sáu.',
                fingerprint=evidence_fingerprint(101, 'seg-1', 'Chốt thứ Sáu.'),
                audio_url=bad_url,
            )

    # 2. Percent-encoding special segment_id characters produces a canonical safe clip URL
    encoded = audio_clip_url(101, 'sess:1/seg?x#y')
    assert encoded == '/api/transcripts/by-id/101/segments/sess%3A1%2Fseg%3Fx%23y/audio'

    # 3. Casual "Hôm nay thứ Ba ..." status update must NOT false-positive as schedule_shift
    prior = CanonicalDecision(
        id='dec-release-api-v2',
        title='Release API v2 vào thứ Sáu',
        topic_key='release api v2',
        status='decided',
        platform='google_meet',
        meeting_id=101,
        decided_at='2026-12-12T09:30:00Z',
        owner='7',
        evidence=[
            DecisionEvidenceRef(
                meeting_id=101,
                platform='google_meet',
                segment_id='seg-101-1',
                quote='Chốt release API v2 vào thứ Sáu nhé.',
                fingerprint=evidence_fingerprint(101, 'seg-101-1', 'Chốt release API v2 vào thứ Sáu nhé.'),
                audio_url=audio_clip_url(101, 'seg-101-1'),
            )
        ],
    )
    casual = detect_decision_drift(
        [prior],
        current_meeting_id=205,
        current_platform='teams',
        current_meeting_title='Tech Sync',
        transcript_segments=[
            {
                'segment_id': 'seg-205-5',
                'speaker': 'Nam',
                'start_ms': 1000,
                'end_ms': 5000,
                'text': 'Hôm nay thứ Ba mình đang kiểm tra lại bản test API v2 với QA.',
            }
        ],
    )
    assert casual == []


def test_decision_drift_reversion_negated_change_currency_owner_and_security(tmp_path: Path):
    # 1. Reversion drift (Friday -> updated to Tuesday -> third meeting reverts back to Friday) MUST fire!
    updated_decision = CanonicalDecision(
        id='dec-release-api-v2',
        title='Release API v2 vào thứ Sáu',
        topic_key='release api v2',
        value='thứ Ba',
        status='decided',
        platform='teams',
        meeting_id=205,
        meeting_title='Tech Sync',
        decided_at='2026-12-13T10:00:00Z',
        owner='7',
        evidence=[
            DecisionEvidenceRef(
                meeting_id=205,
                platform='teams',
                segment_id='seg-205-18',
                speaker='Anh A',
                quote='Team vừa dời release API v2 sang thứ Ba rồi.',
                fingerprint=evidence_fingerprint(205, 'seg-205-18', 'Team vừa dời release API v2 sang thứ Ba rồi.'),
                audio_url=audio_clip_url(205, 'seg-205-18'),
            ),
            DecisionEvidenceRef(
                meeting_id=101,
                platform='google_meet',
                segment_id='seg-101-1',
                speaker='Nam',
                quote='Chốt release API v2 vào thứ Sáu nhé.',
                fingerprint=evidence_fingerprint(101, 'seg-101-1', 'Chốt release API v2 vào thứ Sáu nhé.'),
                audio_url=audio_clip_url(101, 'seg-101-1'),
            ),
        ],
    )
    reversion = detect_decision_drift(
        [updated_decision],
        current_meeting_id=309,
        current_platform='discord',
        current_meeting_title='Standup',
        transcript_segments=[
            {
                'segment_id': 'seg-309-2',
                'speaker': 'Minh',
                'start_ms': 2000,
                'end_ms': 6000,
                'text': 'Khách cần gấp nên mình dời release API v2 lại về thứ Sáu nhé.',
            }
        ],
    )
    assert len(reversion) == 1
    assert reversion[0].prior_value == 'thứ Ba'
    assert reversion[0].current_value == 'thứ Sáu'

    # 2. Negated change / reaffirmation ("không dời", "giữ nguyên", "don't move") must NOT false-positive!
    for reaffirm in (
        'Mình không dời release API v2 sang thứ Sáu đâu, vẫn giữ thứ Ba nhé.',
        'Team giữ nguyên lịch release API v2 thứ Ba, không đổi nữa.',
        "Let's not move release API v2 and keep original Tuesday schedule.",
    ):
        assert detect_decision_drift(
            [updated_decision],
            current_meeting_id=310,
            current_platform='teams',
            current_meeting_title='Sync',
            transcript_segments=[{'segment_id': 's1', 'speaker': 'Lan', 'start_ms': 0, 'end_ms': 4000, 'text': reaffirm}],
        ) == [], f'Unexpected false positive for: {reaffirm}'

    # 3. Currency-prefixed bare numbers ($200,000) & Vietnamese honorific owners ("anh Hùng")
    budget_owner_dec = CanonicalDecision(
        id='dec-budget-owner',
        title='Ngân sách hạ tầng $150,000 giao cho chị Lan',
        topic_key='ngan sach ha tang',
        status='decided',
        platform='google_meet',
        meeting_id=101,
        decided_at='2026-12-12T09:00:00Z',
        owner='7',
        evidence=[
            DecisionEvidenceRef(
                meeting_id=101,
                platform='google_meet',
                segment_id='seg-b1',
                speaker='Nam',
                quote='Chốt ngân sách hạ tầng $150,000 và giao cho chị Lan phụ trách.',
                fingerprint=evidence_fingerprint(101, 'seg-b1', 'Chốt ngân sách hạ tầng $150,000 và giao cho chị Lan phụ trách.'),
                audio_url=audio_clip_url(101, 'seg-b1'),
            )
        ],
    )
    budget_drift = detect_decision_drift(
        [budget_owner_dec],
        current_meeting_id=205,
        current_platform='teams',
        current_meeting_title='Finance',
        transcript_segments=[
            {
                'segment_id': 'seg-b2',
                'speaker': 'CFO',
                'start_ms': 1000,
                'end_ms': 5000,
                'text': 'Ngân sách hạ tầng vừa tăng lên $200,000 rồi nhé.',
            }
        ],
    )
    assert len(budget_drift) == 1
    assert budget_drift[0].conflict_kind == 'budget_or_number_change'
    assert budget_drift[0].current_value == '$200,000'

    owner_drift = detect_decision_drift(
        [budget_owner_dec],
        current_meeting_id=206,
        current_platform='teams',
        current_meeting_title='Ops',
        transcript_segments=[
            {
                'segment_id': 'seg-o2',
                'speaker': 'Lead',
                'start_ms': 1000,
                'end_ms': 5000,
                'text': 'Phần ngân sách hạ tầng vừa chuyển cho anh Hùng phụ trách rồi.',
            }
        ],
    )
    assert len(owner_drift) == 1
    assert owner_drift[0].conflict_kind == 'owner_change'
    assert owner_drift[0].prior_value == 'Lan'
    assert owner_drift[0].current_value == 'Hùng'

    # 4. Cross-tenant 404, duplicate explicit ID 409, and cumulative note history preservation
    ws = tmp_path / 'ws-sec'
    _init_git_workspace(ws)
    app = FastAPI()
    register_decision_memory(
        app,
        lambda req: req.headers.get('x-user-id', '7'),
        lambda req, slug: ws,
        'http://meetings.test',
        meeting_fetcher=_fake_owned_meeting_fetcher({101: '7', 205: '7', 999: '88'}),
    )
    client = TestClient(app)

    # Foreign meeting_id 999 (owned by user 88) is rejected 404 on create and detect-drift
    assert client.post(
        '/api/workspace/decisions',
        headers={'x-user-id': '7'},
        json={
            'id': 'dec-foreign',
            'title': 'Foreign decision',
            'platform': 'google_meet',
            'meeting_id': 999,
            'quote': 'Secret quote from another tenant.',
        },
    ).status_code == 404
    assert client.post(
        '/api/workspace/meeting-knowledge/999/detect-drift',
        headers={'x-user-id': '7'},
        json={'platform': 'teams', 'segments': [{'segment_id': 's1', 'text': 'test'}]},
    ).status_code == 404

    # Create valid decision, then duplicate explicit ID returns 409 (no silent overwrite)
    base_req = {
        'id': 'dec-no-clobber',
        'title': 'Release API v2 vào thứ Sáu',
        'platform': 'google_meet',
        'meeting_id': 101,
        'segment_id': 'seg-101-1',
        'quote': 'Chốt release API v2 vào thứ Sáu.',
    }
    assert client.post('/api/workspace/decisions', headers={'x-user-id': '7'}, json=base_req).status_code == 201
    assert client.post('/api/workspace/decisions', headers={'x-user-id': '7'}, json=base_req).status_code == 409

    # Two resolutions append to ## Ghi chú cập nhật instead of wiping prior notes
    r1 = client.post(
        '/api/workspace/decisions/dec-no-clobber/resolve-drift',
        headers={'x-user-id': '7'},
        json={'action': 'keep_original', 'alert_fingerprint': 'fp-1', 'note': 'Ghi chú lần 1'},
    )
    assert r1.status_code == 200
    r2 = client.post(
        '/api/workspace/decisions/dec-no-clobber/resolve-drift',
        headers={'x-user-id': '7'},
        json={'action': 'keep_original', 'alert_fingerprint': 'fp-2', 'note': 'Ghi chú lần 2'},
    )
    assert r2.status_code == 200
    md_text = (ws / 'kg/entities/decision/dec-no-clobber.md').read_text(encoding='utf-8')
    assert 'Ghi chú lần 1' in md_text and 'Ghi chú lần 2' in md_text


def test_resolve_drift_holds_lock_across_read_modify_write_and_allows_shared_workspace_contributor(tmp_path: Path, monkeypatch):
    import threading
    from contextlib import contextmanager
    from fastapi import HTTPException
    import control_plane.decision_memory as dm_mod

    ws_shared = tmp_path / 'ws-team-eng'
    _init_git_workspace(ws_shared)

    # Track lock depth when the decision file is read to prove zero TOCTOU read-outside-lock
    lock_held = threading.local()
    lock_held.depth = 0
    reads_inside_lock: list[bool] = []
    real_lock = dm_mod._portable_write_lock
    real_parse = dm_mod.parse_decision_markdown

    @contextmanager
    def _tracking_lock(base):
        with real_lock(base):
            lock_held.depth = getattr(lock_held, 'depth', 0) + 1
            try:
                yield
            finally:
                lock_held.depth -= 1

    def _tracking_parse(text: str, *, path: str | None = None):
        reads_inside_lock.append(getattr(lock_held, 'depth', 0) > 0)
        return real_parse(text, path=path)

    monkeypatch.setattr(dm_mod, '_portable_write_lock', _tracking_lock)
    monkeypatch.setattr(dm_mod, 'parse_decision_markdown', _tracking_parse)

    # Meeting 301 is owned by user 88 and bound to shared workspace `team-eng`.
    # User 7 is a Contributor in `team-eng`.
    def _shared_fetcher(subject: str, mid: int, suffix: str, *, workspace_ids: tuple[str, ...] = ()):
        if mid == 301:
            if subject != '88' and 'team-eng' not in workspace_ids:
                raise HTTPException(404, 'Meeting unavailable')
            if suffix.endswith('/canonical'):
                return {
                    'segments': [{
                        'segment_id': 'seg-301-1',
                        'speaker': 'Minh',
                        'start_ms': 1000,
                        'end_ms': 5000,
                        'text': 'Team vừa dời release API v2 sang thứ Tư tuần sau.',
                    }]
                }
            return {
                'id': 301,
                'user_id': 88,
                'platform': 'teams',
                'title': 'Team Eng Sync',
                'data': {'workspace_id': 'team-eng', 'title': 'Team Eng Sync'},
            }
        raise HTTPException(404, 'Meeting unavailable')

    app = FastAPI()
    register_decision_memory(
        app,
        lambda req: req.headers.get('x-user-id', '7'),
        lambda req, slug: ws_shared,
        'http://meetings.test',
        write_target=lambda req, slug: ws_shared,
        meeting_fetcher=_shared_fetcher,
    )
    client = TestClient(app)

    # Personal workspace (no slug) STILL blocks non-owner user 7 from meeting 301 (404)
    assert client.post(
        '/api/workspace/decisions',
        headers={'x-user-id': '7'},
        json={
            'id': 'dec-personal-blocked',
            'title': 'Release API v2 vào thứ Sáu',
            'platform': 'google_meet',
            'meeting_id': 301,
            'quote': 'Chốt release API v2 vào thứ Sáu.',
        },
    ).status_code == 404

    # Shared workspace contributor (slug=team-eng) CAN create & resolve decisions on meeting 301!
    created = client.post(
        '/api/workspace/decisions?slug=team-eng',
        headers={'x-user-id': '7'},
        json={
            'id': 'dec-shared-lock',
            'title': 'Release API v2 vào thứ Sáu',
            'topic_key': 'release api v2',
            'platform': 'google_meet',
            'meeting_id': 301,
            'segment_id': 'seg-301-0',
            'quote': 'Chốt release API v2 vào thứ Sáu.',
        },
    )
    assert created.status_code == 201, created.text

    reads_inside_lock.clear()
    resolved = client.post(
        '/api/workspace/decisions/dec-shared-lock/resolve-drift?slug=team-eng',
        headers={'x-user-id': '7'},
        json={'action': 'keep_original', 'alert_fingerprint': 'fp-lock-1'},
    )
    assert resolved.status_code == 200, resolved.text
    assert reads_inside_lock and all(reads_inside_lock), 'resolve_decision_drift read file outside _portable_write_lock!'


def test_decision_drift_null_timestamps_honorific_owners_and_unit_normalized_numbers(tmp_path: Path):
    from shared.decision_drift import (
        CanonicalDecision,
        DecisionEvidenceRef,
        evidence_fingerprint,
    )

    # 1. Owner extraction with Vietnamese honorifics ("anh Hùng", 1-char "anh A") and no crash on start=None / negative
    owner_dec = CanonicalDecision(
        id='dec-owner-1',
        title='Phụ trách module thanh toán',
        topic_key='module thanh toan',
        status='decided',
        platform='google_meet',
        meeting_id=101,
        meeting_title='Sprint',
        decided_at='2026-12-20T09:00:00Z',
        owner='7',
        evidence=[
            DecisionEvidenceRef(
                meeting_id=101,
                platform='google_meet',
                speaker='Nam',
                start_ms=1000,
                end_ms=4000,
                quote='Giao cho anh Hùng phụ trách module thanh toán.',
                fingerprint=evidence_fingerprint(101, 's1', 'Giao cho anh Hùng phụ trách module thanh toán.'),
            )
        ],
    )
    owner_alerts = detect_decision_drift(
        [owner_dec],
        current_meeting_id=205,
        current_platform='teams',
        current_meeting_title='Sprint Sync',
        transcript_segments=[
            {
                'segment_id': 's-null-ts',
                'speaker': 'Minh',
                'start': None,
                'end': -5,
                'text': 'Module thanh toán đổi sang giao cho anh A phụ trách nhé.',
            }
        ],
    )
    assert len(owner_alerts) == 1
    assert owner_alerts[0].conflict_kind == 'owner_change'
    assert owner_alerts[0].prior_value == 'Hùng'
    assert owner_alerts[0].current_value == 'A'
    assert owner_alerts[0].current_evidence.start_ms == 0
    assert owner_alerts[0].current_evidence.end_ms == 0

    # 2. Unit-normalized numbers: "200 triệu" == "200tr", "$150,000" == "$150k" (NO false drift!),
    #    and word boundary prevents "20 types" / "50 ngành" from falsely matching currency units!
    budget_dec = CanonicalDecision(
        id='dec-budget-norm',
        title='Ngân sách chiến dịch marketing Q1',
        topic_key='ngan sach chien dich marketing q1',
        status='decided',
        platform='google_meet',
        meeting_id=101,
        decided_at='2026-12-20T09:00:00Z',
        owner='7',
        evidence=[
            DecisionEvidenceRef(
                meeting_id=101,
                platform='google_meet',
                speaker='Nam',
                start_ms=1000,
                end_ms=4000,
                quote='Chốt ngân sách chiến dịch marketing Q1 là 200 triệu và 20 types nội dung.',
                fingerprint=evidence_fingerprint(101, 'sb1', 'Chốt ngân sách chiến dịch marketing Q1 là 200 triệu.'),
            )
        ],
    )
    no_false_drift = detect_decision_drift(
        [budget_dec],
        current_meeting_id=206,
        current_platform='teams',
        current_meeting_title='Marketing Sync',
        transcript_segments=[
            {
                'segment_id': 'sb2',
                'speaker': 'Lan',
                'start_ms': 1000,
                'end_ms': 5000,
                'text': 'Nhắc lại ngân sách chiến dịch marketing Q1 vẫn là 200tr cho 50 ngành hàng.',
            }
        ],
    )
    assert no_false_drift == [], f'Expected zero false budget drift, got {no_false_drift}'

    real_drift = detect_decision_drift(
        [budget_dec],
        current_meeting_id=207,
        current_platform='teams',
        current_meeting_title='Marketing Review',
        transcript_segments=[
            {
                'segment_id': 'sb3',
                'speaker': 'Lan',
                'start_ms': 1000,
                'end_ms': 5000,
                'text': 'Ngân sách chiến dịch marketing Q1 tăng lên 350 triệu nhé.',
            }
        ],
    )
    assert len(real_drift) == 1
    assert real_drift[0].conflict_kind == 'budget_or_number_change'


def test_shared_workspace_non_owner_detect_drift_uses_non_canonical_transcript_route(tmp_path: Path):
    from fastapi import HTTPException

    ws_shared = tmp_path / 'ws-shared-drift'
    _init_git_workspace(ws_shared)
    seen_suffixes: list[str] = []

    def _fetcher(subject: str, mid: int, suffix: str, *, workspace_ids: tuple[str, ...] = ()):
        seen_suffixes.append(suffix)
        if suffix.endswith('/canonical') and subject != '88':
            # Mirror production meeting-api where /canonical is strictly owner-only (404 for non-owners)
            raise HTTPException(404, 'Owner only')
        if suffix.startswith('/meetings/'):
            return {
                'id': mid,
                'user_id': 88,
                'platform': 'teams',
                'title': 'Shared Sync',
                'data': {'workspace_id': 'team-eng', 'title': 'Shared Sync'},
            }
        if suffix == f'/transcripts/by-id/{mid}':
            return {
                'id': mid,
                'platform': 'teams',
                'data': {'workspace_id': 'team-eng', 'title': 'Shared Sync'},
                'segments': [
                    {
                        'segment_id': 'seg-shared-1',
                        'speaker': 'Huy',
                        'start': 12.0,
                        'end': 17.0,
                        'text': 'Team dời release API v2 sang thứ Tư tuần sau.',
                    }
                ],
            }
        raise HTTPException(404, f'Unexpected route: {suffix}')

    app = FastAPI()
    register_decision_memory(
        app,
        lambda req: req.headers.get('x-user-id', '7'),
        lambda req, slug: ws_shared,
        'http://meetings.test',
        write_target=lambda req, slug: ws_shared,
        meeting_fetcher=_fetcher,
    )
    client = TestClient(app)

    assert client.post(
        '/api/workspace/decisions?slug=team-eng',
        headers={'x-user-id': '88'},
        json={
            'id': 'dec-shared-route',
            'title': 'Release API v2 vào thứ Sáu',
            'topic_key': 'release api v2',
            'platform': 'google_meet',
            'meeting_id': 101,
            'segment_id': 'seg-101-1',
            'quote': 'Chốt release API v2 vào thứ Sáu.',
        },
    ).status_code == 201

    seen_suffixes.clear()
    # Non-owner member (user 7) runs detect-drift without inline segments -> must read `/transcripts/by-id/302` (not `/canonical`)!
    res = client.post(
        '/api/workspace/meeting-knowledge/302/detect-drift?slug=team-eng',
        headers={'x-user-id': '7'},
        json={},
    )
    assert res.status_code == 200, res.text
    assert len(res.json()['alerts']) == 1
    assert '/canonical' not in seen_suffixes


def test_replay_cli_distinguishes_privacy_gate_exit_2_from_invalid_input_exit_3(tmp_path: Path):
    from eval.replay.cli import main as replay_main

    bad_exit = replay_main(['--tape', str(tmp_path / 'does-not-exist.jsonl')])
    assert bad_exit == 3


def test_okf_phase4c_drift_trust_ranking_supersede_and_contested_health(tmp_path: Path):
    """Phase 4C: OKF trust-tiered drift ranking, deprecated skip, supersede_decision, kg/log.md, contested health."""
    from shared.okf import validate_okf_document

    # 1. Pure detector: skips superseded_by/deprecated decisions and prioritizes human-reviewed first
    unverified_dec = CanonicalDecision(
        id='dec-budget-unverified',
        title='Ngân sách hạ tầng 500 triệu',
        topic_key='ngan sach ha tang',
        value='500 triệu',
        status='decided',
        platform='google_meet',
        meeting_id=101,
        decided_at='2026-06-01T09:00:00Z',
        owner='7',
        generated={'by': 'tina-agent/0.12', 'at': '2026-06-01T09:00:00Z'},
        path='kg/entities/decision/dec-budget-unverified.md',
    )
    human_dec = CanonicalDecision(
        id='dec-release-human',
        title='Release API v2 vào thứ Sáu',
        topic_key='release api v2',
        value='thứ Sáu',
        status='decided',
        platform='google_meet',
        meeting_id=102,
        decided_at='2026-06-01T09:00:00Z',
        owner='7',
        generated={'by': 'human:7', 'at': '2026-06-01T09:00:00Z'},
        verified=[{'by': 'human:7', 'at': '2026-06-01T09:05:00Z'}],
        stale_after='2020-01-01T00:00:00Z',
        path='kg/entities/decision/dec-release-human.md',
    )
    superseded_dec = CanonicalDecision(
        id='dec-release-old',
        title='Release API v2 vào thứ Hai',
        topic_key='release api v2',
        value='thứ Hai',
        status='decided',
        superseded_by='dec-release-human.md',
        platform='google_meet',
        meeting_id=100,
        decided_at='2026-05-01T09:00:00Z',
        owner='7',
        path='kg/entities/decision/dec-release-old.md',
    )
    alerts = detect_decision_drift(
        [unverified_dec, superseded_dec, human_dec],
        current_meeting_id=205,
        current_platform='teams',
        current_meeting_title='Tech Sync',
        transcript_segments=[
            {
                'segment_id': 'seg-1',
                'speaker': 'Lan',
                'start_ms': 1000,
                'end_ms': 5000,
                'text': 'Chốt lại đổi ngân sách hạ tầng lên 800 triệu nhé.',
            },
            {
                'segment_id': 'seg-2',
                'speaker': 'Anh A',
                'start_ms': 6000,
                'end_ms': 10000,
                'text': 'Hôm nay mình dời release API v2 sang thứ Ba tuần sau.',
            },
        ],
    )
    assert [a.decision_id for a in alerts] == ['dec-release-human', 'dec-budget-unverified']
    assert alerts[0].decision_trust_tier == 'human-reviewed'
    assert alerts[0].decision_stale is True
    assert alerts[1].decision_trust_tier == 'unverified'
    assert alerts[1].decision_stale is False

    # 2. Full API flow: supersede_decision writes replacement first, deprecates original, updates kg/log.md & commits
    ws = tmp_path / 'ws-4c'
    _init_git_workspace(ws)
    app = FastAPI()
    register_decision_memory(
        app,
        lambda req: '7',
        lambda req, slug: ws,
        'http://meetings.test',
        meeting_fetcher=_fake_owned_meeting_fetcher(),
    )
    client = TestClient(app)

    assert client.post(
        '/api/workspace/decisions',
        json={
            'id': 'dec-api-schedule',
            'title': 'Release API v2 vào thứ Sáu',
            'topic_key': 'release api v2',
            'value': 'thứ Sáu',
            'platform': 'google_meet',
            'meeting_id': 101,
            'meeting_title': 'Kickoff',
            'decided_at': '2026-06-01T09:00:00Z',
            'segment_id': 'seg-101-1',
            'speaker': 'Nam',
            'quote': 'Chốt release API v2 vào thứ Sáu.',
        },
    ).status_code == 201

    sup_ev = {
        'meeting_id': 205,
        'platform': 'teams',
        'meeting_title': 'Teams Sync',
        'segment_id': 'seg-205-9',
        'speaker': 'Anh A',
        'start_ms': 12000,
        'end_ms': 17000,
        'quote': 'Dời release API v2 sang thứ Ba tuần sau.',
        'fingerprint': evidence_fingerprint(205, 'seg-205-9', 'Dời release API v2 sang thứ Ba tuần sau.'),
        'audio_url': audio_clip_url(205, 'seg-205-9'),
    }
    res_sup = client.post(
        '/api/workspace/decisions/dec-api-schedule/resolve-drift',
        json={
            'action': 'supersede_decision',
            'new_title': 'Release API v2 vào thứ Ba',
            'new_value': 'thứ Ba',
            'alert_fingerprint': 'fp-4c-1',
            'current_evidence': sup_ev,
        },
    )
    assert res_sup.status_code == 200, res_sup.text
    sb = res_sup.json()
    assert sb['action'] == 'supersede_decision'
    assert sb['log_updated'] is True
    assert sb['git_commit']
    rep_path = sb['replacement_path']
    rep_id = sb['replacement_decision']['id']
    assert rep_path == f'kg/entities/decision/{rep_id}.md'
    assert (ws / rep_path).is_file()

    old_text = (ws / 'kg/entities/decision/dec-api-schedule.md').read_text(encoding='utf-8')
    rep_text = (ws / rep_path).read_text(encoding='utf-8')
    assert 'status: deprecated' in old_text
    assert f'superseded_by: {rep_id}.md' in old_text
    assert 'supersedes: dec-api-schedule.md' in rep_text
    assert 'last_modified:' in rep_text
    log_text = (ws / 'kg/log.md').read_text(encoding='utf-8')
    assert 'Superseded' in log_text and rep_path in log_text

    # Double-supersede is rejected cleanly with 409
    assert client.post(
        '/api/workspace/decisions/dec-api-schedule/resolve-drift',
        json={'action': 'supersede_decision', 'new_value': 'thứ Tư', 'current_evidence': sup_ev},
    ).status_code == 409

    # 3. mark_contested logs Contested in kg/log.md and surfaces contested_decision warning in OKF validator
    res_con = client.post(
        f'/api/workspace/decisions/{rep_id}/resolve-drift',
        json={
            'action': 'mark_contested',
            'current_evidence': sup_ev,
        },
    )
    assert res_con.status_code == 200, res_con.text
    assert res_con.json()['log_updated'] is True
    assert 'Contested' in (ws / 'kg/log.md').read_text(encoding='utf-8')

    con_text = (ws / rep_path).read_text(encoding='utf-8')
    issues, _meta = validate_okf_document(con_text, rel_path=rep_path, bundle_version='0.3', workspace_root=ws)
    assert any(it['severity'] == 'warning' and it['code'] == 'contested_decision' and it['fix_action'] == 'verify_page' for it in issues)


def test_okf_phase4c_review_hardening_backend_regressions(tmp_path: Path, monkeypatch):
    """Regression suite covering Phase 4C P0/P1/P2 backend review fixes."""
    import pytest
    import yaml
    from pydantic import ValidationError
    import control_plane.decision_memory as dm_mod
    from shared.decision_drift import parse_decision_markdown, render_decision_markdown
    from shared.okf import (
        deprecate_document_content,
        extract_okf_metadata,
        parse_frontmatter,
        stamp_human_verification,
        validate_okf_document,
    )

    ws = tmp_path / 'ws-4c-hardened'
    _init_git_workspace(ws)
    # P0-4: .gitignore ignoring kg/log.md MUST NOT abort Git commits for decision files
    (ws / '.gitignore').write_text('kg/log.md\n', encoding='utf-8')
    subprocess.run(['git', '-C', str(ws), 'add', '.gitignore'], check=True)
    subprocess.run(['git', '-C', str(ws), 'commit', '-q', '-m', 'ignore log'], check=True)

    app = FastAPI()
    register_decision_memory(
        app,
        lambda req: '7',
        lambda req, slug: ws,
        'http://meetings.test',
        meeting_fetcher=_fake_owned_meeting_fetcher(),
    )
    client = TestClient(app)

    # 1. P0-2: Reserved OKF filenames (`index`, `log`) rejected everywhere
    for bad_id in ('index', 'log'):
        assert client.post(
            '/api/workspace/decisions',
            json={
                'id': bad_id,
                'title': 'Bad reserved id',
                'platform': 'google_meet',
                'meeting_id': 101,
                'quote': 'Chốt thứ Sáu.',
            },
        ).status_code == 422
        assert client.get(f'/api/workspace/decisions/{bad_id}/history').status_code == 422
        assert client.post(
            f'/api/workspace/decisions/{bad_id}/resolve-drift',
            json={'action': 'keep_original', 'alert_fingerprint': 'fp-x'},
        ).status_code == 422

    for bad_sup in ('index.md', 'log.md', 'dec-self.md'):
        with pytest.raises(ValidationError):
            CanonicalDecision(
                id='dec-self',
                title='Self or reserved supersede',
                topic_key='self',
                status='superseded',
                superseded_by=bad_sup,
                platform='google_meet',
                meeting_id=101,
                decided_at='2026-06-01T09:00:00Z',
                owner='7',
                path='kg/entities/decision/dec-self.md',
            )

    # 2. P1-1 & P0-4 & P2-3: Active decision emits OKF-standard `status: stable` (0 unknown_status warnings),
    #    logs `Created` to kg/log.md, and commits cleanly even when kg/log.md is gitignored!
    created = client.post(
        '/api/workspace/decisions',
        json={
            'id': 'dec-hardened',
            'title': 'Release API v2 vào thứ Sáu',
            'topic_key': 'release api v2',
            'value': 'thứ Sáu',
            'platform': 'google_meet',
            'meeting_id': 101,
            'meeting_title': 'Kickoff',
            'segment_id': 'seg-101-1',
            'speaker': 'Nam',
            'quote': 'Chốt release API v2 vào thứ Sáu.',
        },
    )
    assert created.status_code == 201, created.text
    assert created.json()['git_commit'] is not None
    assert created.json()['log_updated'] is True
    assert 'Created' in (ws / 'kg/log.md').read_text(encoding='utf-8')
    dec_path = ws / 'kg/entities/decision/dec-hardened.md'
    created_text = dec_path.read_text(encoding='utf-8')
    assert 'status: stable' in created_text
    assert 'x-tina-decision-status: decided' in created_text
    created_issues, _ = validate_okf_document(created_text, rel_path='kg/entities/decision/dec-hardened.md', workspace_root=ws)
    assert not any(it['code'] == 'unknown_status' for it in created_issues)
    # No dirty staged files left behind
    status_out = subprocess.run(['git', '-C', str(ws), 'status', '--porcelain'], capture_output=True, text=True, check=True)
    assert status_out.stdout.strip() == ''

    # 3. P0-6 & P1-7 & P0-1: mark_contested in the SAME second downgrades trust_tier, preserves original
    #    provenance & appends conflicting evidence; Verify clears contested back to stable/decided!
    conflict_ev = {
        'meeting_id': 205,
        'platform': 'teams',
        'meeting_title': 'Teams Sync',
        'segment_id': 'seg-205-9',
        'speaker': 'Anh A',
        'start_ms': 12000,
        'end_ms': 17000,
        'quote': 'Dời release API v2 sang thứ Ba tuần sau.',
        'fingerprint': evidence_fingerprint(205, 'seg-205-9', 'Dời release API v2 sang thứ Ba tuần sau.'),
        'audio_url': audio_clip_url(205, 'seg-205-9'),
    }
    con_res = client.post(
        '/api/workspace/decisions/dec-hardened/resolve-drift',
        json={'action': 'mark_contested', 'current_evidence': conflict_ev},
    )
    assert con_res.status_code == 200, con_res.text
    con_dec = con_res.json()['decision']
    assert con_dec['status'] == 'contested'
    assert con_dec['platform'] == 'google_meet'
    assert con_dec['meeting_id'] == 101
    assert con_dec['meeting_title'] == 'Kickoff'
    assert con_dec['evidence'][0]['meeting_id'] == 101
    assert con_dec['evidence'][-1]['meeting_id'] == 205

    con_md = dec_path.read_text(encoding='utf-8')
    con_fm, _ = parse_frontmatter(con_md)
    con_meta = extract_okf_metadata(con_fm, rel_path='kg/entities/decision/dec-hardened.md')
    assert con_meta.trust_tier == 'unverified'
    assert con_meta.stale_verifications_count >= 1

    # Verify (stamp_human_verification) resolves contested back to stable/decided & clears OKF warning
    verified_md, verified_meta = stamp_human_verification(
        con_md,
        actor='7',
        rel_path='kg/entities/decision/dec-hardened.md',
    )
    assert verified_meta.trust_tier == 'human-reviewed'
    assert verified_meta.lifecycle_status == 'stable'
    v_fm, _ = parse_frontmatter(verified_md)
    assert v_fm['status'] == 'stable'
    assert v_fm['x-tina-decision-status'] == 'decided'
    v_issues, _ = validate_okf_document(verified_md, rel_path='kg/entities/decision/dec-hardened.md', workspace_root=ws)
    assert not any(it['code'] == 'contested_decision' for it in v_issues)
    assert parse_decision_markdown(verified_md, path='kg/entities/decision/dec-hardened.md').status == 'decided'

    # P1-8: deprecate_document_content on a contested decision clears contested warning
    dep_md, dep_meta = deprecate_document_content(
        con_md,
        rel_path='kg/entities/decision/dec-hardened.md',
        workspace_root=ws,
    )
    assert dep_meta.lifecycle_status == 'deprecated'
    dep_fm, _ = parse_frontmatter(dep_md)
    assert dep_fm['x-tina-decision-status'] == 'superseded'
    dep_issues, _ = validate_okf_document(dep_md, rel_path='kg/entities/decision/dec-hardened.md', workspace_root=ws)
    assert not any(it['code'] == 'contested_decision' for it in dep_issues)

    # 4. P0-5: supersede_decision rolls back replacement file if updating original raises OSError (503)
    real_atomic_write = dm_mod._atomic_write
    write_calls = {'count': 0}

    def _fail_second_write(path: Path, text: str) -> None:
        write_calls['count'] += 1
        if write_calls['count'] == 2:
            raise OSError('simulated disk full')
        real_atomic_write(path, text)

    monkeypatch.setattr(dm_mod, '_atomic_write', _fail_second_write)
    fail_sup = client.post(
        '/api/workspace/decisions/dec-hardened/resolve-drift',
        json={
            'action': 'supersede_decision',
            'new_decision_id': 'dec-hardened-v2',
            'new_title': 'Release API v2 vào thứ Ba',
            'new_value': 'thứ Ba',
            'current_evidence': conflict_ev,
        },
    )
    assert fail_sup.status_code == 503
    assert not (ws / 'kg/entities/decision/dec-hardened-v2.md').exists()
    monkeypatch.setattr(dm_mod, '_atomic_write', real_atomic_write)

    # 5. P0-2 & P0-3 & P2-2: Reject reserved new_decision_id; supersede preserves unverified provenance on old doc;
    #    then ALL mutating actions return 409 on the superseded decision!
    assert client.post(
        '/api/workspace/decisions/dec-hardened/resolve-drift',
        json={'action': 'supersede_decision', 'new_decision_id': 'index', 'current_evidence': conflict_ev},
    ).status_code == 422

    # Make dec-hardened unverified before superseding to verify P2-2 (no false human-reviewed promotion)
    unver_dec = parse_decision_markdown(verified_md, path='kg/entities/decision/dec-hardened.md')
    assert unver_dec is not None
    unver_dec = unver_dec.model_copy(update={'verified': [], 'generated': {'by': 'tina-agent/0.12', 'at': '2026-06-01T09:00:00Z'}})
    dec_path.write_text(render_decision_markdown(unver_dec), encoding='utf-8')

    ok_sup = client.post(
        '/api/workspace/decisions/dec-hardened/resolve-drift',
        json={
            'action': 'supersede_decision',
            'new_decision_id': 'dec-hardened-v2',
            'new_title': 'Release API v2 vào thứ Ba',
            'new_value': 'thứ Ba',
            'current_evidence': conflict_ev,
        },
    )
    assert ok_sup.status_code == 200, ok_sup.text
    assert ok_sup.json()['git_commit'] is not None
    assert ok_sup.json()['decision']['verified'] == []
    for action_payload in (
        {'action': 'update_decision', 'new_value': 'thứ Tư', 'current_evidence': conflict_ev},
        {'action': 'mark_contested', 'current_evidence': conflict_ev},
        {'action': 'keep_original', 'alert_fingerprint': 'fp-after-sup'},
        {'action': 'supersede_decision', 'new_decision_id': 'dec-hardened-v3', 'current_evidence': conflict_ev},
    ):
        assert client.post(
            '/api/workspace/decisions/dec-hardened/resolve-drift',
            json=action_payload,
        ).status_code == 409, f'Expected 409 for {action_payload["action"]}'

    # 6. P0-7: Non-UTF-8 file returns 415 (not 500) and symlink returns 409
    bad_utf8 = ws / 'kg/entities/decision/dec-corrupt.md'
    bad_utf8.write_bytes(b'\xff\xfe\x00\x01')
    assert client.get('/api/workspace/decisions/dec-corrupt/history').status_code == 415
    assert client.post(
        '/api/workspace/decisions/dec-corrupt/resolve-drift',
        json={'action': 'keep_original', 'alert_fingerprint': 'fp-c'},
    ).status_code == 415
    assert client.get('/api/workspace/decisions').status_code == 200

    sym_target = tmp_path / 'outside.md'
    sym_target.write_text('secret', encoding='utf-8')
    sym_path = ws / 'kg/entities/decision/dec-sym.md'
    sym_path.symlink_to(sym_target)
    assert client.get('/api/workspace/decisions/dec-sym/history').status_code == 409
    assert client.post(
        '/api/workspace/decisions/dec-sym/resolve-drift',
        json={'action': 'keep_original', 'alert_fingerprint': 'fp-s'},
    ).status_code == 409

    # 7. P1-4, P1-5, P1-6, P2-1: Custom sources round-trip, conditional last_modified, non-string verified ext,
    #    fail-closed malformed/by-less generated, and fresh-before-stale ranking tie-breaker
    raw_custom_md = yaml.safe_dump(
        {
            'type': 'decision',
            'id': 'dec-custom-rt',
            'title': 'Release API v2 vào thứ Sáu',
            'topic_key': 'release api v2',
            'value': 'thứ Sáu',
            'status': 'stable',
            'x-tina-decision-status': 'decided',
            'platform': 'teams',
            'meeting_id': 205,
            'decided_at': '2026-06-02T10:00:00Z',
            'owner': '7',
            'generated': {'at': '2026-06-03T10:00:00Z'},  # by-less generated -> fail closed!
            'verified': [{'by': 'human:7', 'at': '2026-06-02T10:00:00Z', 'score': 99}],
            'sources': [
                {'id': 'spec-1', 'resource': 'https://docs.example/spec', 'title': 'Design Spec'},
            ],
            'evidence': [
                conflict_ev,
                {
                    'meeting_id': 101,
                    'platform': 'google_meet',
                    'meeting_title': 'Kickoff',
                    'segment_id': 'seg-101-1',
                    'speaker': 'Nam',
                    'start_ms': 0,
                    'end_ms': 5000,
                    'quote': 'Chốt thứ Sáu.',
                    'fingerprint': evidence_fingerprint(101, 'seg-101-1', 'Chốt thứ Sáu.'),
                    'audio_url': audio_clip_url(101, 'seg-101-1'),
                },
            ],
        },
        allow_unicode=True,
        sort_keys=False,
    )
    parsed_rt = parse_decision_markdown(f'---\n{raw_custom_md}---\n\n# Body\n', path='kg/entities/decision/dec-custom-rt.md')
    assert parsed_rt is not None
    assert parsed_rt.verified[0]['score'] == 99
    re_rendered = render_decision_markdown(parsed_rt)
    rt_fm, _ = parse_frontmatter(re_rendered)
    src_by_res = {s['resource']: s for s in rt_fm['sources']}
    assert 'https://docs.example/spec' in src_by_res
    assert 'last_modified' in src_by_res[conflict_ev['audio_url']]
    assert 'last_modified' not in src_by_res[audio_clip_url(101, 'seg-101-1')]

    # Fail-closed on by-less generated (at > verified.at -> unverified + verified_before_last_change)
    fail_closed_alerts = detect_decision_drift(
        [parsed_rt],
        current_meeting_id=300,
        current_platform='discord',
        current_meeting_title='Discord Sync',
        transcript_segments=[{
            'segment_id': 'seg-300-1',
            'speaker': 'Lan',
            'start_ms': 1000,
            'end_ms': 5000,
            'text': 'Hôm nay mình dời release API v2 sang thứ Tư nhé.',
        }],
    )
    assert len(fail_closed_alerts) == 1
    assert fail_closed_alerts[0].decision_trust_tier == 'unverified'
    assert fail_closed_alerts[0].decision_verified_before_last_change is True

    # Fresh human-reviewed decision ranks ahead of stale human-reviewed decision (P2-1)
    fresh_human = CanonicalDecision(
        id='dec-fresh-human',
        title='Ngân sách hạ tầng 500 triệu',
        topic_key='ngan sach ha tang',
        value='500 triệu',
        status='decided',
        platform='google_meet',
        meeting_id=101,
        decided_at='2026-06-01T09:00:00Z',
        owner='7',
        generated={'by': 'human:7', 'at': '2026-06-01T09:00:00Z'},
        verified=[{'by': 'human:7', 'at': '2026-06-01T09:05:00Z'}],
        path='kg/entities/decision/dec-fresh-human.md',
    )
    stale_human = CanonicalDecision(
        id='dec-stale-human',
        title='Release API v2 vào thứ Sáu',
        topic_key='release api v2',
        value='thứ Sáu',
        status='decided',
        platform='google_meet',
        meeting_id=102,
        decided_at='2026-06-01T09:00:00Z',
        owner='7',
        generated={'by': 'human:7', 'at': '2026-06-01T09:00:00Z'},
        verified=[{'by': 'human:7', 'at': '2026-06-01T09:05:00Z'}],
        stale_after='2020-01-01T00:00:00Z',
        path='kg/entities/decision/dec-stale-human.md',
    )
    ranked = detect_decision_drift(
        [stale_human, fresh_human],
        current_meeting_id=205,
        current_platform='teams',
        current_meeting_title='Tech Sync',
        transcript_segments=[
            {'segment_id': 's1', 'speaker': 'Lan', 'start_ms': 0, 'end_ms': 5000, 'text': 'Chốt lại đổi ngân sách hạ tầng lên 800 triệu nhé.'},
            {'segment_id': 's2', 'speaker': 'An', 'start_ms': 6000, 'end_ms': 10000, 'text': 'Hôm nay mình dời release API v2 sang thứ Ba tuần sau.'},
        ],
    )
    assert [a.decision_id for a in ranked] == ['dec-fresh-human', 'dec-stale-human']

    # 8. P1-2: okf/status counts contested decisions and includes them in needs_review
    from control_plane import workspace_documents as wd_mod
    from control_plane.workspace_reader import WorkspaceReader
    ws_status = tmp_path / 'ws-okf-status'
    (ws_status / 'kg/entities/decision').mkdir(parents=True)
    (ws_status / 'kg/index.md').write_text('---\nokf_version: "0.3"\ntitle: KG\n---\n', encoding='utf-8')
    (ws_status / 'kg/entities/decision/dec-c.md').write_text(con_md, encoding='utf-8')
    doc_app = FastAPI()
    wd_mod.register(
        doc_app,
        lambda req: '7',
        lambda req, slug=None: ws_status,
        lambda req, slug=None: ws_status,
        WorkspaceReader(str(ws_status)),
    )
    status_res = TestClient(doc_app).get('/api/workspace/okf/status')
    assert status_res.status_code == 200
    st_body = status_res.json()
    assert st_body['counts']['contested'] == 1
    assert st_body['counts']['needs_review'] == 1
    assert st_body['items'][0]['contested'] is True
    assert st_body['items'][0]['needs_review'] is True

    # 9. P0-8: GET /api/workspace/meeting-knowledge/{id}?slug=team-eng reads drift alerts from shared workspace
    import control_plane.meeting_knowledge as mk_mod

    ws_personal = tmp_path / 'ws-personal-mk'
    ws_team = tmp_path / 'ws-team-mk'
    ws_personal.mkdir(parents=True)
    (ws_team / 'kg/entities/decision').mkdir(parents=True)
    (ws_team / 'kg/entities/decision/dec-team-1.md').write_text(
        render_decision_markdown(
            CanonicalDecision(
                id='dec-team-1',
                title='Release API v2 vào thứ Sáu',
                topic_key='release api v2',
                value='thứ Sáu',
                status='decided',
                platform='google_meet',
                meeting_id=101,
                decided_at='2026-06-01T09:00:00Z',
                owner='7',
                path='kg/entities/decision/dec-team-1.md',
            )
        ),
        encoding='utf-8',
    )

    def _mk_get(url: str, subject: str, mid: int, suffix: str, *, workspace_ids=()):
        if suffix.startswith('/meetings/'):
            return {
                'id': mid,
                'user_id': '7',
                'platform': 'teams',
                'title': 'Team Sync',
                'data': {'workspace_id': 'team-eng', 'title': 'Team Sync'},
            }
        return {
            'segments': [
                {
                    'segment_id': 'seg-205-1',
                    'speaker': 'Anh A',
                    'start_ms': 1000,
                    'end_ms': 5000,
                    'text': 'Hôm nay mình dời release API v2 sang thứ Ba tuần sau.',
                }
            ]
        }

    monkeypatch.setattr(mk_mod, 'meeting_get', _mk_get)
    mk_app = FastAPI()
    mk_mod.register(
        mk_app,
        lambda req: '7',
        lambda req, slug=None: ws_team if slug == 'team-eng' else ws_personal,
        WorkspaceReader(str(tmp_path)),
        'http://meetings.test',
        lambda prompt, context=None: '{}',
    )
    mk_res = TestClient(mk_app).get('/api/workspace/meeting-knowledge/205?slug=team-eng')
    assert mk_res.status_code == 200, mk_res.text
    mk_body = mk_res.json()
    assert mk_body['drift_workspace_slug'] == 'team-eng'
    assert len(mk_body['drift_alerts']) == 1
    assert mk_body['drift_alerts'][0]['decision_id'] == 'dec-team-1'

    # 10. P1-3: S3 middleware excludes "decisions" from shared-workspace path slug parsing
    api_src = (Path(__file__).resolve().parents[1] / 'control_plane/api.py').read_text(encoding='utf-8')
    assert '"meeting-knowledge", "meetings", "tasks", "decisions", "okf"' in api_src




