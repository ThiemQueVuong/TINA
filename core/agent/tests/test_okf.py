"""Unit tests for Open Knowledge Format (OKF) v0.3 metadata, trust tiers, and lifecycle helpers."""
from __future__ import annotations

from datetime import date, datetime, timezone
from pathlib import Path

from shared.okf import (
    OKF_VERSION,
    append_verification,
    build_generated,
    build_source_entry,
    extract_okf_metadata,
    okf_rank_key,
    parse_frontmatter,
    parse_rfc3339,
    read_bundle_okf_version,
    resolve_bundle_path,
)


def test_parse_rfc3339_accepts_offsets_and_full_date_and_rejects_naive():
    utc = parse_rfc3339("2026-06-30T14:00:00Z")
    assert utc == datetime(2026, 6, 30, 14, 0, 0, tzinfo=timezone.utc)

    plus_seven = parse_rfc3339("2026-06-30T21:00:00+07:00")
    assert plus_seven == datetime(2026, 6, 30, 14, 0, 0, tzinfo=timezone.utc)

    full_date = parse_rfc3339("2026-06-30")
    assert full_date == datetime(2026, 6, 30, 0, 0, 0, tzinfo=timezone.utc)

    native_date = parse_rfc3339(date(2026, 6, 30))
    assert native_date == datetime(2026, 6, 30, 0, 0, 0, tzinfo=timezone.utc)

    # Naive date-time strings and naive Python datetime objects are invalid in OKF v0.3 §5.
    assert parse_rfc3339("2026-06-30T14:00:00") is None
    assert parse_rfc3339(datetime(2026, 6, 30, 14, 0, 0)) is None
    assert parse_rfc3339("not-a-timestamp") is None
    assert parse_rfc3339("") is None
    assert parse_rfc3339(True) is None


def test_dynamic_trust_tiers_downgrade_after_newer_generation_and_enforce_human_scheme():
    # 1. Bare mapping verified with human: actor and verified.at >= generated.at -> human-reviewed
    meta_human = extract_okf_metadata(
        {
            "type": "decision",
            "generated": {"by": "tina-agent/0.12", "at": "2026-06-20T10:00:00Z"},
            "verified": {"by": "human:42", "at": "2026-06-21T09:00:00Z"},
        }
    )
    assert meta_human.trust_tier == "human-reviewed"
    assert len(meta_human.current_verifications) == 1
    assert meta_human.stale_verifications_count == 0

    # 2. Agent edits after human review (generated.at > verified.at) -> downgrades to unverified!
    meta_edited = extract_okf_metadata(
        {
            "type": "decision",
            "generated": {"by": "tina-agent/0.12", "at": "2026-06-22T12:00:00Z"},
            "verified": [{"by": "human:42", "at": "2026-06-21T09:00:00Z"}],
        }
    )
    assert meta_edited.trust_tier == "unverified"
    assert meta_edited.current_verifications == ()
    assert meta_edited.stale_verifications_count == 1
    assert meta_edited.to_summary_dict()["verified_before_last_change"] is True

    # 3. team: and process: actors ONLY grant machine-confirmed (OKF v0.3 §7)
    for non_human_actor in ("team:finance-fpa", "process:nightly-check", "tina-verifier/1.0"):
        meta_machine = extract_okf_metadata(
            {
                "type": "metric",
                "generated": {"by": "tina-agent/0.12", "at": "2026-06-20T10:00:00Z"},
                "verified": [{"by": non_human_actor, "at": "2026-06-20T10:00:00Z"}],
            }
        )
        assert meta_machine.trust_tier == "machine-confirmed"

    # 4. Absent generated -> valid verified events are current; malformed verified entries ignored
    meta_no_gen = extract_okf_metadata(
        {
            "type": "playbook",
            "verified": [
                {"by": "human:alice"},  # missing at -> ignored
                {"at": "2026-06-20T10:00:00Z"},  # missing by -> ignored
                {"by": "human:bob", "at": "2026-06-20T10:00:00Z"},
            ],
        }
    )
    assert meta_no_gen.trust_tier == "human-reviewed"
    assert len(meta_no_gen.verified_events) == 1

    # 5. Unparseable generated.at fails closed (does not grant human-reviewed)
    meta_bad_gen = extract_okf_metadata(
        {
            "type": "playbook",
            "generated": {"by": "tina-agent/0.12", "at": "2026-06-20T10:00:00"},
            "verified": [{"by": "human:bob", "at": "2026-06-21T10:00:00Z"}],
        }
    )
    assert meta_bad_gen.trust_tier == "unverified"


