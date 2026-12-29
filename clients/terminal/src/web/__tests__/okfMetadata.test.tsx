import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { KnowledgeView } from "../KnowledgeView";
import {
  parseDocumentClean,
  parseOkfMetadata,
  parseOkfRfc3339Ms,
  resolveOkfBundlePath,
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

    render(<KnowledgeView onAskTina={vi.fn()} />);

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

    render(<KnowledgeView onAskTina={vi.fn()} />);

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

    render(<KnowledgeView onAskTina={vi.fn()} />);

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
    expect(screen.getByRole("button", { name: /Connections Map/i }).textContent).toContain("3");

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

    render(<KnowledgeView onAskTina={vi.fn()} />);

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
});
