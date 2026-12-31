import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KnowledgeDocEditor } from "../KnowledgeDocEditor";
import { KnowledgeGraphCanvas } from "../KnowledgeGraphCanvas";
import { buildConstellationGraph } from "../constellationGraph";
import {
  extractDocumentDateKey,
  friendlyPageTitle,
  inferSourceMeetingId,
  needsNoteTitleHydration,
} from "../knowledgeFriendly";

vi.mock("../../ui-kit/MdxDoc", () => ({
  MdxDoc: ({ children }: { children: string }) => <div data-testid="mdx-doc">{children}</div>,
}));

vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: vi.fn().mockResolvedValue([
    "README.md",
    "kg/entities/person/jane.md",
    "kg/entities/meeting/brief-row-116.md",
    "notes/research/2026-12-22-55fe9c3f8f112233.md",
  ]),
  readWorkspaceFile: vi.fn().mockImplementation((path: string) => {
    if (path === "README.md") {
      return Promise.resolve("# Home\n\nLinks to [[Jane Liu]] #planning");
    }
    if (path === "kg/entities/person/jane.md") {
      return Promise.resolve("---\nid: person/jane\ntype: person\ntitle: Jane Liu\n---\n\n# Jane Liu\n");
    }
    if (path === "kg/entities/meeting/brief-row-116.md") {
      return Promise.resolve("---\nid: meeting/brief-row-116\ntype: meeting\ntitle: Weekly Product Sync\n---\n\n# Weekly Product Sync\n");
    }
    return Promise.resolve("## JEPA Architecture Study\n\nBody text.");
  }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Memory polish — Package 1: KnowledgeDocEditor", () => {
  it("hydrates titles in Link page, supports keyboard nav, mutual exclusion, Preview disabling, Split labels, and Revert reset", () => {
    const onDraftChange = vi.fn();
    render(
      <KnowledgeDocEditor
        path="README.md"
        initialContent={"# Space Home\n\nHello world"}
        draft={"# Space Home\n\nHello world updated"}
        onDraftChange={onDraftChange}
        files={[
          "README.md",
          "kg/entities/meeting/brief-row-116.md",
          "kg/entities/task/meeting-102-review-d9606fe5.md",
        ]}
        busy={false}
        devView={false}
        commitOnSave={false}
        onCommitOnSaveChange={vi.fn()}
        commitMsg=""
        onCommitMsgChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
        onNavigateDoc={vi.fn()}
        resolveTitle={(p) =>
          p.includes("brief-row-116")
            ? "Weekly Product Sync"
            : friendlyPageTitle(p)
        }
      />,
    );

    // Open Link page picker and verify hydrated title + keyboard selection
    fireEvent.click(screen.getByRole("button", { name: "Link page" }));
    const dialog = screen.getByRole("dialog", { name: "Link another page" });
    expect(within(dialog).getByRole("option", { name: /Weekly Product Sync/i })).toBeTruthy();

    const searchInput = within(dialog).getByRole("combobox", { name: "Search pages to link" });
    fireEvent.keyDown(searchInput, { key: "ArrowDown" });
    expect(within(dialog).getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(searchInput, { key: "Enter" });
    expect(onDraftChange).toHaveBeenCalledWith(expect.stringContaining("[[Meeting 102 Review]]"));
    expect(screen.queryByRole("dialog", { name: "Link another page" })).toBeNull();

    // Outside click closes Link page picker
    fireEvent.click(screen.getByRole("button", { name: "Link page" }));
    expect(screen.getByRole("dialog", { name: "Link another page" })).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog", { name: "Link another page" })).toBeNull();

    // Opening Find closes Link page picker (mutual exclusion)
    fireEvent.click(screen.getByRole("button", { name: "Link page" }));
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    expect(screen.queryByRole("dialog", { name: "Link another page" })).toBeNull();

    // Split mode displays Markdown & Preview pane labels
    fireEvent.click(screen.getByRole("tab", { name: "Split" }));
    expect(screen.getByText("Markdown")).toBeTruthy();
    expect(screen.getAllByText("Preview").some((el) => el.tagName === "DIV")).toBe(true);

    // Preview mode disables formatting buttons & Link page and closes any open picker
    fireEvent.click(screen.getByRole("button", { name: "Link page" }));
    fireEvent.click(screen.getByRole("tab", { name: "Preview" }));
    expect(screen.queryByRole("dialog", { name: "Link another page" })).toBeNull();
    expect((screen.getByRole("button", { name: "Heading" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Link page" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Revert" }) as HTMLButtonElement).disabled).toBe(false);

    // Revert restores initialContent
    fireEvent.click(screen.getByRole("button", { name: "Revert" }));
    expect(onDraftChange).toHaveBeenLastCalledWith("# Space Home\n\nHello world");
  });
});