def test_lifecycle_status_stale_after_and_fail_closed_unparseable_stale():
    now = datetime(2026, 7, 1, 0, 0, 0, tzinfo=timezone.utc)

    # Absent status defaults to stable
    default_meta = extract_okf_metadata({"type": "company"}, now=now)
    assert default_meta.lifecycle_status == "stable"
    assert default_meta.is_stale is False
    assert default_meta.stale_malformed is False

    # Unknown domain status (e.g. task status: open) is NOT stable and preserves raw_status
    task_meta = extract_okf_metadata({"type": "task", "status": "open"}, now=now)
    assert task_meta.lifecycle_status == "unknown"
    assert task_meta.raw_status == "open"

    # Fresh vs stale timestamp comparison (now >= stale_after)
    fresh = extract_okf_metadata({"type": "company", "stale_after": "2026-07-02T00:00:00Z"}, now=now)
    assert fresh.is_stale is False and fresh.stale_malformed is False

    due_now = extract_okf_metadata({"type": "company", "stale_after": "2026-07-01"}, now=now)
    assert due_now.is_stale is True and due_now.stale_malformed is False

    # Empty / null stale_after equals absent
    empty_stale = extract_okf_metadata({"type": "company", "stale_after": ""}, now=now)
    assert empty_stale.is_stale is False and empty_stale.stale_malformed is False

    # Unparseable stale_after MUST NOT be treated as fresh (OKF v0.3 §5.5)
    malformed = extract_okf_metadata({"type": "company", "stale_after": "2026-07-02T10:00:00"}, now=now)
    assert malformed.is_stale is True
    assert malformed.stale_malformed is True


def test_superseded_by_and_bundle_path_resolution_prevents_traversal(tmp_path: Path):
    # Leading / resolves from bundle root kg/
    assert (
        resolve_bundle_path("/entities/decision/new.md", source_rel_path="kg/entities/decision/old.md")
        == "kg/entities/decision/new.md"
    )
    # Relative path resolves from containing file directory
    assert (
        resolve_bundle_path("new.md", source_rel_path="kg/entities/decision/old.md")
        == "kg/entities/decision/new.md"
    )
    assert (
        resolve_bundle_path("../person/jane.md", source_rel_path="kg/entities/decision/old.md")
        == "kg/entities/person/jane.md"
    )
    # Path traversal above bundle root kg/ is rejected
    assert resolve_bundle_path("../../../etc/passwd", source_rel_path="kg/entities/decision/old.md") is None
    assert resolve_bundle_path("../../../README.md", source_rel_path="kg/entities/decision/old.md") is None
    # External URI schemes rejected
    assert resolve_bundle_path("https://evil.example/a.md", source_rel_path="kg/entities/decision/old.md") is None
    assert resolve_bundle_path("javascript:alert(1)", source_rel_path="kg/entities/decision/old.md") is None

    # superseded_by is only active when status == deprecated
    active_meta = extract_okf_metadata(
        {"type": "decision", "status": "stable", "superseded_by": "/entities/decision/new.md"},
        rel_path="kg/entities/decision/old.md",
    )
    assert active_meta.superseded_by is None

    dep_meta = extract_okf_metadata(
        {"type": "decision", "status": "deprecated", "superseded_by": "/entities/decision/new.md"},
        rel_path="kg/entities/decision/old.md",
    )
    assert dep_meta.lifecycle_status == "deprecated"
    assert dep_meta.superseded_by == "kg/entities/decision/new.md"

    # v0.2 fallback to bundle root when relative file does not exist
    (tmp_path / "kg" / "entities" / "decision").mkdir(parents=True)
    (tmp_path / "kg" / "entities" / "decision" / "target.md").write_text("# Target\n", encoding="utf-8")
    assert (
        resolve_bundle_path(
            "entities/decision/target.md",
            source_rel_path="kg/entities/decision/old.md",
            okf_version="0.2",
            workspace_root=tmp_path,
        )
        == "kg/entities/decision/target.md"
    )


