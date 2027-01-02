/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CitedAnswerBlock } from "../CitedAnswerBlock";
import { SourcesBar } from "../SourcesBar";
import { TaskDetailDrawer } from "../TaskDetailDrawer";
import { resetArcHoverCardState } from "../../ui-kit/arc/hover-card";
import type { CitedAnswerData } from "../meetingKnowledgeClient";
import { appendMarkdownCommentInContent, type WorkspaceTaskItem } from "../tasksViewHelpers";

const mockDeletePlannedMeeting = vi.fn();
vi.mock("../../surfaces/plannedApi", () => ({
  deletePlannedMeeting: (...args: unknown[]) => mockDeletePlannedMeeting(...args),
  updatePlannedMeeting: vi.fn(async () => ({})),
  createPlannedMeeting: vi.fn(async () => ({})),
  createBriefNote: vi.fn(async () => ({ path: "kg/entities/meeting/brief-1.md" })),
}));

vi.mock("../../surfaces/liveMeetings", () => ({
  refreshMeetings: vi.fn(),
  seedLiveMeetingFromResponse: vi.fn(),
  fetchMeetingById: vi.fn(async () => null),
  subscribeLiveMeetings: vi.fn(() => () => {}),
  getLiveMeetingsSnapshot: vi.fn(() => ({ meetings: [], loaded: true, error: null })),
  triggerBotAction: vi.fn(async () => ({})),
}));

vi.mock("../../surfaces/workspaceApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../surfaces/workspaceApi")>();
  return {
    ...actual,
    listWorkspaces: vi.fn(async () => ({ workspaces: [] })),
    listSharedWorkspaces: vi.fn(async () => ({ workspaces: [] })),
    listSharedMemberships: vi.fn(async () => ({ memberships: [] })),
    readWorkspaceDocument: vi.fn(async () => ({ content: "", sha256: "sha-0", writable: true })),
    saveWorkspaceDocument: vi.fn(async () => ({ sha256: "sha-1" })),
    listWorkspaceTree: vi.fn(async () => ({ files: [] })),
  };
});

vi.mock("../../surfaces/liveMeetingStateApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../surfaces/liveMeetingStateApi")>();
  return {
    ...actual,
    readAllLiveMeetingState: vi.fn(async () => ({})),
    readPlannedLiveAssistDraft: vi.fn(() => actual.EMPTY_LIVE_ASSIST_DRAFT),
    writePlannedLiveAssistDraft: vi.fn(),
  };
});

const SAMPLE_TASK: WorkspaceTaskItem = {
  key: "personal:kg/entities/task/launch.md",
  path: "kg/entities/task/launch.md",
  title: "Ship Q4 rollout checklist",
  state: "open",
  done: false,
  priority: "high",
  assignee: "Quang",
  due: "2027-01-10",
  starred: false,
  body: appendMarkdownCommentInContent("Checklist body.\n", {
    author: "Quang",
    text: "Ready for review.",
    createdAt: "2027-01-02T09:00:00Z",
  }),
  workspaceSlug: undefined,
  workspaceLabel: "My Space",
  workspaceKind: "personal",
  workspaceWritable: true,
};

const SAMPLE_CITED_ANSWER: CitedAnswerData = {
  id: "ans-1",
  question: "What did we decide about S3?",
  stale: false,
  saved_path: null,
  coverage: { bounded: false, selected: 2, available: 2 },
  claims: [
    {
      text: "The team chose AWS S3 for staging recordings.",
      source_ids: ["src-1"],
    },
  ],
  sources: [
    {
      id: "src-1",
      kind: "transcript",
      speaker_name: "Linh",
      start_ms: 95_000,
      quote: "Let's standardize staging recordings on AWS S3 starting Monday.",
      audio_available: true,
      meeting_title: "Weekly Infra Sync",
    },
  ],
};

beforeEach(() => {
  resetArcHoverCardState();
  mockDeletePlannedMeeting.mockReset().mockResolvedValue({});
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  resetArcHoverCardState();
});

