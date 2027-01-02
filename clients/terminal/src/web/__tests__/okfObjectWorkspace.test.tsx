// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { WorkspaceMemoryList, WorkspaceOkfStatus } from "../../surfaces/workspaceApi";
import {
  EMPTY_OKF_FILTERS,
  buildOkfObjectCatalog,
  buildOkfWorkspaceRecords,
  canDropOnBoardColumn,
  computeTableSummary,
  countRecordsBySavedView,
  extractOutgoingRelations,
  filterAndSortRecords,
  getPersonAvatarTone,
  getRecordMonogram,
  getSavedViewsForObject,
  groupRecordsForBoard,
} from "../okf-workspace/okfWorkspaceModel";
import { OkfObjectWorkspace } from "../okf-workspace/OkfObjectWorkspace";
import { OkfRecordDrawer, type OkfPropertyPatch } from "../okf-workspace/OkfRecordDrawer";
import { OkfMemoryInbox } from "../okf-workspace/OkfMemoryInbox";
import {
  clearOkfHoverExcerptCache,
  extractOkfMarkdownExcerpt,
} from "../okf-workspace/OkfHoverCard";
import { OKF_PANEL_BOUNDS } from "../okf-workspace/OkfResizeHandle";
import { KnowledgeView } from "../KnowledgeView";
import { buildNewPageTemplate, parseDocumentClean, renameDocumentTitle, upsertFrontmatterList } from "../knowledgeFriendly";
import { OkfUndoToast, formatOkfUndoLabel, type OkfUndoBatch } from "../okf-workspace/OkfUndoToast";
import { OkfAiEditCard } from "../okf-workspace/OkfAiEditCard";
import { OkfAiInlineEdit } from "../okf-workspace/OkfAiInlineEdit";
import {
  applyDocumentSliceEdit,
  buildWordDiffHunks,
  computeWordDiff,
  extractAiEditProposals,
  resolveDiffWithDecisions,
  selectSentenceAroundCaret,
} from "../okf-workspace/okfAiDiff";
import { KnowledgeDocEditor } from "../KnowledgeDocEditor";
import { detectEditorTrigger } from "../okf-workspace/OkfEditorMenus";
import { MentionInput, serializeMentions, type MentionValue } from "../../ui-kit/arc/mention-input";
import {
  getEnrichPresetsForObject,
  parseEnrichResponse,
  type OkfEnrichRowFn,
} from "../okf-workspace/okfEnrichColumn";
import { promoteWorkspaceMemory, deleteWorkspaceMemory } from "../../surfaces/workspaceApi";

const SAMPLE_OKF_STATUS: WorkspaceOkfStatus = {
  bundle_version: "0.3",
  needs_bundle_upgrade: false,
  writable: true,
  counts: {
    total_concepts: 5,
    human_reviewed: 2,
    machine_confirmed: 0,
    needs_review: 3,
    unverified: 3,
    stale: 1,
    contested: 1,
    deprecated: 1,
    draft: 1,
  },
  counts_by_type: { company: 2, decision: 2, vendor: 1 },
  items: [
    {
      path: "kg/entities/company/acme.md",
      title: "Acme Corp",
      entity_type: "company",
      trust_tier: "human-reviewed",
      lifecycle_status: "stable",
      stale: false,
      stale_malformed: false,
      contested: false,
      verified_before_last_change: false,
      needs_review: false,
      superseded_by: null,
      stale_after: "2027-06-01",
      updated_at: "2026-12-28T10:00:00Z",
      sources_count: 2,
      verified_by: "human/alice",
      generated_by: "tina-agent",
      tags: ["enterprise", "tier-1"],
      properties: { domain: "acme.io", industry: "SaaS", owner: "Alice" },
    },
    {
      path: "kg/entities/company/beta.md",
      title: "Beta Labs",
      entity_type: "company",
      trust_tier: "unverified",
      lifecycle_status: "draft",
      stale: true,
      stale_malformed: false,
      contested: false,
      verified_before_last_change: false,
      needs_review: true,
      superseded_by: null,
      stale_after: "2026-11-01",
      updated_at: "2026-12-20T09:00:00Z",
      sources_count: 1,
      verified_by: null,
      generated_by: "tina-agent",
      tags: ["pilot"],
      properties: { domain: "betalabs.dev", industry: "AI", owner: "Bob" },
    },
    {
      path: "kg/entities/decision/pricing-v2.md",
      title: "Pricing V2 Rollout",
      entity_type: "decision",
      trust_tier: "unverified",
      lifecycle_status: "stable",
      stale: false,
      stale_malformed: false,
      contested: true,
      verified_before_last_change: false,
      needs_review: true,
      superseded_by: null,
      stale_after: "2027-01-15",
      updated_at: "2026-12-29T11:00:00Z",
      sources_count: 3,
      verified_by: null,
      generated_by: "tina-agent",
      tags: ["pricing"],
      properties: { owner: "Carol", "x-tina-decision-status": "contested" },
    },
    {
      path: "kg/entities/decision/pricing-v1.md",
      title: "Pricing V1 Legacy",
      entity_type: "decision",
      trust_tier: "human-reviewed",
      lifecycle_status: "deprecated",
      stale: false,
      stale_malformed: false,
      contested: false,
      verified_before_last_change: false,
      needs_review: false,
      superseded_by: "kg/entities/decision/pricing-v2.md",
      stale_after: null,
      updated_at: "2026-10-01T08:00:00Z",
      sources_count: 1,
      verified_by: "human/alice",
      generated_by: null,
      tags: [],
      properties: { owner: "Alice" },
    },
    {
      path: "kg/entities/vendor/floci-cloud.md",
      title: "Floci Cloud",
      entity_type: "vendor",
      trust_tier: "unverified",
      lifecycle_status: "stable",
      stale: false,
      stale_malformed: false,
      contested: false,
      verified_before_last_change: false,
      needs_review: true,
      superseded_by: null,
      stale_after: "2027-03-01",
      updated_at: "2026-12-25T15:00:00Z",
      sources_count: 0,
      verified_by: null,
      generated_by: "tina-agent",
      tags: ["infra"],
      properties: { owner: "Ops" },
    },
  ],
  truncated: false,
};

const SAMPLE_FILES = [
  "kg/index.md",
  "kg/log.md",
  "CLAUDE.md",
  "kg/entities/company/acme.md",
  "kg/entities/company/beta.md",
  "kg/entities/decision/pricing-v2.md",
  "kg/entities/decision/pricing-v1.md",
  "kg/entities/vendor/floci-cloud.md",
  "notes/q4-kickoff.md",
];

describe("okfWorkspaceModel (Phase 2 pure model)", () => {
  it("merges OKF items + plain workspace notes, skips reserved/system files, and discovers custom Objects", () => {
    const records = buildOkfWorkspaceRecords(SAMPLE_OKF_STATUS, SAMPLE_FILES);
    expect(records.map((r) => r.path).sort()).toEqual([
      "kg/entities/company/acme.md",
      "kg/entities/company/beta.md",
      "kg/entities/decision/pricing-v1.md",
      "kg/entities/decision/pricing-v2.md",
      "kg/entities/vendor/floci-cloud.md",
      "notes/q4-kickoff.md",
    ]);

    const catalog = buildOkfObjectCatalog(records);
    expect(catalog.counts.all).toBe(6);
    expect(catalog.counts.company).toBe(2);
    expect(catalog.counts.decision).toBe(2);
    expect(catalog.counts.vendor).toBe(1);
    expect(catalog.counts.note).toBe(1);
    expect(catalog.needsReviewCount).toBe(3);

    const vendorObj = catalog.objects.find((o) => o.id === "vendor");
    expect(vendorObj).toBeDefined();
    expect(vendorObj?.label).toBe("Vendors");
    expect(vendorObj?.isCustom).toBe(true);
  });

  it("reconciles filtered totals, keeps null stale_after at bottom, and balances Kanban column counts", () => {
    const records = buildOkfWorkspaceRecords(SAMPLE_OKF_STATUS, SAMPLE_FILES);
    const filtered = filterAndSortRecords(records, {
      objectId: "company",
      query: "beta",
      filters: EMPTY_OKF_FILTERS,
      sort: { field: "stale_after", dir: "asc" },
    });
    expect(filtered.totalInObject).toBe(2);
    expect(filtered.matchedCount).toBe(1);
    expect(filtered.rows[0].title).toBe("Beta Labs");

    const decisionsSorted = filterAndSortRecords(records, {
      objectId: "decision",
      query: "",
      filters: EMPTY_OKF_FILTERS,
      sort: { field: "stale_after", dir: "asc" },
    });
    expect(decisionsSorted.rows.map((r) => r.path)).toEqual([
      "kg/entities/decision/pricing-v2.md",
      "kg/entities/decision/pricing-v1.md",
    ]);

    const allRows = filterAndSortRecords(records, {
      objectId: "all",
      query: "",
      filters: EMPTY_OKF_FILTERS,
      sort: { field: "updated", dir: "desc" },
    }).rows;
    const cols = groupRecordsForBoard(allRows);
    const sumCols = cols.reduce((acc, c) => acc + c.rows.length, 0);
    expect(sumCols).toBe(allRows.length);
    expect(cols.find((c) => c.id === "contested")?.rows.map((r) => r.path)).toEqual([
      "kg/entities/decision/pricing-v2.md",
    ]);
    expect(cols.find((c) => c.id === "deprecated")?.rows.map((r) => r.path)).toEqual([
      "kg/entities/decision/pricing-v1.md",
    ]);
  });
});

describe("OkfObjectWorkspace (Phase 2 Twenty-style UI)", () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("navigates Objects (including custom Vendors), switches Saved Views, reconciles counts, and toggles Table/Board + Columns", () => {
    const onOpenRecord = vi.fn();
    const onQuickVerify = vi.fn();
    render(
      <OkfObjectWorkspace
        workspaceKey="personal"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        memoryTopicCount={3}
        onOpenRecord={onOpenRecord}
        onQuickVerify={onQuickVerify}
      />,
    );

    // Custom Object `Vendors` and `Memory Inbox` count badge render in sidebar
    expect(screen.getByTestId("okf-nav-object-vendor").textContent).toContain("Vendors");
    expect(screen.getByTestId("okf-nav-object-memory").textContent).toContain("3");

    // Switch to Companies -> shows Domain / Industry / Owner columns
    fireEvent.click(screen.getByTestId("okf-nav-object-company"));
    expect(screen.getByTestId("okf-reconciled-count").textContent).toContain("2 records");
    const table = screen.getByTestId("okf-object-table");
    expect(within(table).getByText("acme.io")).toBeTruthy();
    expect(within(table).getByText("betalabs.dev")).toBeTruthy();

    // Filter with search -> count reconciles to `Showing 1 of 2`
    fireEvent.change(screen.getByTestId("okf-table-search"), { target: { value: "acme" } });
    expect(screen.getByTestId("okf-reconciled-count").textContent).toContain("Showing 1 of 2");
    fireEvent.click(screen.getByTestId("okf-reset-filters"));
    expect(screen.getByTestId("okf-reconciled-count").textContent).toContain("2 records");

    // Enable optional `Sources` column via Columns popover
    fireEvent.click(screen.getByTestId("okf-columns-btn"));
    const sourcesCheckbox = screen.getByLabelText("Sources") as HTMLInputElement;
    expect(sourcesCheckbox.checked).toBe(false);
    fireEvent.click(sourcesCheckbox);
    expect(screen.getByTestId("okf-col-sort-sources")).toBeTruthy();

    // Click row -> opens record
    fireEvent.click(screen.getByTestId("okf-row-kg/entities/company/acme.md"));
    expect(onOpenRecord).toHaveBeenCalledWith("kg/entities/company/acme.md");

    // Switch to Decisions -> use Saved View `Contested` -> then switch to Board & quick-verify
    fireEvent.click(screen.getByTestId("okf-nav-object-decision"));
    fireEvent.click(screen.getByTestId("okf-view-switcher"));
    fireEvent.click(screen.getByTestId("okf-saved-view-contested"));
    expect(screen.getByTestId("okf-reconciled-count").textContent).toContain("Showing 1 of 2");

    fireEvent.click(screen.getByTestId("okf-layout-board"));
    expect(screen.getByTestId("okf-object-board")).toBeTruthy();
    expect(screen.getByTestId("okf-board-count-contested").textContent).toBe("1");
    fireEvent.click(screen.getByTestId("okf-board-verify-kg/entities/decision/pricing-v2.md"));
    expect(onQuickVerify).toHaveBeenCalledWith("kg/entities/decision/pricing-v2.md");
  });

  it("supports multi-row selection, excludes deprecated records from Bulk Verify, and prunes hidden selections on filter", () => {
    const onBulkVerify = vi.fn();
    render(
      <OkfObjectWorkspace
        workspaceKey="personal"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
        onBulkVerify={onBulkVerify}
      />,
    );

    // Go to Decisions (1 contested + 1 deprecated)
    fireEvent.click(screen.getByTestId("okf-nav-object-decision"));
    fireEvent.click(screen.getByTestId("okf-select-all"));
    const bulkBar = screen.getByTestId("okf-bulk-bar");
    expect(bulkBar.textContent).toContain("2 selected");
    expect(screen.getByTestId("okf-bulk-verify").textContent).toContain("Verify (1)");

    fireEvent.click(screen.getByTestId("okf-bulk-verify"));
    expect(onBulkVerify).toHaveBeenCalledWith(["kg/entities/decision/pricing-v2.md"]);

    // Filtering out pricing-v1 prunes it from active selection automatically
    fireEvent.change(screen.getByTestId("okf-table-search"), { target: { value: "Rollout" } });
    expect(screen.getByTestId("okf-bulk-bar").textContent).toContain("1 selected");
  });
});