def test_read_bundle_okf_version_ranking_and_builder_helpers(tmp_path: Path):
    (tmp_path / "kg").mkdir()
    (tmp_path / "kg" / "index.md").write_text(
        '---\nokf_version: "0.3"\ntitle: Test KG\n---\n\n# Index\n',
        encoding="utf-8",
    )
    assert read_bundle_okf_version(tmp_path) == OKF_VERSION

    fm, body = parse_frontmatter('---\ntype: person\ntitle: Jane\n---\n\nBody text.\n')
    assert fm == {"type": "person", "title": "Jane"}
    assert body.strip() == "Body text."

    gen = build_generated("tina-agent/0.12", "2026-06-30T10:00:00Z")
    assert gen == {"by": "tina-agent/0.12", "at": "2026-06-30T10:00:00Z"}

    ver = append_verification({"by": "human:1", "at": "2026-06-29T10:00:00Z"}, actor="human:2", at="2026-06-30T11:00:00Z")
    assert len(ver) == 2
    # Deduplicates identical (by, at)
    ver2 = append_verification(ver, actor="human:2", at="2026-06-30T11:00:00Z")
    assert len(ver2) == 2

    src = build_source_entry("/meetings/101", source_id="mtg-101", title="Client Sync", author="human:Nam")
    assert src == {"id": "mtg-101", "resource": "/meetings/101", "title": "Client Sync", "author": "human:Nam"}

    # Ranking: human-reviewed < machine-confirmed < unverified < stale < deprecated
    m_human = extract_okf_metadata({"verified": [{"by": "human:1", "at": "2026-06-30T10:00:00Z"}]})
    m_machine = extract_okf_metadata({"verified": [{"by": "process:ci", "at": "2026-06-30T10:00:00Z"}]})
    m_unver = extract_okf_metadata({"type": "company"})
    m_stale = extract_okf_metadata({"stale_after": "2020-01-01T00:00:00Z"})
    m_dep = extract_okf_metadata({"status": "deprecated"})
    assert okf_rank_key(m_human) < okf_rank_key(m_machine) < okf_rank_key(m_unver) < okf_rank_key(m_stale) < okf_rank_key(m_dep)