describe("Arc UI Gói 1 rollout across Meetings, Tasks, and Sources", () => {
  it("shows @uiarc/hover-card preview on CitedAnswerBlock citation chips and preserves click inspection", async () => {
    const onInspect = vi.fn();
    render(
      <CitedAnswerBlock
        meetingId="69"
        answer={SAMPLE_CITED_ANSWER}
        verified
        onInspectCitation={onInspect}
        onAnswerUpdated={vi.fn()}
      />,
    );

    const chip = screen.getByRole("button", { name: /Linh \(1:35\)/i });
    fireEvent.mouseEnter(chip);
    const preview = await screen.findByTestId("cited-source-hover-card", {}, { timeout: 1500 });
    expect(preview.textContent).toContain("Linh");
    expect(preview.textContent).toContain("1:35");
    expect(preview.textContent).toContain("standardize staging recordings on AWS S3");

    fireEvent.click(chip);
    expect(onInspect).toHaveBeenCalledTimes(1);
  });

  it("shows @uiarc/hover-card preview on SourcesBar links when the drawer is open", async () => {
    render(
      <SourcesBar
        defaultOpen
        sources={[
          {
            url: "https://docs.example.com/okf-spec",
            title: "OKF v0.3 Specification",
            host: "docs.example.com",
            snippet: "Defines trust tiers, stale_after headers, and verification handoffs.",
          },
        ]}
      />,
    );

    const link = screen.getByRole("link", { name: /OKF v0\.3 Specification/i });
    fireEvent.mouseEnter(link);
    const preview = await screen.findByTestId("source-hover-card", {}, { timeout: 1500 });
    expect(preview.textContent).toContain("docs.example.com");
    expect(preview.textContent).toContain("Defines trust tiers, stale_after headers");
  });

  it("supports @uiarc/inline-edit title rename and @uiarc/confirm-morph comment deletion inside TaskDetailDrawer", async () => {
    const onChangeTitle = vi.fn(async () => {});
    const onDeleteComment = vi.fn(async () => true);

    render(
      <TaskDetailDrawer
        task={SAMPLE_TASK}
        isOpen
        isEditing={false}
        editTitle={SAMPLE_TASK.title}
        editState={SAMPLE_TASK.state}
        editAssignee={SAMPLE_TASK.assignee ?? ""}
        editDue={SAMPLE_TASK.due ?? ""}
        editPriority={SAMPLE_TASK.priority}
        editBody={SAMPLE_TASK.body}
        savingEdit={false}
        togglingBusy={false}
        deletingBusy={false}
        confirmDelete={false}
        newSubtaskDraft=""
        addingSubtask={false}
        commentBusy={false}
        onClose={vi.fn()}
        onCopyLink={vi.fn(async () => true)}
        onToggleStar={vi.fn()}
        onStartEdit={vi.fn()}
        onCancelEdit={vi.fn()}
        onChangeEdit={vi.fn()}
        onSaveEdit={vi.fn()}
        onRequestDelete={vi.fn()}
        onCancelDelete={vi.fn()}
        onConfirmDelete={vi.fn()}
        onConfirmDraft={vi.fn()}
        onChangeTitle={onChangeTitle}
        onChangeStatus={vi.fn()}
        onChangePriority={vi.fn()}
        onChangeDue={vi.fn(async () => true)}
        onChangeAssignee={vi.fn(async () => true)}
        onToggleSubtask={vi.fn()}
        onChangeNewSubtask={vi.fn()}
        onAddSubtask={vi.fn()}
        onSubmitComment={vi.fn(async () => true)}
        onUpdateComment={vi.fn(async () => true)}
        onDeleteComment={onDeleteComment}
        onOpenMeeting={vi.fn()}
        onAskTina={vi.fn()}
      />,
    );

    // 1. InlineEdit H2 title rename
    const titleWrap = screen.getByTestId("task-drawer-title-edit");
    fireEvent.click(within(titleWrap).getByTestId("task-drawer-title-edit-trigger"));
    const input = within(titleWrap).getByTestId("task-drawer-title-edit-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Ship Q4 rollout checklist (v2)" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(onChangeTitle).toHaveBeenCalledWith(SAMPLE_TASK, "Ship Q4 rollout checklist (v2)"),
    );

    // 2. ConfirmMorph comment deletion
    const delTrigger = screen.getByRole("button", { name: "Delete comment" });
    fireEvent.click(delTrigger);
    const confirmBtn = await screen.findByRole("button", { name: /^Delete$/i });
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(onDeleteComment).toHaveBeenCalledWith(SAMPLE_TASK, 0));
  });

  it("replaces window.confirm with @uiarc/confirm-morph for MeetingPrepWorkspace Delete meeting plan", async () => {
    const { MeetingPrepWorkspace } = await import("../MeetingPrepWorkspace");
    const onBack = vi.fn();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);

    try {
      render(
        <MeetingPrepWorkspace
          meeting={{
            id: "plan-42",
            native_id: "abc-defg-hij",
            title: "Q1 Planning",
            title_custom: "Q1 Planning",
            when: "Tomorrow · 10:00 AM",
            status: "past",
            live_status: "scheduled",
            scheduled_at: "2027-01-05T10:00:00Z",
            platform: "Google Meet",
            meeting_url: "https://meet.google.com/abc-defg-hij",
            start_time: "2027-01-05T10:00:00Z",
            participants: [],
            mentioned: [],
            actions: [],
            transcript: [],
            insights: [],
          }}
          meetingsOnly={false}
          firstName="Quang"
          onBack={onBack}
          onUpdated={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "More meeting actions" }));
      const trigger = await screen.findByTestId("prep-delete-plan-trigger");
      fireEvent.click(trigger);
      expect(confirmSpy).not.toHaveBeenCalled();

      const confirmBtn = await screen.findByTestId("prep-delete-plan-confirm");
      fireEvent.click(confirmBtn);
      await waitFor(() => expect(mockDeletePlannedMeeting).toHaveBeenCalledWith("plan-42"));
      expect(onBack).toHaveBeenCalledTimes(1);
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it("audit regressions: ConfirmMorph countdown cancel never fires onConfirm, editor [[ keeps priority over / and @, nested enrich JSON parses, and MeetingPrepWorkspace blocks javascript: URLs", async () => {
    const { ConfirmMorph } = await import("../../ui-kit/arc/confirm-morph");
    const { detectEditorTrigger } = await import("../okf-workspace/OkfEditorMenus");
    const { parseEnrichResponse } = await import("../okf-workspace/okfEnrichColumn");
    const { MeetingPrepWorkspace } = await import("../MeetingPrepWorkspace");

    // 1. ConfirmMorph countdown cancel must NEVER invoke onConfirm when stopped mid-countdown
    const onConfirm = vi.fn();
    const { unmount } = render(
      <ConfirmMorph
        label="Delete"
        confirmLabel="Delete now"
        confirmMode="countdown"
        countdown={5}
        onConfirm={onConfirm}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete now" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await new Promise((r) => setTimeout(r, 40));
    expect(onConfirm).not.toHaveBeenCalled();
    unmount();

    // 2. [[ wikilink trigger is never hijacked by '/' or '@' typed inside it
    const slashInsideWiki = detectEditorTrigger("See [[Q1 / Q2", "See [[Q1 / Q2".length);
    expect(slashInsideWiki).toEqual({ kind: "mention", trigger: "[[", start: 4, query: "Q1 / Q2" });
    const atInsideWiki = detectEditorTrigger("Link [[Alice @ Acme", "Link [[Alice @ Acme".length);
    expect(atInsideWiki).toEqual({ kind: "mention", trigger: "[[", start: 5, query: "Alice @ Acme" });

    // 3. Nested JSON object inside prefixed LLM enrich reply parses cleanly
    const parsed = parseEnrichResponse(
      'Here is the extracted result:\n{"value": "Enterprise SaaS", "source": {"label": "Pricing", "href": "https://stripe.com/pricing"}}',
      "industry",
    );
    expect(parsed?.value).toBe("Enterprise SaaS");
    expect(parsed?.source?.href).toBe("https://stripe.com/pricing");

    // 4. MeetingPrepWorkspace refuses javascript: meeting_url links
    render(
      <MeetingPrepWorkspace
        meeting={{
          id: "plan-xss",
          native_id: "xss-1",
          title: "Security Check",
          title_custom: "Security Check",
          when: "Tomorrow · 10:00 AM",
          status: "past",
          live_status: "scheduled",
          scheduled_at: "2027-01-05T10:00:00Z",
          platform: "Google Meet",
          meeting_url: "javascript:alert(1)",
          start_time: "2027-01-05T10:00:00Z",
          participants: [],
          mentioned: [],
          actions: [],
          transcript: [],
          insights: [],
        }}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );
    expect(screen.queryByRole("link", { name: "Open meeting link" })).toBeNull();
  });
});