describe("OkfRecordDrawer & OkfMemoryInbox (Phase 3)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
  });

  it("renders OkfRecordDrawer properties, Sources (including tina-memory://), History, Verify, Expand, and Escape close", () => {
    const onVerify = vi.fn();
    const onExpand = vi.fn();
    const onClose = vi.fn();
    const onNav = vi.fn();
    const content = [
      "---",
      "type: decision",
      "id: decision/pricing-v2",
      "title: Pricing V2 Rollout",
      "status: contested",
      "stale_after: 2020-01-01",
      "owner: Carol",
      "generated:",
      "  by: tina-agent/strands-memory-bridge",
      "  at: 2026-12-28T10:00:00Z",
      "sources:",
      "  - resource: tina-memory://workspace-memory/team-conventions.md",
      "    title: Team conventions (Strands Memory)",
      "  - resource: https://example.com/pricing",
      "    title: Pricing Spec",
      "  - resource: /entities/company/acme.md",
      "    title: Acme Corp",
      "---",
      "",
      "# Pricing V2 Rollout",
      "",
      "Adopt tiered pricing in Q1.",
    ].join("\n");

    render(
      <OkfRecordDrawer
        path="kg/entities/decision/pricing-v2.md"
        content={content}
        loading={false}
        writable={true}
        editing={false}
        draft={content}
        saveBusy={false}
        verifyBusy={false}
        devView={false}
        commitOnSave={true}
        commitMsg=""
        files={["kg/entities/decision/pricing-v2.md", "kg/entities/company/acme.md"]}
        resolveTitle={(p) => p}
        onDraftChange={vi.fn()}
        onCommitOnSaveChange={vi.fn()}
        onCommitMsgChange={vi.fn()}
        onStartEdit={vi.fn()}
        onSaveEdit={vi.fn()}
        onCancelEdit={vi.fn()}
        onVerify={onVerify}
        onOpenSupersede={vi.fn()}
        onExpandFullPage={onExpand}
        onClose={onClose}
        onNavigateDoc={onNav}
      />,
    );

    const drawer = screen.getByTestId("okf-record-drawer");
    expect(drawer.textContent).toContain("Pricing V2 Rollout");
    expect(drawer.textContent).toContain("Contested");
    expect(drawer.textContent).toContain("Stale");
    expect(drawer.textContent).toContain("Carol");

    // Verify button works
    fireEvent.click(screen.getByTestId("okf-drawer-verify"));
    expect(onVerify).toHaveBeenCalledTimes(1);

    // Sources tab renders tina-memory:// cleanly (no external link), safe https link, and bundle jump
    fireEvent.click(screen.getByTestId("okf-drawer-tab-sources"));
    const sourcesBox = screen.getByTestId("okf-drawer-sources");
    expect(sourcesBox.textContent).toContain("Team conventions (Strands Memory)");
    expect(within(sourcesBox).getByRole("link", { name: /Pricing Spec/i }).getAttribute("href")).toBe(
      "https://example.com/pricing",
    );
    fireEvent.click(within(sourcesBox).getByRole("button", { name: /Acme Corp/i }));
    expect(onNav).toHaveBeenCalledWith({ path: "kg/entities/company/acme.md" });

    // History tab renders generated provenance
    fireEvent.click(screen.getByTestId("okf-drawer-tab-history"));
    expect(screen.getByTestId("okf-drawer-history").textContent).toContain("tina-agent/strands-memory-bridge");

    // Full page expand & Escape close
    fireEvent.click(screen.getByTestId("okf-drawer-expand"));
    expect(onExpand).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("supports OkfMemoryInbox private-only fallback on shared spaces, 1-click Promote, and 2-step Delete", async () => {
    const memoryList: WorkspaceMemoryList = {
      available: true,
      store_scope: "_system",
      total_topics: 2,
      total_bullets: 3,
      truncated: false,
      topics: [
        {
          topic: "team-conventions",
          title: "Team conventions",
          bullets: ["Every PR passes 14 gates.", "Tag releases on Fridays."],
          bullet_count: 2,
          updated_at: "2026-12-30T10:00:00Z",
          private_only: false,
          source_uri: "tina-memory://workspace-memory/team-conventions.md",
        },
        {
          topic: "user-preferences",
          title: "User preferences",
          bullets: ["Prefer concise Vietnamese bullet points."],
          bullet_count: 1,
          updated_at: "2026-12-29T10:00:00Z",
          private_only: true,
          source_uri: "tina-memory://workspace-memory/user-preferences.md",
        },
      ],
    };

    const postedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        postedBodies.push({ url, body });
        if (url.includes("/api/workspace/okf/memory-promote")) {
          return new Response(
            JSON.stringify({
              promoted: true,
              workspace: body.slug ? String(body.slug) : "personal",
              path: "kg/entities/decision/pr-gates.md",
              title: String(body.title ?? "PR Gates"),
              concept_type: String(body.concept_type ?? "decision"),
              trust_tier: "unverified",
              lifecycle_status: "draft",
              stale_after: "2027-03-30",
              bullets_promoted: Array.isArray(body.bullets) ? body.bullets.length : 1,
              archived_from_memory: Boolean(body.archive_from_memory),
              archive_error: null,
              remaining_bullets: 0,
              log_updated: true,
              commit: "abc123",
              commit_error: null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ topic: String(body.topic), deleted_topic: true, removed_bullets: 1, remaining_bullets: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    const onPromoted = vi.fn();
    const onOpenPromoted = vi.fn();
    const onRefresh = vi.fn();

    render(
      <OkfMemoryInbox
        memoryData={memoryList}
        loading={false}
        targetWorkspaceSlug="eng-team"
        targetWorkspaceName="Engineering Team"
        targetWorkspaceIsShared={true}
        targetWorkspaceWritable={true}
        onRefresh={onRefresh}
        onPromoted={onPromoted}
        onOpenPromotedDoc={onOpenPromoted}
      />,
    );

    expect(screen.getByTestId("okf-memory-count").textContent).toContain("2 topics · 3 facts");
    expect(screen.getByText("Save as draft page")).toBeTruthy();
    expect(screen.queryByText(/Strands|OKF v0\.3|stale_after/i)).toBeNull();

    // Switching to private-only `user-preferences` on a shared workspace automatically targets My Space (slug: null)!
    fireEvent.click(screen.getByTestId("okf-memory-topic-user-preferences"));
    expect(screen.getByTestId("okf-memory-private-notice")).toBeTruthy();

    fireEvent.change(screen.getByTestId("okf-memory-promote-type"), { target: { value: "decision" } });
    fireEvent.click(screen.getByTestId("okf-memory-promote-submit"));

    await waitFor(() => {
      expect(screen.getByTestId("okf-memory-promoted-banner")).toBeTruthy();
    });
    expect(postedBodies[0].url).toContain("/api/workspace/okf/memory-promote");
    expect(postedBodies[0].body.slug).toBeUndefined();
    expect(postedBodies[0].body.concept_type).toBe("decision");
    expect(postedBodies[0].body.archive_from_memory).toBe(true);
    expect(onPromoted).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("okf-memory-open-promoted"));
    expect(onOpenPromoted).toHaveBeenCalledWith("kg/entities/decision/pr-gates.md", true);

    // 2-step delete topic
    fireEvent.click(screen.getByTestId("okf-memory-delete-topic"));
    fireEvent.click(screen.getByTestId("okf-memory-confirm-delete"));
    await waitFor(() => {
      expect(onRefresh).toHaveBeenCalledTimes(1);
    });
    expect(postedBodies[1].url).toContain("/api/workspace/okf/memory-delete");
  });

  it("mounts Twenty-style OkfObjectWorkspace by default inside KnowledgeView and opens OkfRecordDrawer on row click", async () => {
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/workspace/attached")) return json({ active: null, slots: {} });
        if (url.includes("/api/workspace/active")) {
          return json({
            subject: "7",
            active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" }],
          });
        }
        if (url.includes("/api/workspace/shared")) return json({ memberships: [] });
        if (url.includes("/api/workspace/tree")) return json({ files: SAMPLE_FILES });
        if (url.includes("/api/workspace/okf/status")) return json(SAMPLE_OKF_STATUS);
        if (url.includes("/api/workspace/okf/memory")) {
          return json({
            available: true,
            store_scope: "_system",
            total_topics: 1,
            total_bullets: 1,
            truncated: false,
            topics: [
              {
                topic: "team-conventions",
                title: "Team conventions",
                bullets: ["Run static gates."],
                bullet_count: 1,
                updated_at: "2026-12-30T10:00:00Z",
                private_only: false,
                source_uri: "tina-memory://workspace-memory/team-conventions.md",
              },
            ],
          });
        }
        if (url.includes("/api/workspace/document")) {
          return json({
            content: "---\ntype: company\nid: company/acme\ntitle: Acme Corp\ndomain: acme.io\n---\n\n# Acme Corp\n\nEnterprise customer.",
            sha256: "b".repeat(64),
            writable: true,
          });
        }
        if (url.includes("/api/workspace/purpose")) return json({ purpose: "Personal" });
        if (url.includes("/api/meetings")) return json({ meetings: [] });
        return json({});
      }),
    );

    render(<KnowledgeView onAskTina={vi.fn()} />);

    // Default KnowledgeView lands directly in Twenty-style Object Workspace!
    expect(await screen.findByTestId("okf-object-workspace")).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByTestId("okf-nav-object-memory").textContent).toContain("1");
    });

    // Click Companies -> click Acme Corp -> Slide-over OkfRecordDrawer opens!
    fireEvent.click(screen.getByTestId("okf-nav-object-company"));
    fireEvent.click(await screen.findByTestId("okf-row-kg/entities/company/acme.md"));
    const drawer = await screen.findByTestId("okf-record-drawer");
    await waitFor(() => {
      expect(drawer.textContent).toContain("Enterprise customer.");
    });

    // Switch to Memory Inbox right from the Twenty sidebar
    fireEvent.click(screen.getByTestId("okf-nav-object-memory"));
    expect(await screen.findByTestId("okf-memory-inbox")).toBeTruthy();
    expect(screen.getByTestId("okf-memory-topic-team-conventions")).toBeTruthy();
  });

  it("regression (P0/P1/P2 review): Needs Review zero-filter count, custom entity template, modal-safe Escape, Board a11y, custom Object reset, read-only Memory fallback, Arrow keys & API validation", async () => {
    // P0-3: Custom entity template generates valid kg/entities/<custom>/<slug>.md frontmatter
    const customTpl = buildNewPageTemplate("wiki", "Floci Cloud", "vendor");
    expect(customTpl.path).toBe("kg/entities/vendor/floci-cloud.md");
    expect(customTpl.content).toContain("type: vendor");
    expect(customTpl.content).toContain("id: vendor/floci-cloud");

    // P0-3 + P1-4 + P1-5 + P2-3: Needs Review has 0 active filters at rest, no nested interactive Board buttons,
    // ArrowDown moves table row focus, and removing a custom Object resets activeObjectId cleanly.
    const { rerender } = render(
      <OkfObjectWorkspace
        workspaceKey="ws-1"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
        onQuickVerify={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("okf-nav-object-needs_review"));
    expect(screen.getByTestId("okf-reconciled-count").textContent).toBe("3 records");
    expect(screen.queryByTestId("okf-reset-filters")).toBeNull();

    // P2-3: ArrowDown moves focus from row 0 to row 1
    const rows = screen.getByTestId("okf-object-table").querySelectorAll("tbody tr");
    expect(rows.length).toBeGreaterThanOrEqual(2);
    (rows[0] as HTMLElement).focus();
    fireEvent.keyDown(rows[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[1]);

    // P1-4: Board card buttons are NOT nested inside another button / role="button"
    fireEvent.click(screen.getByTestId("okf-layout-board"));
    const verifyBtn = screen.getByTestId("okf-board-verify-kg/entities/decision/pricing-v2.md");
    expect(verifyBtn.closest('[role="button"]')).toBeNull();
    expect(verifyBtn.parentElement?.closest("button")).toBeNull();

    // P1-5: Switch to custom `vendor`, then rerender with a space that has no `vendor` -> resets to All Knowledge
    fireEvent.click(screen.getByTestId("okf-nav-object-vendor"));
    expect(screen.getByRole("heading", { name: "Vendors" })).toBeTruthy();
    rerender(
      <OkfObjectWorkspace
        workspaceKey="ws-2"
        okfStatus={{ ...SAMPLE_OKF_STATUS, items: SAMPLE_OKF_STATUS.items.filter((i) => i.entity_type !== "vendor") }}
        workspaceFiles={SAMPLE_FILES.filter((f) => !f.includes("vendor"))}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "All Knowledge" })).toBeTruthy();
    });

    cleanup();

    // P1-3: Escape does NOT close OkfRecordDrawer while a modal dialog is open above it
    const onDrawerClose = vi.fn();
    render(
      <div>
        <OkfRecordDrawer
          path="kg/entities/company/acme.md"
          content="---\ntype: company\nid: company/acme\ntitle: Acme Corp\n---\nBody."
          loading={false}
          writable={true}
          editing={false}
          draft=""
          saveBusy={false}
          verifyBusy={false}
          devView={false}
          commitOnSave={true}
          commitMsg=""
          files={SAMPLE_FILES}
          resolveTitle={(p) => p}
          onDraftChange={vi.fn()}
          onCommitOnSaveChange={vi.fn()}
          onCommitMsgChange={vi.fn()}
          onStartEdit={vi.fn()}
          onSaveEdit={vi.fn()}
          onCancelEdit={vi.fn()}
          onVerify={vi.fn()}
          onOpenSupersede={vi.fn()}
          onExpandFullPage={vi.fn()}
          onClose={onDrawerClose}
          onNavigateDoc={vi.fn()}
        />
        <div role="dialog" aria-modal="true">Modal open</div>
      </div>,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onDrawerClose).not.toHaveBeenCalled();

    cleanup();

    // P1-7: Read-only space falls back to My Space (private) in Memory Inbox so Promote stays usable
    render(
      <OkfMemoryInbox
        memoryData={{
          available: true,
          store_scope: "_system",
          total_topics: 1,
          total_bullets: 1,
          truncated: false,
          topics: [{
            topic: "team-conventions",
            title: "Team conventions",
            bullets: ["Always run gates."],
            bullet_count: 1,
            updated_at: "2026-12-30T10:00:00Z",
            private_only: false,
            source_uri: "tina-memory://workspace-memory/team-conventions.md",
          }],
        }}
        loading={false}
        targetWorkspaceSlug="_global"
        targetWorkspaceName="Templates & Guides"
        targetWorkspaceIsShared={false}
        targetWorkspaceWritable={false}
        onRefresh={vi.fn()}
        onPromoted={vi.fn()}
      />,
    );
    expect(screen.getByTestId("okf-memory-private-notice").textContent).toContain("read-only");
    expect((screen.getByTestId("okf-memory-promote-submit") as HTMLButtonElement).disabled).toBe(false);

    // P2-2: Malformed server JSON payloads rejected with ApiError
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ unexpected: true }), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    await expect(promoteWorkspaceMemory({ topic: "team-conventions" })).rejects.toThrow(/Malformed memory promotion/);
    await expect(deleteWorkspaceMemory({ topic: "team-conventions" })).rejects.toThrow(/Malformed memory deletion/);
  });

  it("regression (Round 2 review): hydrates persisted layout on mount, renders staleMalformed warning, hides redundant Needs Review option, and displays error/notice alerts in Object Workspace", async () => {
    // P1-1: Seed persisted Board layout for `all` before mount -> must hydrate immediately on mount!
    window.localStorage.setItem(
      "tina.okfWorkspace.prefs.v1",
      JSON.stringify({ all: { viewId: "lifecycle-board", layout: "board" } }),
    );
    const malformedStatus: WorkspaceOkfStatus = {
      ...SAMPLE_OKF_STATUS,
      items: [
        {
          ...SAMPLE_OKF_STATUS.items[0],
          stale_after: "not-a-date",
          stale_malformed: true,
        },
      ],
    };

    render(
      <OkfObjectWorkspace
        workspaceKey="ws-r2"
        okfStatus={malformedStatus}
        workspaceFiles={["kg/entities/company/acme.md"]}
        writable={true}
        activeRecordPath={null}
        alertBannerSlot={<div role="status" data-testid="r2-alert-slot">Verified Acme Corp.</div>}
        onOpenRecord={vi.fn()}
      />,
    );

    // P0-2: Alert banner slot renders visibly inside Object Workspace
    expect(screen.getByTestId("r2-alert-slot").textContent).toContain("Verified Acme Corp.");

    // P1-1: Hydrated Board layout directly on initial mount!
    expect(screen.getByTestId("okf-object-board")).toBeTruthy();

    // P1-3: Switch back to Table -> staleMalformed displays explicit "Invalid date" warning
    fireEvent.click(screen.getByTestId("okf-layout-table"));
    expect(screen.getByTestId("okf-object-table").textContent).toContain("Invalid date");

    // P2-1: Switch to Needs Review -> FilterMenu review step omits redundant `needs_review` option
    fireEvent.click(screen.getByTestId("okf-nav-object-needs_review"));
    fireEvent.click(screen.getByTestId("okf-filter-btn"));
    fireEvent.click(screen.getByTestId("okf-filter-field-review"));
    expect(screen.queryByTestId("okf-filter-opt-review-needs_review")).toBeNull();
    expect(screen.getByTestId("okf-filter-opt-review-stale")).toBeTruthy();
    expect(screen.getByTestId("okf-filter-opt-review-contested")).toBeTruthy();
  });

  it("regression (Round 3 review): 2-step bulk deprecate, verified-row exclusion, async clear, drawer/board staleMalformed + overdue quick-verify, sidebar classic toggle, and KnowledgeView Object preservation", async () => {
    const onBulkDeprecate = vi.fn(async (_paths: readonly string[]) => {});
    const onBulkVerify = vi.fn(async (_paths: readonly string[]) => {});
    const onQuickVerify = vi.fn();

    // Overdue human-reviewed item + fresh human-reviewed item + malformed stale item
    const r3Status: WorkspaceOkfStatus = {
      ...SAMPLE_OKF_STATUS,
      items: [
        SAMPLE_OKF_STATUS.items[0], // human-reviewed, fresh (Acme Corp)
        {
          ...SAMPLE_OKF_STATUS.items[1], // overdue human-reviewed (Beta Labs)
          trust_tier: "human-reviewed",
          lifecycle_status: "stable",
          stale: true,
          stale_malformed: false,
          stale_after: "2020-01-01",
        },
        {
          ...SAMPLE_OKF_STATUS.items[4], // malformed stale_after (Floci Cloud)
          entity_type: "company",
          path: "kg/entities/company/floci.md",
          stale: true,
          stale_malformed: true,
          stale_after: "bad-date",
        },
      ],
    };

    render(
      <OkfObjectWorkspace
        workspaceKey="ws-r3"
        okfStatus={r3Status}
        workspaceFiles={[
          "kg/entities/company/acme.md",
          "kg/entities/company/beta.md",
          "kg/entities/company/floci.md",
        ]}
        writable={true}
        compactDrawer={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
        onBulkVerify={onBulkVerify}
        onBulkDeprecate={onBulkDeprecate}
        onQuickVerify={onQuickVerify}
        onToggleDevView={vi.fn()}
      />,
    );

    // P2-3: Classic file tree toggle does not carry mismatched aria-pressed
    expect(screen.getByTestId("okf-nav-dev-toggle").getAttribute("aria-pressed")).toBeNull();
    // P1-1: compactDrawer class applied when Copilot is open
    expect(screen.getByTestId("okf-object-workspace").className).toContain("workspaceCompactDrawer");

    // P1-5: Select all 3 companies -> Verify excludes already fresh human-reviewed Acme (only 2 need verify),
    // while Deprecate requires 2-step confirmation before invoking onBulkDeprecate!
    fireEvent.click(screen.getByTestId("okf-nav-object-company"));
    fireEvent.click(screen.getByTestId("okf-select-all"));
    expect(screen.getByTestId("okf-bulk-verify").textContent).toContain("Verify (2)");
    fireEvent.click(screen.getByTestId("okf-bulk-deprecate"));
    expect(onBulkDeprecate).not.toHaveBeenCalled();
    expect(screen.getByTestId("okf-bulk-confirm-deprecate")).toBeTruthy();
    fireEvent.click(screen.getByTestId("okf-bulk-confirm-deprecate"));
    expect(onBulkDeprecate).toHaveBeenCalledTimes(1);
    expect(onBulkDeprecate.mock.calls[0][0]).toHaveLength(3);

    // Async bulk completion clears selection automatically
    await waitFor(() => {
      expect(screen.queryByTestId("okf-bulk-bar")).toBeNull();
    });

    // P2-1 (Board): Overdue human-reviewed Beta Labs exposes quick-verify & malformed Floci displays Invalid review date
    fireEvent.click(screen.getByTestId("okf-layout-board"));
    fireEvent.click(screen.getByTestId("okf-board-verify-kg/entities/company/beta.md"));
    expect(onQuickVerify).toHaveBeenCalledWith("kg/entities/company/beta.md");
    expect(screen.getByTestId("okf-object-board").textContent).toContain("Invalid review date");

    cleanup();

    // P2-1 (Drawer): Malformed non-scalar stale_after (staleAfter === null, staleMalformed === true) still shows Invalid date
    render(
      <OkfRecordDrawer
        path="kg/entities/company/floci.md"
        content={"---\ntype: company\nid: company/floci\ntitle: Floci\nstale_after:\n  - 2026-01-01\n---\nBody."}
        loading={false}
        writable={true}
        editing={false}
        draft=""
        saveBusy={false}
        verifyBusy={false}
        devView={false}
        commitOnSave={true}
        commitMsg=""
        files={["kg/entities/company/floci.md"]}
        resolveTitle={(p) => p}
        onDraftChange={vi.fn()}
        onCommitOnSaveChange={vi.fn()}
        onCommitMsgChange={vi.fn()}
        onStartEdit={vi.fn()}
        onSaveEdit={vi.fn()}
        onCancelEdit={vi.fn()}
        onVerify={vi.fn()}
        onOpenSupersede={vi.fn()}
        onExpandFullPage={vi.fn()}
        onClose={vi.fn()}
        onNavigateDoc={vi.fn()}
      />,
    );
    expect(screen.getByTestId("okf-record-drawer").textContent).toContain("Invalid date");

    cleanup();
    window.localStorage.clear();

    // P1-4 + P1-3: KnowledgeView preserves activeObjectId across Full page -> Objects round-trip
    // and never renders OkfRecordDrawer on uploaded non-Markdown files
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/workspace/attached")) return json({ active: null, slots: {} });
        if (url.includes("/api/workspace/active")) {
          return json({
            subject: "7",
            active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" }],
          });
        }
        if (url.includes("/api/workspace/shared")) return json({ memberships: [] });
        if (url.includes("/api/workspace/tree")) return json({ files: [...SAMPLE_FILES, "uploads/spec.pdf"] });
        if (url.includes("/api/workspace/okf/status")) return json(SAMPLE_OKF_STATUS);
        if (url.includes("/api/workspace/okf/memory")) {
          return json({ available: true, store_scope: "_system", total_topics: 0, total_bullets: 0, truncated: false, topics: [] });
        }
        if (url.includes("/api/workspace/document")) {
          return json({
            content: "---\ntype: company\nid: company/acme\ntitle: Acme Corp\n---\n\n# Acme Corp\n\nBody.",
            sha256: "c".repeat(64),
            writable: true,
          });
        }
        if (url.includes("/api/workspace/purpose")) return json({ purpose: "Personal" });
        if (url.includes("/api/meetings")) return json({ meetings: [] });
        return json({});
      }),
    );

    render(<KnowledgeView onAskTina={vi.fn()} />);
    expect(await screen.findByTestId("okf-object-workspace")).toBeTruthy();

    // Pick Companies -> open Acme -> expand to Full page -> return via Objects -> still on Companies!
    fireEvent.click(screen.getByTestId("okf-nav-object-company"));
    fireEvent.click(await screen.findByTestId("okf-row-kg/entities/company/acme.md"));
    expect(await screen.findByTestId("okf-record-drawer")).toBeTruthy();
    fireEvent.click(screen.getByTestId("okf-drawer-expand"));
    const backBtn = await screen.findByTestId("knowledge-back-to-objects");
    fireEvent.click(backBtn);
    expect(await screen.findByTestId("okf-object-workspace")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Companies" })).toBeTruthy();

    cleanup();
    window.localStorage.clear();

    // P1-3: Deep-linking to an uploaded PDF starts in Full page; clicking Objects clears binary selectedPath (never opens OkfRecordDrawer on PDF)
    render(<KnowledgeView onAskTina={vi.fn()} initialTarget={{ doc: "uploads/spec.pdf" }} />);
    const backFromPdf = await screen.findByTestId("knowledge-back-to-objects");
    fireEvent.click(backFromPdf);
    expect(await screen.findByTestId("okf-object-workspace")).toBeTruthy();
    expect(screen.queryByTestId("okf-record-drawer")).toBeNull();
  });

  it("regression (Round 4 live Orca taste audit): Filter/Sort popovers with active filter chips, non-nested <section>, and keyboard focus return on drawer close", () => {
    const onOpenRecord = vi.fn();
    const { rerender, container } = render(
      <OkfObjectWorkspace
        workspaceKey="ws-r4"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={onOpenRecord}
      />,
    );

    // V-P1-2: Uses <section> instead of nested <main>
    expect(container.querySelector("main")).toBeNull();
    expect(container.querySelector("section[aria-label='All Knowledge workspace']")).toBeTruthy();

    // V-P0-2: Open FilterMenu -> drill into Trust tier -> pick Human-reviewed -> active chip renders & removes cleanly
    fireEvent.click(screen.getByTestId("okf-filter-btn"));
    fireEvent.click(screen.getByTestId("okf-filter-field-trust"));
    fireEvent.click(screen.getByTestId("okf-filter-opt-trust-human-reviewed"));
    expect(screen.getByTestId("okf-filter-btn").textContent).toContain("Filter · 1");
    const chip = screen.getByTestId("okf-active-chip-trust");
    expect(chip.textContent).toContain("Trust: Human-reviewed");
    fireEvent.click(within(chip).getByRole("button", { name: /Remove/i }));
    expect(screen.queryByTestId("okf-active-chip-trust")).toBeNull();

    // V-P0-2: Sort popover updates field & direction
    fireEvent.click(screen.getByTestId("okf-sort-btn"));
    fireEvent.click(screen.getByTestId("okf-sort-opt-name"));
    expect(screen.getByTestId("okf-sort-btn").textContent).toContain("Sort: Name");

    // V-P1-2: Keyboard focus returns to triggering row when Record Drawer closes
    const acmeRow = screen.getByTestId("okf-row-kg/entities/company/acme.md");
    acmeRow.focus();
    fireEvent.keyDown(acmeRow, { key: "Enter" });
    expect(onOpenRecord).toHaveBeenCalledWith("kg/entities/company/acme.md");

    rerender(
      <OkfObjectWorkspace
        workspaceKey="ws-r4"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath="kg/entities/company/acme.md"
        onOpenRecord={onOpenRecord}
      />,
    );
    (document.activeElement as HTMLElement | null)?.blur?.();

    rerender(
      <OkfObjectWorkspace
        workspaceKey="ws-r4"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={onOpenRecord}
      />,
    );
    expect(document.activeElement).toBe(acmeRow);
  });

  it("supports Gói 1 Record Drawer Show Page: Object breadcrumb, Prev/Next stepping, inline property & tag editing, Escape cancels edit before closing, and Relations tab", async () => {
    // 1. Lossless YAML tags list round-trip
    const baseDoc = [
      "---",
      "type: company",
      "id: company/acme",
      "title: Acme Corp",
      "domain: acme.io",
      "tags:",
      "  - enterprise",
      "---",
      "",
      "# Acme Corp",
      "",
      "Met with [[Jane Liu]] during [[2026-06-12-acme-intro]].",
      "Ignore code block: `[[not-a-link]]`.",
    ].join("\n");

    const withAddedTag = upsertFrontmatterList(baseDoc, "kg/entities/company/acme.md", "tags", [
      "enterprise",
      "tier-1",
    ]);
    expect(parseDocumentClean(withAddedTag, "kg/entities/company/acme.md").tags).toEqual([
      "enterprise",
      "tier-1",
    ]);
    const clearedTags = upsertFrontmatterList(withAddedTag, "kg/entities/company/acme.md", "tags", []);
    expect(parseDocumentClean(clearedTags, "kg/entities/company/acme.md").tags).toEqual([]);
    expect(clearedTags).toContain("domain: acme.io");

    // 2. Outgoing relations extraction skips inline code and resolves wikilinks
    const rels = extractOutgoingRelations({
      body: parseDocumentClean(baseDoc, "kg/entities/company/acme.md").body,
      path: "kg/entities/company/acme.md",
      supersededByPath: null,
      sourceBundlePaths: [],
      files: [
        "kg/entities/company/acme.md",
        "kg/entities/person/jane-liu.md",
        "kg/entities/meeting/2026-06-12-acme-intro.md",
      ],
      resolveTitle: (p) => (p.includes("jane-liu") ? "Jane Liu" : p.includes("acme-intro") ? "Acme intro call" : "Acme Corp"),
    });
    expect(rels.map((r) => r.path)).toEqual([
      "kg/entities/person/jane-liu.md",
      "kg/entities/meeting/2026-06-12-acme-intro.md",
    ]);

    // 3. Record Drawer Show Page interactive checks
    const patches: OkfPropertyPatch[] = [];
    const onPatchProperty = vi.fn(async (patch: OkfPropertyPatch) => {
      patches.push(patch);
      return true;
    });
    const onStepRecord = vi.fn();
    const onNavigateDoc = vi.fn();
    const onClose = vi.fn();

    render(
      <OkfRecordDrawer
        path="kg/entities/company/acme.md"
        content={baseDoc}
        loading={false}
        writable={true}
        editing={false}
        draft={baseDoc}
        saveBusy={false}
        verifyBusy={false}
        devView={false}
        commitOnSave={true}
        commitMsg=""
        files={[
          "kg/entities/company/acme.md",
          "kg/entities/person/jane-liu.md",
          "kg/entities/meeting/2026-06-12-acme-intro.md",
        ]}
        backlinks={[
          { path: "kg/index.md" },
          { path: "kg/entities/meeting/index.md" },
          { path: "kg/entities/decision/pricing-v2.md" },
        ]}
        prevPath="kg/entities/company/alpha.md"
        nextPath="kg/entities/company/beta.md"
        recordIndex={1}
        recordTotal={3}
        resolveTitle={(p) =>
          p.includes("jane-liu")
            ? "Jane Liu"
            : p.includes("acme-intro")
              ? "Acme intro call"
              : p.includes("pricing-v2")
                ? "Pricing V2 Rollout"
                : "Acme Corp"
        }
        onDraftChange={vi.fn()}
        onCommitOnSaveChange={vi.fn()}
        onCommitMsgChange={vi.fn()}
        onStartEdit={vi.fn()}
        onSaveEdit={vi.fn()}
        onCancelEdit={vi.fn()}
        onVerify={vi.fn()}
        onPatchProperty={onPatchProperty}
        onOpenSupersede={vi.fn()}
        onExpandFullPage={vi.fn()}
        onClose={onClose}
        onNavigateDoc={onNavigateDoc}
        onStepRecord={onStepRecord}
      />,
    );

    // Clean Object breadcrumb + 2/3 stepper
    const drawer = screen.getByTestId("okf-record-drawer");
    expect(drawer.textContent).toContain("Companies");
    expect(screen.getByTestId("okf-drawer-position").textContent).toBe("2/3");
    fireEvent.click(screen.getByTestId("okf-drawer-next"));
    expect(onStepRecord).toHaveBeenCalledWith("kg/entities/company/beta.md");
    fireEvent.keyDown(document, { key: "ArrowUp", altKey: true });
    expect(onStepRecord).toHaveBeenCalledWith("kg/entities/company/alpha.md");

    // Inline property edit: Escape cancels without closing drawer
    fireEvent.click(screen.getByTestId("okf-prop-edit-owner"));
    const ownerInput = screen.getByTestId("okf-prop-input-owner") as HTMLInputElement;
    fireEvent.change(ownerInput, { target: { value: "Alice" } });
    fireEvent.keyDown(ownerInput, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(onPatchProperty).not.toHaveBeenCalled();

    // Inline property edit: Enter commits patch & shows Saved feedback
    fireEvent.click(screen.getByTestId("okf-prop-edit-owner"));
    const ownerInput2 = screen.getByTestId("okf-prop-input-owner") as HTMLInputElement;
    fireEvent.change(ownerInput2, { target: { value: "Alice" } });
    fireEvent.keyDown(ownerInput2, { key: "Enter" });
    await waitFor(() => {
      expect(onPatchProperty).toHaveBeenCalledWith({ key: "owner", label: "Owner", value: "Alice" });
      expect(screen.getByTestId("okf-prop-feedback").textContent).toContain("Updated Owner");
    });

    // Inline tag add + remove via @uiarc/tag-input
    const tagInput = screen.getByTestId("okf-tag-input") as HTMLInputElement;
    fireEvent.focus(tagInput);
    fireEvent.change(tagInput, { target: { value: "tier-1" } });
    fireEvent.keyDown(tagInput, { key: "Enter" });
    await waitFor(() => {
      expect(onPatchProperty).toHaveBeenCalledWith({
        key: "tags",
        label: "Tags",
        list: ["enterprise", "tier-1"],
      });
    });

    // Relations tab shows both outgoing wikilinks (2) and incoming backlinks (1) = 3 total
    expect(screen.getByTestId("okf-drawer-tab-relations").textContent).toMatch(/Relations\s+3/);
    fireEvent.click(screen.getByTestId("okf-drawer-tab-relations"));
    const relBox = screen.getByTestId("okf-drawer-relations");
    expect(relBox.textContent).toContain("Jane Liu");
    expect(relBox.textContent).toContain("Acme intro call");
    expect(relBox.textContent).toContain("Pricing V2 Rollout");
    fireEvent.click(screen.getByTestId("okf-relation-out-kg/entities/person/jane-liu.md"));
    expect(onNavigateDoc).toHaveBeenCalledWith({ path: "kg/entities/person/jane-liu.md" });
  });

  it("supports Gói 2 Spreadsheet Table polish: monograms, safe Domain links, persisted column resize, quick-add row, and reconciled footer summary", () => {
    expect(getRecordMonogram("Acme Corp")).toBe("AC");
    expect(getRecordMonogram("Jane")).toBe("JA");

    const records = buildOkfWorkspaceRecords(SAMPLE_OKF_STATUS, SAMPLE_FILES);
    const fullSummary = computeTableSummary(records);
    expect(fullSummary.total).toBe(6);
    expect(fullSummary.verified).toBe(2);
    expect(fullSummary.stale).toBe(1);
    expect(fullSummary.contested).toBe(1);
    expect(fullSummary.deprecated).toBe(1);

    const onOpenRecord = vi.fn();
    const onCreateNew = vi.fn();
    render(
      <OkfObjectWorkspace
        workspaceKey="ws-g2"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={onOpenRecord}
        onCreateNew={onCreateNew}
      />,
    );

    // Switch to Companies (Acme Corp: acme.io, Beta Labs: betalabs.dev)
    fireEvent.click(screen.getByTestId("okf-nav-object-company"));
    const table = screen.getByTestId("okf-object-table");
    expect(table.textContent).toContain("AC");
    expect(table.textContent).toContain("BL");

    // Domain link opens externally without triggering row open
    const acmeDomain = screen.getByTestId("okf-domain-link-kg/entities/company/acme.md") as HTMLAnchorElement;
    expect(acmeDomain.getAttribute("href")).toBe("https://acme.io/");
    expect(acmeDomain.getAttribute("target")).toBe("_blank");
    fireEvent.click(acmeDomain);
    expect(onOpenRecord).not.toHaveBeenCalled();

    // Footer reconciles unfiltered vs filtered totals
    const footer = screen.getByTestId("okf-table-footer");
    expect(footer.textContent).toContain("2 records");
    expect(footer.textContent).toContain("1 verified");
    expect(footer.textContent).toContain("1 needs review");
    expect(footer.textContent).toContain("1 overdue");
    expect(footer.textContent).toContain("3 sources");

    fireEvent.change(screen.getByTestId("okf-table-search"), { target: { value: "beta" } });
    expect(screen.getByTestId("okf-table-footer").textContent).toContain("1 record");
    expect(screen.getByTestId("okf-table-footer").textContent).toContain("Filtered from 2");
    fireEvent.click(screen.getByTestId("okf-reset-filters"));

    // Keyboard column resize persists & Reset widths clears it
    const nameHandle = screen.getByTestId("okf-col-resize-name");
    const initialWidth = Number(nameHandle.getAttribute("aria-valuenow"));
    fireEvent.keyDown(nameHandle, { key: "ArrowRight" });
    expect(Number(screen.getByTestId("okf-col-resize-name").getAttribute("aria-valuenow"))).toBe(initialWidth + 16);
    const savedPrefs = JSON.parse(window.localStorage.getItem("tina.okfWorkspace.prefs.v1") || "{}");
    expect(savedPrefs.company?.columnWidths?.name).toBe(initialWidth + 16);
    fireEvent.click(screen.getByTestId("okf-reset-col-widths"));
    expect(Number(screen.getByTestId("okf-col-resize-name").getAttribute("aria-valuenow"))).toBe(initialWidth);

    // Quick-add row invokes onCreateNew for active Object
    fireEvent.click(screen.getByTestId("okf-table-quick-add"));
    expect(onCreateNew).toHaveBeenCalledTimes(1);
    expect(onCreateNew.mock.calls[0][0].id).toBe("company");

    // ArrowDown stops cleanly at last data row (does not crash on quick-add row)
    const dataRows = screen.getByTestId("okf-object-table").querySelectorAll("tbody tr[tabindex='0']");
    (dataRows[dataRows.length - 1] as HTMLElement).focus();
    fireEvent.keyDown(dataRows[dataRows.length - 1], { key: "ArrowDown" });
    expect(document.activeElement).toBe(dataRows[dataRows.length - 1]);
  });

  it("supports Gói 3 Kanban Board: honest OKF drop guards, drag-to-Verify/Draft/Deprecate, tags, object badges, quick-add, and reconciled footer", () => {
    const records = buildOkfWorkspaceRecords(SAMPLE_OKF_STATUS, SAMPLE_FILES);
    const floci = records.find((r) => r.path.includes("floci-cloud"))!;
    const acme = records.find((r) => r.path.includes("acme"))!;
    const legacy = records.find((r) => r.path.includes("pricing-v1"))!;

    // Guard truth table
    expect(canDropOnBoardColumn(floci, "human-reviewed").allowed).toBe(true);
    expect(canDropOnBoardColumn(floci, "deprecated").allowed).toBe(true);
    expect(canDropOnBoardColumn(floci, "draft").allowed).toBe(true);
    expect(canDropOnBoardColumn(floci, "contested").allowed).toBe(false);
    expect(canDropOnBoardColumn(acme, "draft").allowed).toBe(false);
    expect(canDropOnBoardColumn(legacy, "human-reviewed").allowed).toBe(false);

    const onQuickVerify = vi.fn();
    const onRequestDeprecate = vi.fn();
    const onSetDraftStatus = vi.fn();
    const onCreateNew = vi.fn();

    render(
      <OkfObjectWorkspace
        workspaceKey="ws-g3"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
        onQuickVerify={onQuickVerify}
        onRequestDeprecate={onRequestDeprecate}
        onSetDraftStatus={onSetDraftStatus}
        onCreateNew={onCreateNew}
      />,
    );

    fireEvent.click(screen.getByTestId("okf-layout-board"));

    // All Knowledge board shows object badges, up to 2 tags, Draft quick-add, and reconciled footer
    const board = screen.getByTestId("okf-object-board");
    expect(board.textContent).toContain("Company");
    expect(board.textContent).toContain("enterprise");
    expect(board.textContent).toContain("tier-1");
    expect(screen.getByTestId("okf-board-footer").textContent).toContain("6 records");

    // Draft lane quick-add calls onCreateNew
    fireEvent.click(screen.getByTestId("okf-board-quick-add"));
    expect(onCreateNew).toHaveBeenCalledTimes(1);

    // Drag unverified Floci Cloud -> Human-reviewed -> calls onQuickVerify
    const flociCard = screen.getByTestId("okf-board-article-kg/entities/vendor/floci-cloud.md");
    fireEvent.dragStart(flociCard);
    expect(screen.getByTestId("okf-board-hint-human-reviewed").textContent).toContain("Drop to verify");
    expect(screen.getByTestId("okf-board-hint-contested").textContent).toContain("Conflict-derived");
    fireEvent.dragOver(screen.getByTestId("okf-board-col-human-reviewed"));
    fireEvent.drop(screen.getByTestId("okf-board-col-human-reviewed"));
    expect(onQuickVerify).toHaveBeenCalledWith("kg/entities/vendor/floci-cloud.md");

    // Drag Floci Cloud -> Draft -> calls onSetDraftStatus
    fireEvent.dragStart(flociCard);
    fireEvent.dragOver(screen.getByTestId("okf-board-col-draft"));
    fireEvent.drop(screen.getByTestId("okf-board-col-draft"));
    expect(onSetDraftStatus).toHaveBeenCalledWith("kg/entities/vendor/floci-cloud.md");

    // Drag Floci Cloud -> Deprecated -> calls onRequestDeprecate (opens modal, never silent delete)
    fireEvent.dragStart(flociCard);
    fireEvent.dragOver(screen.getByTestId("okf-board-col-deprecated"));
    fireEvent.drop(screen.getByTestId("okf-board-col-deprecated"));
    expect(onRequestDeprecate).toHaveBeenCalledWith("kg/entities/vendor/floci-cloud.md");

    // Dragging Floci Cloud -> Contested is cleanly ignored
    fireEvent.dragStart(flociCard);
    fireEvent.drop(screen.getByTestId("okf-board-col-contested"));
    expect(onQuickVerify).toHaveBeenCalledTimes(1);
    expect(onSetDraftStatus).toHaveBeenCalledTimes(1);
    expect(onRequestDeprecate).toHaveBeenCalledTimes(1);
  });

  it("supports Gói 4 compact sidebar & 1-click Saved View tab strip: collapses 0-count Objects, pins active when collapsed, bypasses on search, reconciles tab counts, and supports Arrow keys", () => {
    const records = buildOkfWorkspaceRecords(SAMPLE_OKF_STATUS, SAMPLE_FILES);
    const catalog = buildOkfObjectCatalog(records);
    const allObj = catalog.objects.find((o) => o.id === "all")!;
    const allCounts = countRecordsBySavedView(records, "all", getSavedViewsForObject(allObj));
    expect(allCounts).toEqual({
      "all-table": 6,
      "needs-review": 3,
      verified: 2,
      stale: 1,
    });

    render(
      <OkfObjectWorkspace
        workspaceKey="ws-g4"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
      />,
    );

    // Populated Objects visible; 5 zero-count Objects (person, meeting, task, project, concept) folded into More objects
    expect(screen.getByTestId("okf-nav-object-company")).toBeTruthy();
    expect(screen.getByTestId("okf-nav-object-decision")).toBeTruthy();
    expect(screen.getByTestId("okf-nav-object-vendor")).toBeTruthy();
    expect(screen.queryByTestId("okf-nav-object-person")).toBeNull();
    expect(screen.queryByTestId("okf-nav-object-task")).toBeNull();
    const moreToggle = screen.getByTestId("okf-sidebar-more-objects");
    expect(moreToggle.getAttribute("aria-expanded")).toBe("false");
    expect(moreToggle.textContent).toContain("5");

    // Searching bypasses collapse immediately and reveals matching 0-count Objects
    const objSearch = screen.getByLabelText("Filter objects") as HTMLInputElement;
    fireEvent.change(objSearch, { target: { value: "task" } });
    expect(screen.getByTestId("okf-nav-object-task")).toBeTruthy();
    expect(screen.queryByTestId("okf-sidebar-more-objects")).toBeNull();
    fireEvent.change(objSearch, { target: { value: "" } });
    expect(screen.queryByTestId("okf-nav-object-task")).toBeNull();

    // Expanding More objects persists in localStorage & stays stable when selecting a 0-count Object
    fireEvent.click(screen.getByTestId("okf-sidebar-more-objects"));
    expect(window.localStorage.getItem("tina.okfWorkspace.sidebarMoreObjects.v1")).toBe("1");
    const panel = document.getElementById("okf-more-objects-panel")!;
    expect(within(panel).getByTestId("okf-nav-object-task")).toBeTruthy();
    fireEvent.click(within(panel).getByTestId("okf-nav-object-task"));
    expect(screen.getByRole("heading", { name: "Tasks" })).toBeTruthy();
    // Stays inside expanded panel so cursor doesn't jump
    expect(within(document.getElementById("okf-more-objects-panel")!).getByTestId("okf-nav-object-task")).toBeTruthy();

    // Collapsing More objects pins active `Tasks` above the fold while hiding remaining 4
    fireEvent.click(screen.getByTestId("okf-sidebar-more-objects"));
    expect(screen.getByTestId("okf-nav-object-task")).toBeTruthy();
    expect(screen.queryByTestId("okf-nav-object-person")).toBeNull();
    expect(screen.getByTestId("okf-sidebar-more-objects").textContent).toContain("4");

    // Switch back to All Knowledge -> 1-click Saved View tablist with live counts & Arrow key nav
    fireEvent.click(screen.getByTestId("okf-nav-object-all"));
    const tablist = screen.getByTestId("okf-view-switcher");
    expect(tablist.getAttribute("role")).toBe("tablist");
    expect(screen.getByTestId("okf-saved-view-all-table").textContent).toBe("All6");
    expect(screen.getByTestId("okf-saved-view-needs-review").textContent).toBe("Needs review3");
    expect(screen.getByTestId("okf-saved-view-verified").textContent).toBe("Verified2");
    expect(screen.getByTestId("okf-saved-view-stale").textContent).toBe("Stale / overdue1");
    expect(screen.queryByTestId("okf-saved-view-lifecycle-board")).toBeNull();

    // 1-click switches directly to Verified tab and reconciles table count
    const verifiedTab = screen.getByTestId("okf-saved-view-verified");
    fireEvent.click(verifiedTab);
    expect(verifiedTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("okf-reconciled-count").textContent).toContain("Showing 2 of 6");

    // ArrowRight moves focus & activates Stale / overdue; Home returns to All
    verifiedTab.focus();
    fireEvent.keyDown(verifiedTab, { key: "ArrowRight" });
    const staleTab = screen.getByTestId("okf-saved-view-stale");
    expect(document.activeElement).toBe(staleTab);
    expect(staleTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("okf-reconciled-count").textContent).toContain("Showing 1 of 6");

    // Switching to Board then clicking a Saved View tab preserves Board layout!
    fireEvent.click(screen.getByTestId("okf-layout-board"));
    expect(screen.getByTestId("okf-object-board")).toBeTruthy();
    fireEvent.click(screen.getByTestId("okf-saved-view-verified"));
    expect(screen.getByTestId("okf-object-board")).toBeTruthy();
    expect(screen.getByTestId("okf-reconciled-count").textContent).toContain("Showing 2 of 6");

    // Empty state plain-language copy & Board date labels
    cleanup();
    window.localStorage.clear();
    const meetingOnlyStatus: WorkspaceOkfStatus = {
      ...SAMPLE_OKF_STATUS,
      counts: { ...SAMPLE_OKF_STATUS.counts, total_concepts: 1, needs_review: 1, unverified: 1, human_reviewed: 0, stale: 0, contested: 0, deprecated: 0, draft: 0 },
      counts_by_type: { meeting: 1 },
      items: [
        {
          path: "kg/entities/meeting/2026-06-12-acme-intro.md",
          title: "Acme intro call",
          entity_type: "meeting",
          trust_tier: "unverified",
          lifecycle_status: "stable",
          stale: false,
          stale_malformed: false,
          contested: false,
          verified_before_last_change: false,
          needs_review: true,
          superseded_by: null,
          stale_after: null,
          updated_at: "2026-12-30T10:00:00Z",
          sources_count: 0,
          verified_by: null,
          generated_by: "tina-agent",
          tags: ["call"],
          properties: { date: "2026-06-12" },
        },
      ],
    };
    const { rerender: rerenderCopy } = render(
      <OkfObjectWorkspace
        workspaceKey="ws-empty"
        okfStatus={{ ...SAMPLE_OKF_STATUS, items: [] }}
        workspaceFiles={[]}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
      />,
    );
    expect(screen.getByTestId("okf-table-empty").textContent).toContain("No knowledge pages yet");
    fireEvent.click(screen.getByTestId("okf-nav-object-needs_review"));
    expect(screen.getByTestId("okf-table-empty").textContent).toContain("Nothing needs review");
    fireEvent.click(screen.getByTestId("okf-layout-board"));
    expect(screen.getByTestId("okf-board-empty").textContent).toContain("Nothing needs review");

    rerenderCopy(
      <OkfObjectWorkspace
        workspaceKey="ws-meeting"
        okfStatus={meetingOnlyStatus}
        workspaceFiles={["kg/entities/meeting/2026-06-12-acme-intro.md"]}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
      />,
    );
    const meetingCard = screen.getByTestId("okf-board-card-kg/entities/meeting/2026-06-12-acme-intro.md");
    expect(meetingCard.textContent).toContain("Meeting 2026-06-12");
    expect(meetingCard.textContent).toContain("Updated 2026-12-30");
  });

  it("supports Gói 5 table proportions, avatar shape grammar, 2-row toolbar, and row hover quick-Verify", () => {
    const onOpenRecord = vi.fn();
    const onQuickVerify = vi.fn();
    const mixedStatus: WorkspaceOkfStatus = {
      ...SAMPLE_OKF_STATUS,
      items: [
        ...SAMPLE_OKF_STATUS.items,
        {
          path: "kg/entities/person/jane-liu.md",
          title: "Jane Liu",
          entity_type: "person",
          trust_tier: "unverified",
          lifecycle_status: "stable",
          stale: false,
          stale_malformed: false,
          contested: false,
          verified_before_last_change: false,
          needs_review: true,
          superseded_by: null,
          stale_after: null,
          updated_at: "2026-12-30T10:00:00Z",
          sources_count: 0,
          verified_by: null,
          generated_by: "tina-agent",
          tags: [],
          properties: { role: "VP Eng" },
        },
      ],
    };

    render(
      <OkfObjectWorkspace
        workspaceKey="ws-g5"
        okfStatus={mixedStatus}
        workspaceFiles={[...SAMPLE_FILES, "kg/entities/person/jane-liu.md"]}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={onOpenRecord}
        onQuickVerify={onQuickVerify}
      />,
    );

    // 1. Name column is fluid (`data-col-fluid="true"`) until manually resized, then restores on Reset
    const table = screen.getByTestId("okf-object-table");
    const fluidCols = table.querySelectorAll('colgroup col[data-col-fluid="true"]');
    expect(fluidCols).toHaveLength(1);
    fireEvent.keyDown(screen.getByTestId("okf-col-resize-name"), { key: "ArrowRight" });
    expect(table.querySelectorAll('colgroup col[data-col-fluid="true"]')).toHaveLength(0);
    fireEvent.click(screen.getByTestId("okf-reset-col-widths"));
    expect(table.querySelectorAll('colgroup col[data-col-fluid="true"]')).toHaveLength(1);

    // 2. Person uses circle monogram; Company uses square monogram
    const janeRow = screen.getByTestId("okf-row-kg/entities/person/jane-liu.md");
    const acmeRow = screen.getByTestId("okf-row-kg/entities/company/acme.md");
    expect(janeRow.querySelector('[data-lead-shape="circle"]')?.textContent).toBe("JL");
    expect(acmeRow.querySelector('[data-lead-shape="square"]')?.textContent).toBe("AC");

    // 3. Unverified row exposes 1-click hover Verify without opening drawer; fresh verified Acme does not
    expect(screen.queryByTestId("okf-row-verify-kg/entities/company/acme.md")).toBeNull();
    const verifyJane = screen.getByTestId("okf-row-verify-kg/entities/person/jane-liu.md");
    fireEvent.click(verifyJane);
    expect(onQuickVerify).toHaveBeenCalledWith("kg/entities/person/jane-liu.md");
    expect(onOpenRecord).not.toHaveBeenCalled();

    // 4. Unfiltered count uses quiet class; filtered view removes quiet class to highlight `Showing X of Y`
    const countEl = screen.getByTestId("okf-reconciled-count");
    expect(countEl.className).toContain("reconciledTotalQuiet");
    fireEvent.click(screen.getByTestId("okf-saved-view-verified"));
    expect(countEl.className).not.toContain("reconciledTotalQuiet");
    expect(countEl.textContent).toContain("Showing 2 of 7");

    // 5. Uncountable custom entity type `research` renders as "Research" (never "Researchs")
    const researchCatalog = buildOkfObjectCatalog([
      ...buildOkfWorkspaceRecords(SAMPLE_OKF_STATUS, SAMPLE_FILES),
      ...buildOkfWorkspaceRecords(null, ["kg/entities/research/jepa.md"]),
    ]);
    expect(researchCatalog.objects.find((o) => o.id === "research")?.label).toBe("Research");
  });

  it("supports Gói 6 unified shell: keeps OkfObjectWorkspace sidebar pinned across Connections Map and Activity & Settings, hides drawer outside objects, and returns cleanly on same-Object click", async () => {
    const onReturnToObjects = vi.fn();
    const { rerender } = render(
      <OkfObjectWorkspace
        workspaceKey="ws-g6"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath="kg/entities/company/acme.md"
        activeMode="graph"
        renderGraph={() => <div data-testid="g6-graph-pane">Graph canvas</div>}
        renderSync={() => <div data-testid="g6-sync-pane">Sync settings</div>}
        drawerSlot={<div data-testid="g6-drawer">Drawer</div>}
        onOpenRecord={vi.fn()}
        onReturnToObjects={onReturnToObjects}
      />,
    );

    // Graph mode renders inside OkfObjectWorkspace without unmounting sidebar, and hides drawer
    expect(screen.getByTestId("g6-graph-pane")).toBeTruthy();
    expect(screen.queryByTestId("g6-drawer")).toBeNull();
    expect(screen.getByTestId("okf-nav-object-all").getAttribute("aria-current")).toBeNull();

    // Clicking already-active `All Knowledge` still calls onReturnToObjects to leave Graph mode!
    fireEvent.click(screen.getByTestId("okf-nav-object-all"));
    expect(onReturnToObjects).toHaveBeenCalledTimes(1);

    // Sync mode renders inside OkfObjectWorkspace cleanly
    rerender(
      <OkfObjectWorkspace
        workspaceKey="ws-g6"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath="kg/entities/company/acme.md"
        activeMode="sync"
        renderGraph={() => <div data-testid="g6-graph-pane">Graph canvas</div>}
        renderSync={() => <div data-testid="g6-sync-pane">Sync settings</div>}
        drawerSlot={<div data-testid="g6-drawer">Drawer</div>}
        onOpenRecord={vi.fn()}
        onReturnToObjects={onReturnToObjects}
      />,
    );
    expect(screen.getByTestId("g6-sync-pane")).toBeTruthy();
    expect(screen.queryByTestId("g6-drawer")).toBeNull();

    // Full KnowledgeView round-trip: Objects -> Activity & Settings -> Connections Map -> All Knowledge keeps OkfObjectWorkspace mounted throughout!
    cleanup();
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/workspace/attached")) return json({ active: null, slots: {} });
        if (url.includes("/api/workspace/active")) {
          return json({
            subject: "7",
            active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" }],
          });
        }
        if (url.includes("/api/workspace/shared")) return json({ memberships: [] });
        if (url.includes("/api/workspace/tree")) return json({ files: SAMPLE_FILES });
        if (url.includes("/api/workspace/okf/status")) return json(SAMPLE_OKF_STATUS);
        if (url.includes("/api/workspace/okf/validate")) {
          return json({
            okf_version: "0.3",
            checked: 5,
            summary: { errors: 0, warnings: 0 },
            issues: [],
            truncated: false,
          });
        }
        if (url.includes("/api/workspace/okf/memory")) {
          return json({ available: true, store_scope: "_system", total_topics: 0, total_bullets: 0, truncated: false, topics: [] });
        }
        if (url.includes("/api/workspace/git")) return json({ changes: [], commits: [] });
        if (url.includes("/api/workspace/purpose")) return json({ purpose: "Personal" });
        if (url.includes("/api/meetings")) return json({ meetings: [] });
        return json({});
      }),
    );

    render(<KnowledgeView onAskTina={vi.fn()} />);
    expect(await screen.findByTestId("okf-object-workspace")).toBeTruthy();

    fireEvent.click(screen.getByTestId("okf-nav-sync"));
    expect(await screen.findByTestId("okf-sync-view")).toBeTruthy();
    expect(screen.getByTestId("okf-object-workspace")).toBeTruthy();
    expect(screen.getByTestId("okf-nav-sync").getAttribute("aria-current")).toBe("page");

    fireEvent.click(screen.getByTestId("okf-nav-graph"));
    expect(await screen.findByTestId("okf-graph-view")).toBeTruthy();
    expect(screen.getByTestId("okf-object-workspace")).toBeTruthy();
    expect(screen.getByTestId("okf-nav-graph").getAttribute("aria-current")).toBe("page");
    // Gói 6B: Graph mode uses calm architectural labels ("Graph", no "Constellation" / "Star glow")
    expect(within(screen.getByTestId("okf-graph-view")).getByRole("button", { name: /^Graph$/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Constellation/i })).toBeNull();

    // Clicking All Knowledge returns straight to Table without leaving OkfObjectWorkspace
    fireEvent.click(screen.getByTestId("okf-nav-object-all"));
    expect(await screen.findByTestId("okf-object-table")).toBeTruthy();
    expect(screen.getByTestId("okf-nav-object-all").getAttribute("aria-current")).toBe("page");
  });

  it("supports Gói 7 inline cell quick-editing: Trust Verify/Deprecate, Review by presets, Task status & Priority 1-click menus, Owner Escape focus return, and read-only safety", async () => {
    const taskStatus: WorkspaceOkfStatus = {
      ...SAMPLE_OKF_STATUS,
      counts: { ...SAMPLE_OKF_STATUS.counts, total_concepts: 2, needs_review: 1, unverified: 1, human_reviewed: 1, stale: 0, contested: 0, deprecated: 0, draft: 0 },
      counts_by_type: { task: 1, company: 1 },
      items: [
        SAMPLE_OKF_STATUS.items[0],
        {
          path: "kg/entities/task/launch-checklist.md",
          title: "Launch checklist",
          entity_type: "task",
          trust_tier: "unverified",
          lifecycle_status: "stable",
          stale: false,
          stale_malformed: false,
          contested: false,
          verified_before_last_change: false,
          needs_review: true,
          superseded_by: null,
          stale_after: null,
          updated_at: "2026-12-30T10:00:00Z",
          sources_count: 0,
          verified_by: null,
          generated_by: "tina-agent",
          tags: [],
          properties: { task_status: "open", priority: "medium", assignee: "Bob", due: "2027-01-15" },
        },
      ],
    };

    const onOpenRecord = vi.fn();
    const onQuickVerify = vi.fn();
    const onRequestDeprecate = vi.fn();
    const onQuickPatchCell = vi.fn(async () => true);

    const { rerender } = render(
      <OkfObjectWorkspace
        workspaceKey="ws-g7"
        okfStatus={taskStatus}
        workspaceFiles={["kg/entities/company/acme.md", "kg/entities/task/launch-checklist.md"]}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={onOpenRecord}
        onQuickVerify={onQuickVerify}
        onRequestDeprecate={onRequestDeprecate}
        onQuickPatchCell={onQuickPatchCell}
      />,
    );

    // 1. Trust cell popover triggers Verify now without opening the Record Drawer
    const trustBtn = screen.getByTestId("okf-cell-edit-trust-kg/entities/task/launch-checklist.md");
    fireEvent.click(trustBtn);
    expect(onOpenRecord).not.toHaveBeenCalled();
    expect(screen.getByTestId("okf-cell-popover")).toBeTruthy();
    fireEvent.click(screen.getByTestId("okf-cell-trust-verify"));
    expect(onQuickVerify).toHaveBeenCalledWith("kg/entities/task/launch-checklist.md");
    expect(screen.queryByTestId("okf-cell-popover")).toBeNull();

    // Trust cell popover also opens Deprecate flow
    fireEvent.click(trustBtn);
    fireEvent.click(screen.getByTestId("okf-cell-trust-deprecate"));
    expect(onRequestDeprecate).toHaveBeenCalledWith("kg/entities/task/launch-checklist.md");

    // 2. Review by cell +90d preset commits ISO date and surfaces footer feedback
    fireEvent.click(screen.getByTestId("okf-cell-edit-stale_after-kg/entities/task/launch-checklist.md"));
    fireEvent.click(screen.getByTestId("okf-cell-preset-+90d"));
    await waitFor(() => {
      expect(onQuickPatchCell).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "kg/entities/task/launch-checklist.md",
          key: "stale_after",
          label: "Review by",
          value: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        }),
      );
      expect(screen.getByTestId("okf-cell-feedback").textContent).toContain("Updated Review by");
    });

    // 3. Tasks Object: 1-click Task status & Priority pickers
    fireEvent.click(screen.getByTestId("okf-nav-object-task"));
    fireEvent.click(screen.getByTestId("okf-cell-edit-task_status-kg/entities/task/launch-checklist.md"));
    fireEvent.click(screen.getByTestId("okf-cell-opt-done"));
    await waitFor(() => {
      expect(onQuickPatchCell).toHaveBeenCalledWith({
        path: "kg/entities/task/launch-checklist.md",
        key: "task_status",
        label: "Task status",
        value: "done",
      });
    });

    fireEvent.click(screen.getByTestId("okf-cell-edit-priority-kg/entities/task/launch-checklist.md"));
    fireEvent.click(screen.getByTestId("okf-cell-opt-high"));
    await waitFor(() => {
      expect(onQuickPatchCell).toHaveBeenCalledWith({
        path: "kg/entities/task/launch-checklist.md",
        key: "priority",
        label: "Priority",
        value: "high",
      });
    });

    // 4. Text cell (Assignee): Escape closes popover and returns focus to cell button without saving
    const assigneeBtn = screen.getByTestId("okf-cell-edit-assignee-kg/entities/task/launch-checklist.md");
    fireEvent.click(assigneeBtn);
    const input = screen.getByTestId("okf-cell-text-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Carol" } });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("okf-cell-popover")).toBeNull();
    expect(document.activeElement).toBe(assigneeBtn);
    expect(onQuickPatchCell).toHaveBeenCalledTimes(3);
    expect(onOpenRecord).not.toHaveBeenCalled();

    // 5. Read-only mode removes all inline cell edit triggers cleanly
    rerender(
      <OkfObjectWorkspace
        workspaceKey="ws-g7"
        okfStatus={taskStatus}
        workspaceFiles={["kg/entities/company/acme.md", "kg/entities/task/launch-checklist.md"]}
        writable={false}
        activeRecordPath={null}
        onOpenRecord={onOpenRecord}
        onQuickVerify={onQuickVerify}
        onRequestDeprecate={onRequestDeprecate}
        onQuickPatchCell={onQuickPatchCell}
      />,
    );
    expect(screen.queryByTestId("okf-cell-edit-task_status-kg/entities/task/launch-checklist.md")).toBeNull();
    expect(screen.queryByTestId("okf-cell-edit-priority-kg/entities/task/launch-checklist.md")).toBeNull();
  });

  it("supports Gói 8 Linear/Twenty shortcuts (/, N, J/K, Enter, Escape) and Board micro-polish (owner/assignee circle avatars, quiet empty lanes, hidden-menu immunity)", () => {
    const g8Status: WorkspaceOkfStatus = {
      ...SAMPLE_OKF_STATUS,
      counts: {
        ...SAMPLE_OKF_STATUS.counts,
        total_concepts: 2,
        needs_review: 1,
        unverified: 1,
        human_reviewed: 1,
        stale: 0,
        contested: 0,
        deprecated: 0,
        draft: 0,
      },
      counts_by_type: { company: 1, task: 1 },
      items: [
        {
          ...SAMPLE_OKF_STATUS.items[0],
          properties: { domain: "acme.com", owner: "Alice Brown" },
        },
        {
          path: "kg/entities/task/ship-v8.md",
          title: "Ship Gói 8 polish",
          entity_type: "task",
          trust_tier: "unverified",
          lifecycle_status: "stable",
          stale: false,
          stale_malformed: false,
          contested: false,
          verified_before_last_change: false,
          needs_review: true,
          superseded_by: null,
          stale_after: null,
          updated_at: "2026-12-31T10:00:00Z",
          sources_count: 1,
          verified_by: null,
          generated_by: "tina-agent",
          tags: ["ui"],
          properties: { assignee: "Quang Thanh", due: "2027-01-10", priority: "high" },
        },
      ],
    };

    const onOpenRecord = vi.fn();
    const onCreateNew = vi.fn();

    const { rerender } = render(
      <div>
        {/* Hidden inert menu simulates LucianCaptureSplitButton/LucianSpaceSwitcher closed DOM */}
        <div role="menu" aria-hidden="true">Hidden menu</div>
        <OkfObjectWorkspace
          workspaceKey="ws-g8"
          okfStatus={g8Status}
          workspaceFiles={["kg/entities/company/acme.md", "kg/entities/task/ship-v8.md"]}
          writable={true}
          activeRecordPath={null}
          onOpenRecord={onOpenRecord}
          onCreateNew={onCreateNew}
        />
      </div>,
    );

    // 1. `/` focuses inline search even with a hidden aria-hidden="true" menu in the DOM
    const searchInput = screen.getByTestId("okf-table-search") as HTMLInputElement;
    fireEvent.keyDown(document, { key: "/" });
    expect(document.activeElement).toBe(searchInput);

    // Typing `n` or `j` while focused in search input does NOT fire workspace shortcuts
    fireEvent.change(searchInput, { target: { value: "ship" } });
    fireEvent.keyDown(searchInput, { key: "n" });
    fireEvent.keyDown(searchInput, { key: "j" });
    expect(onCreateNew).not.toHaveBeenCalled();

    // First Escape clears query; second Escape blurs search input
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(searchInput.value).toBe("");
    expect(document.activeElement).toBe(searchInput);
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(document.activeElement).not.toBe(searchInput);

    // 2. `n` triggers onCreateNew(activeObject) when unfocused and writable
    fireEvent.keyDown(document, { key: "n" });
    expect(onCreateNew).toHaveBeenCalledTimes(1);
    expect(onCreateNew.mock.calls[0][0].id).toBe("all");

    // 3. `j` / `k` moves focus across table rows and `Enter` opens the focused record
    const row1 = screen.getByTestId("okf-row-kg/entities/task/ship-v8.md");
    const row2 = screen.getByTestId("okf-row-kg/entities/company/acme.md");
    fireEvent.keyDown(document, { key: "j" });
    expect(document.activeElement).toBe(row1);
    fireEvent.keyDown(document, { key: "j" });
    expect(document.activeElement).toBe(row2);
    fireEvent.keyDown(document, { key: "k" });
    expect(document.activeElement).toBe(row1);
    fireEvent.keyDown(row1, { key: "Enter" });
    expect(onOpenRecord).toHaveBeenCalledWith("kg/entities/task/ship-v8.md");

    // 4. Shortcuts pause while a toolbar popover is open
    fireEvent.click(screen.getByTestId("okf-filter-btn"));
    fireEvent.keyDown(document, { key: "n" });
    expect(onCreateNew).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: "Escape" });

    // 5. Switch to Board: Owner/Assignee circular monogram avatars render without duplicating the name,
    //    empty columns are explicitly quieted (`data-empty="true"`), and `j`/`k` navigates cards!
    fireEvent.click(screen.getByTestId("okf-layout-board"));
    const taskPerson = screen.getByTestId("okf-board-person-kg/entities/task/ship-v8.md");
    expect(taskPerson.textContent).toContain("QT");
    expect(taskPerson.textContent).toContain("Quang Thanh");
    expect(taskPerson.querySelector('[data-lead-shape="circle"]')).toBeTruthy();

    const companyPerson = screen.getByTestId("okf-board-person-kg/entities/company/acme.md");
    expect(companyPerson.textContent).toContain("AB");
    expect(companyPerson.textContent).toContain("Alice Brown");

    // Ensure assignee isn't duplicated in the card text
    const taskCard = screen.getByTestId("okf-board-card-kg/entities/task/ship-v8.md");
    expect((taskCard.textContent ?? "").match(/Quang Thanh/g)?.length).toBe(1);

    // Quiet empty columns (`draft`, `contested`, `deprecated` have 0 items; `unverified` and `human-reviewed` have 1)
    expect(screen.getByTestId("okf-board-col-draft").getAttribute("data-empty")).toBe("true");
    expect(screen.getByTestId("okf-board-col-contested").getAttribute("data-empty")).toBe("true");
    expect(screen.getByTestId("okf-board-col-unverified").getAttribute("data-empty")).toBeNull();

    // `j` / `k` steps between visible Board cards
    fireEvent.keyDown(document, { key: "j" });
    expect(document.activeElement).toBe(taskCard);
    fireEvent.keyDown(document, { key: "j" });
    expect(document.activeElement).toBe(screen.getByTestId("okf-board-card-kg/entities/company/acme.md"));

    // 6. Shortcuts pause when Record Drawer is open (`activeRecordPath !== null`) or space is read-only
    rerender(
      <OkfObjectWorkspace
        workspaceKey="ws-g8"
        okfStatus={g8Status}
        workspaceFiles={["kg/entities/company/acme.md", "kg/entities/task/ship-v8.md"]}
        writable={true}
        activeRecordPath="kg/entities/task/ship-v8.md"
        onOpenRecord={onOpenRecord}
        onCreateNew={onCreateNew}
      />,
    );
    fireEvent.keyDown(document, { key: "n" });
    expect(onCreateNew).toHaveBeenCalledTimes(1);

    rerender(
      <OkfObjectWorkspace
        workspaceKey="ws-g8"
        okfStatus={g8Status}
        workspaceFiles={["kg/entities/company/acme.md", "kg/entities/task/ship-v8.md"]}
        writable={false}
        activeRecordPath={null}
        onOpenRecord={onOpenRecord}
        onCreateNew={onCreateNew}
      />,
    );
    fireEvent.keyDown(document, { key: "n" });
    expect(onCreateNew).toHaveBeenCalledTimes(1);
  });

  it("renders docked CRM-style record panel with toggle button, monochrome hero avatar + subtitle, action bar, flat properties, segmented tabs, and time-grouped History feed", () => {
    const nowIso = new Date().toISOString();
    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const personDoc = [
      "---",
      "type: person",
      "id: person/jane-liu",
      "title: Jane Liu",
      "role: Head of platform",
      "company: Acme Corp",
      "email: jane@acme.com",
      `generated:`,
      `  by: tina-agent`,
      `  at: ${threeDaysAgo}`,
      "verified:",
      "  - by: Thanh Quang",
      `    at: ${nowIso}`,
      "tags:",
      "  - champion",
      "---",
      "",
      "# Jane Liu",
      "",
      "Met during discovery call.",
    ].join("\n");

    const onOpenRecord = vi.fn();
    const onCloseRecord = vi.fn();
    const onAskTina = vi.fn();

    const { rerender } = render(
      <OkfObjectWorkspace
        workspaceKey="ws-crm"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={onOpenRecord}
        onCloseRecord={onCloseRecord}
      />,
    );

    // Panel toggle opens the first visible record when closed
    const toggleBtn = screen.getByTestId("okf-panel-toggle");
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("okf-object-workspace").getAttribute("data-panel-open")).toBeNull();
    fireEvent.click(toggleBtn);
    expect(onOpenRecord).toHaveBeenCalledTimes(1);

    // When a record is open, workspace switches to docked mode and toggle closes the panel
    rerender(
      <OkfObjectWorkspace
        workspaceKey="ws-crm"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath="kg/entities/person/jane-liu.md"
        onOpenRecord={onOpenRecord}
        onCloseRecord={onCloseRecord}
        drawerSlot={
          <OkfRecordDrawer
            path="kg/entities/person/jane-liu.md"
            content={personDoc}
            loading={false}
            writable={true}
            editing={false}
            draft={personDoc}
            saveBusy={false}
            verifyBusy={false}
            devView={false}
            commitOnSave={true}
            commitMsg=""
            files={SAMPLE_FILES}
            resolveTitle={(p) => p}
            onDraftChange={vi.fn()}
            onCommitOnSaveChange={vi.fn()}
            onCommitMsgChange={vi.fn()}
            onStartEdit={vi.fn()}
            onSaveEdit={vi.fn()}
            onCancelEdit={vi.fn()}
            onVerify={vi.fn()}
            onOpenSupersede={vi.fn()}
            onExpandFullPage={vi.fn()}
            onClose={onCloseRecord}
            onNavigateDoc={vi.fn()}
            onAskTina={onAskTina}
          />
        }
      />,
    );

    const ws = screen.getByTestId("okf-object-workspace");
    expect(ws.getAttribute("data-panel-open")).toBe("true");
    expect(ws.className).toContain("workspacePanelDocked");

    const drawer = screen.getByTestId("okf-record-drawer");
    expect(drawer.querySelector('[data-lead-shape="circle"]')?.textContent).toBe("JL");
    expect(drawer.textContent).toContain("Head of platform at Acme Corp");
    expect(drawer.getAttribute("data-editing")).toBeNull();

    // Action bar buttons trigger Ask Tina
    fireEvent.click(screen.getByTestId("okf-drawer-ask"));
    expect(onAskTina).toHaveBeenCalledWith("Review and summarize kg/entities/person/jane-liu.md");

    // Time-grouped History buckets (Today + This week)
    fireEvent.click(screen.getByTestId("okf-drawer-tab-history"));
    expect(screen.getByTestId("okf-history-group-Today").textContent).toContain("Verified by Thanh Quang");
    expect(screen.getByTestId("okf-history-group-This week").textContent).toContain("Generated by tina-agent");

    // Toggle button closes the open panel
    const openToggle = screen.getByTestId("okf-panel-toggle");
    expect(openToggle.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(openToggle);
    expect(onCloseRecord).toHaveBeenCalledTimes(1);

    // Editing mode flags data-editing="true" so desktop CSS widens back to overlay reader/editor
    rerender(
      <OkfObjectWorkspace
        workspaceKey="ws-crm"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        compactDrawer={true}
        activeRecordPath="kg/entities/person/jane-liu.md"
        onOpenRecord={onOpenRecord}
        onCloseRecord={onCloseRecord}
        drawerSlot={
          <OkfRecordDrawer
            path="kg/entities/person/jane-liu.md"
            content={personDoc}
            loading={false}
            writable={true}
            editing={true}
            draft={personDoc}
            saveBusy={false}
            verifyBusy={false}
            devView={false}
            commitOnSave={true}
            commitMsg=""
            files={SAMPLE_FILES}
            resolveTitle={(p) => p}
            onDraftChange={vi.fn()}
            onCommitOnSaveChange={vi.fn()}
            onCommitMsgChange={vi.fn()}
            onStartEdit={vi.fn()}
            onSaveEdit={vi.fn()}
            onCancelEdit={vi.fn()}
            onVerify={vi.fn()}
            onOpenSupersede={vi.fn()}
            onExpandFullPage={vi.fn()}
            onClose={onCloseRecord}
            onNavigateDoc={vi.fn()}
          />
        }
      />,
    );
    expect(screen.getByTestId("okf-object-workspace").className).not.toContain("workspacePanelDocked");
    expect(screen.getByTestId("okf-record-drawer").getAttribute("data-editing")).toBe("true");
  });

  it("renders calm 2-row toolbar: icon-free saved views, quiet default Sort, and conditional active-filter strip", () => {
    render(
      <OkfObjectWorkspace
        workspaceKey="ws-toolbar-calm"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
      />,
    );

    // Saved View tabs are text + count only (no inline SVG icons)
    const allTab = screen.getByTestId("okf-saved-view-all-table");
    expect(allTab.querySelector("svg")).toBeNull();
    expect(allTab.textContent).toBe("All6");

    // Default Sort reads "Sort" (quiet) and expands only when customized
    const sortBtn = screen.getByTestId("okf-sort-btn");
    expect(sortBtn.textContent).toBe("Sort");
    fireEvent.click(sortBtn);
    fireEvent.click(screen.getByTestId("okf-sort-opt-name"));
    expect(screen.getByTestId("okf-sort-btn").textContent).toBe("Sort: Name");

    // Active filter bar stays unmounted when unfiltered
    expect(screen.queryByTestId("okf-active-filter-bar")).toBeNull();

    // Selecting a filtered Saved View mounts the slim active bar with chip + Clear + reconciled count
    fireEvent.click(screen.getByTestId("okf-saved-view-verified"));
    expect(screen.getByTestId("okf-saved-view-verified").getAttribute("aria-selected")).toBe("true");
    const activeBar = screen.getByTestId("okf-active-filter-bar");
    expect(activeBar.textContent).toContain("Trust: Human-reviewed");
    expect(activeBar.textContent).toContain("Showing 2 of 6");

    // Clicking Clear collapses the active filter bar AND restores selection to the All tab
    fireEvent.click(screen.getByTestId("okf-reset-filters"));
    expect(screen.queryByTestId("okf-active-filter-bar")).toBeNull();
    expect(screen.getByTestId("okf-saved-view-all-table").getAttribute("aria-selected")).toBe("true");

    // Switching a Saved View while Filter popover is open dismisses the popover cleanly
    fireEvent.click(screen.getByTestId("okf-filter-btn"));
    expect(screen.getByRole("dialog", { name: "Filter records" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("okf-saved-view-verified"));
    expect(screen.queryByRole("dialog", { name: "Filter records" })).toBeNull();

    // Pressing Escape closes only the open popover without propagating to document listeners behind it
    const onDocEscape = vi.fn();
    document.addEventListener("keydown", onDocEscape);
    try {
      fireEvent.click(screen.getByTestId("okf-filter-btn"));
      expect(screen.getByRole("dialog", { name: "Filter records" })).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Filter records" })).toBeNull();
      expect(onDocEscape).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", onDocEscape);
    }
  });

  it("assigns deterministic multi-color avatar tones to People across Table, Board, and Record Panel, and toggles data-bulk/data-checked on selection", () => {
    const peopleStatus: WorkspaceOkfStatus = {
      ...SAMPLE_OKF_STATUS,
      counts: { ...SAMPLE_OKF_STATUS.counts, total_concepts: 3 },
      counts_by_type: { person: 2, company: 1 },
      items: [
        {
          path: "kg/entities/person/jane-liu.md",
          title: "Jane Liu",
          entity_type: "person",
          trust_tier: "human-reviewed",
          lifecycle_status: "stable",
          stale: false,
          stale_malformed: false,
          contested: false,
          verified_before_last_change: false,
          needs_review: false,
          superseded_by: null,
          stale_after: null,
          updated_at: "2026-12-31T10:00:00Z",
          sources_count: 1,
          verified_by: "human/alice",
          generated_by: "tina-agent",
          tags: ["champion"],
          properties: { role: "VP Eng", company: "Acme Corp" },
        },
        {
          path: "kg/entities/person/thanh-quang.md",
          title: "Thanh Quang",
          entity_type: "person",
          trust_tier: "unverified",
          lifecycle_status: "stable",
          stale: false,
          stale_malformed: false,
          contested: false,
          verified_before_last_change: false,
          needs_review: true,
          superseded_by: null,
          stale_after: null,
          updated_at: "2026-12-30T10:00:00Z",
          sources_count: 0,
          verified_by: null,
          generated_by: "tina-agent",
          tags: [],
          properties: { role: "Founder", company: "Tina" },
        },
        SAMPLE_OKF_STATUS.items[0], // Acme Corp (company)
      ],
    };

    const janeTone = getPersonAvatarTone("Jane Liu");
    const quangTone = getPersonAvatarTone("Thanh Quang");
    expect(janeTone).not.toBe(quangTone);
    expect(getPersonAvatarTone("  jane liu  ")).toBe(janeTone);

    const personDoc = "---\ntype: person\ntitle: Jane Liu\n---\n\n# Jane Liu\n";
    render(
      <OkfObjectWorkspace
        workspaceKey="ws-people-tones"
        okfStatus={peopleStatus}
        workspaceFiles={[
          "kg/entities/person/jane-liu.md",
          "kg/entities/person/thanh-quang.md",
          "kg/entities/company/acme.md",
        ]}
        writable={true}
        activeRecordPath="kg/entities/person/jane-liu.md"
        onOpenRecord={vi.fn()}
        drawerSlot={
          <OkfRecordDrawer
            path="kg/entities/person/jane-liu.md"
            content={personDoc}
            loading={false}
            writable={true}
            editing={false}
            draft={personDoc}
            saveBusy={false}
            verifyBusy={false}
            devView={false}
            commitOnSave={true}
            commitMsg=""
            files={["kg/entities/person/jane-liu.md"]}
            resolveTitle={(p) => p}
            onDraftChange={vi.fn()}
            onCommitOnSaveChange={vi.fn()}
            onCommitMsgChange={vi.fn()}
            onStartEdit={vi.fn()}
            onSaveEdit={vi.fn()}
            onCancelEdit={vi.fn()}
            onVerify={vi.fn()}
            onOpenSupersede={vi.fn()}
            onExpandFullPage={vi.fn()}
            onClose={vi.fn()}
            onNavigateDoc={vi.fn()}
          />
        }
      />,
    );

    // Table People rows carry distinct deterministic orb tones; Company stays neutral (no person-tone)
    const janeRow = screen.getByTestId("okf-row-kg/entities/person/jane-liu.md");
    const quangRow = screen.getByTestId("okf-row-kg/entities/person/thanh-quang.md");
    const acmeRow = screen.getByTestId("okf-row-kg/entities/company/acme.md");
    const janeTableOrb = janeRow.querySelector('[data-lead-shape="circle"]');
    expect(janeTableOrb?.getAttribute("data-person-tone")).toBe(janeTone);
    expect(janeTableOrb?.getAttribute("data-avatar-style")).toBe("orb");
    expect(quangRow.querySelector('[data-lead-shape="circle"]')?.getAttribute("data-person-tone")).toBe(quangTone);
    expect(acmeRow.querySelector('[data-lead-shape="square"]')?.getAttribute("data-person-tone")).toBeNull();
    expect(acmeRow.querySelector('[data-lead-shape="square"]')?.getAttribute("data-avatar-style")).toBeNull();

    // Record Panel hero avatar shares the exact same orb style & tone as the table row
    const drawer = screen.getByTestId("okf-record-drawer");
    const drawerHeroOrb = drawer.querySelector('[data-lead-shape="circle"]');
    expect(drawerHeroOrb?.getAttribute("data-person-tone")).toBe(janeTone);
    expect(drawerHeroOrb?.getAttribute("data-avatar-style")).toBe("orb");

    // Table starts with no bulk flag or checked row, then activates both on selection
    const table = screen.getByTestId("okf-object-table");
    expect(table.getAttribute("data-bulk")).toBeNull();
    expect(janeRow.getAttribute("data-checked")).toBeNull();

    fireEvent.click(screen.getByTestId("okf-select-kg/entities/person/jane-liu.md"));
    expect(table.getAttribute("data-bulk")).toBe("true");
    expect(janeRow.getAttribute("data-checked")).toBe("true");
    expect(quangRow.getAttribute("data-checked")).toBeNull();

    // Clearing selection removes data-bulk and data-checked cleanly
    fireEvent.click(screen.getByTestId("okf-bulk-clear"));
    expect(table.getAttribute("data-bulk")).toBeNull();
    expect(janeRow.getAttribute("data-checked")).toBeNull();

    // Board Person cards carry matching person avatar tones
    fireEvent.click(screen.getByTestId("okf-layout-board"));
    const janeCard = screen.getByTestId("okf-board-card-kg/entities/person/jane-liu.md");
    expect(janeCard.querySelector('[data-lead-shape="circle"]')?.getAttribute("data-person-tone")).toBe(janeTone);

    // Table renders Arc UI-style Trust pills and inline 3D pearl orbs on Owner cells
    fireEvent.click(screen.getByTestId("okf-layout-table"));
    fireEvent.click(screen.getByTestId("okf-nav-object-company"));
    const companyRow = screen.getByTestId("okf-row-kg/entities/company/acme.md");
    expect(companyRow.querySelector('[data-pill-tone="human-reviewed"]')?.textContent).toBe("Human-reviewed");
    const ownerOrb = companyRow.querySelector('[data-avatar-style="orb"]');
    expect(ownerOrb?.getAttribute("data-person-tone")).toBe(getPersonAvatarTone("Alice"));
  });

  it("normalizes underscore task_status into info pill and keeps deprecated task status quiet", () => {
    const taskStatus: WorkspaceOkfStatus = {
      ...SAMPLE_OKF_STATUS,
      counts: { ...SAMPLE_OKF_STATUS.counts, total_concepts: 2 },
      counts_by_type: { task: 2 },
      items: [
        {
          path: "kg/entities/task/t-progress.md",
          title: "Evaluate weekly",
          entity_type: "task",
          trust_tier: "unverified",
          lifecycle_status: "stable",
          stale: false,
          stale_malformed: false,
          contested: false,
          verified_before_last_change: false,
          needs_review: true,
          superseded_by: null,
          stale_after: null,
          updated_at: "2026-12-31T08:00:00Z",
          sources_count: 0,
          verified_by: null,
          generated_by: "tina-agent",
          tags: [],
          properties: { task_status: "in_progress", assignee: "Thanh Quang" },
        },
        {
          path: "kg/entities/task/t-old.md",
          title: "Legacy check",
          entity_type: "task",
          trust_tier: "unverified",
          lifecycle_status: "stable",
          stale: false,
          stale_malformed: false,
          contested: false,
          verified_before_last_change: false,
          needs_review: true,
          superseded_by: null,
          stale_after: null,
          updated_at: "2026-12-30T08:00:00Z",
          sources_count: 0,
          verified_by: null,
          generated_by: "tina-agent",
          tags: [],
          properties: { task_status: "deprecated" },
        },
      ],
    };

    render(
      <OkfObjectWorkspace
        workspaceKey="ws-task-pills"
        okfStatus={taskStatus}
        workspaceFiles={["kg/entities/task/t-progress.md", "kg/entities/task/t-old.md"]}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("okf-nav-object-task"));
    const progressRow = screen.getByTestId("okf-row-kg/entities/task/t-progress.md");
    expect(progressRow.querySelector('[data-pill-tone="in-progress"]')?.textContent).toBe("in_progress");
    const oldRow = screen.getByTestId("okf-row-kg/entities/task/t-old.md");
    expect(oldRow.querySelector('[data-pill-tone="neutral"]')).toBeNull();
    expect(oldRow.textContent).toContain("deprecated");
  });

  it("wires TanStack Table pagination (25 / 50 / All), persisted Density toggle (Normal / Compact), and Skeleton loading rows", () => {
    const manyItems = Array.from({ length: 30 }, (_, idx) => ({
      path: `kg/entities/note/note-${idx + 1}.md`,
      title: `Note ${idx + 1}`,
      entity_type: "note",
      trust_tier: idx % 2 === 0 ? ("human-reviewed" as const) : ("unverified" as const),
      lifecycle_status: "stable" as const,
      stale: false,
      stale_malformed: false,
      contested: false,
      verified_before_last_change: false,
      needs_review: idx % 2 !== 0,
      superseded_by: null,
      stale_after: null,
      updated_at: `2026-12-${String(30 - (idx % 28)).padStart(2, "0")}T10:00:00Z`,
      sources_count: 0,
      verified_by: idx % 2 === 0 ? "human/alice" : null,
      generated_by: "tina-agent",
      tags: [],
      properties: {},
    }));
    const manyStatus: WorkspaceOkfStatus = {
      ...SAMPLE_OKF_STATUS,
      counts: { ...SAMPLE_OKF_STATUS.counts, total_concepts: 30 },
      counts_by_type: { note: 30 },
      items: manyItems,
    };

    const { rerender } = render(
      <OkfObjectWorkspace
        workspaceKey="ws-tanstack"
        okfStatus={manyStatus}
        workspaceFiles={manyItems.map((i) => i.path)}
        writable={true}
        isLoading={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
      />,
    );

    // Skeleton rows keep table header intact & disable select-all while loading
    expect(screen.getByTestId("okf-table-skeleton")).toBeTruthy();
    expect((screen.getByTestId("okf-select-all") as HTMLInputElement).disabled).toBe(true);

    // Once loaded, TanStack pagination displays 25 rows on page 1 and reconciles range
    rerender(
      <OkfObjectWorkspace
        workspaceKey="ws-tanstack"
        okfStatus={manyStatus}
        workspaceFiles={manyItems.map((i) => i.path)}
        writable={true}
        isLoading={false}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("okf-table-skeleton")).toBeNull();
    expect(screen.getByTestId("okf-table-footer").textContent).toContain("1–25 of 30");
    expect(screen.getByTestId("okf-pagination")).toBeTruthy();
    expect(screen.getAllByTestId(/^okf-row-/).length).toBe(25);

    // Advance to page 2 -> shows remaining 5 rows
    fireEvent.click(screen.getByTestId("okf-page-2"));
    expect(screen.getByTestId("okf-table-footer").textContent).toContain("26–30 of 30");
    expect(screen.getAllByTestId(/^okf-row-/).length).toBe(5);

    // Switching page size to All shows all 30 rows in one view
    fireEvent.click(screen.getByTestId("okf-page-size-all"));
    expect(screen.getAllByTestId(/^okf-row-/).length).toBe(30);

    // Density toggle switches data-density & persists to localStorage
    const table = screen.getByTestId("okf-object-table");
    expect(table.getAttribute("data-density")).toBe("normal");
    fireEvent.click(screen.getByTestId("okf-density-compact"));
    expect(table.getAttribute("data-density")).toBe("compact");
    expect(window.localStorage.getItem("tina.okfWorkspace.density.v1")).toBe("compact");
  });

  it("folds long Board lanes after 12 cards and supports Group by Trust / Object / Priority", () => {
    window.localStorage.removeItem("tina.okfWorkspace.boardGroupBy.v1");
    const boardItems: WorkspaceOkfStatus["items"] = Array.from({ length: 15 }, (_, idx) => ({
      path: idx < 10 ? `notes/note-${idx}.md` : `kg/entities/task/task-${idx}.md`,
      title: idx < 10 ? `Note ${idx}` : `Task ${idx}`,
      entity_type: idx < 10 ? "note" : "task",
      trust_tier: "unverified" as const,
      lifecycle_status: "stable" as const,
      stale: false,
      stale_malformed: false,
      contested: false,
      verified_before_last_change: false,
      needs_review: true,
      superseded_by: null,
      stale_after: null,
      updated_at: "2026-12-30T10:00:00Z",
      sources_count: 0,
      verified_by: null,
      generated_by: "tina-agent",
      tags: [],
      properties: idx >= 10 ? ({ priority: idx % 2 === 0 ? "high" : "low" } as Record<string, string>) : {},
    }));
    const boardStatus: WorkspaceOkfStatus = {
      ...SAMPLE_OKF_STATUS,
      counts: { ...SAMPLE_OKF_STATUS.counts, total_concepts: 15 },
      counts_by_type: { note: 10, task: 5 },
      items: boardItems,
    };

    render(
      <OkfObjectWorkspace
        workspaceKey="ws-board-group"
        okfStatus={boardStatus}
        workspaceFiles={boardItems.map((i) => i.path)}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Board view" }));

    // Unverified lane has 15 cards -> folds to 12 initially with "Show 3 more"
    expect(screen.getAllByTestId(/^okf-board-card-/).length).toBe(12);
    const expandBtn = screen.getByTestId("okf-board-expand-unverified");
    expect(expandBtn.textContent).toBe("Show 3 more");
    fireEvent.click(expandBtn);
    expect(screen.getAllByTestId(/^okf-board-card-/).length).toBe(15);
    expect(screen.getByTestId("okf-board-expand-unverified").textContent).toBe("Show less");
    expect(screen.getByTestId("okf-board-footer").textContent).toContain("Drag cards to Verify");

    // Switch to Object grouping -> splits cleanly into Notes & Docs (10) and Tasks (5)
    fireEvent.click(screen.getByTestId("okf-board-group-object"));
    expect(screen.getByTestId("okf-board-count-note").textContent).toBe("10");
    expect(screen.getByTestId("okf-board-count-task").textContent).toBe("5");
    expect(window.localStorage.getItem("tina.okfWorkspace.boardGroupBy.v1")).toBe("object");
    expect(screen.getByTestId("okf-board-footer").textContent).toContain("Switch to Trust grouping to drag cards");

    // Switch to Priority grouping -> shows High (3), Low (2), No priority (10)
    fireEvent.click(screen.getByTestId("okf-board-group-priority"));
    expect(screen.getByTestId("okf-board-count-high").textContent).toBe("3");
    expect(screen.getByTestId("okf-board-count-low").textContent).toBe("2");
    expect(screen.getByTestId("okf-board-count-none").textContent).toBe("10");

    window.localStorage.removeItem("tina.okfWorkspace.boardGroupBy.v1");
  });

  it("saves, restores, updates, and deletes Custom Saved Views with reconciled counts and localStorage persistence", () => {
    window.localStorage.removeItem("tina.okfWorkspace.customViews.v1");
    window.localStorage.removeItem("tina.okfWorkspace.prefs.v1");

    render(
      <OkfObjectWorkspace
        workspaceKey="ws-custom-views"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
      />,
    );

    // Apply Filter (Unverified) + Search ("Beta") + Sort (Name asc)
    fireEvent.click(screen.getByTestId("okf-filter-btn"));
    fireEvent.click(screen.getByTestId("okf-filter-field-trust"));
    fireEvent.click(screen.getByTestId("okf-filter-opt-trust-unverified"));

    const searchInput = screen.getByTestId("okf-table-search") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "Beta" } });

    fireEvent.click(screen.getByTestId("okf-sort-btn"));
    fireEvent.click(screen.getByTestId("okf-sort-opt-name"));

    // Save custom view via active filter bar CTA
    fireEvent.click(screen.getByTestId("okf-save-view-bar-btn"));
    const nameInput = screen.getByTestId("okf-save-view-name");
    fireEvent.change(nameInput, { target: { value: "Unverified Beta" } });
    fireEvent.click(screen.getByTestId("okf-save-view-submit"));

    const customTab = screen.getByTestId("okf-saved-view-custom:unverified-beta");
    expect(customTab.getAttribute("aria-selected")).toBe("true");
    expect(customTab.textContent).toContain("Unverified Beta");
    expect(customTab.textContent).toContain("1");
    expect(window.localStorage.getItem("tina.okfWorkspace.customViews.v1")).toContain("Unverified Beta");

    // Switch back to All -> clears search & filters; switch back to custom tab -> restores search + filter + sort
    fireEvent.click(screen.getByTestId("okf-saved-view-all-table"));
    expect((screen.getByTestId("okf-table-search") as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByTestId("okf-saved-view-custom:unverified-beta"));
    expect((screen.getByTestId("okf-table-search") as HTMLInputElement).value).toBe("Beta");
    expect(screen.getByTestId("okf-sort-btn").textContent).toContain("Sort: Name");

    // Editing search while on custom view marks it dirty and surfaces Update CTA
    fireEvent.change(screen.getByTestId("okf-table-search"), { target: { value: "" } });
    const updateBtn = screen.getByTestId("okf-update-view-btn");
    expect(updateBtn.textContent).toContain('Update "Unverified Beta"');
    fireEvent.click(updateBtn);
    expect(screen.queryByTestId("okf-update-view-btn")).toBeNull();

    // Deleting the active custom view removes its tab and falls back cleanly to built-in All
    fireEvent.click(screen.getByTestId("okf-delete-view-custom:unverified-beta"));
    expect(screen.queryByTestId("okf-saved-view-custom:unverified-beta")).toBeNull();
    expect(screen.getByTestId("okf-saved-view-all-table").getAttribute("aria-selected")).toBe("true");

    window.localStorage.removeItem("tina.okfWorkspace.customViews.v1");
    window.localStorage.removeItem("tina.okfWorkspace.prefs.v1");
  });

  it("keeps Full-page Record View inside OkfObjectWorkspace with Object breadcrumb, hero avatar, Properties strip, and filtered Mentioned in backlinks", async () => {
    window.localStorage.clear();
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

    const acmeDoc = [
      "---",
      "type: company",
      "id: company/acme",
      "title: Acme Corp",
      "domain: acme.io",
      "industry: Logistics",
      "owner: Jane Liu",
      "stale_after: 2099-05-01T00:00:00Z",
      "tags:",
      "  - prospect",
      "  - logistics",
      "generated:",
      "  by: agent:tina",
      "  at: 2026-12-30T10:00:00Z",
      "---",
      "",
      "# Acme Corp",
      "",
      "## Summary",
      "Enterprise logistics partner.",
    ].join("\n");

    const janeDoc = [
      "---",
      "type: person",
      "id: person/jane",
      "title: Jane Liu",
      "role: VP Operations",
      "company: Acme Corp",
      "email: jane@acme.io",
      "---",
      "",
      "# Jane Liu",
      "",
      "Key decision maker at [[Acme Corp]].",
    ].join("\n");

    const testFiles = [
      ...SAMPLE_FILES,
      "kg/entities/person/jane.md",
      "kg/entities/meeting/acme-intro.md",
      "kg/index.md",
      "kg/entities/index.md",
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/workspace/attached")) return json({ active: null, slots: {} });
        if (url.includes("/api/workspace/active")) {
          return json({
            subject: "7",
            active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" }],
          });
        }
        if (url.includes("/api/workspace/shared")) return json({ memberships: [] });
        if (url.includes("/api/workspace/tree")) return json({ files: testFiles });
        if (url.includes("/api/workspace/okf/status")) return json(SAMPLE_OKF_STATUS);
        if (url.includes("/api/workspace/okf/memory")) {
          return json({ available: true, store_scope: "_system", total_topics: 0, total_bullets: 0, truncated: false, topics: [] });
        }
        if (url.includes("/api/workspace/search")) {
          return json({
            bounded: false,
            hits: [
              { path: "kg/index.md", line: 12, text: "Acme Corp" },
              { path: "kg/entities/index.md", line: 4, text: "Acme Corp" },
              { path: "kg/log.md", line: 2, text: "Acme Corp" },
              { path: "kg/entities/company/acme.md", line: 1, text: "Acme Corp" },
              { path: "kg/entities/person/jane.md", line: 9, text: "[[Acme Corp]]" },
              { path: "kg/entities/person/jane.md", line: 15, text: "Acme Corp" },
              { path: "kg/entities/meeting/acme-intro.md", line: 5, text: "Acme Corp" },
            ],
          });
        }
        if (url.includes("/api/workspace/document")) {
          const isJane = url.includes("jane.md");
          return json({
            content: isJane ? janeDoc : acmeDoc,
            sha256: (isJane ? "d" : "c").repeat(64),
            writable: true,
          });
        }
        if (url.includes("/api/workspace/purpose")) return json({ purpose: "Personal" });
        if (url.includes("/api/meetings")) return json({ meetings: [] });
        return json({});
      }),
    );

    render(<KnowledgeView onAskTina={vi.fn()} />);
    expect(await screen.findByTestId("okf-object-workspace")).toBeTruthy();

    // Open Companies -> Acme Corp -> Full page
    fireEvent.click(screen.getByTestId("okf-nav-object-company"));
    fireEvent.click(await screen.findByTestId("okf-row-kg/entities/company/acme.md"));
    expect(await screen.findByTestId("okf-record-drawer")).toBeTruthy();
    fireEvent.click(screen.getByTestId("okf-drawer-expand"));

    // Stays INSIDE OkfObjectWorkspace with pinned Objects sidebar & renders embedded document view
    expect(await screen.findByTestId("okf-document-view")).toBeTruthy();
    expect(screen.getByTestId("okf-object-workspace")).toBeTruthy();
    expect(screen.getByTestId("okf-nav-object-company").getAttribute("aria-current")).toBe("page");
    expect(screen.queryByTestId("okf-record-drawer")).toBeNull();

    // True Object breadcrumb ("Companies", NOT "Topics & Orgs") & hero entity header ("Company", monogram "AC")
    const crumb = screen.getByTestId("lucian-breadcrumb");
    expect(within(crumb).getByRole("button", { name: "Companies" })).toBeTruthy();
    expect(within(crumb).queryByText("Topics & Orgs")).toBeNull();

    const header = screen.getByTestId("knowledge-page-header");
    expect(within(header).getByTestId("knowledge-page-entity-label").textContent).toBe("Company");
    expect(header.querySelector('[data-lead-shape="square"]')?.textContent).toBe("AC");

    // Hairline Properties strip displays populated fields, clickable external domain link, Review by, and Tags
    const propsStrip = screen.getByTestId("knowledge-page-properties");
    const domainLink = within(propsStrip).getByRole("link", { name: /acme\.io/i });
    expect(domainLink.getAttribute("href")).toBe("https://acme.io/");
    expect(within(propsStrip).getByText("Logistics")).toBeTruthy();
    expect(within(propsStrip).getByText("Jane Liu")).toBeTruthy();
    expect(within(propsStrip).getByText("2099-05-01")).toBeTruthy();
    expect(within(propsStrip).getByText("#prospect")).toBeTruthy();

    // Mentioned in rail filters out kg/index.md, kg/entities/index.md, kg/log.md, self, and duplicates -> shows 2 real items
    const backlinksSection = await screen.findByTestId("knowledge-backlinks-section");
    await waitFor(() => {
      expect(within(backlinksSection).getByTestId("knowledge-backlink-kg/entities/person/jane.md")).toBeTruthy();
    });
    expect(within(backlinksSection).getByTestId("knowledge-backlink-kg/entities/meeting/acme-intro.md")).toBeTruthy();
    expect(within(backlinksSection).queryByText("Index")).toBeNull();
    expect(backlinksSection.textContent).toContain("Mentioned in");
    expect(backlinksSection.textContent).toContain("2");

    // Click Person backlink -> stays in Full-page Record View with 3D pearl orb & Person entity header
    fireEvent.click(within(backlinksSection).getByTestId("knowledge-backlink-kg/entities/person/jane.md"));
    await waitFor(() => {
      expect(screen.getByTestId("knowledge-page-entity-label").textContent).toBe("Person");
    });
    const personHeader = screen.getByTestId("knowledge-page-header");
    expect(personHeader.querySelector('[data-avatar-style="orb"]')).toBeTruthy();
    expect(within(screen.getByTestId("knowledge-page-properties")).getByText("VP Operations")).toBeTruthy();

    // Back button returns cleanly to Companies table with no stray drawer
    fireEvent.click(screen.getByTestId("knowledge-back-to-objects"));
    expect(screen.queryByTestId("okf-document-view")).toBeNull();
    expect(screen.getByRole("heading", { name: "Companies" })).toBeTruthy();
    expect(screen.queryByTestId("okf-record-drawer")).toBeNull();

    window.localStorage.clear();
  });

  it("floats the bulk action bar with Escape cancel/clear and dynamically fades overflowing Saved Views tabs", () => {
    window.localStorage.clear();
    const onBulkDeprecate = vi.fn();

    render(
      <OkfObjectWorkspace
        workspaceKey="ws-pkg7"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
        onBulkVerify={vi.fn()}
        onBulkDeprecate={onBulkDeprecate}
      />,
    );

    // Select two records -> floating bottom pill mounts with data-floating="true"
    fireEvent.click(screen.getByTestId("okf-select-kg/entities/company/acme.md"));
    fireEvent.click(screen.getByTestId("okf-select-kg/entities/company/beta.md"));
    const bulkBar = screen.getByTestId("okf-bulk-bar");
    expect(bulkBar.getAttribute("data-floating")).toBe("true");
    expect(bulkBar.textContent).toContain("2 selected");

    // Enter 2-step deprecate confirm -> first Escape cancels confirmation while keeping selection
    fireEvent.click(screen.getByTestId("okf-bulk-deprecate"));
    expect(screen.getByTestId("okf-bulk-confirm-deprecate")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("okf-bulk-confirm-deprecate")).toBeNull();
    expect(screen.getByTestId("okf-bulk-bar").textContent).toContain("2 selected");

    // Second Escape clears selection and dismisses the floating pill
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("okf-bulk-bar")).toBeNull();
    expect(onBulkDeprecate).not.toHaveBeenCalled();

    // Simulate horizontal overflow on Saved Views tablist -> toggles data-fade-right / data-fade-left dynamically
    const tabsWrap = screen.getByTestId("okf-view-tabs-wrap");
    const tablist = screen.getByTestId("okf-view-switcher");
    let scrollLeftVal = 0;
    Object.defineProperty(tablist, "clientWidth", { configurable: true, get: () => 220 });
    Object.defineProperty(tablist, "scrollWidth", { configurable: true, get: () => 460 });
    Object.defineProperty(tablist, "scrollLeft", {
      configurable: true,
      get: () => scrollLeftVal,
      set: (v: number) => {
        scrollLeftVal = v;
      },
    });

    fireEvent.scroll(tablist);
    expect(tabsWrap.getAttribute("data-fade-left")).toBeNull();
    expect(tabsWrap.getAttribute("data-fade-right")).toBe("true");

    scrollLeftVal = 80;
    fireEvent.scroll(tablist);
    expect(tabsWrap.getAttribute("data-fade-left")).toBe("true");
    expect(tabsWrap.getAttribute("data-fade-right")).toBe("true");

    scrollLeftVal = 240;
    fireEvent.scroll(tablist);
    expect(tabsWrap.getAttribute("data-fade-left")).toBe("true");
    expect(tabsWrap.getAttribute("data-fade-right")).toBeNull();
  });

  it("supports upgraded + New Page modal with Research template, tailored quick fields, and plain-language custom objects", async () => {
    window.localStorage.clear();
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    const savedPayloads: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/workspace/attached")) return json({ active: null, slots: {} });
        if (url.includes("/api/workspace/active")) {
          return json({
            subject: "7",
            active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" }],
          });
        }
        if (url.includes("/api/workspace/shared")) return json({ memberships: [] });
        if (url.includes("/api/workspace/tree")) return json({ files: SAMPLE_FILES });
        if (url.includes("/api/workspace/okf/status")) return json(SAMPLE_OKF_STATUS);
        if (url.includes("/api/workspace/okf/memory")) {
          return json({ available: true, store_scope: "_system", total_topics: 0, total_bullets: 0, truncated: false, topics: [] });
        }
        if (url.includes("/api/workspace/document") && init?.method === "PUT") {
          const body = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
          savedPayloads.push(body);
          return json({ sha256: "e".repeat(64) });
        }
        if (url.includes("/api/workspace/document")) {
          return json({ content: "# Saved\n", sha256: "e".repeat(64), writable: true });
        }
        if (url.includes("/api/workspace/purpose")) return json({ purpose: "Personal" });
        if (url.includes("/api/meetings")) return json({ meetings: [] });
        return json({});
      }),
    );

    render(<KnowledgeView onAskTina={vi.fn()} />);
    expect(await screen.findByTestId("okf-object-workspace")).toBeTruthy();

    // Custom Object (Vendors) uses plain-language copy (no raw kg/entities/ path jargon)
    fireEvent.click(screen.getByTestId("okf-nav-object-vendor"));
    fireEvent.click(screen.getByTestId("okf-new-record-btn"));
    const vendorDialog = await screen.findByRole("dialog", { name: /Create new page/i });
    expect(vendorDialog.textContent).toContain("New Vendor");
    expect(vendorDialog.textContent).not.toContain("kg/entities/vendor");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Create new page/i })).toBeNull();
    });

    // All Knowledge -> New Page shows 10 compact chips including Research + tailored quick fields
    fireEvent.click(screen.getByTestId("okf-nav-object-all"));
    fireEvent.click(screen.getByTestId("okf-new-record-btn"));
    const dialog = await screen.findByRole("dialog", { name: /Create new page/i });

    // Switch to Company -> fill Domain -> switch to Research -> clears stale Domain & shows Owner/Tags
    fireEvent.click(within(dialog).getByTestId("knowledge-new-kind-company"));
    expect((within(dialog).getByLabelText("Page title") as HTMLInputElement).placeholder).toContain("Acme Corp");
    fireEvent.change(within(dialog).getByTestId("knowledge-new-field-domain"), { target: { value: "temp.io" } });

    fireEvent.click(within(dialog).getByTestId("knowledge-new-kind-research"));
    expect(within(dialog).queryByTestId("knowledge-new-field-domain")).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Page title"), { target: { value: "JEPA Architecture Notes" } });
    fireEvent.change(within(dialog).getByTestId("knowledge-new-field-owner"), { target: { value: "Jane Liu" } });
    fireEvent.change(within(dialog).getByTestId("knowledge-new-field-tags"), { target: { value: "ai, #jepa, AI" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /Create page/i }));

    await waitFor(() => {
      expect(savedPayloads).toHaveLength(1);
    });
    expect(savedPayloads[0].path).toBe("kg/entities/research/jepa-architecture-notes.md");
    const savedContent = String(savedPayloads[0].content);
    expect(savedContent).toContain("type: research");
    expect(savedContent).toContain("owner: Jane Liu");
    expect(savedContent).toContain("- ai");
    expect(savedContent).toContain("- jepa");
    expect(savedContent).not.toContain("temp.io");

    window.localStorage.clear();
  });

  it("groups Knowledge Health issues by type with collapsed multi-item info groups, severity filtering, and plain-language Backup & Portability panes", async () => {
    window.localStorage.clear();
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

    const testFiles = [
      ...SAMPLE_FILES,
      "kg/entities/task/t1.md",
      "kg/entities/task/t2.md",
      "kg/entities/task/t3.md",
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/workspace/attached")) return json({ active: null, slots: {} });
        if (url.includes("/api/workspace/active")) {
          return json({
            subject: "7",
            active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/w/7", write: true, primary: true, name: "Personal" }],
          });
        }
        if (url.includes("/api/workspace/shared")) return json({ memberships: [] });
        if (url.includes("/api/workspace/tree")) return json({ files: testFiles });
        if (url.includes("/api/workspace/okf/status")) return json(SAMPLE_OKF_STATUS);
        if (url.includes("/api/workspace/okf/memory")) {
          return json({ available: true, store_scope: "_system", total_topics: 0, total_bullets: 0, truncated: false, topics: [] });
        }
        if (url.includes("/api/workspace/okf/validate")) {
          return json({
            ok: false,
            bundle_version: "0.3",
            needs_bundle_upgrade: false,
            writable: true,
            files_checked: 10,
            truncated: false,
            issues_truncated: false,
            summary: { errors: 1, warnings: 1, info: 3 },
            issues: [
              {
                severity: "info",
                code: "non_okf_status",
                path: "kg/entities/task/t1.md",
                message: "Uses workspace status `open`.",
                fix_action: "open_page",
              },
              {
                severity: "info",
                code: "non_okf_status",
                path: "kg/entities/task/t2.md",
                message: "Uses workspace status `open`.",
                fix_action: "open_page",
              },
              {
                severity: "info",
                code: "non_okf_status",
                path: "kg/entities/task/t3.md",
                message: "Uses workspace status `open`.",
                fix_action: "open_page",
              },
              {
                severity: "warning",
                code: "stale_document",
                path: "kg/entities/company/beta.md",
                message: "Review due since 2025-01-01.",
                fix_action: "verify_page",
              },
              {
                severity: "error",
                code: "broken_superseded_by",
                path: "kg/entities/decision/pricing-v1.md",
                message: "Replacement target missing.",
                fix_action: "open_page",
              },
            ],
          });
        }
        if (url.includes("/api/workspace/git-remote-status")) return json({ configured: false, remote: null });
        if (url.includes("/api/workspace/git-token")) return json({ set: false, masked: null });
        if (url.includes("/api/workspace/git")) return json({ branch: "main", commits: [], changes: [] });
        if (url.includes("/api/workspace/purpose")) return json({ purpose: "Personal" });
        if (url.includes("/api/meetings")) return json({ meetings: [] });
        return json({});
      }),
    );

    render(<KnowledgeView onAskTina={vi.fn()} />);
    expect(await screen.findByTestId("okf-object-workspace")).toBeTruthy();

    fireEvent.click(screen.getByTestId("okf-nav-sync"));
    const healthCard = await screen.findByRole("region", { name: "Knowledge Health" });

    // Error & Warning groups start expanded, while multi-item Info group starts collapsed
    const errGroup = await within(healthCard).findByTestId("okf-health-group-broken_superseded_by");
    const warnGroup = within(healthCard).getByTestId("okf-health-group-stale_document");
    const infoGroup = within(healthCard).getByTestId("okf-health-group-non_okf_status");

    expect(within(errGroup).getByRole("button", { name: /Broken replacement link/i }).getAttribute("aria-expanded")).toBe("true");
    expect(within(warnGroup).getByRole("button", { name: /Overdue for review/i }).getAttribute("aria-expanded")).toBe("true");
    const infoToggle = within(infoGroup).getByRole("button", { name: /Legacy status labels/i });
    expect(infoToggle.getAttribute("aria-expanded")).toBe("false");
    expect(infoGroup.textContent).toContain("3 pages");
    expect(within(infoGroup).queryByText("Uses workspace status `open`.")).toBeNull();

    // Expanding the collapsed Info group reveals all 3 task rows
    fireEvent.click(infoToggle);
    expect(infoToggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(infoGroup).getAllByRole("listitem")).toHaveLength(3);

    // Clicking severity filter pill filters visible groups and "Show all" restores all 3 groups
    fireEvent.click(within(healthCard).getByTestId("okf-health-filter-error"));
    expect(within(healthCard).getByTestId("okf-health-group-broken_superseded_by")).toBeTruthy();
    expect(within(healthCard).queryByTestId("okf-health-group-stale_document")).toBeNull();
    expect(within(healthCard).queryByTestId("okf-health-group-non_okf_status")).toBeNull();

    fireEvent.click(within(healthCard).getByTestId("okf-health-filter-reset"));
    expect(within(healthCard).getByTestId("okf-health-group-stale_document")).toBeTruthy();
    expect(within(healthCard).getByTestId("okf-health-group-non_okf_status")).toBeTruthy();

    // Backup & Portability renders paired Export backup and Import archive panes cleanly
    const portability = within(healthCard).getByTestId("okf-portability-section");
    expect(portability.textContent).toContain("Backup & Portability");
    expect(portability.textContent).toContain("Export backup");
    expect(portability.textContent).toContain("Import archive");

    window.localStorage.clear();
  });

  it("supports official uiarc ResizablePanels for Objects Sidebar (collapsible + restore) and Docked Record Panel with keyboard, reset, persistence, and editing hide", async () => {
    window.localStorage.clear();
    const { rerender, unmount } = render(
      <OkfObjectWorkspace
        workspaceKey="ws-resize"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath="kg/entities/company/acme.md"
        drawerEditing={false}
        onOpenRecord={vi.fn()}
        drawerSlot={<div data-testid="mock-drawer">Drawer</div>}
      />,
    );

    const workspace = screen.getByTestId("okf-object-workspace");
    const sidebarHandle = screen.getByTestId("okf-resize-sidebar");
    const drawerHandle = screen.getByTestId("okf-resize-drawer");

    // Official uiarc ResizablePanels divider exposes role=separator + percent share aria-valuenow (default 16%)
    expect(sidebarHandle.getAttribute("role")).toBe("separator");
    expect(sidebarHandle.getAttribute("aria-valuenow")).toBe("16");
    expect(drawerHandle.getAttribute("aria-valuenow")).toBe(String(OKF_PANEL_BOUNDS.drawer.defaultWidth));

    // Pressing Enter collapses the collapsible Objects sidebar and announces restore prompt; double-click resets it open
    fireEvent.keyDown(sidebarHandle, { key: "Enter" });
    await waitFor(() => {
      expect(sidebarHandle.getAttribute("data-collapsed")).toBe("before");
      expect(sidebarHandle.getAttribute("aria-valuetext")).toContain("Objects sidebar hidden");
    });
    fireEvent.doubleClick(sidebarHandle);
    await waitFor(() => {
      expect(sidebarHandle.getAttribute("data-collapsed")).toBeNull();
      expect(Number(sidebarHandle.getAttribute("aria-valuenow"))).toBeGreaterThan(0);
    });

    // Drawer handle sits on the left edge of the right pane: ArrowLeft widens, ArrowRight narrows
    fireEvent.keyDown(drawerHandle, { key: "ArrowLeft", shiftKey: true });
    const widenedDrawer = OKF_PANEL_BOUNDS.drawer.defaultWidth + 48;
    expect(drawerHandle.getAttribute("aria-valuenow")).toBe(String(widenedDrawer));
    expect(workspace.style.getPropertyValue("--okf-drawer-width")).toBe(`${widenedDrawer}px`);

    // Entering editing mode hides the docked drawer resize handle cleanly
    rerender(
      <OkfObjectWorkspace
        workspaceKey="ws-resize"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath="kg/entities/company/acme.md"
        drawerEditing={true}
        onOpenRecord={vi.fn()}
        drawerSlot={<div data-testid="mock-drawer">Drawer</div>}
      />,
    );
    expect(screen.queryByTestId("okf-resize-drawer")).toBeNull();

    // Persisted drawer width restores cleanly across remount and resets on 0
    unmount();
    render(
      <OkfObjectWorkspace
        workspaceKey="ws-resize"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath="kg/entities/company/acme.md"
        drawerEditing={false}
        onOpenRecord={vi.fn()}
        drawerSlot={<div data-testid="mock-drawer">Drawer</div>}
      />,
    );
    expect(screen.getByTestId("okf-resize-drawer").getAttribute("aria-valuenow")).toBe(String(widenedDrawer));
    fireEvent.keyDown(screen.getByTestId("okf-resize-drawer"), { key: "0" });
    expect(screen.getByTestId("okf-resize-drawer").getAttribute("aria-valuenow")).toBe(
      String(OKF_PANEL_BOUNDS.drawer.defaultWidth),
    );

    window.localStorage.clear();
  });

  it("extracts clean plain-text excerpts for Entity Hover Cards", () => {
    const sample = [
      "---",
      "id: company/acme",
      "type: company",
      "title: Acme Corp",
      "---",
      "",
      "# Acme Corp",
      "",
      "## Overview",
      "",
      "Enterprise **logistics** partner led by [[Jane Liu]] with [portal](https://acme.io) access.",
      "",
      "```ts",
      "const ignored = true;",
      "```",
      "",
      "- Evaluates [[Pricing Strategy|Q4 pricing]] for 2027 rollout.",
    ].join("\n");

    const excerpt = extractOkfMarkdownExcerpt(sample);
    expect(excerpt).toBe("Enterprise logistics partner led by Jane Liu with portal access. Evaluates Q4 pricing for 2027 rollout.");
    expect(extractOkfMarkdownExcerpt("---\ntitle: Empty\n---\n\n# Empty\n\n## Overview\n")).toBeNull();
  });

  it("renders Entity Hover Card on table rows and entity cells with lazy cached excerpt, Escape dismiss, active suppression, and Open action", async () => {
    clearOkfHoverExcerptCache();
    window.localStorage.clear();

    const docFetches: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/workspace/file")) {
          docFetches.push(url);
          return new Response(
            JSON.stringify({
              content:
                "---\ntype: company\ntitle: Acme Corp\n---\n\n# Acme Corp\n\nStrategic enterprise logistics customer piloting TINA meeting memory.",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );

    const onOpenRecord = vi.fn();
    const { rerender } = render(
      <OkfObjectWorkspace
        workspaceKey="ws-hover-card"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={onOpenRecord}
      />,
    );

    const acmeRow = screen.getByTestId("okf-row-kg/entities/company/acme.md");
    const trigger = acmeRow.querySelector('[data-hover-card-trigger="kg/entities/company/acme.md"]') as HTMLElement;
    expect(trigger).toBeTruthy();

    // Hovering waits for hover intent delay, then displays instant metadata + lazy fetched excerpt
    fireEvent.mouseEnter(trigger);
    const card = await screen.findByTestId("okf-hover-card", {}, { timeout: 1500 });
    expect(card.getAttribute("data-preview-path")).toBe("kg/entities/company/acme.md");
    expect(card.textContent).toContain("Acme Corp");
    expect(card.textContent).toContain("Verified");
    expect(card.textContent).toContain("acme.io");
    const excerptEl = await within(card).findByTestId("okf-hover-card-excerpt");
    expect(excerptEl.textContent).toContain("Strategic enterprise logistics customer piloting TINA meeting memory.");
    expect(docFetches).toHaveLength(1);

    // Pressing Escape dismisses the hover card cleanly
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("okf-hover-card")).toBeNull();
    });

    // Leaving and re-hovering clears uiarc's Escape dismiss guard and uses cached excerpt (no second fetch)
    fireEvent.mouseLeave(trigger);
    fireEvent.mouseEnter(trigger);
    const card2 = await screen.findByTestId("okf-hover-card", {}, { timeout: 1500 });
    expect(within(card2).getByTestId("okf-hover-card-excerpt").textContent).toContain("Strategic enterprise logistics");
    expect(docFetches).toHaveLength(1);

    fireEvent.click(within(card2).getByTestId("okf-hover-card-open"));
    expect(onOpenRecord).toHaveBeenCalledWith("kg/entities/company/acme.md");
    await waitFor(() => {
      expect(screen.queryByTestId("okf-hover-card")).toBeNull();
    });

    // When Acme Corp is already open as activeRecordPath, hovering its table Name cell is suppressed
    rerender(
      <OkfObjectWorkspace
        workspaceKey="ws-hover-card"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath="kg/entities/company/acme.md"
        onOpenRecord={onOpenRecord}
      />,
    );
    const activeAcmeRow = screen.getByTestId("okf-row-kg/entities/company/acme.md");
    expect(activeAcmeRow.querySelector('[data-hover-card-trigger="kg/entities/company/acme.md"]')).toBeNull();

    clearOkfHoverExcerptCache();
    window.localStorage.clear();
  });

  it("renames titles cleanly in place via renameDocumentTitle (frontmatter + H1 + plain notes)", () => {
    const okfDoc = "---\nid: company/acme\ntype: company\ntitle: Acme Corp\nstatus: stable\n---\n\n# Acme Corp\n\nBody text.\n";
    const renamed = renameDocumentTitle(okfDoc, "kg/entities/company/acme.md", "Acme Logistics");
    expect(renamed).toContain("title: Acme Logistics");
    expect(renamed).toContain("# Acme Logistics");
    expect(renamed).toContain("Body text.");
    expect(renamed).not.toContain("# Acme Corp");

    const plainNote = "# Draft Idea\n\nSome notes.\n";
    expect(renameDocumentTitle(plainNote, "notes/idea.md", "Launch Plan")).toBe("# Launch Plan\n\nSome notes.\n");

    const headlessNote = "Just body lines.\n";
    expect(renameDocumentTitle(headlessNote, "notes/raw.md", "Named Note")).toBe("# Named Note\n\nJust body lines.\n");
  });

  it("supports official @uiarc/inline-edit for in-place title rename inside OkfRecordDrawer (Enter saves, Escape cancels without closing drawer, empty validates)", async () => {
    const onRenameTitle = vi.fn(async () => {});
    const onClose = vi.fn();
    const docRaw = "---\nid: company/acme\ntype: company\ntitle: Acme Corp\nstatus: stable\n---\n\n# Acme Corp\n\nEnterprise partner.";

    render(
      <OkfRecordDrawer
        path="kg/entities/company/acme.md"
        content={docRaw}
        loading={false}
        writable={true}
        editing={false}
        draft={docRaw}
        saveBusy={false}
        verifyBusy={false}
        devView={false}
        commitOnSave={true}
        commitMsg=""
        files={SAMPLE_FILES}
        resolveTitle={(p) => p}
        onDraftChange={vi.fn()}
        onCommitOnSaveChange={vi.fn()}
        onCommitMsgChange={vi.fn()}
        onStartEdit={vi.fn()}
        onSaveEdit={vi.fn()}
        onCancelEdit={vi.fn()}
        onVerify={vi.fn()}
        onRenameTitle={onRenameTitle}
        onOpenSupersede={vi.fn()}
        onExpandFullPage={vi.fn()}
        onClose={onClose}
        onNavigateDoc={vi.fn()}
      />,
    );

    // Heading preserves semantic role=heading with accessible title text
    expect(screen.getByRole("heading", { name: "Acme Corp" })).toBeTruthy();

    // Click inline-edit trigger -> edit -> Escape cancels without closing the drawer
    fireEvent.click(screen.getByTestId("okf-drawer-title-edit-trigger"));
    const input = screen.getByTestId("okf-drawer-title-edit-input") as HTMLInputElement;
    expect(input.value).toBe("Acme Corp");
    fireEvent.change(input, { target: { value: "Temporary Name" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("okf-drawer-title-edit-input")).toBeNull();
    expect(onRenameTitle).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Empty title surfaces inline validation message instead of submitting
    fireEvent.click(screen.getByTestId("okf-drawer-title-edit-trigger"));
    const input2 = screen.getByTestId("okf-drawer-title-edit-input") as HTMLInputElement;
    fireEvent.change(input2, { target: { value: "   " } });
    fireEvent.keyDown(input2, { key: "Enter" });
    expect(screen.getByText("Title cannot be empty")).toBeTruthy();
    expect(onRenameTitle).not.toHaveBeenCalled();

    // Valid rename -> Enter calls onRenameTitle and updates displayed heading optimistically
    fireEvent.change(input2, { target: { value: "Acme Global" } });
    fireEvent.keyDown(input2, { key: "Enter" });
    await waitFor(() => {
      expect(onRenameTitle).toHaveBeenCalledWith("Acme Global");
    });
    expect(screen.getByRole("heading", { name: "Acme Global" })).toBeTruthy();
  });

  it("supports OkfUndoToast with Cmd/Ctrl+Z undo (safe around text inputs), batch label formatting, and restored confirmation", async () => {
    const batch: OkfUndoBatch = {
      id: 1,
      revision: 1,
      entries: [
        {
          path: "kg/entities/company/acme.md",
          title: "Acme Corp",
          previousContent: "---\ntype: company\ntitle: Acme Corp\nstatus: stable\n---\n",
          kind: "deprecate",
          wsId: "personal",
        },
      ],
    };
    expect(formatOkfUndoLabel(batch.entries)).toBe("Deprecated “Acme Corp”");
    expect(
      formatOkfUndoLabel([
        ...batch.entries,
        { ...batch.entries[0]!, path: "notes/x.md", title: "X", kind: "delete" },
      ]),
    ).toBe("1 deprecated, 1 deleted");

    const onUndo = vi.fn(async () => {});
    const onDismiss = vi.fn();

    render(
      <div>
        <input aria-label="Unrelated text input" />
        <OkfUndoToast batch={batch} duration={7000} onUndo={onUndo} onDismiss={onDismiss} />
      </div>,
    );

    const toast = screen.getByTestId("okf-undo-toast");
    expect(toast.textContent).toContain("Deprecated “Acme Corp”");

    // Cmd+Z while focused inside an input must NOT hijack text-field undo
    const textInput = screen.getByLabelText("Unrelated text input");
    textInput.focus();
    fireEvent.keyDown(textInput, { key: "z", metaKey: true });
    expect(onUndo).not.toHaveBeenCalled();

    // Global Cmd+Z outside text inputs triggers onUndo and shows Restored confirmation
    textInput.blur();
    fireEvent.keyDown(document, { key: "z", metaKey: true });
    await waitFor(() => {
      expect(onUndo).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("okf-undo-toast-text").textContent).toBe("Restored “Acme Corp”");
    });
  });

  it("computes word-level diffs, hunk decisions, tina-edit proposal extraction, and frontmatter-safe slice apply", () => {
    const tokens = computeWordDiff("We are going to ship very carefully tomorrow.", "We will ship carefully tomorrow.");
    const segments = buildWordDiffHunks(tokens);
    const hunks = segments.filter((s): s is Extract<typeof s, { kind: "hunk" }> => s.kind === "hunk");
    expect(hunks.length).toBeGreaterThanOrEqual(2);

    // Rejecting the first hunk keeps original prefix while accepting the second hunk
    const selective = resolveDiffWithDecisions(segments, { [hunks[0]!.id]: "rejected" }, true);
    expect(selective).toContain("are going to");
    expect(selective).not.toContain("very carefully");

    // Extract structured ```tina-edit``` proposal and preserve YAML frontmatter untouched
    const rawDoc = "---\nid: company/acme\ntype: company\ntitle: Acme Corp\nstatus: stable\n---\n\n# Acme Corp\n\nWe are going to launch the integration next week.\n";
    const agentReply = [
      "Tightened the opening line for clarity.",
      "```tina-edit",
      "label: Intro",
      "<<<BEFORE",
      "We are going to launch the integration next week.",
      "===",
      "We launch the integration next week.",
      ">>>AFTER",
      "```",
    ].join("\n");

    const extracted = extractAiEditProposals(agentReply, rawDoc, "kg/entities/company/acme.md");
    expect(extracted.cleanReply).toBe("Tightened the opening line for clarity.");
    expect(extracted.proposals).toHaveLength(1);
    expect(extracted.proposals[0]!.label).toBe("Intro");
    expect(extracted.proposals[0]!.hunkCount).toBeGreaterThan(0);

    const updated = applyDocumentSliceEdit(rawDoc, extracted.proposals[0]!.before, extracted.proposals[0]!.after);
    expect(updated).toContain("id: company/acme");
    expect(updated).toContain("We launch the integration next week.");
    expect(updated).not.toContain("We are going to launch");

    // Sentence/paragraph selection around collapsed caret
    const expanded = selectSentenceAroundCaret("First note paragraph.\n\nSecond paragraph to refine.", 30);
    expect(expanded?.text).toBe("Second paragraph to refine.");
  });

  it("renders OkfAiEditCard with semantic del/ins diff, hunk toggle, Apply/Discard/Undo transitions, and read-only guard", () => {
    const rawDoc = "---\ntitle: Spec\n---\n\nThe old draft is very slow and verbose.\n";
    const { proposals } = extractAiEditProposals(
      "```tina-edit\nlabel: Intro\n<<<BEFORE\nThe old draft is very slow and verbose.\n===\nThe new spec is fast and concise.\n>>>AFTER\n```",
      rawDoc,
      "notes/spec.md",
    );
    const proposal = proposals[0]!;
    const onApply = vi.fn();
    const onDiscard = vi.fn();
    const onUndo = vi.fn();

    const { rerender } = render(
      <OkfAiEditCard
        proposal={proposal}
        status="pending"
        onApply={onApply}
        onDiscard={onDiscard}
        onUndo={onUndo}
      />,
    );

    const card = screen.getByTestId(`okf-ai-edit-card-${proposal.id}`);
    expect(card.querySelectorAll("del").length).toBeGreaterThan(0);
    expect(card.querySelectorAll("ins").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByTestId(`okf-ai-edit-apply-${proposal.id}`));
    expect(onApply).toHaveBeenCalledWith("The new spec is fast and concise.");

    // Applied state exposes Undo control
    rerender(
      <OkfAiEditCard
        proposal={proposal}
        status="applied"
        onApply={onApply}
        onDiscard={onDiscard}
        onUndo={onUndo}
      />,
    );
    expect(card.textContent).toContain("Applied to page");
    fireEvent.click(screen.getByTestId(`okf-ai-edit-undo-${proposal.id}`));
    expect(onUndo).toHaveBeenCalledTimes(1);

    // Read-only disables Apply
    rerender(
      <OkfAiEditCard
        proposal={proposal}
        status="pending"
        readOnly={true}
        onApply={onApply}
        onDiscard={onDiscard}
      />,
    );
    expect((screen.getByTestId(`okf-ai-edit-apply-${proposal.id}`) as HTMLButtonElement).disabled).toBe(true);
  });

  it("supports OkfAiInlineEdit streaming diff, hunk-by-hunk accept/reject, Cmd+Enter accept all, and Cmd+K inside KnowledgeDocEditor", async () => {
    const onApply = vi.fn();
    const onClose = vi.fn();
    const onUndoApplied = vi.fn();
    const onRequestRewrite = vi.fn(async (_req, _signal, onDelta: (p: string) => void) => {
      onDelta("Teams share files");
      return "Teams share files and manage projects fast.";
    });

    const { unmount } = render(
      <OkfAiInlineEdit
        open={true}
        selectedText="People can share files and manage projects very quickly."
        docPath="notes/spec.md"
        docTitle="Spec"
        onRequestRewrite={onRequestRewrite}
        onApply={onApply}
        onUndoApplied={onUndoApplied}
        onClose={onClose}
      />,
    );

    // Click quick action "Shorten"
    fireEvent.click(screen.getByTestId("okf-ai-inline-edit-action-shorten"));
    await waitFor(() => {
      expect(screen.getByTestId("okf-ai-inline-edit-review-diff")).toBeTruthy();
    });
    expect(onRequestRewrite).toHaveBeenCalledTimes(1);

    // Reject first hunk ("People can" -> "Teams"), then accept all remaining via Cmd+Enter
    fireEvent.click(screen.getByTestId("okf-ai-inline-edit-hunk-reject-0"));
    fireEvent.keyDown(window, { key: "Enter", metaKey: true });
    await waitFor(() => {
      expect(onApply).toHaveBeenCalledTimes(1);
    });
    const appliedText = onApply.mock.calls[0]![0] as string;
    expect(appliedText).toContain("People can");
    expect(appliedText).toContain("fast.");

    // Applied receipt offers Undo button
    fireEvent.click(screen.getByTestId("okf-ai-inline-edit-undo"));
    expect(onUndoApplied).toHaveBeenCalledTimes(1);
    unmount();

    // Scoped Cmd+K inside KnowledgeDocEditor opens inline AI bar on current paragraph and Escape closes it cleanly
    const raw = "---\ntitle: Launch Plan\n---\n\nWe are going to ship offline mode on Friday.\n";
    render(
      <KnowledgeDocEditor
        path="notes/launch.md"
        initialContent={raw}
        draft={raw}
        onDraftChange={vi.fn()}
        files={["notes/launch.md"]}
        busy={false}
        devView={false}
        commitOnSave={true}
        onCommitOnSaveChange={vi.fn()}
        commitMsg=""
        onCommitMsgChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
        onNavigateDoc={vi.fn()}
      />,
    );

    const ta = screen.getByLabelText("Page content editor") as HTMLTextAreaElement;
    ta.focus();
    ta.setSelectionRange(0, 18);
    fireEvent.keyDown(ta, { key: "k", metaKey: true });
    expect(screen.getByTestId("editor-ai-inline-edit")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("editor-ai-inline-edit")).toBeNull();
    });
  });

  it("parses AI Enrich Column presets and responses safely (normalizes domain/priority, rejects unknown & unsafe URLs)", () => {
    expect(getEnrichPresetsForObject("company").map((p) => p.targetKey)).toEqual(["industry", "domain", "summary"]);
    expect(getEnrichPresetsForObject("person").map((p) => p.targetKey)).toEqual(["role", "company", "summary"]);
    expect(getEnrichPresetsForObject("research").map((p) => p.targetKey)).toEqual(["summary", "owner", "industry"]);

    const parsedJson = parseEnrichResponse(
      '```json\n{"value": "https://www.stripe.com/docs", "source": "https://stripe.com/about"}\n```',
      "domain",
    );
    expect(parsedJson).toEqual({
      value: "stripe.com",
      source: { label: "stripe.com", href: "https://stripe.com/about" },
    });

    expect(parseEnrichResponse('{"value": "High urgency", "source": "Meeting notes"}', "priority")).toEqual({
      value: "high",
      source: { label: "Meeting notes" },
    });

    // Rejects unknown / empty values and strips unsafe javascript: href
    expect(parseEnrichResponse('{"value": "Unknown"}', "industry")).toBeNull();
    expect(parseEnrichResponse('{"value": "N/A"}', "role")).toBeNull();
    const safeSrc = parseEnrichResponse('{"value": "Cloud Infrastructure", "source": "javascript:alert(1)"}', "industry");
    expect(safeSrc?.value).toBe("Cloud Infrastructure");
    expect(safeSrc?.source?.href).toBeUndefined();
  });

  it("supports AI Enrich Column in OkfObjectWorkspace: toggle, inspect/edit detail popover, idle click-through, retry, and edit prompt", async () => {
    let failOnce = true;
    const onOpenRecord = vi.fn();
    const onQuickPatchCell = vi.fn(async () => true);
    const onEnrichRow = vi.fn<OkfEnrichRowFn>(async (row, ctx) => {
      ctx.setActivity(`Extracting ${ctx.column.name}…`);
      if (row.path === "kg/entities/company/acme.md" && failOnce) {
        failOnce = false;
        throw new Error("No info found in page");
      }
      return {
        value: `Enriched ${row.title} with full concise takeaway`,
        source: { label: "From page" },
      };
    });

    render(
      <OkfObjectWorkspace
        workspaceKey="personal"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={onOpenRecord}
        onQuickPatchCell={onQuickPatchCell}
        onEnrichRow={onEnrichRow}
      />,
    );

    // AI Enrich column is hidden by default until user clicks Enrich toggle
    expect(screen.queryByTestId("okf-enrich-col-header")).toBeNull();
    fireEvent.click(screen.getByTestId("okf-enrich-toggle"));
    expect(screen.getByTestId("okf-enrich-bar")).toBeTruthy();
    expect(screen.getByTestId("okf-enrich-col-header")).toBeTruthy();

    // Clicking an idle ("Not run") cell lets the row click bubble up and opens the Record Panel
    fireEvent.click(screen.getByTestId("okf-enrich-cell-kg/entities/company/beta.md"));
    expect(onOpenRecord).toHaveBeenCalledWith("kg/entities/company/beta.md");
    onOpenRecord.mockClear();

    // Run column -> enriches missing rows, surfaces failure on acme.md with Retry button
    fireEvent.click(screen.getByTestId("okf-enrich-run-col-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("okf-enrich-retry-kg/entities/company/acme.md")).toBeTruthy();
      expect(screen.getByTestId("okf-enrich-cell-kg/entities/company/beta.md").textContent).toContain(
        "Enriched Beta Labs with full concise takeaway",
      );
    });

    // Click enriched cell -> opens Enrich Detail Popover without opening row, supports inline edit + Open page
    fireEvent.click(screen.getByTestId("okf-enrich-inspect-kg/entities/company/beta.md"));
    expect(onOpenRecord).not.toHaveBeenCalled();
    expect(screen.getByTestId("okf-enrich-detail-popover")).toBeTruthy();
    expect(screen.getByTestId("okf-enrich-detail-value").textContent).toBe(
      "Enriched Beta Labs with full concise takeaway",
    );

    fireEvent.click(screen.getByTestId("okf-enrich-detail-edit-btn"));
    fireEvent.change(screen.getByTestId("okf-enrich-detail-input"), {
      target: { value: "Edited summary for Beta Labs" },
    });
    fireEvent.click(screen.getByTestId("okf-enrich-detail-save"));
    await waitFor(() => {
      expect(onQuickPatchCell).toHaveBeenCalledWith({
        path: "kg/entities/company/beta.md",
        key: "summary",
        label: "Summary",
        value: "Edited summary for Beta Labs",
      });
      expect(screen.getByTestId("okf-enrich-detail-value").textContent).toBe("Edited summary for Beta Labs");
    });

    fireEvent.click(screen.getByTestId("okf-enrich-detail-open-record"));
    expect(onOpenRecord).toHaveBeenCalledWith("kg/entities/company/beta.md");
    expect(screen.queryByTestId("okf-enrich-detail-popover")).toBeNull();

    // Retry failed cell -> succeeds on second attempt
    fireEvent.click(screen.getByTestId("okf-enrich-retry-kg/entities/company/acme.md"));
    await waitFor(() => {
      expect(screen.getByTestId("okf-enrich-cell-kg/entities/company/acme.md").textContent).toContain(
        "Enriched Acme Corp with full concise takeaway",
      );
    });

    // Edit column prompt popover: Escape cancels cleanly; Save & run updates column name
    fireEvent.click(screen.getByTestId("okf-enrich-edit-btn"));
    expect(screen.getByTestId("okf-enrich-editor")).toBeTruthy();
    const nameInput = screen.getByTestId("okf-enrich-name-input") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Key takeaway" } });
    fireEvent.keyDown(nameInput, { key: "Escape" });
    expect(screen.queryByTestId("okf-enrich-editor")).toBeNull();

    fireEvent.click(screen.getByTestId("okf-enrich-edit-btn"));
    fireEvent.change(screen.getByTestId("okf-enrich-name-input"), { target: { value: "Key takeaway" } });
    fireEvent.change(screen.getByTestId("okf-enrich-key-input"), { target: { value: "takeaway" } });
    fireEvent.click(screen.getByTestId("okf-enrich-save-btn"));
    expect(screen.getByTestId("okf-enrich-col-header").textContent).toContain("Key takeaway");
  });

  it("renders unified Phosphor icons with regular → duotone active states and fixed semantic metaphors", () => {
    const { container } = render(
      <OkfObjectWorkspace
        workspaceKey="ws-phosphor-icons"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
        onOpenGraph={vi.fn()}
        onOpenSync={vi.fn()}
        onToggleDevView={vi.fn()}
      />,
    );

    // Zero Lucide SVGs left inside the Knowledge workspace
    expect(container.querySelectorAll("svg.lucide").length).toBe(0);

    // Active sidebar item uses duotone; inactive items use regular
    const allSvg = screen.getByTestId("okf-nav-object-all").querySelector("svg")!;
    const reviewSvg = screen.getByTestId("okf-nav-object-needs_review").querySelector("svg")!;
    const graphSvg = screen.getByTestId("okf-nav-graph").querySelector("svg")!;
    const devSvg = screen.getByTestId("okf-nav-dev-toggle").querySelector("svg")!;

    expect(allSvg.getAttribute("data-icon-family")).toBe("phosphor");
    expect(allSvg.getAttribute("viewBox")).toBe("0 0 256 256");
    expect(allSvg.getAttribute("data-icon-name")).toBe("books");
    expect(allSvg.getAttribute("data-icon-weight")).toBe("duotone");

    expect(reviewSvg.getAttribute("data-icon-name")).toBe("needsReview");
    expect(reviewSvg.getAttribute("data-icon-weight")).toBe("regular");
    expect(graphSvg.getAttribute("data-icon-name")).toBe("graph");
    expect(graphSvg.getAttribute("data-icon-weight")).toBe("regular");
    expect(devSvg.getAttribute("data-icon-name")).toBe("fileTree");
    expect(devSvg.getAttribute("data-icon-weight")).toBe("regular");

    // Expand "More objects" if any built-in objects are folded at 0 count, then verify fixed metaphors
    const moreBtn = screen.queryByTestId("okf-sidebar-more-objects");
    if (moreBtn) fireEvent.click(moreBtn);
    expect(screen.getByTestId("okf-nav-object-decision").querySelector("svg")?.getAttribute("data-icon-name")).toBe("decision");
    expect(screen.getByTestId("okf-nav-object-project").querySelector("svg")?.getAttribute("data-icon-name")).toBe("project");
    expect(screen.getByTestId("okf-nav-object-concept").querySelector("svg")?.getAttribute("data-icon-name")).toBe("concept");

    // Switching active sidebar object shifts duotone weight cleanly
    fireEvent.click(screen.getByTestId("okf-nav-object-needs_review"));
    expect(screen.getByTestId("okf-nav-object-all").querySelector("svg")?.getAttribute("data-icon-weight")).toBe("regular");
    expect(screen.getByTestId("okf-nav-object-needs_review").querySelector("svg")?.getAttribute("data-icon-weight")).toBe("duotone");

    // Toolbar Table / Board switches use table/kanban Phosphor icons with active duotone shift
    const tableBtn = screen.getByTestId("okf-layout-table");
    const boardBtn = screen.getByTestId("okf-layout-board");
    expect(tableBtn.querySelector("svg")?.getAttribute("data-icon-name")).toBe("table");
    expect(tableBtn.querySelector("svg")?.getAttribute("data-icon-weight")).toBe("duotone");
    expect(boardBtn.querySelector("svg")?.getAttribute("data-icon-name")).toBe("kanban");
    expect(boardBtn.querySelector("svg")?.getAttribute("data-icon-weight")).toBe("regular");

    fireEvent.click(boardBtn);
    expect(screen.getByTestId("okf-layout-table").querySelector("svg")?.getAttribute("data-icon-weight")).toBe("regular");
    expect(screen.getByTestId("okf-layout-board").querySelector("svg")?.getAttribute("data-icon-weight")).toBe("duotone");
  });

  it("supports Gói #6 official Free @uiarc primitives: Table & Board ContextMenu, FilterMenu 2-step drill-down, and Record Panel TagInput with suggestions & Backspace pick-remove", async () => {
    const onOpenRecord = vi.fn();
    const onOpenFullPage = vi.fn();
    const onQuickVerify = vi.fn();
    const onAskTinaRecord = vi.fn();
    const onRequestDeprecate = vi.fn();
    const onEnrichRow = vi.fn<OkfEnrichRowFn>(async () => ({
      value: "Quick context-menu summary",
      source: { label: "From page" },
    }));

    render(
      <OkfObjectWorkspace
        workspaceKey="ws-goi6"
        okfStatus={SAMPLE_OKF_STATUS}
        workspaceFiles={SAMPLE_FILES}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={onOpenRecord}
        onOpenFullPage={onOpenFullPage}
        onQuickVerify={onQuickVerify}
        onAskTinaRecord={onAskTinaRecord}
        onRequestDeprecate={onRequestDeprecate}
        onEnrichRow={onEnrichRow}
      />,
    );

    // 1. Right-click Table row (Beta Labs — unverified) -> opens official @uiarc/context-menu with actions
    const betaRow = screen.getByTestId("okf-row-kg/entities/company/beta.md");
    fireEvent.contextMenu(betaRow, { clientX: 240, clientY: 180 });
    const menu = await screen.findByTestId("okf-record-context-menu");
    expect(menu).toBeTruthy();
    expect(screen.getByTestId("okf-ctx-open-panel")).toBeTruthy();
    expect(screen.getByTestId("okf-ctx-open-full")).toBeTruthy();
    expect(screen.getByTestId("okf-ctx-verify")).toBeTruthy();
    expect(screen.getByTestId("okf-ctx-enrich")).toBeTruthy();
    expect(screen.getByTestId("okf-ctx-copy-wikilink")).toBeTruthy();
    expect(screen.getByTestId("okf-ctx-ask-tina")).toBeTruthy();
    expect(screen.getByTestId("okf-ctx-deprecate")).toBeTruthy();

    // Selecting "Verify now" invokes onQuickVerify and closes menu
    fireEvent.click(screen.getByTestId("okf-ctx-verify"));
    expect(onQuickVerify).toHaveBeenCalledWith("kg/entities/company/beta.md");
    await waitFor(() => {
      expect(screen.queryByTestId("okf-record-context-menu")).toBeNull();
    });

    // Right-click again -> "Open full page" invokes onOpenFullPage
    fireEvent.contextMenu(betaRow, { clientX: 240, clientY: 180 });
    fireEvent.click(await screen.findByTestId("okf-ctx-open-full"));
    expect(onOpenFullPage).toHaveBeenCalledWith("kg/entities/company/beta.md");

    // Right-click again -> "Ask Tina about this page" invokes onAskTinaRecord
    fireEvent.contextMenu(betaRow, { clientX: 240, clientY: 180 });
    fireEvent.click(await screen.findByTestId("okf-ctx-ask-tina"));
    expect(onAskTinaRecord).toHaveBeenCalledWith("kg/entities/company/beta.md", "Beta Labs");

    // Right-click again -> "Deprecate & supersede…" invokes onRequestDeprecate
    fireEvent.contextMenu(betaRow, { clientX: 240, clientY: 180 });
    fireEvent.click(await screen.findByTestId("okf-ctx-deprecate"));
    expect(onRequestDeprecate).toHaveBeenCalledWith("kg/entities/company/beta.md");

    // Right-click again -> Escape closes menu cleanly
    fireEvent.contextMenu(betaRow, { clientX: 240, clientY: 180 });
    expect(await screen.findByTestId("okf-record-context-menu")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("okf-record-context-menu")).toBeNull();
    });

    // 2. Board card right-click also opens @uiarc/context-menu and triggers "Copy [[wikilink]]"
    fireEvent.click(screen.getByTestId("okf-layout-board"));
    const betaCard = screen.getByTestId("okf-board-card-kg/entities/company/beta.md");
    fireEvent.contextMenu(betaCard, { clientX: 180, clientY: 200 });
    expect(await screen.findByTestId("okf-record-context-menu")).toBeTruthy();
    fireEvent.click(screen.getByTestId("okf-ctx-copy-wikilink"));
    expect(await screen.findByText(/Copied \[\[Beta Labs\]\]/i)).toBeTruthy();

    // 3. FilterMenu 2-step drill-down by Tag + Reset inside header
    fireEvent.click(screen.getByTestId("okf-layout-table"));
    fireEvent.click(screen.getByTestId("okf-filter-btn"));
    fireEvent.click(screen.getByTestId("okf-filter-field-tag"));
    fireEvent.click(screen.getByTestId("okf-filter-opt-tag-enterprise"));
    expect(screen.getByTestId("okf-active-chip-tag").textContent).toContain("Tag: enterprise");

    // Open FilterMenu again -> Reset clears active filters
    fireEvent.click(screen.getByTestId("okf-filter-btn"));
    fireEvent.click(screen.getByTestId("okf-filter-reset"));
    expect(screen.queryByTestId("okf-active-chip-tag")).toBeNull();

    cleanup();

    // 4. Record Panel TagInput: existing tag autocomplete suggestions + Backspace pick-then-remove
    const patches: OkfPropertyPatch[] = [];
    const onPatchProperty = vi.fn(async (patch: OkfPropertyPatch) => {
      patches.push(patch);
      return true;
    });
    const baseDoc = [
      "---",
      "type: company",
      "id: company/acme",
      "title: Acme Corp",
      "tags:",
      "  - enterprise",
      "---",
      "",
      "# Acme Corp",
    ].join("\n");

    const { rerender } = render(
      <OkfRecordDrawer
        path="kg/entities/company/acme.md"
        content={baseDoc}
        loading={false}
        writable={true}
        editing={false}
        draft={baseDoc}
        saveBusy={false}
        verifyBusy={false}
        devView={false}
        commitOnSave={true}
        commitMsg=""
        files={["kg/entities/company/acme.md"]}
        availableTags={["enterprise", "prospect", "priority"]}
        resolveTitle={(p) => p}
        onDraftChange={vi.fn()}
        onCommitOnSaveChange={vi.fn()}
        onCommitMsgChange={vi.fn()}
        onStartEdit={vi.fn()}
        onSaveEdit={vi.fn()}
        onCancelEdit={vi.fn()}
        onVerify={vi.fn()}
        onPatchProperty={onPatchProperty}
        onOpenSupersede={vi.fn()}
        onExpandFullPage={vi.fn()}
        onClose={vi.fn()}
        onNavigateDoc={vi.fn()}
      />,
    );

    const tagInput = screen.getByTestId("okf-tag-input") as HTMLInputElement;
    fireEvent.focus(tagInput);
    const suggestions = screen.getByTestId("okf-tag-suggestions");
    // Already-present "enterprise" is omitted; available tags "prospect" and "priority" appear
    expect(within(suggestions).queryByTestId("okf-tag-suggest-enterprise")).toBeNull();
    fireEvent.click(screen.getByTestId("okf-tag-suggest-prospect"));
    await waitFor(() => {
      expect(onPatchProperty).toHaveBeenCalledWith({
        key: "tags",
        label: "Tags",
        list: ["enterprise", "prospect"],
      });
    });

    // Re-render with updated doc containing both tags, then verify Backspace pick -> second Backspace remove
    const updatedDoc = baseDoc.replace("  - enterprise", "  - enterprise\n  - prospect");
    rerender(
      <OkfRecordDrawer
        path="kg/entities/company/acme.md"
        content={updatedDoc}
        loading={false}
        writable={true}
        editing={false}
        draft={updatedDoc}
        saveBusy={false}
        verifyBusy={false}
        devView={false}
        commitOnSave={true}
        commitMsg=""
        files={["kg/entities/company/acme.md"]}
        availableTags={["enterprise", "prospect", "priority"]}
        resolveTitle={(p) => p}
        onDraftChange={vi.fn()}
        onCommitOnSaveChange={vi.fn()}
        onCommitMsgChange={vi.fn()}
        onStartEdit={vi.fn()}
        onSaveEdit={vi.fn()}
        onCancelEdit={vi.fn()}
        onVerify={vi.fn()}
        onPatchProperty={onPatchProperty}
        onOpenSupersede={vi.fn()}
        onExpandFullPage={vi.fn()}
        onClose={vi.fn()}
        onNavigateDoc={vi.fn()}
      />,
    );

    const tagInput2 = screen.getByTestId("okf-tag-input") as HTMLInputElement;
    tagInput2.setSelectionRange(0, 0);
    // First Backspace picks the last tag ("prospect") without removing it yet
    onPatchProperty.mockClear();
    fireEvent.keyDown(tagInput2, { key: "Backspace" });
    expect(onPatchProperty).not.toHaveBeenCalled();
    // Second Backspace removes the picked tag
    fireEvent.keyDown(tagInput2, { key: "Backspace" });
    await waitFor(() => {
      expect(onPatchProperty).toHaveBeenCalledWith({
        key: "tags",
        label: "Tags",
        list: ["enterprise"],
      });
    });
  });

  it("supports Gói #7 official @uiarc/mention-input and KnowledgeDocEditor [[/@ Object Mention + 2-pane / Slash Command Menu", async () => {
    window.localStorage.removeItem("tina.okfEditor.slashRecent.v1");

    // 1. Pure trigger detection & URL/email/path safety guards
    expect(detectEditorTrigger("See [[Ac", 8)).toEqual({
      kind: "mention",
      trigger: "[[",
      start: 4,
      query: "Ac",
    });
    expect(detectEditorTrigger("Met @Ja", 7)).toEqual({
      kind: "mention",
      trigger: "@",
      start: 4,
      query: "Ja",
    });
    expect(detectEditorTrigger("Email jane@acme.io", 15)).toBeNull();
    expect(detectEditorTrigger("/tab", 4)).toEqual({
      kind: "slash",
      trigger: "/",
      start: 0,
      query: "tab",
    });
    expect(detectEditorTrigger("Intro\n/check", 12)).toEqual({
      kind: "slash",
      trigger: "/",
      start: 6,
      query: "check",
    });
    expect(detectEditorTrigger("Visit https://acme.io/docs", 26)).toBeNull();
    expect(detectEditorTrigger("Path kg/entities/acme", 21)).toBeNull();

    // 2. Official Free @uiarc/mention-input works cleanly with Phosphor icons & serializeMentions
    let latestMention: MentionValue = { text: "", mentions: [] };
    const { container: mentionContainer } = render(
      <MentionInput
        aria-label="Quick mention note"
        people={[
          { id: "jane", name: "Jane Liu", role: "VP Eng" },
          { id: "alice", name: "Alice Chen", role: "Lead" },
        ]}
        channels={[{ id: "eng", name: "engineering", description: "Core platform" }]}
        onChange={(v) => {
          latestMention = v;
        }}
      />,
    );
    const mentionArea = screen.getByRole("combobox", { name: "Quick mention note" }) as HTMLTextAreaElement;
    fireEvent.focus(mentionArea);
    fireEvent.change(mentionArea, { target: { value: "Ping @Ja", selectionStart: 8, selectionEnd: 8 } });
    fireEvent.select(mentionArea, { target: { selectionStart: 8, selectionEnd: 8 } });
    const peopleList = await screen.findByRole("listbox", { name: "People" });
    expect(within(peopleList).getByRole("option", { name: /Jane Liu/i })).toBeTruthy();
    fireEvent.keyDown(mentionArea, { key: "Enter" });
    expect(latestMention.text).toBe("Ping @Jane Liu ");
    expect(serializeMentions(latestMention)).toBe("Ping <@jane> ");
    expect(mentionContainer.querySelectorAll("svg.lucide").length).toBe(0);

    cleanup();

    // 3. KnowledgeDocEditor integration: @ / [[ Object Mention Menu (with Person 3D orb + CompanyLogo) + / Slash Menu
    const richStatus: WorkspaceOkfStatus = {
      ...SAMPLE_OKF_STATUS,
      items: [
        SAMPLE_OKF_STATUS.items[0], // Acme Corp (company with domain: acme.io)
        {
          path: "kg/entities/person/jane-liu.md",
          title: "Jane Liu",
          entity_type: "person",
          trust_tier: "human-reviewed",
          lifecycle_status: "stable",
          stale: false,
          stale_malformed: false,
          contested: false,
          verified_before_last_change: false,
          needs_review: false,
          superseded_by: null,
          stale_after: null,
          updated_at: "2026-12-31T10:00:00Z",
          sources_count: 1,
          verified_by: "human/alice",
          generated_by: "tina-agent",
          tags: ["champion"],
          properties: { role: "VP Eng", company: "Acme Corp" },
        },
        SAMPLE_OKF_STATUS.items[2], // Pricing V2 Rollout (decision)
      ],
    };
    const richFiles = [
      "kg/entities/note/weekly.md",
      "kg/entities/company/acme.md",
      "kg/entities/person/jane-liu.md",
      "kg/entities/decision/pricing-v2.md",
    ];
    const richRecords = buildOkfWorkspaceRecords(richStatus, richFiles);

    const initialDoc = "---\ntype: note\ntitle: Weekly Sync\n---\n\n# Weekly Sync\n\n";
    let currentDraft = initialDoc;
    const onDraftChange = vi.fn((next: string) => {
      currentDraft = next;
    });

    const { rerender, container } = render(
      <KnowledgeDocEditor
        path="kg/entities/note/weekly.md"
        initialContent={initialDoc}
        draft={currentDraft}
        onDraftChange={onDraftChange}
        files={richFiles}
        mentionRecords={richRecords}
        busy={false}
        devView={false}
        commitOnSave={false}
        onCommitOnSaveChange={vi.fn()}
        commitMsg=""
        onCommitMsgChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
        onNavigateDoc={vi.fn()}
      />,
    );

    const syncEditorValue = (nextBody: string, caretPos = nextBody.length) => {
      const ta = screen.getByRole("textbox", { name: "Page content editor" }) as HTMLTextAreaElement;
      fireEvent.change(ta, { target: { value: nextBody, selectionStart: caretPos, selectionEnd: caretPos } });
      rerender(
        <KnowledgeDocEditor
          path="kg/entities/note/weekly.md"
          initialContent={initialDoc}
          draft={currentDraft}
          onDraftChange={onDraftChange}
          files={richFiles}
          mentionRecords={richRecords}
          busy={false}
          devView={false}
          commitOnSave={false}
          onCommitOnSaveChange={vi.fn()}
          commitMsg=""
          onCommitMsgChange={vi.fn()}
          onSave={vi.fn()}
          onCancel={vi.fn()}
          onNavigateDoc={vi.fn()}
        />,
      );
      const taAfter = screen.getByRole("textbox", { name: "Page content editor" }) as HTMLTextAreaElement;
      taAfter.setSelectionRange(caretPos, caretPos);
      fireEvent.select(taAfter, { target: { selectionStart: caretPos, selectionEnd: caretPos } });
      return taAfter;
    };

    // 3a. Typing `@Ja` opens Object Mention Menu with Jane Liu's 3D pearl orb, Enter inserts `[[Jane Liu]] `
    const ta1 = syncEditorValue("Met @Ja");
    const mentionMenu = await screen.findByTestId("okf-editor-mention-menu");
    const janeOpt = within(mentionMenu).getByTestId("okf-mention-opt-kg/entities/person/jane-liu.md");
    expect(janeOpt.querySelector('[data-avatar-style="orb"]')).toBeTruthy();
    expect(container.querySelectorAll("svg.lucide").length).toBe(0);
    fireEvent.keyDown(ta1, { key: "Enter" });
    expect(currentDraft).toContain("Met [[Jane Liu]] ");

    // 3b. Typing `[[Ac` opens Mention Menu with Acme Corp, Tab inserts `[[Acme Corp]]`
    const ta2 = syncEditorValue("Account: [[Ac");
    const mentionMenu2 = await screen.findByTestId("okf-editor-mention-menu");
    expect(within(mentionMenu2).getByTestId("okf-mention-opt-kg/entities/company/acme.md")).toBeTruthy();
    fireEvent.keyDown(ta2, { key: "Tab" });
    expect(currentDraft).toContain("Account: [[Acme Corp]]");

    // 3c. Typing `/` opens 2-pane Slash Menu with live visual preview pane, selecting Checklist inserts `- [ ] ` & records Recent
    syncEditorValue("/");
    const slashMenu = await screen.findByTestId("okf-editor-slash-menu");
    expect(within(slashMenu).getByTestId("okf-slash-preview")).toBeTruthy();
    expect(container.querySelectorAll("svg.lucide").length).toBe(0);
    fireEvent.click(within(slashMenu).getByTestId("okf-slash-opt-checklist"));
    expect(currentDraft).toContain("- [ ] ");
    expect(window.localStorage.getItem("tina.okfEditor.slashRecent.v1")).toContain("checklist");

    // 3d. Typing `/table` filters and inserts a 3-column Markdown table
    const taTable = syncEditorValue("/table");
    expect(await screen.findByTestId("okf-slash-opt-table")).toBeTruthy();
    fireEvent.keyDown(taTable, { key: "Enter" });
    expect(currentDraft).toContain("| Column 1 | Column 2 | Column 3 |");

    // 3e. Typing `/link` hands off directly into `[[` Mention Menu
    const taLink = syncEditorValue("/link");
    expect(await screen.findByTestId("okf-slash-opt-wikilink")).toBeTruthy();
    fireEvent.keyDown(taLink, { key: "Enter" });
    rerender(
      <KnowledgeDocEditor
        path="kg/entities/note/weekly.md"
        initialContent={initialDoc}
        draft={currentDraft}
        onDraftChange={onDraftChange}
        files={richFiles}
        mentionRecords={richRecords}
        busy={false}
        devView={false}
        commitOnSave={false}
        onCommitOnSaveChange={vi.fn()}
        commitMsg=""
        onCommitMsgChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
        onNavigateDoc={vi.fn()}
      />,
    );
    expect(await screen.findByTestId("okf-editor-mention-menu")).toBeTruthy();

    // 3f. Typing `/ai` deletes `/ai` and opens OkfAiInlineEdit in Write/Insert mode
    const taAi = syncEditorValue("/ai");
    expect(await screen.findByTestId("okf-slash-opt-ai-write")).toBeTruthy();
    fireEvent.keyDown(taAi, { key: "Enter" });
    const aiPanel = await screen.findByTestId("editor-ai-inline-edit");
    expect(aiPanel.textContent).toContain("Write with Tina");

    // Close AI inline panel cleanly, then verify Escape dismisses Slash Menu
    fireEvent.click(within(aiPanel).getByRole("button", { name: "Close AI inline edit" }));
    const taEsc = syncEditorValue("/quo");
    expect(await screen.findByTestId("okf-editor-slash-menu")).toBeTruthy();
    fireEvent.keyDown(taEsc, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("okf-editor-slash-menu")).toBeNull();
    });

    window.localStorage.removeItem("tina.okfEditor.slashRecent.v1");
  });
});