def test_workspace_tools_rank_by_okf_trust_and_expose_superseded_by(tmp_path: Path):
    from llm import workspace_tools

    root = tmp_path / "ws"
    (root / "kg" / "entities" / "metric").mkdir(parents=True)
    (root / "kg" / "index.md").write_text('---\nokf_version: "0.3"\ntitle: Test KG\n---\n\n# KG\n', encoding="utf-8")

    # Alphabetically first: deprecated metric with superseded_by pointing to replacement
    (root / "kg" / "entities" / "metric" / "a-old-margin.md").write_text(
        """---
type: metric
id: metric/a-old-margin
title: Gross Margin (Legacy)
status: deprecated
superseded_by: /entities/metric/z-new-margin.md
generated: { by: "tina-agent/0.12", at: "2026-06-01T00:00:00Z" }
---

Gross margin formula legacy version.
""",
        encoding="utf-8",
    )
    # Alphabetically second: stale unverified metric
    (root / "kg" / "entities" / "metric" / "b-stale-margin.md").write_text(
        """---
type: metric
id: metric/b-stale-margin
title: Gross Margin (Stale)
status: stable
stale_after: "2020-01-01T00:00:00Z"
generated: { by: "tina-agent/0.12", at: "2026-06-01T00:00:00Z" }
---

Gross margin formula stale draft.
""",
        encoding="utf-8",
    )
    # Alphabetically last: human-reviewed replacement metric
    (root / "kg" / "entities" / "metric" / "z-new-margin.md").write_text(
        """---
type: metric
id: metric/z-new-margin
title: Gross Margin (Current)
status: stable
generated: { by: "tina-agent/0.12", at: "2026-06-10T00:00:00Z" }
verified:
  - { by: "human:7", at: "2026-06-11T09:00:00Z" }
---

Gross margin formula current canonical version.
""",
        encoding="utf-8",
    )
    # Deprecated entity with escaping superseded_by MUST NOT surface unsafe path
    (root / "kg" / "entities" / "metric" / "c-escape.md").write_text(
        """---
type: metric
id: metric/c-escape
title: Escaping Margin
status: deprecated
superseded_by: ../../../../etc/passwd
---

Gross margin formula escaping test.
""",
        encoding="utf-8",
    )

    mounts = {"personal": {"slug": "personal", "path": str(root), "role": "private", "write": True}}

    listed = workspace_tools.execute_wiki_tool(mounts, "list_entities", {"entity_type": "metric"}, "")
    ids = [e["id"] for e in listed["entities"]]
    assert ids[0] == "metric/z-new-margin"
    assert listed["entities"][0]["trust_tier"] == "human-reviewed"
    assert ids[1] == "metric/b-stale-margin"
    assert listed["entities"][1]["stale"] is True
    assert "metric/a-old-margin" in ids[2:]
    old_ent = next(e for e in listed["entities"] if e["id"] == "metric/a-old-margin")
    assert old_ent["status"] == "deprecated"
    assert old_ent["superseded_by"] == "kg/entities/metric/z-new-margin.md"
    esc_ent = next(e for e in listed["entities"] if e["id"] == "metric/c-escape")
    assert "superseded_by" not in esc_ent

    searched = workspace_tools.execute_wiki_tool(mounts, "search_wiki", {"query": "Gross margin formula"}, "")
    paths = [m["path"] for m in searched["matches"]]
    assert paths[0] == "kg/entities/metric/z-new-margin.md"
    assert searched["matches"][0]["trust_tier"] == "human-reviewed"
    old_match = next(m for m in searched["matches"] if m["path"].endswith("a-old-margin.md"))
    assert old_match["status"] == "deprecated"
    assert old_match["superseded_by"] == "kg/entities/metric/z-new-margin.md"


def test_meeting_and_voice_rag_prioritize_human_reviewed_and_demote_deprecated():
    from shared.meeting_knowledge import select_sources, sources_for, wiki_page
    from shared.voice_knowledge import voice_sources

    docs = {
        "kg/entities/policy/a-old.md": (
            "---\ntype: policy\ntitle: Refund Policy Old\nstatus: deprecated\n"
            "superseded_by: /entities/policy/b-new.md\n---\n\n"
            "Refund policy window is 7 days for enterprise customers.\n"
        ),
        "kg/entities/policy/b-new.md": (
            "---\ntype: policy\ntitle: Refund Policy New\nstatus: stable\n"
            'generated: { by: "tina-agent/0.12", at: "2026-06-10T00:00:00Z" }\n'
            'verified: [{ by: "human:7", at: "2026-06-11T00:00:00Z" }]\n---\n\n'
            "Refund policy window is 30 days for enterprise customers.\n"
        ),
        "wiki/plain.md": "Plain note without frontmatter about lunch.\n",
    }
    sources = sources_for({"segments": []}, docs)
    # Non-OKF plain doc receives no 'okf' key (zero drift for legacy docs)
    plain = [s for s in sources if s["path"] == "wiki/plain.md"]
    assert plain and "okf" not in plain[0]

    selected = select_sources(sources, "What is the refund policy window for enterprise customers?")
    assert selected[0]["path"] == "kg/entities/policy/b-new.md"
    assert selected[0]["okf"]["trust_tier"] == "human-reviewed"

    v_selected, _ = voice_sources(sources, "refund policy window enterprise customers", [], now_ms=0)
    assert v_selected[0]["path"] == "kg/entities/policy/b-new.md"

    # Saved wiki_page emits deterministic OKF v0.3 provenance & human verification
    answer = {
        "id": "0" * 32,
        "question": "What is the refund window?",
        "created_at": "2026-06-20T10:00:00Z",
        "claims": [{"text": "30 days", "source_ids": ["s0"]}],
        "sources": [
            {
                "id": "s0",
                "kind": "document",
                "path": "kg/entities/policy/b-new.md",
                "fingerprint": "a" * 64,
                "quote": "Refund policy window is 30 days.",
            }
        ],
    }
    rendered_a = wiki_page(answer, 42, verified_by="7")
    rendered_b = wiki_page(answer, 42, verified_by="7")
    assert rendered_a == rendered_b
    fm, _ = parse_frontmatter(rendered_a)
    meta = extract_okf_metadata(fm, rel_path="wiki/meetings/42/" + "0" * 32 + ".md")
    assert meta.trust_tier == "human-reviewed"
    assert meta.lifecycle_status == "stable"
    assert len(meta.sources) == 1
    assert meta.sources[0]["resource"] == "/kg/entities/policy/b-new.md"


