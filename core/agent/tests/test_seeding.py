"""seeding — the 'passes checks' gate + the single workspace-seeding primitive (template copy → git init).
Preserves the coverage the retired chat_runner._ensure_workspace carried."""
from __future__ import annotations

from shared.seeding import REQUIRED_SEED_PATHS, seed_workspace, validate_seed

def test_validate_seed_requires_claude_md(tmp_path):
    seed = tmp_path / "seed"
    seed.mkdir()
    assert validate_seed(seed)                      # missing CLAUDE.md → problems
    (seed / "CLAUDE.md").write_text("root\n")
    assert validate_seed(seed) == []                # now valid
    assert REQUIRED_SEED_PATHS == ("CLAUDE.md",)


def test_validate_seed_rejects_non_directory(tmp_path):
    assert validate_seed(tmp_path / "nope")         # does not exist → problem


def test_seed_workspace_copies_template_and_inits_git(tmp_path):
    seed = tmp_path / "seed"
    (seed / "agents").mkdir(parents=True)
    (seed / "CLAUDE.md").write_text("conventions\n")
    (seed / "agents" / "meeting.md").write_text("cfg\n")

    ws = tmp_path / "ws" / "u1"
    seed_workspace(ws, seed)

    assert (ws / ".git").exists()
    assert (ws / "CLAUDE.md").read_text() == "conventions\n"
    assert (ws / "agents" / "meeting.md").exists()   # nested template dirs copied


def test_seed_workspace_is_idempotent_on_existing_repo(tmp_path):
    seed = tmp_path / "seed"
    seed.mkdir()
    (seed / "CLAUDE.md").write_text("root\n")
    ws = tmp_path / "ws" / "u1"
    seed_workspace(ws, seed)
    seed_workspace(ws, seed)                          # second call no-ops (repo already exists)
    assert (ws / ".git").exists()


# ── Phase 3: engine._ensure_repo now seeds from the validated template (not an inline CLAUDE.md) ──
def test_ensure_repo_seeds_from_template(tmp_path, monkeypatch):
    from worker.engine import _ensure_repo
    seed = tmp_path / "seed"
    (seed / "agents").mkdir(parents=True)
    (seed / "CLAUDE.md").write_text("template root\n")
    (seed / "agents" / "meeting.md").write_text("cfg\n")
    monkeypatch.setenv("TINA_WORKSPACE_SEED_DIR", str(seed))

    ws = tmp_path / "ws"
    _ensure_repo(ws)
    assert (ws / ".git").exists()
    assert (ws / "CLAUDE.md").read_text() == "template root\n"   # from the TEMPLATE, not the fallback
    assert (ws / "agents" / "meeting.md").exists()                # full template tree copied


def test_ensure_repo_falls_back_when_no_template(tmp_path, monkeypatch):
    from worker.engine import _ensure_repo
    monkeypatch.setenv("TINA_WORKSPACE_SEED_DIR", str(tmp_path / "missing"))
    ws = tmp_path / "ws"
    _ensure_repo(ws)
    assert (ws / ".git").exists()
    assert "durable memory" in (ws / "CLAUDE.md").read_text()     # bare fallback memory root


def test_shipped_workspace_seeds_conform_to_okf_v03_and_workspace_v1(tmp_path):
    from pathlib import Path
    import contracts
    from shared.adapters import parse_entity
    from shared.governance import revalidate_entities

    seeds_root = Path(__file__).resolve().parents[1] / "workspace-seeds"
    for name in ("default", "finos"):
        seed = seeds_root / name
        assert validate_seed(seed) == []

        # Bundle-root kg/index.md declares OKF v0.3 metadata (quoted string, never a concept).
        root_index = seed / "kg" / "index.md"
        fm, body = parse_entity(root_index.read_text(encoding="utf-8"))
        assert fm.get("okf_version") == "0.3"
        assert isinstance(fm.get("title"), str) and fm["title"].strip()
        assert isinstance(fm.get("description"), str) and fm["description"].strip()
        assert "type" not in fm
        assert "open-knowledge-format/open-knowledge-format" in body

        # Subdirectory index.md files under kg/ remain frontmatter-free per OKF v0.3 §8.
        for sub_index in (seed / "kg").rglob("index.md"):
            if sub_index == root_index:
                continue
            assert not sub_index.read_text(encoding="utf-8").lstrip().startswith("---"), (
                f"Subdirectory {sub_index} must not carry frontmatter under OKF v0.3"
            )

        # CLAUDE.md points to OKF v0.3 canonical spec.
        claude_text = (seed / "CLAUDE.md").read_text(encoding="utf-8")
        assert "OKF v0.3" in claude_text
        assert "https://github.com/open-knowledge-format/open-knowledge-format" in claude_text

        # Seeded workspace passes governance & workspace.v1 validation cleanly.
        ws = tmp_path / f"ws-{name}"
        seed_workspace(ws, seed)
        entity_paths = [
            p.relative_to(ws).as_posix()
            for p in (ws / "kg" / "entities").rglob("*.md")
            if p.name not in ("index.md", "log.md")
        ]
        assert entity_paths, f"expected seeded entities in {name}"
        assert revalidate_entities(ws, entity_paths) == []
        for rel in entity_paths:
            efm, _ = parse_entity((ws / rel).read_text(encoding="utf-8"))
            contracts.validate_entity_frontmatter(efm)

    # Default demo entities illustrate OKF v0.3 provenance and generation metadata.
    acme_fm, acme_body = parse_entity(
        (seeds_root / "default" / "kg" / "entities" / "company" / "acme-corp.md").read_text(encoding="utf-8")
    )
    assert acme_fm["status"] == "stable"
    assert acme_fm["generated"]["by"] == "tina-seed/0.3"
    assert acme_fm["sources"][0]["id"] == "acme-intro"
    source_target = (seeds_root / "default" / "kg" / acme_fm["sources"][0]["resource"].lstrip("/"))
    assert source_target.is_file()
    assert "[^acme-intro]" in acme_body