describe("Memory polish — Package 2: Connections Map", () => {
  it("hydrates hash-named note titles via body heading in constellationGraph", () => {
    const graph = buildConstellationGraph(
      [
        {
          path: "notes/research/2026-12-22-55fe9c3f8f112233.md",
          wsId: "personal",
          wsName: "My Space",
          content: "## JEPA Architecture Study\n\nNotes.",
        },
      ],
      { includePages: true, includeTags: false, includeSystem: false },
    );
    expect(graph.nodes[0]?.title).toBe("JEPA Architecture Study");
  });

  it("shows Connected filter pill and breakdown tooltips for pages vs tags", async () => {
    render(
      <KnowledgeGraphCanvas
        activeSpaceId="personal"
        workspaceName="My Space"
        isReadOnly={false}
        onOpenDocument={vi.fn()}
        onAskTina={vi.fn()}
      />,
    );

    const allBtn = await screen.findByRole("button", { name: /^All \(5\)$/i });
    expect(allBtn.getAttribute("title")).toBe("4 pages · 1 tags");

    // Defaults directly to Connected when links exist (3 nodes · 2 links), no AI-slop "stars" or "Star glow"
    await waitFor(() => {
      expect(screen.getByText(/3 nodes · 2 links/i)).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: /^Graph$/i })).toBeTruthy();

    fireEvent.click(allBtn);
    await waitFor(() => {
      expect(screen.getByText(/5 nodes · 2 links/i)).toBeTruthy();
    });

    const connectedBtn = screen.getByRole("button", { name: /^Connected \(3\)$/i });
    fireEvent.click(connectedBtn);
    await waitFor(() => {
      expect(screen.getByText(/3 nodes · 2 links/i)).toBeTruthy();
    });
  });
});

describe("Memory polish — Package 3: Overview helpers", () => {
  it("hydrates brief-row and task files, strips 8-hex task suffix, infers source meeting IDs, and extracts dates", () => {
    expect(needsNoteTitleHydration("kg/entities/meeting/brief-row-116.md")).toBe(true);
    expect(needsNoteTitleHydration("kg/entities/task/meeting-102-review-d9606fe5.md")).toBe(true);
    expect(friendlyPageTitle("kg/entities/meeting/brief-row-116.md")).toBe("Meeting Brief #116");
    expect(friendlyPageTitle("kg/entities/task/meeting-102-review-d9606fe5.md")).toBe("Meeting 102 Review");
    expect(inferSourceMeetingId("kg/entities/meeting/brief-row-116.md")).toBe("116");
    expect(inferSourceMeetingId("kg/entities/task/meeting-102-review-d9606fe5.md")).toBe("102");
    expect(inferSourceMeetingId("notes/a.md", "---\nmeeting_id: 77\n---\nBody")).toBe("77");
    expect(extractDocumentDateKey("notes/2026-12-22-abc.md")).toBe("2026-12-22");
    expect(extractDocumentDateKey("notes/plain.md", "---\nupdated: 2026-12-25T10:00:00Z\n---\nBody")).toBe("2026-12-25");
  });
});