def test_decision_and_task_writers_emit_okf_v03_metadata(tmp_path: Path):
    from control_plane.meeting_task_sync import sync_meeting_action_items_at
    from shared.decision_drift import (
        CanonicalDecision,
        DecisionEvidenceRef,
        evidence_fingerprint,
        parse_decision_markdown,
        render_decision_markdown,
    )

    # 1. Explicit human verification renders human-reviewed with fingerprint-based source IDs
    dec = CanonicalDecision(
        id="dec-okf-test",
        title="Adopt OKF v0.3",
        topic_key="adopt okf v0.3",
        status="decided",
        platform="google_meet",
        meeting_id=101,
        meeting_title="Arch Sync",
        decided_at="2026-06-20T10:00:00Z",
        owner="7",
        verified=[{"by": "human:7", "at": "2026-06-20T10:00:00Z"}],
        extra_frontmatter={"x-tina-custom": "keep-me", "tags": ["architecture"]},
        evidence=[
            DecisionEvidenceRef(
                meeting_id=101,
                platform="google_meet",
                meeting_title="Arch Sync",
                segment_id="seg-1",
                speaker="Nam",
                start_ms=1000,
                end_ms=5000,
                quote="We will adopt OKF v0.3 across workspaces.",
                fingerprint=evidence_fingerprint(101, "seg-1", "We will adopt OKF v0.3 across workspaces."),
            )
        ],
    )
    md = render_decision_markdown(dec)
    fm, _ = parse_frontmatter(md)
    meta = extract_okf_metadata(fm, rel_path="kg/entities/decision/dec-okf-test.md")
    assert meta.trust_tier == "human-reviewed"
    assert meta.generated_by == "human:7"
    assert len(meta.sources) == 1
    assert meta.sources[0]["author"] == "human:Nam"
    assert meta.sources[0]["id"] == f"mtg-101-{dec.evidence[0].fingerprint[:8]}"
    assert fm["x-tina-custom"] == "keep-me"
    assert fm["tags"] == ["architecture"]
    roundtripped = parse_decision_markdown(md, path="kg/entities/decision/dec-okf-test.md")
    assert roundtripped is not None
    assert roundtripped.verified and roundtripped.verified[0]["by"] == "human:7"
    assert roundtripped.extra_frontmatter.get("x-tina-custom") == "keep-me"

    # 2. P0-3: Empty verified=[] MUST NOT fabricate a human: verification!
    unverified_dec = CanonicalDecision(
        id="dec-unverified",
        title="Unreviewed draft proposal",
        topic_key="draft proposal",
        status="proposed",
        platform="google_meet",
        meeting_id=101,
        decided_at="2026-06-20T10:00:00Z",
        owner="0",
    )
    unver_md = render_decision_markdown(unverified_dec)
    unver_fm, _ = parse_frontmatter(unver_md)
    assert "verified" not in unver_fm
    assert extract_okf_metadata(unver_fm, rel_path="kg/entities/decision/dec-unverified.md").trust_tier == "unverified"

    # 3. P0-5 & P1-3: YAML-native stale_after preserved, draft->proposed, superseded<->deprecated + superseded_by
    native_stale_md = """---
type: decision
id: dec-native-date
title: Draft decision with native date
status: draft
meeting_id: 101
owner: '7'
stale_after: 2026-09-23
x-org-owner: platform
---

Proposal body.
"""
    parsed_draft = parse_decision_markdown(native_stale_md, path="kg/entities/decision/dec-native-date.md")
    assert parsed_draft is not None
    assert parsed_draft.status == "proposed"
    assert parsed_draft.stale_after == "2026-09-23"
    assert parsed_draft.extra_frontmatter.get("x-org-owner") == "platform"

    superseded_dec = dec.model_copy(
        update={"id": "dec-old", "status": "superseded", "superseded_by": "/entities/decision/dec-okf-test.md"}
    )
    sup_md = render_decision_markdown(superseded_dec)
    sup_fm, _ = parse_frontmatter(sup_md)
    assert sup_fm["status"] == "deprecated"
    sup_okf = extract_okf_metadata(sup_fm, rel_path="kg/entities/decision/dec-old.md")
    assert sup_okf.lifecycle_status == "deprecated"
    assert sup_okf.superseded_by == "kg/entities/decision/dec-okf-test.md"
    sup_rt = parse_decision_markdown(sup_md, path="kg/entities/decision/dec-old.md")
    assert sup_rt is not None and sup_rt.status == "superseded"

    # Task sync emits generated + sources without breaking status: open
    ws = tmp_path / "ws-tasks"
    ws.mkdir()
    res = sync_meeting_action_items_at(
        ws,
        meeting_id=101,
        meeting_title="Arch Sync",
        action_items=[{"text": "Publish OKF v0.3 docs", "owner": "An", "segment_id": "seg-2"}],
        acquire_lock=False,
    )
    assert len(res["created"]) == 1
    task_md = (ws / res["created"][0]).read_text(encoding="utf-8")
    task_fm, _ = parse_frontmatter(task_md)
    assert task_fm["status"] == "open"
    assert task_fm["state"] == "open"
    task_meta = extract_okf_metadata(task_fm, rel_path=res["created"][0])
    assert task_meta.trust_tier == "unverified"
    assert task_meta.generated_by == "tina-agent/meeting-task-sync"
    assert len(task_meta.sources) == 1
    assert task_meta.sources[0]["resource"] == "/meetings/101?segment=seg-2"


