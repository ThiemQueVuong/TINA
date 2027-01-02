// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  CompanyLogo,
  SourceBrandMark,
  SourceBrandStack,
  detectSourceBrand,
  normalizeCompanyDomain,
  resetCompanyLogoFailureCache,
  resolveCompanyDomain,
} from "../okf-workspace/OkfBrandMarks";
import { OkfRecordDrawer } from "../okf-workspace/OkfRecordDrawer";
import { OkfMemoryInbox } from "../okf-workspace/OkfMemoryInbox";
import { OkfObjectWorkspace } from "../okf-workspace/OkfObjectWorkspace";
import type { OkfMeetingPlatformRef } from "../okf-workspace/okfWorkspaceModel";

afterEach(() => {
  cleanup();
  resetCompanyLogoFailureCache();
});

describe("OkfBrandMarks — Company logos & Meet/Zoom/Teams/Slack/GitHub source SVGs", () => {
  it("normalizes company domains and falls back from work email while skipping consumer email domains", () => {
    expect(normalizeCompanyDomain("https://www.stripe.com/docs")).toBe("stripe.com");
    expect(normalizeCompanyDomain("acme.local")).toBeNull();
    expect(resolveCompanyDomain({ domain: "anthropic.com" })).toBe("anthropic.com");
    expect(resolveCompanyDomain({ website: "https://linear.app" })).toBe("linear.app");
    expect(resolveCompanyDomain({ email: "jane@vercel.com" })).toBe("vercel.com");
    expect(resolveCompanyDomain({ email: "jane@gmail.com" })).toBeNull();
  });

  it("renders CompanyLogo with square monogram first, swaps cleanly on load, and falls back + caches on error", () => {
    const { container, rerender } = render(
      <CompanyLogo name="Stripe" domain="stripe.com" testId="stripe-logo" />,
    );

    const host = screen.getByTestId("stripe-logo");
    expect(host.getAttribute("data-company-domain")).toBe("stripe.com");
    expect(host.getAttribute("data-logo-state")).toBe("loading");
    expect(host.textContent).toBe("ST");

    const img = host.querySelector("img") as HTMLImageElement;
    expect(img).toBeTruthy();
    expect(img.getAttribute("src")).toBe("/api/company-logo?domain=stripe.com");

    fireEvent.load(img);
    expect(host.getAttribute("data-logo-state")).toBe("loaded");
    expect(host.textContent).toBe("");

    // Failing domain falls back cleanly to monogram and caches failure across remounts
    rerender(<CompanyLogo name="Acme Corp" domain="acme-offline.io" testId="acme-logo" />);
    const acmeHost = screen.getByTestId("acme-logo");
    const acmeImg = acmeHost.querySelector("img") as HTMLImageElement;
    expect(acmeImg).toBeTruthy();
    fireEvent.error(acmeImg);
    expect(acmeHost.getAttribute("data-logo-state")).toBe("fallback");
    expect(acmeHost.textContent).toBe("AC");
    expect(acmeHost.querySelector("img")).toBeNull();

    // Unmount and remount same failed domain -> immediately renders fallback without re-requesting
    cleanup();
    render(<CompanyLogo name="Acme Corp" domain="acme-offline.io" testId="acme-logo-2" />);
    const acmeHost2 = screen.getByTestId("acme-logo-2");
    expect(acmeHost2.getAttribute("data-logo-state")).toBe("fallback");
    expect(acmeHost2.querySelector("img")).toBeNull();
    expect(container).toBeTruthy();
  });

  it("detects Google Meet, Zoom, Microsoft Teams, Slack, and GitHub from URLs, platform tokens, and labels", () => {
    expect(detectSourceBrand({ url: "https://meet.google.com/abc-defg-hij" })).toBe("google_meet");
    expect(detectSourceBrand({ url: "https://us02web.zoom.us/j/89866783217" })).toBe("zoom");
    expect(detectSourceBrand({ url: "https://teams.microsoft.com/l/meetup-join/19%3ameeting" })).toBe("teams");
    expect(detectSourceBrand({ url: "https://acme.slack.com/archives/C12345/p999" })).toBe("slack");
    expect(detectSourceBrand({ url: "https://github.com/ThiemQueVuong/TINA/pull/67" })).toBe("github");
    expect(detectSourceBrand({ platform: "ms_teams" })).toBe("teams");
    expect(detectSourceBrand({ title: "Zoom · 89866783217" })).toBe("zoom");
    expect(detectSourceBrand({ label: "Discussed in Slack #eng" })).toBe("slack");
    expect(detectSourceBrand({ label: "Generic internal note" })).toBeNull();

    const { container } = render(
      <div>
        <SourceBrandMark brand="google_meet" size={14} />
        <SourceBrandMark brand="zoom" size={14} />
        <SourceBrandMark brand="teams" size={14} />
        <SourceBrandMark brand="slack" size={14} />
        <SourceBrandMark brand="github" size={14} />
        <SourceBrandMark hint={{ label: "Unrecognized" }} fallbackIcon="link" size={14} />
      </div>,
    );
    expect(container.querySelector('[data-source-brand="google_meet"]')).toBeTruthy();
    expect(container.querySelector('[data-source-brand="zoom"]')).toBeTruthy();
    expect(container.querySelector('[data-source-brand="teams"]')).toBeTruthy();
    expect(container.querySelector('[data-source-brand="slack"]')).toBeTruthy();
    expect(container.querySelector('[data-source-brand="github"]')).toBeTruthy();
    expect(container.querySelector('[data-icon-name="link"]')).toBeTruthy();
  });

  it("renders Company logo and Meet/Zoom/Teams/Slack/GitHub source brand SVGs inside OkfRecordDrawer", () => {
    const companyDoc = [
      "---",
      "type: company",
      "title: Stripe",
      "domain: stripe.com",
      "sources:",
      '  - resource: "https://meet.google.com/abc-defg-hij"',
      '    title: "Discovery Call"',
      '  - resource: "https://us02web.zoom.us/j/123456"',
      '    title: "Architecture Sync"',
      '  - resource: "https://teams.microsoft.com/l/meetup-join/xyz"',
      '    title: "Enterprise Review"',
      '  - resource: "https://acme.slack.com/archives/C01/p1"',
      '    title: "Slack #deals"',
      '  - resource: "https://github.com/stripe/stripe-node"',
      '    title: "stripe/stripe-node"',
      "---",
      "",
      "# Stripe",
      "Payments infrastructure.",
    ].join("\n");

    const { container } = render(
      <OkfRecordDrawer
        path="kg/entities/company/stripe.md"
        content={companyDoc}
        loading={false}
        writable={true}
        editing={false}
        draft={companyDoc}
        saveBusy={false}
        verifyBusy={false}
        devView={false}
        commitOnSave={true}
        commitMsg=""
        files={["kg/entities/company/stripe.md"]}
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

    const companyImg = container.querySelector('img[src="/api/company-logo?domain=stripe.com"]');
    expect(companyImg).toBeTruthy();

    fireEvent.click(screen.getByTestId("okf-drawer-tab-sources"));
    const sourcesPane = screen.getByTestId("okf-drawer-sources");
    expect(sourcesPane.querySelector('[data-source-brand="google_meet"]')).toBeTruthy();
    expect(sourcesPane.querySelector('[data-source-brand="zoom"]')).toBeTruthy();
    expect(sourcesPane.querySelector('[data-source-brand="teams"]')).toBeTruthy();
    expect(sourcesPane.querySelector('[data-source-brand="slack"]')).toBeTruthy();
    expect(sourcesPane.querySelector('[data-source-brand="github"]')).toBeTruthy();
  });

  it("renders source brand marks on Memory Inbox topics and provenance bullets", () => {
    render(
      <OkfMemoryInbox
        memoryData={{
          available: true,
          store_scope: "user",
          truncated: false,
          total_topics: 1,
          total_bullets: 2,
          topics: [
            {
              topic: "github-release-notes",
              title: "GitHub release conventions",
              source_uri: "https://github.com/ThiemQueVuong/TINA",
              private_only: false,
              updated_at: "2027-01-02T09:00:00Z",
              bullet_count: 2,
              bullets: [
                "Synced from Slack #eng-release channel before every tag.",
                "Always confirm pilot rollout during Google Meet weekly review.",
              ],
            },
          ],
        }}
        loading={false}
        targetWorkspaceName="My Space"
        targetWorkspaceIsShared={false}
        targetWorkspaceWritable={true}
        onRefresh={vi.fn()}
        onPromoted={vi.fn()}
      />,
    );

    const sourceBadge = screen.getByTestId("okf-memory-source-brand");
    expect(sourceBadge.querySelector('[data-source-brand="github"]')).toBeTruthy();
    const detail = screen.getByTestId("okf-memory-detail");
    expect(detail.querySelector('[data-source-brand="slack"]')).toBeTruthy();
    expect(detail.querySelector('[data-source-brand="google_meet"]')).toBeTruthy();
  });

  it("wires Table/Board source brand stacks and resolves Meeting platform SVGs from meeting_id lookup", () => {
    const meetingLookup = new Map<string, OkfMeetingPlatformRef>([
      ["116", { id: "116", platform: "google_meet", meeting_url: "https://meet.google.com/abc-defg-hij" }],
      ["46", { id: "46", platform: "zoom", meeting_url: "https://zoom.us/j/123456789" }],
    ]);

    render(
      <OkfObjectWorkspace
        workspaceKey="ws-source-brands-live"
        okfStatus={{
          bundle_version: "0.3",
          needs_bundle_upgrade: false,
          writable: true,
          truncated: false,
          counts: {
            total_concepts: 2,
            human_reviewed: 2,
            machine_confirmed: 0,
            needs_review: 0,
            unverified: 0,
            stale: 0,
            deprecated: 0,
            draft: 0,
          },
          counts_by_type: { meeting: 1, company: 1 },
          items: [
            {
              path: "kg/entities/meeting/brief-row-116.md",
              title: "Sprint Planning",
              entity_type: "meeting",
              trust_tier: "human-reviewed",
              lifecycle_status: "stable",
              stale: false,
              stale_malformed: false,
              verified_before_last_change: false,
              needs_review: false,
              superseded_by: null,
              stale_after: null,
              updated_at: "2027-01-02T10:00:00Z",
              sources_count: 2,
              source_resources: [
                "https://github.com/ThiemQueVuong/TINA",
                "https://acme.slack.com/archives/C1/p2",
              ],
              tags: [],
              properties: { meeting_id: "116" },
            },
            {
              path: "kg/entities/company/stripe.md",
              title: "Stripe",
              entity_type: "company",
              trust_tier: "human-reviewed",
              lifecycle_status: "stable",
              stale: false,
              stale_malformed: false,
              verified_before_last_change: false,
              needs_review: false,
              superseded_by: null,
              stale_after: null,
              updated_at: "2027-01-02T09:00:00Z",
              sources_count: 1,
              source_resources: ["tina-meeting://46"],
              tags: [],
              properties: { domain: "stripe.com" },
            },
            {
              path: "kg/entities/task/meeting-116-action.md",
              title: "Prepare sprint backlog",
              entity_type: "task",
              trust_tier: "unverified",
              lifecycle_status: "stable",
              stale: false,
              stale_malformed: false,
              verified_before_last_change: false,
              needs_review: true,
              superseded_by: null,
              stale_after: null,
              updated_at: "2027-01-02T08:00:00Z",
              sources_count: 0,
              source_resources: [],
              tags: [],
              properties: { meeting_id: "116", status: "open" },
            },
          ],
        }}
        workspaceFiles={[
          "kg/entities/meeting/brief-row-116.md",
          "kg/entities/company/stripe.md",
          "kg/entities/task/meeting-116-action.md",
        ]}
        meetingLookup={meetingLookup}
        writable={true}
        activeRecordPath={null}
        onOpenRecord={vi.fn()}
      />,
    );

    // Table view: Meeting row resolves Google Meet logo from meetingLookup, Sources cell shows GitHub + Slack SVGs
    const meetingRow = screen.getByTestId("okf-row-kg/entities/meeting/brief-row-116.md");
    expect(meetingRow.querySelector('[data-source-brand="google_meet"]')).toBeTruthy();

    const meetingSourcesCell = screen.getByTestId("okf-sources-cell-kg/entities/meeting/brief-row-116.md");
    expect(meetingSourcesCell.querySelector('[data-source-brand="github"]')).toBeTruthy();
    expect(meetingSourcesCell.querySelector('[data-source-brand="slack"]')).toBeTruthy();
    expect(meetingSourcesCell.textContent).toContain("2");

    // Company row source `tina-meeting://46` resolves Zoom SVG via meetingLookup
    const companySourcesCell = screen.getByTestId("okf-sources-cell-kg/entities/company/stripe.md");
    expect(companySourcesCell.querySelector('[data-source-brand="zoom"]')).toBeTruthy();
    expect(companySourcesCell.textContent).toContain("1");

    // Meeting-extracted Task (`sources_count: 0`, `meeting_id: "116"`) resolves Google Meet SVG + `#116`
    const taskSourcesCell = screen.getByTestId("okf-sources-cell-kg/entities/task/meeting-116-action.md");
    expect(taskSourcesCell.querySelector('[data-source-brand="google_meet"]')).toBeTruthy();
    expect(taskSourcesCell.textContent).toBe("#116");

    // Board view (All Knowledge): Meeting badge + Task footer brand SVG both render
    fireEvent.click(screen.getByTestId("okf-layout-board"));
    const meetingCard = screen.getByTestId("okf-board-card-kg/entities/meeting/brief-row-116.md");
    expect(meetingCard.querySelector('[data-source-brand="google_meet"]')).toBeTruthy();
    const boardSources = screen.getByTestId("okf-board-sources-kg/entities/meeting/brief-row-116.md");
    expect(boardSources.querySelector('[data-source-brand="github"]')).toBeTruthy();
    expect(boardSources.querySelector('[data-source-brand="slack"]')).toBeTruthy();
    expect(boardSources.textContent).toContain("2 sources");

    const taskBoardSources = screen.getByTestId("okf-board-sources-kg/entities/task/meeting-116-action.md");
    expect(taskBoardSources.querySelector('[data-source-brand="google_meet"]')).toBeTruthy();
    expect(taskBoardSources.textContent).toBe("#116");

    // Meetings-scoped Board view (without object type badge) still displays Google Meet SVG beside title
    fireEvent.click(screen.getByTestId("okf-nav-object-meeting"));
    fireEvent.click(screen.getByTestId("okf-layout-board"));
    const scopedMeetingCard = screen.getByTestId("okf-board-card-kg/entities/meeting/brief-row-116.md");
    expect(scopedMeetingCard.querySelector('[data-source-brand="google_meet"]')).toBeTruthy();

    // Standalone SourceBrandStack without external brands stays clean numeric text
    const { container } = render(
      <SourceBrandStack resources={["tina-memory://workspace-memory/team.md"]} count={1} />,
    );
    expect(container.querySelector("[data-source-brand]")).toBeNull();
    expect(container.textContent).toBe("1");
  });
});
