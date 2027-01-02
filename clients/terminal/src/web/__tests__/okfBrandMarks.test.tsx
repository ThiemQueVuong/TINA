// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  CompanyLogo,
  SourceBrandMark,
  detectSourceBrand,
  normalizeCompanyDomain,
  resetCompanyLogoFailureCache,
  resolveCompanyDomain,
} from "../okf-workspace/OkfBrandMarks";
import { OkfRecordDrawer } from "../okf-workspace/OkfRecordDrawer";
import { OkfMemoryInbox } from "../okf-workspace/OkfMemoryInbox";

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
});