def test_okf_review_regressions_timestamps_dotfiles_rag_and_large_frontmatter(tmp_path: Path):
    from llm import workspace_tools
    from shared.meeting_knowledge import select_sources, sources_for
    from shared.okf import human_actor
    from shared.voice_knowledge import voice_sources

    # P1-1: YAML-native microsecond datetimes compare without truncation
    micro_meta = extract_okf_metadata(
        {
            "type": "decision",
            "generated": {"by": "tina-agent/0.12", "at": datetime(2026, 6, 20, 10, 0, 0, 500000, tzinfo=timezone.utc)},
            "verified": [{"by": "human:7", "at": datetime(2026, 6, 20, 10, 0, 0, 600000, tzinfo=timezone.utc)}],
        }
    )
    assert micro_meta.trust_tier == "human-reviewed"

    # P1-2 & P2-2: Reject out-of-range offset minutes (+00:60 / +00:99) and accept leap seconds (:60Z)
    assert parse_rfc3339("2026-06-30T14:00:00+00:60") is None
    assert parse_rfc3339("2026-06-30T14:00:00+00:99") is None
    assert parse_rfc3339("2026-06-30T14:00:00-00:75") is None
    assert parse_rfc3339("2026-06-30T23:59:60Z") == datetime(2026, 7, 1, 0, 0, 0, tzinfo=timezone.utc)
    assert human_actor("human:") == "human:unknown"
    assert human_actor("human:   ") == "human:unknown"

    # P1-8: Reject dotfiles, double-encoded traversal, post-decode schemes, and self/reserved superseded_by
    assert resolve_bundle_path("/.env", source_rel_path="wiki/a.md") is None
    assert resolve_bundle_path("/.git/HEAD", source_rel_path="kg/entities/a.md") is None
    assert resolve_bundle_path("/%252e%252e/CLAUDE.md", source_rel_path="kg/entities/a.md") is None
    assert resolve_bundle_path("https%3A//evil.example/a.md", source_rel_path="kg/entities/a.md") is None
    self_sup = extract_okf_metadata(
        {"type": "metric", "status": "deprecated", "superseded_by": "a.md"},
        rel_path="kg/entities/metric/a.md",
    )
    assert self_sup.superseded_by is None
    idx_sup = extract_okf_metadata(
        {"type": "metric", "status": "deprecated", "superseded_by": "/index.md"},
        rel_path="kg/entities/metric/a.md",
    )
    assert idx_sup.superseded_by is None

    # P1-4: select_sources preserves chronological order when question='' AND keeps high-overlap deprecated match
    canonical = {
        "segments": [
            {"segment_id": "s1", "revision": 1, "speaker_name": "Nam", "start_ms": 1000, "end_ms": 2000, "text": "The launch is Friday"},
            {"segment_id": "s2", "revision": 1, "speaker_name": "An", "start_ms": 2000, "end_ms": 3000, "text": "The coffee is ready"},
        ]
    }
    docs = {
        "kg/entities/policy/old-billing.md": (
            "---\ntype: policy\ntitle: Legacy Billing\nstatus: deprecated\n---\n\n"
            "Legacy billing invoice surcharge schedule quarterly audit.\n"
        ),
        "kg/entities/policy/hr.md": (
            "---\ntype: policy\ntitle: HR Guide\nstatus: stable\n"
            'verified: [{ by: "human:7", at: "2026-06-20T00:00:00Z" }]\n---\n\n'
            "Annual vacation days policy.\n"
        ),
    }
    all_srcs = sources_for(canonical, docs)
    catchup = select_sources(all_srcs, "")
    assert catchup[0]["kind"] == "transcript" and catchup[0]["segment_id"] == "s1"

    dep_query = select_sources(all_srcs, "the legacy billing invoice surcharge quarterly audit")
    assert dep_query[0]["path"] == "kg/entities/policy/old-billing.md"

    # P0-4: voice_sources must NOT let a weak human-reviewed doc leapfrog an exact-match live transcript
    voice_canonical = {
        "segments": [
            {
                "segment_id": f"seg-{i}",
                "revision": 1,
                "speaker_name": "Nam",
                "start_ms": i * 1000,
                "end_ms": i * 1000 + 900,
                "text": (
                    "Ngân sách dự án Apollo chốt 500 triệu VND trong quý 3."
                    if i == 0
                    else f"Trao đổi chung về kế hoạch sản phẩm tuần {i}."
                ),
            }
            for i in range(12)
        ]
    }
    voice_docs = {
        "kg/entities/project/apollo-verified.md": (
            "---\ntype: project\ntitle: Apollo\nstatus: stable\n"
            'verified: [{ by: "human:7", at: "2026-06-20T00:00:00Z" }]\n---\n\n'
            "Dự án Apollo thành lập năm 2024 tại Hà Nội.\n"
        )
    }
    v_srcs = sources_for(voice_canonical, voice_docs)
    v_ranked, _ = voice_sources(v_srcs, "Ngân sách dự án Apollo chốt bao nhiêu tiền quý 3?", [], now_ms=0)
    assert v_ranked[0]["kind"] == "transcript" and v_ranked[0]["segment_id"] == "seg-0"

    # P1-5, P1-6 & P2-5: Large >4KB frontmatter, scalar tags, search_wiki skipping kg/index.md & showing unknown status
    root = tmp_path / "ws-big"
    (root / "kg" / "entities" / "decision").mkdir(parents=True)
    (root / "kg" / "index.md").write_text(
        '---\nokf_version: "0.3"\ntitle: Test Bundle\n---\n\n# Index mentions unicorn-needle\n',
        encoding="utf-8",
    )
    padding = "x" * 4500
    (root / "kg" / "entities" / "decision" / "big-fm.md").write_text(
        f"""---
type: decision
id: decision/big-fm
title: Big Frontmatter Decision
status: contested
tags: finance
x-padding: "{padding}"
generated: {{ by: "tina-agent/0.12", at: "2026-06-10T00:00:00Z" }}
verified:
  - {{ by: "human:7", at: "2026-06-11T00:00:00Z" }}
---

Mentions unicorn-needle in body.
""",
        encoding="utf-8",
    )
    mounts = {"personal": {"slug": "personal", "path": str(root), "role": "private", "write": True}}
    listed = workspace_tools.execute_wiki_tool(mounts, "list_entities", {"entity_type": "decision"}, "")
    assert len(listed["entities"]) == 1
    ent = listed["entities"][0]
    assert ent["trust_tier"] == "human-reviewed"
    assert ent["status"] == "contested"
    assert ent["tags"] == ["finance"]

    searched = workspace_tools.execute_wiki_tool(mounts, "search_wiki", {"query": "unicorn-needle"}, "")
    idx_match = next(m for m in searched["matches"] if m["path"] == "kg/index.md")
    assert "trust_tier" not in idx_match
    big_match = next(m for m in searched["matches"] if m["path"].endswith("big-fm.md"))
    assert big_match["trust_tier"] == "human-reviewed"
    assert big_match["status"] == "contested"


