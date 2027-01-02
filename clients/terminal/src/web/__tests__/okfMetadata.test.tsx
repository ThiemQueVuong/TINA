import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, cleanup } from "@testing-library/react";
import { KnowledgeView } from "../KnowledgeView";
import {
  formatOkfDateInput,
  isOkfConceptPath,
  parseDocumentClean,
  parseOkfMetadata,
  parseOkfRfc3339Ms,
  resolveOkfBundlePath,
  safeExternalHttpUrl,
  upsertFrontmatterField,
} from "../knowledgeFriendly";

vi.mock("../../ui-kit/MdxDoc", () => ({
  MdxDoc: ({ children }: { children: string }) => <div data-testid="mdx-doc">{children}</div>,
}));

vi.mock("../../surfaces/MeetingKnowledge", () => ({
  MeetingWikiSourceStatus: () => null,
}));

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("OKF v0.3 frontend parser", () => {
  it("parses RFC 3339 timestamps with offset, full-date, lowercase t, and leap seconds, rejecting naive dates", () => {
    expect(parseOkfRfc3339Ms("2026-06-30T14:00:00Z")).toBe(Date.UTC(2026, 5, 30, 14, 0, 0));
    expect(parseOkfRfc3339Ms("2026-06-30t14:00:00z")).toBe(Date.UTC(2026, 5, 30, 14, 0, 0));
    expect(parseOkfRfc3339Ms("2026-06-30T21:00:00+07:00")).toBe(Date.UTC(2026, 5, 30, 14, 0, 0));
    expect(parseOkfRfc3339Ms("2026-06-30")).toBe(Date.UTC(2026, 5, 30, 0, 0, 0));
    expect(parseOkfRfc3339Ms("2026-06-30T23:59:60Z")).toBe(Date.UTC(2026, 6, 1, 0, 0, 0));
    expect(parseOkfRfc3339Ms("2026-06-30T14:00:00")).toBeNull();
    expect(parseOkfRfc3339Ms("2026-02-31")).toBeNull();
  });

  it("resolves bundle-root and relative superseded_by paths and blocks traversal, dotfiles, double-encoding, and URIs", () => {
    expect(resolveOkfBundlePath("/entities/project/tina.md", "kg/entities/project/old.md")).toBe(
      "kg/entities/project/tina.md",
    );
    expect(resolveOkfBundlePath("tina.md", "kg/entities/project/old.md")).toBe("kg/entities/project/tina.md");
    expect(resolveOkfBundlePath("../person/alice.md", "kg/entities/project/old.md")).toBe(
      "kg/entities/person/alice.md",
    );
    expect(resolveOkfBundlePath("../../../etc/passwd", "kg/entities/project/old.md")).toBeNull();
    expect(resolveOkfBundlePath("/%252e%252e/CLAUDE.md", "kg/entities/project/old.md")).toBeNull();
    expect(resolveOkfBundlePath("/.env", "wiki/old.md")).toBeNull();
    expect(resolveOkfBundlePath("/.git/config", "kg/entities/project/old.md")).toBeNull();
    expect(resolveOkfBundlePath("https://evil.example/a.md", "kg/entities/project/old.md")).toBeNull();
    expect(resolveOkfBundlePath("https%3A//evil.example/a.md", "kg/entities/project/old.md")).toBeNull();
    expect(resolveOkfBundlePath("javascript:alert(1)", "kg/entities/project/old.md")).toBeNull();
    expect(resolveOkfBundlePath("/entities/project/", "kg/entities/project/old.md", { markdownOnly: true })).toBeNull();
  });

  it("computes dynamic trust tiers across inline flow and block YAML and fails closed on malformed stale_after", () => {
    const now = Date.UTC(2026, 6, 1, 0, 0, 0);

    // Inline flow YAML: human-reviewed
    const humanFlow = parseOkfMetadata(
      [
        "type: decision",
        'generated: { by: "tina-agent/0.12", at: "2026-06-20T10:00:00Z" }',
        'verified: { by: "human:7", at: "2026-06-21T09:00:00Z" }',
        'stale_after: "2026-08-01T00:00:00Z"',
      ].join("\n"),
      "kg/entities/decision/d1.md",
      now,
    );
    expect(humanFlow.hasOkfFields).toBe(true);
    expect(humanFlow.trustTier).toBe("human-reviewed");
    expect(humanFlow.isStale).toBe(false);
    expect(humanFlow.verifiedBeforeLastChange).toBe(false);

    // Block YAML edited after human review -> downgrades to unverified + verifiedBeforeLastChange
    const downgraded = parseOkfMetadata(
      [
        "type: decision",
        "status: deprecated",
        "superseded_by: /entities/decision/d2.md",
        "generated:",
        "  by: tina-agent/0.12",
        '  at: "2026-06-25T10:00:00Z"',
        "verified:",
        "  - by: human:7",
        '    at: "2026-06-21T09:00:00Z"',
        "stale_after: not-valid-date",
        "sources:",
        "  - id: mtg-1",
        "    resource: /meetings/1",
      ].join("\n"),
      "kg/entities/decision/d1.md",
      now,
    );
    expect(downgraded.trustTier).toBe("unverified");
    expect(downgraded.verifiedBeforeLastChange).toBe(true);
    expect(downgraded.isStale).toBe(true);
    expect(downgraded.staleMalformed).toBe(true);
    expect(downgraded.lifecycleStatus).toBe("deprecated");
    expect(downgraded.supersededByPath).toBe("kg/entities/decision/d2.md");
    expect(downgraded.sourcesCount).toBe(1);

    // team: actor grants machine-confirmed only (§7)
    const teamVerified = parseOkfMetadata(
      [
        "type: metric",
        'generated: { by: "tina-agent/0.12", at: "2026-06-20T10:00:00Z" }',
        'verified: [{ by: "team:finance", at: "2026-06-20T10:00:00Z" }]',
      ].join("\n"),
      "kg/entities/metric/m1.md",
      now,
    );
    expect(teamVerified.trustTier).toBe("machine-confirmed");

    // parseDocumentClean attaches okf summary
    const parsed = parseDocumentClean(
      '---\ntype: company\ntitle: Acme\nstatus: stable\ngenerated: { by: "human:alice", at: "2026-06-20T10:00:00Z" }\n---\n\nBody.\n',
      "kg/entities/company/acme.md",
      now,
    );
    expect(parsed.okf.generatedBy).toBe("human:alice");
    expect(parsed.okf.trustTier).toBe("unverified");
  });

  it("handles PyYAML column-0 sequences, inline comments, nested extensions, null quoting, and reserved index.md", () => {
    const now = Date.UTC(2026, 6, 1, 0, 0, 0);

    // P0-1: Real PyYAML zero-indent block sequences (`verified:\n- by: ...`) + clean dev fields
    const pyyamlDoc = [
      "---",
      "type: decision",
      "title: Adopt OKF v0.3",
      "generated:",
      "  by: human:7",
      "  at: '2026-06-25T10:00:00Z'",
      "verified:",
      "- by: human:7",
      "  at: '2026-06-25T10:00:00Z'",
      "sources:",
      "- id: mtg-101-abcdef12",
      "  resource: /meetings/101",
      "---",
      "",
      "Decision body.",
    ].join("\n");
    const parsedPyyaml = parseDocumentClean(pyyamlDoc, "kg/entities/decision/dec-1.md", now);
    expect(parsedPyyaml.okf.trustTier).toBe("human-reviewed");
    expect(parsedPyyaml.okf.sourcesCount).toBe(1);
    expect(parsedPyyaml.fields.some(([k]) => k.startsWith("-"))).toBe(false);

    // P0-2: Trailing inline YAML comments parse cleanly and malformed `generated` fails closed
    const commented = parseOkfMetadata(
      [
        "type: metric",
        "status: stable  # draft | stable | deprecated",
        'stale_after: "2026-09-23T00:00:00Z"  # review due',
        'generated: { by: "tina-agent/0.12", at: "2026-06-25T10:00:00Z" }  # agent edit',
        'verified: [{ by: "human:7", at: "2026-06-21T09:00:00Z" }]  # old review',
      ].join("\n"),
      "kg/entities/metric/m1.md",
      now,
    );
    expect(commented.lifecycleStatus).toBe("stable");
    expect(commented.isStale).toBe(false);
    expect(commented.staleMalformed).toBe(false);
    expect(commented.trustTier).toBe("unverified");
    expect(commented.verifiedBeforeLastChange).toBe(true);

    const malformedGen = parseOkfMetadata(
      [
        "type: metric",
        "generated: broken-value # not a map",
        'verified: [{ by: "human:7", at: "2026-06-21T09:00:00Z" }]',
      ].join("\n"),
      "kg/entities/metric/m2.md",
      now,
    );
    expect(malformedGen.trustTier).toBe("unverified");

    // P1-2: Block bare `verified:`, bare `-`, nested extension isolation, and quoted vs unquoted `null`
    const blockBareVerified = parseOkfMetadata(
      [
        "type: playbook",
        "verified:",
        "  by: human:alice",
        '  at: "2026-06-25T10:00:00Z"',
      ].join("\n"),
      "kg/entities/playbook/p1.md",
      now,
    );
    expect(blockBareVerified.trustTier).toBe("human-reviewed");

    const nestedAttack = parseOkfMetadata(
      [
        "type: metric",
        "generated:",
        "  by: tina-agent/0.12",
        '  at: "2026-06-25T10:00:00Z"',
        "  x-meta:",
        '    at: "2020-01-01T00:00:00Z"',
        "verified:",
        "  -",
        "    by: process:nightly",
        '    at: "2026-06-26T00:00:00Z"',
        "    x-audit:",
        "      by: human:admin",
        '  - { by: null, at: "2026-06-26T00:00:00Z" }',
      ].join("\n"),
      "kg/entities/metric/m3.md",
      now,
    );
    expect(nestedAttack.trustTier).toBe("machine-confirmed");
    expect(nestedAttack.verifiedEvents).toHaveLength(1);
    expect(nestedAttack.hadHumanVerification).toBe(false);

    // Quoted "null" as `generated.at` is malformed (fails closed), while unquoted `stale_after: null # none` is absent
    const quotedNull = parseOkfMetadata(
      [
        "type: metric",
        'generated: { by: "tina/0.12", at: "null" }',
        'verified: [{ by: "human:7", at: "2026-06-26T00:00:00Z" }]',
        "stale_after: null # no review date",
      ].join("\n"),
      "kg/entities/metric/m4.md",
      now,
    );
    expect(quotedNull.trustTier).toBe("unverified");
    expect(quotedNull.isStale).toBe(false);
    expect(quotedNull.staleMalformed).toBe(false);

    // P1-3: Latest `at` wins regardless of YAML array order; latestHumanVerification tracks human verifier
    const orderedEvents = parseOkfMetadata(
      [
        "type: metric",
        "verified:",
        '  - { by: "process:nightly", at: "2026-06-27T00:00:00Z" }',
        '  - { by: "human:alice", at: "2026-06-25T00:00:00Z" }',
      ].join("\n"),
      "kg/entities/metric/m5.md",
      now,
    );
    expect(orderedEvents.trustTier).toBe("human-reviewed");
    expect(orderedEvents.latestVerification?.by).toBe("process:nightly");
    expect(orderedEvents.latestHumanVerification?.by).toBe("human:alice");

    // P2-4: Reserved `kg/index.md` extracts `okfVersion` without concept trust/lifecycle flags
    const indexMeta = parseOkfMetadata(
      'okf_version: "0.3"\ntitle: Bundle Root\nstatus: deprecated\n',
      "kg/index.md",
      now,
    );
    expect(indexMeta.okfVersion).toBe("0.3");
    expect(indexMeta.hasOkfFields).toBe(false);
    expect(indexMeta.lifecycleStatus).toBe("stable");
  });
});