def test_okf_p0_p1_p2_empty_frontmatter_unicode_paths_and_unsafe_uri_scheme(tmp_path: Path) -> None:
    """Regression suite for Strands+OKF review P0-1, P1-6, and P2-7."""
    from shared import okf

    # P1-6: Empty frontmatter (`---\n---`) must NOT swallow body text up to a later horizontal rule `---`.
    empty_fm_doc = "---\n---\nFirst body line\n---\nSecond section\n"
    fm, body = okf.parse_frontmatter(empty_fm_doc)
    assert fm == {}
    assert body.startswith("First body line\n---\nSecond section")

    # P0-1: resolve_bundle_path rejects Unicode Cc/Cf/Zl/Zp (bidi/line-sep) and overlong paths
    assert okf.resolve_bundle_path("entities/decision/bad\u202e.md", source_rel_path="kg/entities/decision/a.md") is None
    assert okf.resolve_bundle_path("entities/decision/bad%E2%80%AE.md", source_rel_path="kg/entities/decision/a.md") is None
    assert okf.resolve_bundle_path("entities/decision/bad\u2028.md", source_rel_path="kg/entities/decision/a.md") is None
    assert okf.resolve_bundle_path("entities/decision/bad\u0085.md", source_rel_path="kg/entities/decision/a.md") is None
    assert okf.resolve_bundle_path("entities/decision/" + ("a" * 245) + ".md", source_rel_path="kg/entities/decision/a.md") is None
    assert okf.resolve_bundle_path("/" + ("%61" * 200), source_rel_path="kg/entities/decision/a.md") is None

    # P2-7: validate_okf_document uses is_unsafe_uri_scheme to catch obfuscated control-char/whitespace schemes
    ws = tmp_path / "ws_uri"
    (ws / "kg" / "entities" / "project").mkdir(parents=True)
    bad_source_doc = (
        "---\n"
        "type: project\n"
        "title: URI Safety Test\n"
        "status: stable\n"
        "sources:\n"
        "  - id: s1\n"
        '    resource: "java\\tscript:alert(1)"\n'
        "  - id: s2\n"
        '    resource: "data:text/html,<script>alert(1)</script>"\n'
        "---\nBody.\n"
    )
    issues, _meta = okf.validate_okf_document(
        bad_source_doc,
        rel_path="kg/entities/project/uri.md",
        workspace_root=ws,
    )
    codes = [i["code"] for i in issues]
    assert codes.count("unsafe_source_uri") == 2