describe("KnowledgeView OKF v0.3 badges and superseded_by navigation", () => {
  it("renders Trust Tier, Stale, and Deprecated banner and opens the replacement document", async () => {
    const docs: Record<string, string> = {
      "README.md": "# Space Home\n\nWelcome.",
      "kg/entities/project/legacy-api.md": [
        "---",
        "id: project/legacy-api",
        "type: project",
        "title: Legacy API v1",
        "status: deprecated",
        "superseded_by: /entities/project/current-api.md",
        'stale_after: "2020-01-01T00:00:00Z"',
        'generated: { by: "tina-agent/0.12", at: "2026-06-25T10:00:00Z" }',
        'verified: [{ by: "human:7", at: "2026-06-20T10:00:00Z" }]',
        "---",
        "",
        "Old API specification.",
      ].join("\n"),
      "kg/entities/project/current-api.md": [
        "---",
        "id: project/current-api",
        "type: project",
        "title: Current API v2",
        "status: stable",
        'generated: { by: "tina-agent/0.12", at: "2026-06-25T10:00:00Z" }',
        'verified: [{ by: "human:7", at: "2026-06-26T10:00:00Z" }]',
        "---",
        "",
        "Current canonical API specification.",
      ].join("\n"),
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

      if (url.includes("/api/workspace/attached")) {
        return json({ active: "seed", slots: { seed: { repo: null, ref: null, name: "Personal" } } });
      }
      if (url.includes("/api/workspace/active")) {
        return json({
          subject: "7",
          active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" }],
        });
      }
      if (url.includes("/api/workspace/shared")) {
        return json({ memberships: [] });
      }
      if (url.includes("/api/workspace/tree")) {
        return json({ files: Object.keys(docs) });
      }
      if (url.includes("/api/workspace/purpose")) {
        return json({ purpose: "Personal" });
      }
      if (url.includes("/api/workspace/search")) {
        return json({ hits: [] });
      }
      if (url.includes("/api/workspace/document") || url.includes("/api/workspace/file")) {
        const parsedUrl = new URL(url, "http://localhost");
        const p = parsedUrl.searchParams.get("path") || "README.md";
        const content = docs[p] ?? "# Missing";
        return json({ content, sha256: "a".repeat(64), writable: true });
      }
      if (url.includes("/api/meetings")) {
        return json({ meetings: [] });
      }
      return json({});
    });

    render(<KnowledgeView onAskTina={vi.fn()} initialLayoutMode="classic" />);

    // Open the deprecated document from the library sidebar (humanized from filename `legacy-api.md`)
    const legacyBtn = await screen.findByRole("button", { name: /Legacy Api/i });
    fireEvent.click(legacyBtn);

    await waitFor(() => {
      expect(screen.getByText("Needs re-review")).toBeTruthy();
      expect(screen.getByText("Stale")).toBeTruthy();
      expect(screen.getByText("Deprecated")).toBeTruthy();
      expect(screen.getByText("Deprecated concept")).toBeTruthy();
      // P2-2: Non-tech view displays friendly title instead of raw `kg/...md` path
      expect(screen.getByText("Replaced by Current API")).toBeTruthy();
    });

    // Click "Open replacement" and verify navigation to Current API v2 with Human-reviewed badge
    fireEvent.click(screen.getByRole("button", { name: /Open replacement/i }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Current API v2" })).toBeTruthy();
      expect(screen.getByText("Human-reviewed")).toBeTruthy();
    });
    expect(screen.queryByText("Deprecated concept")).toBeNull();
    expect(screen.queryByText("Stale")).toBeNull();
  });

  it("hides Open replacement button when superseded_by target is missing and avoids false human-review tooltip", async () => {
    const docs: Record<string, string> = {
      "README.md": "# Space Home",
      "kg/entities/project/broken-dep.md": [
        "---",
        "id: project/broken-dep",
        "type: project",
        "title: Broken Dep",
        "status: deprecated",
        "superseded_by: /entities/project/does-not-exist.md",
        'generated: { by: "tina-agent/0.12", at: "2026-06-25T10:00:00Z" }',
        'verified: [{ by: "process:nightly", at: "2026-06-20T00:00:00Z" }]',
        "---",
        "",
        "Old body.",
      ].join("\n"),
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

      if (url.includes("/api/workspace/attached")) {
        return json({ active: "seed", slots: { seed: { repo: null, ref: null, name: "Personal" } } });
      }
      if (url.includes("/api/workspace/active")) {
        return json({
          subject: "7",
          active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" }],
        });
      }
      if (url.includes("/api/workspace/shared")) return json({ memberships: [] });
      if (url.includes("/api/workspace/tree")) return json({ files: Object.keys(docs) });
      if (url.includes("/api/workspace/purpose")) return json({ purpose: "Personal" });
      if (url.includes("/api/workspace/search")) return json({ hits: [] });
      if (url.includes("/api/workspace/document") || url.includes("/api/workspace/file")) {
        const parsedUrl = new URL(url, "http://localhost");
        const p = parsedUrl.searchParams.get("path") || "README.md";
        return json({ content: docs[p] ?? "# Missing", sha256: "a".repeat(64), writable: true });
      }
      if (url.includes("/api/meetings")) return json({ meetings: [] });
      return json({});
    });

    render(<KnowledgeView onAskTina={vi.fn()} initialLayoutMode="classic" />);

    const depBtn = await screen.findByRole("button", { name: /Broken Dep/i });
    fireEvent.click(depBtn);

    await waitFor(() => {
      expect(screen.getByText(/not found in this space/i)).toBeTruthy();
      const badge = screen.getByText("Needs re-review");
      expect(badge.getAttribute("title")).toBe("Edited after last verification — needs re-verification");
    });
    expect(screen.queryByRole("button", { name: /Open replacement/i })).toBeNull();
  });

  it("supports Phase 3 1-click Verify, OKF sidebar review filters, and kg/index.md OKF v0.3 bundle upgrade", async () => {
    const docs: Record<string, { content: string; sha256: string }> = {
      "README.md": { content: "# Space Home\n\nWelcome.", sha256: "1".repeat(64) },
      "kg/entities/company/acme.md": {
        content: [
          "---",
          "id: company/acme",
          "type: company",
          "title: Acme Corp",
          "status: stable",
          'generated: { by: "tina-agent/0.12", at: "2026-06-25T10:00:00Z" }',
          "---",
          "",
          "Acme Corp notes.",
        ].join("\n"),
        sha256: "2".repeat(64),
      },
      "kg/entities/project/stale-plan.md": {
        content: [
          "---",
          "id: project/stale-plan",
          "type: project",
          "title: Stale Plan",
          "status: stable",
          'stale_after: "2020-01-01T00:00:00Z"',
          "---",
          "",
          "Needs refresh.",
        ].join("\n"),
        sha256: "3".repeat(64),
      },
    };
    let bundleUpgraded = false;
    let acmeVerified = false;
    const verifiedCalls: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

      if (url.includes("/api/workspace/attached")) {
        return json({ active: "seed", slots: { seed: { repo: null, ref: null, name: "Personal" } } });
      }
      if (url.includes("/api/workspace/active")) {
        return json({
          subject: "7",
          active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" }],
        });
      }
      if (url.includes("/api/workspace/shared")) return json({ memberships: [] });
      if (url.includes("/api/workspace/tree")) return json({ files: Object.keys(docs) });
      if (url.includes("/api/workspace/purpose")) return json({ purpose: "Personal" });
      if (url.includes("/api/workspace/search")) return json({ hits: [] });
      if (url.includes("/api/meetings")) return json({ meetings: [] });

      if (url.includes("/api/workspace/okf/status")) {
        return json({
          bundle_version: bundleUpgraded ? "0.3" : null,
          needs_bundle_upgrade: !bundleUpgraded,
          writable: true,
          counts: {
            total_concepts: 2,
            human_reviewed: acmeVerified ? 1 : 0,
            machine_confirmed: 0,
            needs_review: acmeVerified ? 0 : 1,
            unverified: acmeVerified ? 1 : 2,
            stale: 1,
            deprecated: 0,
            draft: 0,
          },
          items: [
            {
              path: "kg/entities/company/acme.md",
              trust_tier: acmeVerified ? "human-reviewed" : "unverified",
              lifecycle_status: "stable",
              stale: false,
              stale_malformed: false,
              verified_before_last_change: false,
              needs_review: !acmeVerified,
              superseded_by: null,
            },
            {
              path: "kg/entities/project/stale-plan.md",
              trust_tier: "unverified",
              lifecycle_status: "stable",
              stale: true,
              stale_malformed: false,
              verified_before_last_change: false,
              needs_review: false,
              superseded_by: null,
            },
          ],
          truncated: false,
        });
      }

      if (url.includes("/api/workspace/okf/upgrade-bundle") && method === "POST") {
        bundleUpgraded = true;
        return json({
          upgraded: true,
          bundle_version: "0.3",
          path: "kg/index.md",
          commit: "abc1234",
          commit_error: null,
        });
      }

      if (url.includes("/api/workspace/document/verify") && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        verifiedCalls.push(body);
        acmeVerified = true;
        const verifiedContent = [
          "---",
          "id: company/acme",
          "type: company",
          "title: Acme Corp",
          "status: stable",
          "generated:",
          "  by: tina-agent/0.12",
          '  at: "2026-06-25T10:00:00Z"',
          "verified:",
          "- by: human:7",
          '  at: "2026-06-26T10:00:00Z"',
          "---",
          "",
          "Acme Corp notes.",
        ].join("\n");
        docs["kg/entities/company/acme.md"] = { content: verifiedContent, sha256: "9".repeat(64) };
        return json({
          path: body.path,
          content: verifiedContent,
          sha256: "9".repeat(64),
          okf: { trust_tier: "human-reviewed", lifecycle_status: "stable", stale: false },
          commit: "def5678",
          commit_error: null,
        });
      }

      if (url.includes("/api/workspace/document") || url.includes("/api/workspace/file")) {
        const parsedUrl = new URL(url, "http://localhost");
        const p = parsedUrl.searchParams.get("path") || "README.md";
        const entry = docs[p] ?? { content: "# Missing", sha256: "0".repeat(64) };
        return json({ content: entry.content, sha256: entry.sha256, writable: true });
      }
      return json({});
    });

    render(<KnowledgeView onAskTina={vi.fn()} initialLayoutMode="classic" />);

    // 1. Overview shows OKF v0.3 upgrade banner and 1-click upgrade clears it
    const upgradeBtn = await screen.findByRole("button", { name: /Upgrade to OKF v0\.3/i });
    fireEvent.click(upgradeBtn);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Upgrade to OKF v0\.3/i })).toBeNull();
    });

    // 2. Sidebar OKF filter chips filter ONLY the sidebar tree (keeping Overview & Connections Map intact!)
    const staleChip = await screen.findByRole("button", { name: /Stale \(1\)/i });
    fireEvent.click(staleChip);
    await waitFor(() => {
      expect(screen.getByRole("treeitem", { name: /Stale Plan/i })).toBeTruthy();
      expect(screen.queryByRole("treeitem", { name: /Acme/i })).toBeNull();
    });
    // Overview table & Connections Map count stay unaffected by sidebar filter
    expect(screen.getByRole("button", { name: /^Graph(\s*\d+)?$/i }).textContent).toContain("3");

    // Switch filter to Needs review (1) -> shows Acme Corp in sidebar, hides Stale Plan in sidebar
    fireEvent.click(screen.getByRole("button", { name: /Needs review \(1\)/i }));
    const acmeItem = await screen.findByRole("treeitem", { name: /Acme/i });
    await waitFor(() => {
      expect(screen.queryByRole("treeitem", { name: /Stale Plan/i })).toBeNull();
    });

    // 3. Open Acme Corp and click 1-click Verify -> flips badge to Human-reviewed and hides Verify button
    fireEvent.click(acmeItem);
    const verifyBtn = await screen.findByRole("button", { name: /^Verify$/i });
    fireEvent.click(verifyBtn);

    await waitFor(() => {
      expect(verifiedCalls).toHaveLength(1);
      expect(verifiedCalls[0].path).toBe("kg/entities/company/acme.md");
      expect(screen.getByText("Human-reviewed")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /^Verify$/i })).toBeNull();
    });

    // 4. Stale page passes clear_stale_after: true on click and README.md does not show Verify button
    fireEvent.click(screen.getByRole("button", { name: /^All$/i }));
    const staleItem = await screen.findByRole("treeitem", { name: /Stale Plan/i });
    fireEvent.click(staleItem);
    const staleVerifyBtn = await screen.findByRole("button", { name: /^Verify$/i });
    fireEvent.click(staleVerifyBtn);
    await waitFor(() => {
      expect(verifiedCalls).toHaveLength(2);
      expect(verifiedCalls[1].path).toBe("kg/entities/project/stale-plan.md");
      expect(verifiedCalls[1].clear_stale_after).toBe(true);
    });

    const readmeItem = await screen.findByRole("treeitem", { name: /Space Home/i });
    fireEvent.click(readmeItem);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Space Home" })).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: /Verify/i })).toBeNull();
  });

  it("prevents stale Verify response from overwriting a newly selected page (async page-switch race)", async () => {
    const docs: Record<string, { content: string; sha256: string }> = {
      "README.md": { content: "# Space Home", sha256: "1".repeat(64) },
      "kg/entities/company/page-a.md": {
        content: "---\nid: company/page-a\ntype: company\ntitle: Page Alpha\n---\n\nAlpha original body.",
        sha256: "a".repeat(64),
      },
      "kg/entities/company/page-b.md": {
        content: "---\nid: company/page-b\ntype: company\ntitle: Page Beta\n---\n\nBeta untouched body.",
        sha256: "b".repeat(64),
      },
    };
    let resolveVerify!: (res: Response) => void;

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

      if (url.includes("/api/workspace/document/verify") && method === "POST") {
        return new Promise<Response>((resolve) => {
          resolveVerify = resolve;
        });
      }
      if (url.includes("/api/workspace/attached")) {
        return Promise.resolve(json({ active: "seed", slots: { seed: { repo: null, ref: null, name: "Personal" } } }));
      }
      if (url.includes("/api/workspace/active")) {
        return Promise.resolve(
          json({
            subject: "7",
            active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" }],
          }),
        );
      }
      if (url.includes("/api/workspace/shared")) return Promise.resolve(json({ memberships: [] }));
      if (url.includes("/api/workspace/tree")) return Promise.resolve(json({ files: Object.keys(docs) }));
      if (url.includes("/api/workspace/purpose")) return Promise.resolve(json({ purpose: "Personal" }));
      if (url.includes("/api/workspace/search")) return Promise.resolve(json({ hits: [] }));
      if (url.includes("/api/meetings")) return Promise.resolve(json({ meetings: [] }));
      if (url.includes("/api/workspace/okf/status")) {
        return Promise.resolve(
          json({
            bundle_version: "0.3",
            needs_bundle_upgrade: false,
            writable: true,
            counts: { total_concepts: 2, human_reviewed: 0, machine_confirmed: 0, needs_review: 2, unverified: 2, stale: 0, deprecated: 0, draft: 0 },
            items: [],
            truncated: false,
          }),
        );
      }
      if (url.includes("/api/workspace/document") || url.includes("/api/workspace/file")) {
        const parsedUrl = new URL(url, "http://localhost");
        const p = parsedUrl.searchParams.get("path") || "README.md";
        const entry = docs[p] ?? { content: "# Missing", sha256: "0".repeat(64) };
        return Promise.resolve(json({ content: entry.content, sha256: entry.sha256, writable: true }));
      }
      return Promise.resolve(json({}));
    });

    render(<KnowledgeView onAskTina={vi.fn()} initialLayoutMode="classic" />);

    // Open Page Alpha and trigger Verify (in-flight)
    fireEvent.click(await screen.findByRole("treeitem", { name: /Page A/i }));
    await screen.findByRole("heading", { name: "Page Alpha" });
    fireEvent.click(await screen.findByRole("button", { name: /^Verify$/i }));

    // Immediately switch to Page Beta while Page Alpha's Verify is still in flight
    fireEvent.click(await screen.findByRole("treeitem", { name: /Page B/i }));
    await screen.findByRole("heading", { name: "Page Beta" });
    expect(screen.getByTestId("mdx-doc").textContent).toContain("Beta untouched body.");

    // Now Page Alpha's Verify resolves late -> MUST NOT overwrite Page Beta!
    resolveVerify(
      new Response(
        JSON.stringify({
          path: "kg/entities/company/page-a.md",
          content: "---\nid: company/page-a\ntype: company\ntitle: Page Alpha\nverified:\n- by: human:7\n  at: '2026-06-26T10:00:00Z'\n---\n\nAlpha verified body.",
          sha256: "9".repeat(64),
          okf: { trust_tier: "human-reviewed", lifecycle_status: "stable", stale: false },
          commit: "1112223",
          commit_error: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Page Beta" })).toBeTruthy();
      expect(screen.getByTestId("mdx-doc").textContent).toContain("Beta untouched body.");
      expect(screen.getByTestId("mdx-doc").textContent).not.toContain("Alpha verified body.");
    });
  });

  it("parses OKF v0.3 sources[] safely, formats stale_after dates, and upserts frontmatter on plain notes", () => {
    const fm = [
      "type: project",
      "title: Release Spec",
      "sources:",
      "  - id: src-1",
      "    resource: https://example.com/rfc/42",
      "    title: External RFC",
      "    author: Jane Doe",
      '    last_modified: "2026-07-01T12:00:00Z"',
      "    description: Primary architecture spec",
      "  - id: src-2",
      "    resource: ../company/acme.md",
      "  - id: src-xss",
      "    resource: javascript:alert(1)",
      "    title: Untrusted Link",
      "  - resource: meeting:116",
      "  - resource: tina-memory://workspace-memory/team-conventions.md",
      '    title: "Strands Long-Term Memory: Team Conventions"',
    ].join("\n");

    const meta = parseOkfMetadata(fm, "kg/entities/project/release-spec.md");
    expect(meta.sourcesCount).toBe(5);
    expect(meta.sources).toHaveLength(5);
    expect(meta.sources[0]).toMatchObject({
      id: "src-1",
      title: "External RFC",
      author: "Jane Doe",
      externalHref: "https://example.com/rfc/42",
      bundlePath: null,
    });
    expect(meta.sources[1]).toMatchObject({
      id: "src-2",
      externalHref: null,
      bundlePath: "kg/entities/company/acme.md",
    });
    expect(meta.sources[2].externalHref).toBeNull();
    expect(meta.sources[2].bundlePath).toBeNull();
    expect(meta.sources[3].externalHref).toBeNull();
    expect(meta.sources[3].bundlePath).toBeNull();
    expect(meta.sources[4]).toMatchObject({
      resource: "tina-memory://workspace-memory/team-conventions.md",
      label: "Strands Long-Term Memory: Team Conventions",
      externalHref: null,
      bundlePath: null,
      meetingId: null,
    });

    expect(safeExternalHttpUrl("https://example.com/a?x=1")).toBe("https://example.com/a?x=1");
    expect(safeExternalHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalHttpUrl("data:text/html,<script>")).toBeNull();
    expect(formatOkfDateInput("2027-03-15T00:00:00Z")).toBe("2027-03-15");
    expect(formatOkfDateInput("not-a-date")).toBe("");
    expect(isOkfConceptPath("kg/entities/project/a.md")).toBe(true);
    expect(isOkfConceptPath("kg/index.md")).toBe(false);
    expect(isOkfConceptPath("README.md")).toBe(false);

    const plainNote = "# Sprint Notes\n\nBody text.\n";
    const withStale = upsertFrontmatterField(plainNote, "notes/sprint.md", "stale_after", "2027-03-15T00:00:00Z");
    const reparsed = parseDocumentClean(withStale, "notes/sprint.md", Date.UTC(2027, 0, 1));
    expect(reparsed.hasFrontmatter).toBe(true);
    expect(reparsed.okf.staleAfter).toBe("2027-03-15T00:00:00Z");
    expect(reparsed.okf.isStale).toBe(false);
  });

  it("supports Phase 4A: OKF sources[] context panel, stale_after editor date picker, and 1-click Deprecate & Supersede", async () => {
    const docs: Record<string, { content: string; sha256: string }> = {
      "README.md": { content: "# Space Home", sha256: "1".repeat(64) },
      "wiki/outside.md": {
        content: "---\ntype: concept\ntitle: Outside Wiki\n---\n\nOutside kg bundle.",
        sha256: "2".repeat(64),
      },
      "kg/entities/project/api-v1.md": {
        content: [
          "---",
          "id: project/api-v1",
          "type: project",
          "title: API v1",
          "status: stable",
          "sources:",
          "  - id: rfc-1",
          "    resource: https://example.com/api-v1",
          "    title: API v1 Spec",
          "    author: Platform Team",
          '    last_modified: "2026-06-15T09:00:00Z"',
          "  - id: ref-v2",
          "    resource: api-v2.md",
          "    title: Draft v2 Notes",
          "  - id: bad-uri",
          "    resource: javascript:alert(1)",
          "    title: Malicious URI",
          "---",
          "",
          "Legacy API v1 details.",
        ].join("\n"),
        sha256: "a".repeat(64),
      },
      "kg/entities/project/api-v2.md": {
        content: "---\nid: project/api-v2\ntype: project\ntitle: API v2\nstatus: stable\n---\n\nCurrent API v2 details.",
        sha256: "b".repeat(64),
      },
    };
    const saveCalls: Array<Record<string, unknown>> = [];
    const supersedeCalls: Array<Record<string, unknown>> = [];
    let v1Deprecated = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

      if (url.includes("/api/workspace/attached")) {
        return json({ active: "seed", slots: { seed: { repo: null, ref: null, name: "Personal" } } });
      }
      if (url.includes("/api/workspace/active")) {
        return json({
          subject: "7",
          active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" }],
        });
      }
      if (url.includes("/api/workspace/shared")) return json({ memberships: [] });
      if (url.includes("/api/workspace/tree")) return json({ files: Object.keys(docs) });
      if (url.includes("/api/workspace/purpose")) return json({ purpose: "Personal" });
      if (url.includes("/api/workspace/search")) return json({ hits: [] });
      if (url.includes("/api/meetings")) return json({ meetings: [] });
      if (url.includes("/api/workspace/okf/status")) {
        return json({
          bundle_version: "0.3",
          needs_bundle_upgrade: false,
          writable: true,
          counts: {
            total_concepts: 2,
            human_reviewed: 0,
            machine_confirmed: 0,
            needs_review: v1Deprecated ? 1 : 2,
            unverified: 2,
            stale: 0,
            deprecated: v1Deprecated ? 1 : 0,
            draft: 0,
          },
          items: [
            {
              path: "kg/entities/project/api-v1.md",
              trust_tier: "unverified",
              lifecycle_status: v1Deprecated ? "deprecated" : "stable",
              stale: false,
              stale_malformed: false,
              verified_before_last_change: false,
              needs_review: !v1Deprecated,
              superseded_by: v1Deprecated ? "kg/entities/project/api-v2.md" : null,
            },
            {
              path: "kg/entities/project/api-v2.md",
              trust_tier: "unverified",
              lifecycle_status: "stable",
              stale: false,
              stale_malformed: false,
              verified_before_last_change: false,
              needs_review: true,
              superseded_by: null,
            },
          ],
          truncated: false,
        });
      }

      if (url.includes("/api/workspace/document/supersede") && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        supersedeCalls.push(body);
        v1Deprecated = true;
        const nextContent = [
          "---",
          "id: project/api-v1",
          "type: project",
          "title: API v1",
          "status: deprecated",
          "superseded_by: api-v2.md",
          "---",
          "",
          "Legacy API v1 details.",
        ].join("\n");
        docs["kg/entities/project/api-v1.md"] = { content: nextContent, sha256: "d".repeat(64) };
        return json({
          path: body.path,
          content: nextContent,
          sha256: "d".repeat(64),
          okf: {
            trust_tier: "unverified",
            lifecycle_status: "deprecated",
            stale: false,
            superseded_by: "kg/entities/project/api-v2.md",
          },
          commit: "sup1234",
          commit_error: null,
        });
      }

      if (url.includes("/api/workspace/document") && method === "PUT") {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        saveCalls.push(body);
        const targetPath = String(body.path || "");
        const nextContent = String(body.content || "");
        docs[targetPath] = { content: nextContent, sha256: "c".repeat(64) };
        return json({ sha256: "c".repeat(64), commit: "sav1234", commit_error: null });
      }

      if (url.includes("/api/workspace/document") || url.includes("/api/workspace/file")) {
        const parsedUrl = new URL(url, "http://localhost");
        const p = parsedUrl.searchParams.get("path") || "README.md";
        const entry = docs[p] ?? { content: "# Missing", sha256: "0".repeat(64) };
        return json({ content: entry.content, sha256: entry.sha256, writable: true });
      }
      return json({});
    });

    render(<KnowledgeView onAskTina={vi.fn()} initialLayoutMode="classic" />);

    // 1. Open API v1 and inspect OKF sources[] in right context rail
    fireEvent.click(await screen.findByRole("treeitem", { name: /API V1/i }));
    await screen.findByRole("heading", { name: "API v1" });

    const sourcesPill = await screen.findByRole("button", { name: /3 sources/i });
    fireEvent.click(sourcesPill);

    const docSources = await screen.findByRole("region", { name: "Document sources" });
    const extLink = within(docSources).getByRole("link", { name: /API v1 Spec/i });
    expect(extLink.getAttribute("href")).toBe("https://example.com/api-v1");
    expect(extLink.getAttribute("rel")).toContain("noopener");
    // Untrusted javascript: URI MUST NOT render as an anchor link
    expect(within(docSources).queryByRole("link", { name: /Malicious URI/i })).toBeNull();
    expect(within(docSources).getByText("Malicious URI")).toBeTruthy();

    // Clicking internal bundle source navigates directly to API v2
    fireEvent.click(within(docSources).getByRole("button", { name: /Draft v2 Notes/i }));
    await screen.findByRole("heading", { name: "API v2" });

    // Navigate back to API v1 to test stale_after editor date picker
    fireEvent.click(screen.getByRole("treeitem", { name: /API V1/i }));
    await screen.findByRole("heading", { name: "API v1" });

    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    const dateInput = (await screen.findByLabelText("Review due date")) as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: "2099-03-15" } });
    expect(dateInput.value).toBe("2099-03-15");

    // Save -> puts RFC 3339 stale_after into YAML frontmatter and displays "Review by 2099-03-15" pill
    const saveButtons = screen.getAllByRole("button", { name: /Save changes/i });
    fireEvent.click(saveButtons[saveButtons.length - 1]);
    await waitFor(() => {
      expect(saveCalls).toHaveLength(1);
      expect(String(saveCalls[0].content)).toContain('stale_after: "2099-03-15T00:00:00Z"');
    });
    expect(await screen.findByText("2099-03-15")).toBeTruthy();

    // 3. Open Page actions -> Deprecate or supersede -> enforce kg/ boundary -> select API v2 -> confirm
    fireEvent.click(screen.getByRole("button", { name: "Page actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Deprecate or supersede/i }));

    const dialog = await screen.findByRole("dialog", { name: "Deprecate or supersede page" });
    // wiki/outside.md MUST NOT be offered as a replacement for a kg/ concept
    expect(within(dialog).queryByText(/Outside Wiki/i)).toBeNull();
    const v2Option = within(dialog).getByRole("radio", { name: /API V2/i });
    fireEvent.click(v2Option);
    fireEvent.click(within(dialog).getByRole("button", { name: /Deprecate & link replacement/i }));

    await waitFor(() => {
      expect(supersedeCalls).toHaveLength(1);
      expect(supersedeCalls[0]).toMatchObject({
        path: "kg/entities/project/api-v1.md",
        expected_sha256: "c".repeat(64),
        superseded_by: "kg/entities/project/api-v2.md",
      });
      expect(screen.getByText("Deprecated concept")).toBeTruthy();
      expect(screen.getByRole("button", { name: /Open replacement/i })).toBeTruthy();
      expect(screen.getByRole("button", { name: /Deprecated \(1\)/i })).toBeTruthy();
    });
  });

  it("supports Phase 4B: OKF Health card in Activity & Settings, Quick Fix bundle upgrade, issue jump, and Knowledge Log button", async () => {
    let upgraded = false;
    const docs: Record<string, { content: string; sha256: string }> = {
      "README.md": { content: "# Space Home", sha256: "1".repeat(64) },
      "kg/index.md": { content: "# Knowledge Graph", sha256: "2".repeat(64) },
      "kg/log.md": {
        content: "# Knowledge Log\n\n## 2026-12-29\n\n- **Verified** `kg/entities/project/broken.md` by `human:7` (10:00 UTC)\n",
        sha256: "3".repeat(64),
      },
      "kg/entities/project/broken.md": {
        content: "---\nid: project/broken\ntype: project\ntitle: Broken Plan\nstatus: deprecated\nsuperseded_by: missing.md\n---\n\nOld body.",
        sha256: "4".repeat(64),
      },
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

      if (url.includes("/api/workspace/attached")) {
        return json({ active: "seed", slots: { seed: { repo: null, ref: null, name: "Personal" } } });
      }
      if (url.includes("/api/workspace/active")) {
        return json({
          subject: "7",
          active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" }],
        });
      }
      if (url.includes("/api/workspace/shared")) return json({ memberships: [] });
      if (url.includes("/api/workspace/tree")) return json({ files: Object.keys(docs) });
      if (url.includes("/api/workspace/purpose")) return json({ purpose: "Personal" });
      if (url.includes("/api/workspace/search")) return json({ hits: [] });
      if (url.includes("/api/meetings")) return json({ meetings: [] });
      if (url.includes("/api/workspace/git-remote-status")) return json({ configured: false, remote: null });
      if (url.includes("/api/workspace/git-token")) return json({ set: false, masked: null });
      if (url.includes("/api/workspace/git")) return json({ branch: "main", commits: [] });
      if (url.includes("/api/workspace/okf/status")) {
        return json({
          bundle_version: upgraded ? "0.3" : null,
          needs_bundle_upgrade: !upgraded,
          writable: true,
          counts: { total_concepts: 1, human_reviewed: 0, machine_confirmed: 0, needs_review: 0, unverified: 1, stale: 0, deprecated: 1, draft: 0 },
          items: [],
          truncated: false,
        });
      }
      if (url.includes("/api/workspace/okf/upgrade-bundle") && method === "POST") {
        upgraded = true;
        return json({ upgraded: true, bundle_version: "0.3", path: "kg/index.md", log_updated: true, commit: "abc1234", commit_error: null });
      }
      if (url.includes("/api/workspace/okf/validate")) {
        const issues = [
          {
            severity: "error",
            code: "broken_superseded_by",
            path: "kg/entities/project/broken.md",
            message: "`superseded_by` target `kg/entities/project/missing.md` does not exist in this workspace.",
            fix_action: "open_page",
          },
          ...(!upgraded
            ? [
                {
                  severity: "warning",
                  code: "bundle_legacy_version",
                  path: "kg/index.md",
                  message: 'Bundle root kg/index.md is missing `okf_version: "0.3"`.',
                  fix_action: "upgrade_bundle",
                },
              ]
            : []),
        ];
        return json({
          ok: false,
          bundle_version: upgraded ? "0.3" : null,
          needs_bundle_upgrade: !upgraded,
          writable: true,
          files_checked: 3,
          truncated: false,
          issues_truncated: false,
          summary: { errors: 1, warnings: upgraded ? 0 : 1, info: 0 },
          issues,
        });
      }
      if (url.includes("/api/workspace/document") || url.includes("/api/workspace/file")) {
        const parsedUrl = new URL(url, "http://localhost");
        const p = parsedUrl.searchParams.get("path") || "README.md";
        const entry = docs[p] ?? { content: "# Missing", sha256: "0".repeat(64) };
        return json({ content: entry.content, sha256: entry.sha256, writable: true });
      }
      return json({});
    });

    render(<KnowledgeView onAskTina={vi.fn()} initialLayoutMode="classic" />);

    // Open Activity & Settings -> Knowledge Health card loads /api/workspace/okf/validate
    fireEvent.click(await screen.findByRole("button", { name: /Activity & Settings/i }));
    const healthCard = await screen.findByRole("region", { name: "Knowledge Health" });
    expect(await within(healthCard).findByText("1 error")).toBeTruthy();
    expect(within(healthCard).getByRole("button", { name: /Knowledge Log/i })).toBeTruthy();

    // Click quick Fix on legacy kg/index.md warning -> upgrades bundle and clears warning
    fireEvent.click(within(healthCard).getByRole("button", { name: /^Fix$/i }));
    await waitFor(() => {
      expect(within(healthCard).queryByRole("button", { name: /^Fix$/i })).toBeNull();
      expect(within(healthCard).getByText(/OKF v0\.3 · 3 page\(s\) checked · 1 error\(s\) · 0 warning\(s\)/i)).toBeTruthy();
    });

    // Click Open on broken_superseded_by issue -> navigates directly to Broken Plan in reader
    fireEvent.click(within(healthCard).getByRole("button", { name: /^Open$/i }));
    expect(await screen.findByRole("heading", { name: "Broken Plan" })).toBeTruthy();
  });

  it("regression (4A+4B review): guards parser edge cases, hides Deprecate while editing, clears superseded_by on status change, handles Clear on plain note, updates kg/log.md tree, Escape/arrows, and truncated health", async () => {
    // 1. Parser regressions (P1-10, P1-11, P1-12)
    expect(isOkfConceptPath("kg/.hidden/secret.md")).toBe(false);
    expect(isOkfConceptPath("kg/entities/.draft.md")).toBe(false);
    expect(safeExternalHttpUrl("https://trusted.com@evil.com/spec")).toBeNull();
    expect(safeExternalHttpUrl("https://user:pass@example.com")).toBeNull();
    expect(safeExternalHttpUrl("http:///evil.com")).toBeNull();
    expect(safeExternalHttpUrl("https://example.com/\u202eevil")).toBeNull();
    expect(formatOkfDateInput("9999-12-31T23:00:00-05:00")).toBe("");

    // H2-titled hash note preserves real H2 title (not hash slug) & key==="title" does not duplicate
    const hashNote = "## Q3 Market Analysis\n\nSummary.\n";
    const withReview = upsertFrontmatterField(
      hashNote,
      "notes/research/2026-06-01-deadbeef.md",
      "stale_after",
      "2027-05-01T00:00:00Z",
    );
    expect(withReview).toContain("title: Q3 Market Analysis");
    expect(withReview).not.toContain("Deadbeef");
    const titleUpsert = upsertFrontmatterField("# Plain\n\nBody.\n", "notes/plain.md", "title", "New Title");
    expect(titleUpsert.match(/^title:/gm)).toHaveLength(1);

    // 2. UI regressions: P0-1, P1-2, P1-3, P1-5, P1-6, P1-7, P1-8, P1-9
    const docs: Record<string, { content: string; sha256: string }> = {
      "README.md": { content: "# Space Home", sha256: "1".repeat(64) },
      "notes/plain-note.md": { content: "# Plain Note\n\nOriginal plain body.\n", sha256: "2".repeat(64) },
      "kg/entities/project/old-api.md": {
        content: [
          "---",
          "id: project/old-api",
          "type: project",
          "title: Old API",
          "status: deprecated",
          "superseded_by: new-api.md",
          "sources:",
          "  - id: s1",
          "    resource: https://example.com/spec",
          "    title: Spec",
          "---",
          "",
          "Old API body.",
        ].join("\n"),
        sha256: "3".repeat(64),
      },
      "kg/entities/project/new-api.md": {
        content: "---\nid: project/new-api\ntype: project\ntitle: New API\nstatus: stable\n---\n\nNew API body.",
        sha256: "4".repeat(64),
      },
    };
    const savedBodies: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

      if (url.includes("/api/workspace/attached")) {
        return json({ active: "seed", slots: { seed: { repo: null, ref: null, name: "Personal" } } });
      }
      if (url.includes("/api/workspace/active")) {
        return json({
          subject: "7",
          active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" }],
        });
      }
      if (url.includes("/api/workspace/shared")) return json({ memberships: [] });
      if (url.includes("/api/workspace/tree")) return json({ files: Object.keys(docs) });
      if (url.includes("/api/workspace/purpose")) return json({ purpose: "Personal" });
      if (url.includes("/api/workspace/search")) return json({ hits: [] });
      if (url.includes("/api/meetings")) return json({ meetings: [] });
      if (url.includes("/api/workspace/git-remote-status")) return json({ configured: false, remote: null });
      if (url.includes("/api/workspace/git-token")) return json({ set: false, masked: null });
      if (url.includes("/api/workspace/git")) return json({ branch: "main", commits: [], changes: [] });
      if (url.includes("/api/workspace/okf/status")) {
        return json({
          bundle_version: "0.3",
          needs_bundle_upgrade: false,
          writable: true,
          counts: { total_concepts: 2, human_reviewed: 0, machine_confirmed: 0, needs_review: 1, unverified: 2, stale: 0, deprecated: 1, draft: 0 },
          items: [],
          truncated: false,
        });
      }
      if (url.includes("/api/workspace/okf/validate")) {
        return json({
          ok: false,
          bundle_version: "0.3",
          needs_bundle_upgrade: false,
          writable: true,
          files_checked: 500,
          truncated: true,
          issues_truncated: true,
          summary: { errors: 1, warnings: 2, info: 0 },
          issues: [
            {
              severity: "error",
              code: "missing_file_issue",
              path: "kg/nonexistent.md",
              message: "Missing file should not render broken Open button.",
              fix_action: "open_page",
            },
            {
              severity: "warning",
              code: "stale_document",
              path: "kg/entities/project/new-api.md",
              message: "Concept review due.",
              fix_action: "verify_page",
            },
          ],
        });
      }
      if (url.includes("/api/workspace/document/verify") && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        const nextContent =
          "---\nid: project/new-api\ntype: project\ntitle: New API\nstatus: stable\nverified:\n- by: human:7\n  at: '2026-12-29T10:00:00Z'\n---\n\nNew API body.";
        docs["kg/entities/project/new-api.md"] = { content: nextContent, sha256: "9".repeat(64) };
        docs["kg/log.md"] = { content: "# Knowledge Log\n", sha256: "8".repeat(64) };
        return json({
          path: body.path,
          content: nextContent,
          sha256: "9".repeat(64),
          okf: { trust_tier: "human-reviewed", lifecycle_status: "stable", stale: false },
          log_updated: true,
          commit: "ver9999",
          commit_error: null,
        });
      }
      if (url.includes("/api/workspace/document") && method === "PUT") {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        const p = String(body.path || "");
        const content = String(body.content || "");
        savedBodies.push(content);
        docs[p] = { content, sha256: "7".repeat(64) };
        return json({ sha256: "7".repeat(64), commit: "sav7777", commit_error: null });
      }
      if (url.includes("/api/workspace/document") || url.includes("/api/workspace/file")) {
        const parsedUrl = new URL(url, "http://localhost");
        const p = parsedUrl.searchParams.get("path") || "README.md";
        const entry = docs[p] ?? { content: "# Missing", sha256: "0".repeat(64) };
        return json({ content: entry.content, sha256: entry.sha256, writable: true });
      }
      return json({});
    });

    render(<KnowledgeView onAskTina={vi.fn()} initialLayoutMode="classic" />);

    // P1-9: Plain note -> set Review by date -> Clear restores clean state without stub frontmatter
    fireEvent.click(await screen.findByRole("treeitem", { name: /Plain Note/i }));
    await screen.findByRole("heading", { name: "Plain Note" });
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    const dateInput = (await screen.findByLabelText("Review due date")) as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: "2027-06-15" } });
    expect(dateInput.value).toBe("2027-06-15");
    fireEvent.click(screen.getByRole("button", { name: "Clear review due date" }));
    expect(dateInput.value).toBe("");
    // Cancel works cleanly without unsaved-draft prompt (draft === initialContent)
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));
    await screen.findByRole("heading", { name: "Plain Note" });

    // P0-1 & P1-3 & P1-5: Open Old API (has sources[] + status: deprecated + superseded_by)
    fireEvent.click(await screen.findByRole("treeitem", { name: /Old API/i }));
    await screen.findByRole("heading", { name: "Old API" });

    // Switch right rail to Sources tab, then Edit -> menu MUST NOT show "Update replacement page" while editing (P0-1)
    fireEvent.click(await screen.findByRole("button", { name: /1 source/i }));
    await screen.findByRole("region", { name: "Document sources" });

    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    fireEvent.click(screen.getByRole("button", { name: "Page actions" }));
    expect(screen.queryByRole("menuitem", { name: /Update replacement page|Deprecate or supersede/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Page actions" }));

    // P1-3: Change status from deprecated -> stable removes orphaned superseded_by on save
    const statusSelect = await screen.findByLabelText("Page status");
    fireEvent.change(statusSelect, { target: { value: "stable" } });
    const saveBtns = screen.getAllByRole("button", { name: /Save changes/i });
    fireEvent.click(saveBtns[saveBtns.length - 1]);
    await waitFor(() => {
      expect(savedBodies).toHaveLength(1);
      expect(savedBodies[0]).toContain("status: stable");
      expect(savedBodies[0]).not.toContain("superseded_by");
    });

    // P1-8: Open Deprecate modal on New API, verify ArrowDown changes selection and Escape closes modal
    fireEvent.click(await screen.findByRole("treeitem", { name: /New API/i }));
    await screen.findByRole("heading", { name: "New API" });
    fireEvent.click(screen.getByRole("button", { name: "Page actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Deprecate or supersede/i }));
    const dialog = await screen.findByRole("dialog", { name: "Deprecate or supersede page" });
    const radios = within(dialog).getAllByRole("radio");
    expect(radios[0].getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(radios[0], { key: "ArrowDown" });
    expect(radios[1].getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Deprecate or supersede page" })).toBeNull();
    });

    // P1-2: Verify creates kg/log.md (log_updated: true) -> Knowledge Log button appears immediately in Activity & Settings
    fireEvent.click(await screen.findByRole("button", { name: /^Verify$/i }));
    await waitFor(() => {
      expect(screen.getByText("Human-reviewed")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Activity & Settings/i }));
    const healthCard = await screen.findByRole("region", { name: "Knowledge Health" });
    // P1-2: Knowledge Log button is visible without manual reload
    expect(await within(healthCard).findByRole("button", { name: /Knowledge Log/i })).toBeTruthy();
    // P1-6 & P2-2: Truncated health NEVER shows "OKF v0.3 Valid", shows both error & warning badges + truncation notice
    expect(within(healthCard).queryByText("OKF v0.3 Valid")).toBeNull();
    expect(within(healthCard).getByText(/Partial check/i)).toBeTruthy();
    expect(within(healthCard).getByText("1 error")).toBeTruthy();
    expect(within(healthCard).getByText("2 warnings")).toBeTruthy();
    expect(within(healthCard).getByText(/Showing the first 2 issues/i)).toBeTruthy();
    // P1-7 & P2-5: Non-existent path renders no Open button; verify_page renders "Review"
    expect(within(healthCard).queryByRole("button", { name: /^Open$/i })).toBeNull();
    expect(within(healthCard).getByRole("button", { name: /^Review$/i })).toBeTruthy();
  });

  it("supports Phase 4D: Export OKF (.zip) with scope toggle and Import OKF (.zip) with merge/overwrite modes", async () => {
    const docs: Record<string, { content: string; sha256: string }> = {
      "README.md": { content: "# Space Home", sha256: "1".repeat(64) },
      "kg/index.md": { content: '---\nokf_version: "0.3"\ntitle: Knowledge Graph\n---\n', sha256: "2".repeat(64) },
      "kg/entities/project/alpha.md": {
        content: "---\nid: project/alpha\ntype: project\ntitle: Alpha\nstatus: stable\n---\n\nAlpha body.",
        sha256: "3".repeat(64),
      },
    };
    const exportUrls: string[] = [];
    const importUrls: string[] = [];
    const importBodies: unknown[] = [];
    let importedCount = 0;

    const createObjectURLSpy = vi.fn(() => "blob:mock-okf-zip");
    const revokeObjectURLSpy = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { value: createObjectURLSpy, configurable: true, writable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: revokeObjectURLSpy, configurable: true, writable: true });
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const confirmSpy = vi.spyOn(window, "confirm");

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

      if (url.includes("/api/workspace/attached")) {
        return json({ active: "seed", slots: { seed: { repo: null, ref: null, name: "Personal" } } });
      }
      if (url.includes("/api/workspace/active")) {
        return json({
          subject: "7",
          active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" }],
        });
      }
      if (url.includes("/api/workspace/shared")) return json({ memberships: [] });
      if (url.includes("/api/workspace/tree")) return json({ files: Object.keys(docs) });
      if (url.includes("/api/workspace/purpose")) return json({ purpose: "Personal" });
      if (url.includes("/api/workspace/search")) return json({ hits: [] });
      if (url.includes("/api/meetings")) return json({ meetings: [] });
      if (url.includes("/api/workspace/git-remote-status")) return json({ configured: false, remote: null });
      if (url.includes("/api/workspace/git-token")) return json({ set: false, masked: null });
      if (url.includes("/api/workspace/git")) return json({ branch: "main", commits: [], changes: [] });
      if (url.includes("/api/workspace/okf/status")) {
        return json({
          bundle_version: "0.3",
          needs_bundle_upgrade: false,
          writable: true,
          counts: { total_concepts: 1 + importedCount, human_reviewed: 0, machine_confirmed: 0, needs_review: 0, unverified: 1 + importedCount, stale: 0, deprecated: 0, draft: 0 },
          items: [],
          truncated: false,
        });
      }
      if (url.includes("/api/workspace/okf/validate")) {
        return json({
          ok: true,
          bundle_version: "0.3",
          needs_bundle_upgrade: false,
          writable: true,
          files_checked: 2 + importedCount,
          truncated: false,
          issues_truncated: false,
          summary: { errors: 0, warnings: 0, info: 0 },
          issues: [],
        });
      }
      if (url.includes("/api/workspace/okf/export")) {
        exportUrls.push(url);
        return new Response(new Uint8Array([0x50, 0x4b, 0x05, 0x06]), {
          status: 200,
          headers: {
            "Content-Type": "application/zip",
            "Content-Disposition": 'attachment; filename="tina-okf-personal-20261230.zip"',
            "X-OKF-Export-Count": "2",
            "X-OKF-Export-Truncated": "false",
          },
        });
      }
      if (url.includes("/api/workspace/okf/import") && method === "POST") {
        importUrls.push(url);
        importBodies.push(init?.body);
        const isOverwrite = url.includes("mode=overwrite");
        if (isOverwrite) {
          docs["kg/entities/project/alpha.md"] = {
            content: "---\nid: project/alpha\ntype: project\ntitle: Alpha Replaced\nstatus: stable\n---\n\nFresh overwritten body.",
            sha256: "f".repeat(64),
          };
          return json({
            imported: [],
            overwritten: ["kg/entities/project/alpha.md"],
            skipped_existing: [],
            skipped_invalid: [{ path: "kg/entities/project/bad.md", reason: "Missing frontmatter" }],
            skipped_other: 0,
            total_imported: 1,
            mode: "overwrite",
            log_updated: true,
            commit: "imp5678",
            commit_error: null,
          });
        }
        importedCount += 1;
        docs["kg/entities/project/imported-obsidian.md"] = {
          content: "---\nid: project/imported-obsidian\ntype: project\ntitle: Imported Obsidian\n---\n\nImported.",
          sha256: "9".repeat(64),
        };
        return json({
          imported: ["kg/entities/project/imported-obsidian.md"],
          overwritten: [],
          skipped_existing: ["kg/entities/project/alpha.md"],
          skipped_invalid: [],
          skipped_other: 0,
          total_imported: 1,
          mode: "merge",
          log_updated: true,
          commit: "imp1234",
          commit_error: null,
        });
      }
      if (url.includes("/api/workspace/document") || url.includes("/api/workspace/file")) {
        const parsedUrl = new URL(url, "http://localhost");
        const p = parsedUrl.searchParams.get("path") || "README.md";
        const entry = docs[p] ?? { content: "# Missing", sha256: "0".repeat(64) };
        return json({ content: entry.content, sha256: entry.sha256, writable: true });
      }
      return json({});
    });

    const toasts: Array<{ message?: string; tone?: string }> = [];
    const onToast = (e: Event) => {
      const detail = (e as CustomEvent<{ message?: string; tone?: string }>).detail;
      if (detail) toasts.push(detail);
    };
    window.addEventListener("tina:web-toast", onToast);
    try {
      render(<KnowledgeView onAskTina={vi.fn()} initialLayoutMode="classic" />);

      // Open Alpha first so we can prove overwrite import reloads the open document (P0-7)
      fireEvent.click(await screen.findByRole("treeitem", { name: /Alpha/i }));
      await screen.findByRole("heading", { name: "Alpha" });

      fireEvent.click(await screen.findByRole("button", { name: /Activity & Settings/i }));
      const healthCard = await screen.findByRole("region", { name: "Knowledge Health" });

      // 1. Default export hits scope=kg and triggers browser zip download
      fireEvent.click(within(healthCard).getByRole("button", { name: /Export OKF \(\.zip\)/i }));
      await waitFor(() => {
        expect(exportUrls).toHaveLength(1);
        expect(exportUrls[0]).toContain("scope=kg");
        expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
        expect(anchorClickSpy).toHaveBeenCalledTimes(1);
        expect(
          toasts.some(
            (t) => t.tone === "success" && /Exported 2 files as tina-okf-personal-20261230\.zip/i.test(t.message ?? ""),
          ),
        ).toBe(true);
      });

      // 2. Toggle "Include all space pages" -> scope=all
      fireEvent.click(within(healthCard).getByRole("checkbox", { name: /Include all space pages/i }));
      fireEvent.click(within(healthCard).getByRole("button", { name: /Export OKF \(\.zip\)/i }));
      await waitFor(() => {
        expect(exportUrls).toHaveLength(2);
        expect(exportUrls[1]).toContain("scope=all");
      });

      // 3. Import OKF (.zip) in default merge mode -> uploads FormData, refreshes tree, shows summary notice
      const fileInput = within(healthCard).getByLabelText("Import OKF zip bundle") as HTMLInputElement;
      const fakeZip = new File([new Uint8Array([0x50, 0x4b, 0x05, 0x06])], "obsidian-okf.zip", {
        type: "application/zip",
      });
      fireEvent.change(fileInput, { target: { files: [fakeZip] } });

      await waitFor(() => {
        expect(importUrls).toHaveLength(1);
        expect(importUrls[0]).toContain("mode=merge");
        expect(importBodies[0]).toBeInstanceOf(FormData);
        expect(
          toasts.some(
            (t) => t.tone === "success" && /Imported 1 new page\(s\) \(1 already existed\)/i.test(t.message ?? ""),
          ),
        ).toBe(true);
      });

      // 4. P1-10 + P0-7 + P2-4: Overwrite requires inline ConfirmMorph confirmation; cancelling skips POST; confirming overwrites, resets toggle, surfaces invalid detail & reloads open Alpha page
      const overwriteBox = within(healthCard).getByRole("checkbox", { name: /Overwrite existing pages on import/i }) as HTMLInputElement;
      fireEvent.click(overwriteBox);
      expect(overwriteBox.checked).toBe(true);

      fireEvent.change(fileInput, { target: { files: [fakeZip] } });
      const confirmRegion = await within(healthCard).findByRole("region", { name: "Confirm overwrite import" });
      fireEvent.click(within(confirmRegion).getByRole("button", { name: "Cancel" }));
      expect(within(healthCard).queryByRole("region", { name: "Confirm overwrite import" })).toBeNull();
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(importUrls).toHaveLength(1);

      fireEvent.change(fileInput, { target: { files: [fakeZip] } });
      const confirmRegion2 = await within(healthCard).findByRole("region", { name: "Confirm overwrite import" });
      fireEvent.click(within(confirmRegion2).getByTestId("okf-overwrite-import-confirm"));
      await waitFor(() => {
        expect(importUrls).toHaveLength(2);
        expect(importUrls[1]).toContain("mode=overwrite");
        expect(overwriteBox.checked).toBe(false);
        expect(
          toasts.some(
            (t) =>
              t.tone === "success" &&
              /Imported 1 overwritten page\(s\).*bad\.md: Missing frontmatter/i.test(t.message ?? ""),
          ),
        ).toBe(true);
      });

      // Return to Alpha -> open document MUST already show reloaded post-import content (P0-7)
      fireEvent.click(screen.getByRole("treeitem", { name: /Alpha/i }));
      await waitFor(() => {
        expect(screen.getByRole("heading", { name: "Alpha Replaced" })).toBeTruthy();
        expect(screen.getByTestId("mdx-doc").textContent).toContain("Fresh overwritten body.");
      });

      // 5. P2-5: >15 MB file fails client-side and clears previous notice
      fireEvent.click(screen.getByRole("button", { name: /Activity & Settings/i }));
      const healthCard2 = await screen.findByRole("region", { name: "Knowledge Health" });
      const fileInput2 = within(healthCard2).getByLabelText("Import OKF zip bundle") as HTMLInputElement;
      const hugeZip = new File([new Uint8Array([0x50, 0x4b])], "huge.zip", { type: "application/zip" });
      Object.defineProperty(hugeZip, "size", { value: 16 * 1024 * 1024 });
      fireEvent.change(fileInput2, { target: { files: [hugeZip] } });
      await waitFor(() => {
        expect(screen.getByText(/OKF bundle archive exceeds 15 MB limit\./i)).toBeTruthy();
        expect(screen.queryByText(/Imported 1 overwritten/i)).toBeNull();
      });
    } finally {
      window.removeEventListener("tina:web-toast", onToast);
    }
  });

  it("supports Phase 4C: renders Contested decision badge and banner with View sources CTA in KnowledgeView", async () => {
    const docs: Record<string, { content: string; sha256: string }> = {
      "README.md": { content: "# Space Home", sha256: "1".repeat(64) },
      "kg/entities/decision/dec-contested.md": {
        content: [
          "---",
          "id: dec-contested",
          "type: decision",
          "title: Release API v2",
          "status: contested",
          "sources:",
          "  - id: mtg-205",
          "    resource: https://example.com/meeting/205",
          "    title: Teams Sync",
          "---",
          "",
          "Conflicting release schedule notes.",
        ].join("\n"),
        sha256: "5".repeat(64),
      },
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

      if (url.includes("/api/workspace/attached")) {
        return json({ active: "seed", slots: { seed: { repo: null, ref: null, name: "Personal" } } });
      }
      if (url.includes("/api/workspace/active")) {
        return json({
          subject: "7",
          active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" }],
        });
      }
      if (url.includes("/api/workspace/shared")) return json({ memberships: [] });
      if (url.includes("/api/workspace/tree")) return json({ files: Object.keys(docs) });
      if (url.includes("/api/workspace/purpose")) return json({ purpose: "Personal" });
      if (url.includes("/api/workspace/search")) return json({ hits: [] });
      if (url.includes("/api/meetings")) return json({ meetings: [] });
      if (url.includes("/api/workspace/okf/status")) {
        return json({
          bundle_version: "0.3",
          needs_bundle_upgrade: false,
          writable: true,
          counts: { total_concepts: 1, human_reviewed: 0, machine_confirmed: 0, needs_review: 1, unverified: 1, stale: 0, deprecated: 0, draft: 0 },
          items: [],
          truncated: false,
        });
      }
      if (url.includes("/api/workspace/document") || url.includes("/api/workspace/file")) {
        const parsedUrl = new URL(url, "http://localhost");
        const p = parsedUrl.searchParams.get("path") || "README.md";
        const entry = docs[p] ?? { content: "# Missing", sha256: "0".repeat(64) };
        return json({ content: entry.content, sha256: entry.sha256, writable: true });
      }
      return json({});
    });

    render(<KnowledgeView onAskTina={vi.fn()} initialLayoutMode="classic" />);

    fireEvent.click(await screen.findByRole("treeitem", { name: /Dec Contested/i }));
    await screen.findByRole("heading", { name: "Release API v2" });
    expect(screen.getByText("Contested")).toBeTruthy();
    expect(screen.getByText("Contested decision")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View sources" }));
    const docSources = await screen.findByRole("region", { name: "Document sources" });
    expect(within(docSources).getByRole("link", { name: /Teams Sync/i })).toBeTruthy();
  });

  it("supports Phase 4C review regressions: audio/meeting sources, Verify clearing Contested, single View sources CTA, and ?ws=&doc= deep-link boot", async () => {
    // 1. parseOkfMetadata unit assertions for real decision sources & isContested
    const metaContested = parseOkfMetadata(
      [
        "type: decision",
        "status: stable",
        "x-tina-decision-status: contested",
        "sources:",
        "  - id: mtg-101-abcd1234",
        "    resource: /api/transcripts/by-id/101/segments/seg-1/audio",
        "    title: Kickoff",
        "  - id: mtg-205",
        "    resource: /meetings/205",
        "    title: Teams Sync",
        "  - id: bad-1",
        "    resource: /api/transcripts/by-id/101/segments/../evil/audio",
      ].join("\n"),
      "kg/entities/decision/dec-api.md",
    );
    expect(metaContested.isContested).toBe(true);
    expect(metaContested.sources[0].audioUrl).toBe("/api/transcripts/by-id/101/segments/seg-1/audio");
    expect(metaContested.sources[0].meetingId).toBe("101");
    expect(metaContested.sources[1].audioUrl).toBeNull();
    expect(metaContested.sources[1].meetingId).toBe("205");
    expect(metaContested.sources[2].audioUrl).toBeNull();
    expect(metaContested.sources[2].meetingId).toBeNull();

    const metaDeprecated = parseOkfMetadata(
      ["type: decision", "status: deprecated", "x-tina-decision-status: contested"].join("\n"),
      "kg/entities/decision/dec-api.md",
    );
    expect(metaDeprecated.isContested).toBe(false);

    // 2. Real contested decision in KnowledgeView via ?ws=team-eng&doc=kg/entities/decision/dec-team.md deep-link boot
    const prevUrl = window.location.href;
    window.history.replaceState(null, "", "/?nav=knowledge&ws=team-eng&doc=kg%2Fentities%2Fdecision%2Fdec-team.md");

    let verified = false;
    const personalTreeCalls: string[] = [];
    const teamDocPath = "kg/entities/decision/dec-team.md";
    const contestedContent = [
      "---",
      "id: dec-team",
      "type: decision",
      "title: Release API v2",
      "meeting_id: 101",
      "status: contested",
      "x-tina-decision-status: contested",
      "generated:",
      "  by: human:7",
      "  at: '2026-06-01T09:00:00Z'",
      "verified:",
      "  - by: human:7",
      "    at: '2026-06-01T09:00:00Z'",
      "sources:",
      "  - id: mtg-101-abcd1234",
      "    resource: /api/transcripts/by-id/101/segments/seg-1/audio",
      "    title: Kickoff",
      "    description: Chốt release API v2 vào thứ Sáu.",
      "---",
      "",
      "Decision body.",
    ].join("\n");
    const verifiedContent = contestedContent
      .replace("status: contested", "status: stable")
      .replace("x-tina-decision-status: contested", "x-tina-decision-status: decided");

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

      if (url.includes("/api/workspace/attached")) {
        return json({ active: "seed", slots: { seed: { repo: null, ref: null, name: "Personal" } } });
      }
      if (url.includes("/api/workspace/active")) {
        return json({
          subject: "7",
          active: [
            { slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" },
            { slug: "team-eng", repo: null, ref: null, role: "contributor", path: "/w/team-eng", write: true, primary: false, name: "Team Eng" },
          ],
        });
      }
      if (url.includes("/api/workspace/shared")) {
        return json({
          memberships: [{ workspace_id: "team-eng", name: "Team Eng", role: "contributor" }],
        });
      }
      if (url.includes("/api/workspace/tree")) {
        const u = new URL(url, "http://localhost");
        const slug = u.searchParams.get("slug");
        if (!slug) {
          personalTreeCalls.push(url);
          return json({ files: ["README.md"] });
        }
        if (slug === "team-eng") {
          return json({ files: ["README.md", teamDocPath] });
        }
        return json({ files: [] });
      }
      if (url.includes("/api/workspace/purpose")) return json({ purpose: "Team Eng" });
      if (url.includes("/api/workspace/search")) return json({ hits: [] });
      if (url.includes("/api/meetings")) return json({ meetings: [] });
      if (url.includes("/api/workspace/okf/status")) {
        return json({
          bundle_version: "0.3",
          needs_bundle_upgrade: false,
          writable: true,
          counts: { total_concepts: 1, human_reviewed: 1, machine_confirmed: 0, needs_review: verified ? 0 : 1, unverified: 0, stale: 0, contested: verified ? 0 : 1, deprecated: 0, draft: 0 },
          items: [],
          truncated: false,
        });
      }
      if (url.includes("/api/workspace/okf/verify") && init?.method === "POST") {
        verified = true;
        return json({
          path: teamDocPath,
          content: verifiedContent,
          sha256: "6".repeat(64),
          writable: true,
          okf: { trust_tier: "human-reviewed", lifecycle_status: "stable", stale: false },
          log_updated: true,
          commit: "abc1234",
          commit_error: null,
        });
      }
      if (url.includes("/api/workspace/document") || url.includes("/api/workspace/file")) {
        const u = new URL(url, "http://localhost");
        const p = u.searchParams.get("path") || "README.md";
        if (p === teamDocPath) {
          return json({ content: verified ? verifiedContent : contestedContent, sha256: verified ? "6".repeat(64) : "5".repeat(64), writable: true });
        }
        return json({ content: "# Home", sha256: "1".repeat(64), writable: true });
      }
      return json({});
    });

    const onOpenMeeting = vi.fn();
    try {
      render(<KnowledgeView onAskTina={vi.fn()} onOpenMeeting={onOpenMeeting} />);

      // Deep link resolves strictly in team-eng without premature personal tree fetches
      await screen.findByRole("heading", { name: "Release API v2" });
      expect(personalTreeCalls).toHaveLength(0);

      // Single "View sources" button (no duplicate from meetingProvenance) + Deprecate & supersede CTA
      const viewSourceBtns = screen.getAllByRole("button", { name: "View sources" });
      expect(viewSourceBtns).toHaveLength(1);
      expect(screen.getByRole("button", { name: "Deprecate & supersede" })).toBeTruthy();

      // Sources rail renders real audio player AND clickable meeting button
      fireEvent.click(viewSourceBtns[0]);
      const docSources = await screen.findByRole("region", { name: "Document sources" });
      const audioEl = docSources.querySelector("audio");
      expect(audioEl?.getAttribute("src")).toBe("/api/transcripts/by-id/101/segments/seg-1/audio");
      fireEvent.click(within(docSources).getByRole("button", { name: /Kickoff/i }));
      expect(onOpenMeeting).toHaveBeenCalledWith("101");

      // P0-1: Verify button stays visible on a Contested decision even when trustTier is human-reviewed,
      // and clicking Verify clears Contested pill & banner!
      const verifyBtn = screen.getByRole("button", { name: "Verify" });
      fireEvent.click(verifyBtn);
      await waitFor(() => {
        expect(screen.queryByText("Contested decision")).toBeNull();
        expect(screen.queryByText("Contested")).toBeNull();
      });
    } finally {
      window.history.replaceState(null, "", prevUrl);
    }
  });
});
