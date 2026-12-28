/** Behavioral tests for MeetingPrepWorkspace (Pre-meeting Brief Studio) and
 *  HomeView/MeetingsView "No brief yet" / "Brief ready" indicators. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import { MeetingPrepWorkspace } from "../MeetingPrepWorkspace";
import { HomeView } from "../HomeView";
import { MeetingsView } from "../MeetingsView";
import { extractBriefGoalAndAgenda } from "../../surfaces/briefNote";
import type { ChatStreamCallbacks } from "../../surfaces/chatStream";
import type { MeetingMock } from "../../surfaces/meetingModel";

const mockReadActiveSet = vi.fn();
const mockListWorkspaceTree = vi.fn();
const mockReadWorkspaceFile = vi.fn();
const mockListSharedMemberships = vi.fn();
const mockCreateSharedWorkspace = vi.fn();
const mockMintInvite = vi.fn();
const mockReadAttachedWorkspaces = vi.fn();
const mockShareEnableWorkspace = vi.fn();

vi.mock("../../surfaces/workspaceApi", async () => {
  const actual = await vi.importActual<typeof import("../../surfaces/workspaceApi")>("../../surfaces/workspaceApi");
  return {
    ...actual,
    readActiveSet: (...args: unknown[]) => mockReadActiveSet(...args),
    listWorkspaceTree: (...args: unknown[]) => mockListWorkspaceTree(...args),
    readWorkspaceFile: (...args: unknown[]) => mockReadWorkspaceFile(...args),
    listSharedMemberships: (...args: unknown[]) => mockListSharedMemberships(...args),
    createSharedWorkspace: (...args: unknown[]) => mockCreateSharedWorkspace(...args),
    mintInvite: (...args: unknown[]) => mockMintInvite(...args),
    readAttachedWorkspaces: (...args: unknown[]) => mockReadAttachedWorkspaces(...args),
    shareEnableWorkspace: (...args: unknown[]) => mockShareEnableWorkspace(...args),
  };
});

const mockUpdatePlannedMeeting = vi.fn();
const mockDeletePlannedMeeting = vi.fn();
vi.mock("../../surfaces/plannedApi", () => ({
  updatePlannedMeeting: (...args: unknown[]) => mockUpdatePlannedMeeting(...args),
  deletePlannedMeeting: (...args: unknown[]) => mockDeletePlannedMeeting(...args),
}));

const mockSessionHistory = vi.fn();
vi.mock("../../surfaces/sessionsApi", () => ({
  sessionHistory: (...args: unknown[]) => mockSessionHistory(...args),
}));

const mockStreamChatTurn = vi.fn();
vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: (...args: unknown[]) => mockStreamChatTurn(...args),
}));

vi.mock("../../surfaces/liveMeetings", () => ({
  refreshMeetings: vi.fn(),
  seedLiveMeetingFromResponse: () => undefined,
}));

const mockReadAllLiveMeetingState = vi.fn();
const mockPostLiveMeetingStateAction = vi.fn();
vi.mock("../../surfaces/liveMeetingStateApi", () => ({
  EMPTY_LIVE_ASSIST_DRAFT: { goal: null, agendaItems: [], agendaEdits: [] },
  mergeLiveMeetingState: (_prev: unknown, next: unknown) => next,
  readAllLiveMeetingState: (...args: unknown[]) => mockReadAllLiveMeetingState(...args),
  readPlannedLiveAssistDraft: () => ({ goal: null, agendaItems: [], agendaEdits: [] }),
  writePlannedLiveAssistDraft: vi.fn(),
  postLiveMeetingStateAction: (...args: unknown[]) => mockPostLiveMeetingStateAction(...args),
}));

const UPCOMING_MEETING: MeetingMock = {
  id: "501",
  native_id: "abc-defg-hij",
  title: "Q4 Architecture Review",
  title_custom: "Q4 Architecture Review",
  when: "Tomorrow · 10:00 AM",
  status: "past",
  live_status: "scheduled",
  scheduled_at: "2026-11-28T03:00:00Z",
  meeting_url: "https://meet.google.com/abc-defg-hij",
  auto_join: true,
  platform: "Google Meet",
  attendees: [
    { email: "quang@tina.ai", name: "Quang Nguyen", partstat: "accepted" },
    { email: "jane@acme.io", name: "Jane Liu", partstat: "tentative" },
  ],
  participants: [],
  mentioned: [],
  actions: [],
  transcript: [],
  insights: [],
};

describe("MeetingPrepWorkspace & Brief status badges", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReadActiveSet.mockResolvedValue({
      subject: "1",
      active: [
        { slug: "my-space", role: "private", repo: null, ref: null, path: "/workspaces/1", write: true, primary: true },
      ],
    });
    mockListWorkspaceTree.mockResolvedValue([]);
    mockReadWorkspaceFile.mockResolvedValue("");
    mockListSharedMemberships.mockResolvedValue([{ workspace_id: "eng-syncs-a1b2", role: "owner" }]);
    mockCreateSharedWorkspace.mockResolvedValue({ workspace_id: "q4-arch-f9e0", role: "owner", name: "Q4 Architecture Review" });
    mockMintInvite.mockResolvedValue({
      id: "inv-1",
      token: "tok_brief_99",
      role: "contributor",
      workspace_id: "eng-syncs-a1b2",
      expires_at: "2026-12-05T00:00:00Z",
      max_uses: 50,
      mode: "open",
    });
    mockReadAttachedWorkspaces.mockResolvedValue({ active: "seed", slots: {} });
    mockShareEnableWorkspace.mockResolvedValue({ workspace_id: "product-q3-99ab", promoted: true });
    mockUpdatePlannedMeeting.mockResolvedValue({});
    mockDeletePlannedMeeting.mockResolvedValue({});
    mockSessionHistory.mockResolvedValue([]);
    mockReadAllLiveMeetingState.mockResolvedValue({ configured: false, goal: null, items: [] });
    mockPostLiveMeetingStateAction.mockResolvedValue({ configured: true, goal: null, items: [] });
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    localStorage.clear();
  });

  it("renders private No brief yet state, starts canonical meetingPrep brief chat, and renders live brief after commit", async () => {
    const onOpenKnowledgeDoc = vi.fn();
    let briefWritten = false;
    mockListWorkspaceTree.mockImplementation(async () =>
      briefWritten ? ["kg/entities/meeting/brief-abc-defg-hij.md"] : [],
    );
    mockReadWorkspaceFile.mockImplementation(async (path: string) =>
      briefWritten && path === "kg/entities/meeting/brief-abc-defg-hij.md"
        ? "---\ntype: meeting\nid: brief-abc-defg-hij\ntitle: Q4 Architecture Review\nmeeting_id: 501\n---\n# Q4 Architecture Review Brief\n\n## Attendees\n- **Jane Liu** — VP Engineering at Acme"
        : "",
    );

    mockStreamChatTurn.mockImplementation(async (req: unknown, cb: ChatStreamCallbacks) => {
      cb.onStarting();
      cb.onTool?.("Write");
      briefWritten = true;
      cb.onCommit?.("abc1234");
      cb.onReply?.("I drafted your private brief with Jane Liu's background and a 3-point agenda.");
      return { sawVisibleOutput: true, terminal: true, aborted: false, req };
    });

    render(
      <MeetingPrepWorkspace
        meeting={UPCOMING_MEETING}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onOpenKnowledgeDoc={onOpenKnowledgeDoc}
        onUpdated={vi.fn()}
      />,
    );

    expect(await screen.findByText("No brief yet")).toBeTruthy();
    expect(screen.getByText("Quang Nguyen")).toBeTruthy();
    expect(screen.getByText("Jane Liu")).toBeTruthy();
    expect(screen.getByLabelText("Bind an existing workspace")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Start brief chat/i }));

    await waitFor(() => {
      expect(mockStreamChatTurn).toHaveBeenCalledTimes(1);
    });

    const [sentReq] = mockStreamChatTurn.mock.calls[0] as [
      {
        prompt: string;
        session: string;
        context: { surface: { tab: { kind: string } }; focus: Record<string, unknown> };
      },
    ];
    expect(sentReq.session).toBe("brief-501");
    expect(sentReq.context.surface.tab.kind).toBe("meetingPrep");
    expect(sentReq.context.focus).toMatchObject({
      kind: "meeting",
      meeting_id: "501",
      native_id: "abc-defg-hij",
      scheduled_at: "2026-11-28T03:00:00Z",
    });
    expect(sentReq.prompt).toContain("kg/entities/meeting/brief-abc-defg-hij.md");

    // Live brief renders immediately on commit with YAML frontmatter hidden
    expect(await screen.findByText("Your brief for this meeting")).toBeTruthy();
    expect(screen.getByText(/VP Engineering at Acme/i)).toBeTruthy();
    expect(screen.queryByText(/type: meeting/i)).toBeNull();
    expect(screen.queryByText(/meeting_id: 501/i)).toBeNull();

    // Replying naturally in Vietnamese inside Brief Assistant wraps explicit update intent while keeping bubble clean
    const composer = screen.getByLabelText("Reply to Brief Assistant");
    fireEvent.change(composer, {
      target: { value: "các người tham gia gồm Kiến Quốc, Nam và Đình Quang. Mục tiêu là lên plan demo." },
    });
    fireEvent.submit(composer.closest("form")!);

    await waitFor(() => {
      expect(mockStreamChatTurn).toHaveBeenCalledTimes(2);
    });
    const [replyReq] = mockStreamChatTurn.mock.calls[1] as [{ prompt: string }];
    expect(replyReq.prompt).toContain('Update the meeting brief at "kg/entities/meeting/brief-abc-defg-hij.md"');
    expect(replyReq.prompt).toContain("<!--tina:brief-reply-->");
    expect(replyReq.prompt).toContain("Kiến Quốc, Nam và Đình Quang");
    expect(screen.getByText("các người tham gia gồm Kiến Quốc, Nam và Đình Quang. Mục tiêu là lên plan demo.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Open in Knowledge/i }));
    expect(onOpenKnowledgeDoc).toHaveBeenCalledWith("kg/entities/meeting/brief-abc-defg-hij.md", "my-space");
  });

  it("ignores seeded README stub on a bound workspace, supports team brief & invite link sharing", async () => {
    const boundMeeting: MeetingMock = { ...UPCOMING_MEETING, workspace_id: "eng-syncs-a1b2" };
    mockReadWorkspaceFile.mockResolvedValueOnce("This is your **Personal workspace** — seeded stub.");

    const { rerender } = render(
      <MeetingPrepWorkspace
        meeting={boundMeeting}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    expect(await screen.findByText("No brief yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Draft the brief/i })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Share with attendees/i }));
    const inviteInput = (await screen.findByLabelText("Workspace invite link")) as HTMLInputElement;
    expect(inviteInput.value).toContain("/?invite=tok_brief_99");

    // When README is populated with a real team brief, clicking Check again loads and renders it
    mockReadWorkspaceFile.mockResolvedValue("# Team Brief\n\nAligned on launch timeline.");
    fireEvent.click(screen.getByRole("button", { name: /Check again/i }));
    expect(await screen.findByText("Team brief")).toBeTruthy();
    expect(screen.getByText(/Aligned on launch timeline/i)).toBeTruthy();

    // When an agent appends a brief below the seeded Personal workspace template footer, render the appended brief instead of "No brief yet"
    mockReadWorkspaceFile.mockResolvedValue(
      "# Your workspace\n\nThis is your **Personal workspace** — your durable memory.\n\n---\n\n_This dashboard is maintained by your agent as the workspace grows._\n\n## Upcoming meeting: Weekly TINA Review\n\n- **Suggested agenda:** Review status.",
    );
    rerender(
      <MeetingPrepWorkspace
        meeting={{ ...boundMeeting, id: "509" }}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );
    expect(await screen.findByText("Upcoming meeting: Weekly TINA Review")).toBeTruthy();
    expect(screen.queryByText(/This is your/i)).toBeNull();
  });

  it("hides Brief stage and Brief Assistant chat when meetingsOnly is enabled", () => {
    render(
      <MeetingPrepWorkspace
        meeting={UPCOMING_MEETING}
        meetingsOnly={true}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("meeting-brief-stage")).toBeNull();
    expect(screen.queryByLabelText("Brief Assistant chat")).toBeNull();
    expect(screen.getByRole("button", { name: /Send bot now/i })).toBeTruthy();
  });

  it("shows 'No brief yet' and 'Brief ready' badges on upcoming rows in HomeView and MeetingsView", async () => {
    const briefedMeeting: MeetingMock = {
      ...UPCOMING_MEETING,
      id: "502",
      native_id: "xyz-ready-123",
      title: "Customer Kickoff",
      title_custom: "Customer Kickoff",
    };
    mockListWorkspaceTree.mockResolvedValue(["kg/entities/meeting/brief-xyz-ready-123.md"]);

    const { unmount } = render(
      <HomeView
        firstName="Quang"
        userName="Quang Nguyen"
        meetings={[UPCOMING_MEETING, briefedMeeting]}
        meetingsOnly={false}
        onOpenMeeting={vi.fn()}
        onAskTina={vi.fn()}
        onNavigate={vi.fn()}
        onOpenCapture={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: /Upcoming/i }));
    expect(await screen.findByText("No brief yet")).toBeTruthy();
    expect(await screen.findByText("Brief ready")).toBeTruthy();
    expect(screen.getByText(/1 needs brief/i)).toBeTruthy();

    unmount();

    render(
      <MeetingsView
        meetings={[UPCOMING_MEETING, briefedMeeting]}
        userName="Quang Nguyen"
        wsConnected={true}
        meetingsOnly={false}
        onOpenMeeting={vi.fn()}
        onOpenCapture={vi.fn()}
      />,
    );

    expect(await screen.findByText("No brief yet")).toBeTruthy();
    expect(await screen.findByText("Brief ready")).toBeTruthy();
  });

  it("hydrates { turns } Brief Assistant history and resumes in-flight SSE after unmount/F5", async () => {
    // 1. Hydrates real SessionHistory object ({ turns }) cleanly on mount
    mockSessionHistory.mockResolvedValueOnce({
      turns: [
        { role: "user", text: "Earlier prep question" },
        { role: "agent", text: "Earlier prep answer" },
      ],
    });

    let resolveFirst!: () => void;
    mockStreamChatTurn.mockImplementationOnce(async (_req: unknown, cb: ChatStreamCallbacks) => {
      cb.onTurnStart?.("turn-prep-501");
      cb.onStarting();
      cb.onCursor?.("11-0");
      cb.onDelta("Drafting agenda: ");
      await new Promise<void>((res) => {
        resolveFirst = res;
      });
      return { sawVisibleOutput: true, terminal: false, aborted: true };
    });

    const first = render(
      <MeetingPrepWorkspace
        meeting={UPCOMING_MEETING}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    expect(await screen.findByText("Earlier prep question")).toBeTruthy();
    expect(screen.getByText("Earlier prep answer")).toBeTruthy();

    const composer = screen.getByLabelText("Reply to Brief Assistant");
    fireEvent.change(composer, { target: { value: "Add Q4 budget goals" } });
    fireEvent.submit(composer.closest("form")!);

    expect(await screen.findByText("Drafting agenda:")).toBeTruthy();

    // 2. Unmount mid-stream (tab switch / F5) -> preserves in-flight turn in sessionStorage
    first.unmount();
    resolveFirst();
    expect(sessionStorage.getItem("tina.ask.scopedInflight.v1.prep:501")).toContain("turn-prep-501");

    // 3. Remount -> hydrates prior history & resumes SSE with turnId + Last-Event-ID
    mockSessionHistory.mockResolvedValueOnce({
      turns: [
        { role: "user", text: "Earlier prep question" },
        { role: "agent", text: "Earlier prep answer" },
      ],
    });
    let resumedOpts: { turnId?: string; initialLastEventId?: string | null } | undefined;
    mockStreamChatTurn.mockImplementationOnce(
      async (_req: unknown, cb: ChatStreamCallbacks, opts?: { turnId?: string; initialLastEventId?: string | null }) => {
        resumedOpts = opts;
        cb.onTurnStart?.(opts?.turnId || "unexpected");
        cb.onCursor?.("12-0");
        cb.onDelta("Q4 budget ready.");
        return { sawVisibleOutput: true, terminal: true, aborted: false };
      },
    );

    render(
      <MeetingPrepWorkspace
        meeting={UPCOMING_MEETING}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(resumedOpts?.turnId).toBe("turn-prep-501");
      expect(resumedOpts?.initialLastEventId).toBe("11-0");
    });
    expect(await screen.findByText("Add Q4 budget goals")).toBeTruthy();
    expect(await screen.findByText("Drafting agenda: Q4 budget ready.")).toBeTruthy();
    await waitFor(() => {
      expect(sessionStorage.getItem("tina.ask.scopedInflight.v1.prep:501")).toBeNull();
    });
  });

  it("preserves streamed partial text on timeout and shows a clean stopped state when aborted before first token", async () => {
    mockStreamChatTurn
      .mockImplementationOnce(async (_req: unknown, cb: ChatStreamCallbacks) => {
        cb.onDelta("Draft outline section 1.");
        return { sawVisibleOutput: true, terminal: false, aborted: false };
      })
      .mockImplementationOnce((_req: unknown, _cb: ChatStreamCallbacks, opts?: { signal: AbortSignal }) =>
        new Promise((resolve) => {
          opts?.signal.addEventListener("abort", () => resolve({ sawVisibleOutput: false, terminal: false, aborted: true }), { once: true });
        }));

    render(
      <MeetingPrepWorkspace
        meeting={UPCOMING_MEETING}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    const input = await screen.findByLabelText("Reply to Brief Assistant");
    fireEvent.change(input, { target: { value: "Draft agenda outline" } });
    fireEvent.submit(input.closest("form")!);

    // Partial text MUST remain visible alongside the connection-lost alert + Retry
    expect(await screen.findByText("Draft outline section 1.")).toBeTruthy();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Connection lost before the reply finished");

    // Clicking Retry starts a fresh stream; stopping before first token shows "Response stopped." (no blank bubble)
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    const stopBtn = await screen.findByRole("button", { name: "Stop generating" });
    fireEvent.click(stopBtn);
    expect(await screen.findByText("Response stopped.")).toBeTruthy();
  });

  it("lets users pick existing shared/personal workspaces or create a new workspace right from the Workspace bar", async () => {
    mockReadAttachedWorkspaces.mockResolvedValue({
      active: "seed",
      slots: {
        seed: { repo: null, ref: null, name: "Personal" },
        "eng-syncs-a1b2": { repo: null, ref: null, name: "Engineering Syncs" },
        "product-q3": { repo: null, ref: null, name: "Product Q3" },
      },
    });
    mockCreateSharedWorkspace.mockResolvedValue({
      workspace_id: "design-sprint-1234",
      role: "owner",
      name: "Design Sprint",
    });

    render(
      <MeetingPrepWorkspace
        meeting={UPCOMING_MEETING}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    // 1. Clicking My Space · Private pill opens the workspace selector (no duplicate "Change" button)
    const wsBtn = await screen.findByRole("button", { name: "Choose meeting workspace" });
    expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
    fireEvent.click(wsBtn);

    const openWorkspaceSelect = async () => {
      const trigger = await screen.findByRole("combobox", { name: "Select workspace" });
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
      fireEvent.click(trigger);
    };

    await openWorkspaceSelect();
    expect(await screen.findByRole("option", { name: "Engineering Syncs" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Product Q3" })).toBeTruthy();

    // 2. Selecting an existing shared workspace binds it directly
    fireEvent.click(screen.getByRole("option", { name: "Engineering Syncs" }));
    await waitFor(() => {
      expect(mockUpdatePlannedMeeting).toHaveBeenCalledWith("501", { workspace_id: "eng-syncs-a1b2" });
    });

    // 3. Reopen and select a personal attached workspace -> promotes via shareEnableWorkspace and binds
    fireEvent.click(screen.getByRole("button", { name: "Choose meeting workspace" }));
    await openWorkspaceSelect();
    fireEvent.click(await screen.findByRole("option", { name: "Product Q3" }));
    await waitFor(() => {
      expect(mockShareEnableWorkspace).toHaveBeenCalledWith("product-q3");
      expect(mockUpdatePlannedMeeting).toHaveBeenCalledWith("501", { workspace_id: "product-q3-99ab" });
    });

    // 4. Reopen and create a brand-new named workspace inline -> creates and binds immediately
    fireEvent.click(screen.getByRole("button", { name: "Choose meeting workspace" }));
    fireEvent.click(await screen.findByRole("button", { name: "+ New workspace" }));
    const nameInput = await screen.findByLabelText("New workspace name");
    fireEvent.change(nameInput, { target: { value: "Design Sprint" } });
    fireEvent.submit(nameInput.closest("form")!);
    await waitFor(() => {
      expect(mockCreateSharedWorkspace).toHaveBeenCalledWith("Design Sprint");
      expect(mockUpdatePlannedMeeting).toHaveBeenCalledWith("501", { workspace_id: "design-sprint-1234" });
    });
  });

  it("extracts Goal and Suggested Agenda deterministically across inline, heading, and Vietnamese brief formats", () => {
    const inlineTeamBrief = [
      "## Upcoming meeting: Weekly TINA Review",
      "- **Goal:** Align on sprint scope and clear deployment blockers",
      "- **Suggested agenda:** (1) recap decisions from Dec 2; (2) review current TINA status; (3) discuss blockers; (4) agree next actions.",
    ].join("\n");
    expect(extractBriefGoalAndAgenda(inlineTeamBrief)).toEqual({
      goal: "Align on sprint scope and clear deployment blockers",
      agenda: [
        "Recap decisions from Dec 2",
        "Review current TINA status",
        "Discuss blockers",
        "Agree next actions",
      ],
    });

    const headingBrief = [
      "---",
      "type: meeting",
      "---",
      "# Sprint Sync",
      "## Goal",
      "Finalize Q4 release checklist.",
      "## Suggested agenda",
      "- Review rollout metrics",
      "- Review rollout metrics",
      "- _(empty)_",
      "2. Confirm on-call owners",
      "```md",
      "- Ignore fenced bullet",
      "```",
    ].join("\n");
    expect(extractBriefGoalAndAgenda(headingBrief)).toEqual({
      goal: "Finalize Q4 release checklist.",
      agenda: ["Review rollout metrics", "Confirm on-call owners"],
    });

    const vietnameseBrief = [
      "## Mục tiêu",
      "Chốt lộ trình demo tuần sau",
      "## Chương trình họp",
      "- Kiểm tra tiến độ Live State",
      "- Phân công test Voice Agent",
    ].join("\n");
    expect(extractBriefGoalAndAgenda(vietnameseBrief)).toEqual({
      goal: "Chốt lộ trình demo tuần sau",
      agenda: ["Kiểm tra tiến độ Live State", "Phân công test Voice Agent"],
    });
  });

  it("replaces technical 'unknown' platform label and shows 3-step readiness progress", async () => {
    const draftMeeting: MeetingMock = {
      ...UPCOMING_MEETING,
      id: "510",
      native_id: undefined,
      meeting_url: "",
      platform: "unknown",
    };

    render(
      <MeetingPrepWorkspace
        meeting={draftMeeting}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    expect(await screen.findByText("Draft · Add link to join")).toBeTruthy();
    expect(screen.queryByText("unknown")).toBeNull();
    expect(screen.getByText("Needs a link")).toBeTruthy();
    expect(screen.getByRole("switch", { name: /Let TINA join automatically/i }).getAttribute("data-needs-link")).toBe("true");
    expect(screen.getByTestId("meeting-prep-workspace").querySelectorAll('[data-testid="scroll-fade-overlay"]').length).toBe(2);

    const readiness = screen.getByRole("navigation", { name: "Meeting readiness checklist" });
    expect(within(readiness).getByText("Add meeting link")).toBeTruthy();
    expect(within(readiness).getByText("Draft brief")).toBeTruthy();
    expect(within(readiness).getByText("Set live agenda")).toBeTruthy();
    expect(within(readiness).getByText("0/3 ready")).toBeTruthy();
  });

  it("auto-syncs Goal & Agenda from Team brief without clicking, respects manual edits on reload, and adds new brief items incrementally", async () => {
    const boundMeeting: MeetingMock = { ...UPCOMING_MEETING, id: "511", workspace_id: "eng-syncs-a1b2" };
    let currentBrief = [
      "---",
      "type: meeting",
      "id: brief-abc-defg-hij",
      "---",
      "## Upcoming meeting: Weekly TINA Review",
      "- **Goal:** Lock Q4 launch readiness",
      "- **Suggested agenda:** (1) Review live state rollout; (2) Confirm voice agenda test; (3) Assign release owner.",
    ].join("\n");
    mockListWorkspaceTree.mockResolvedValue(["README.md", "kg/entities/meeting/brief-abc-defg-hij.md"]);
    mockReadWorkspaceFile.mockImplementation(async (path: string) =>
      path === "kg/entities/meeting/brief-abc-defg-hij.md" ? currentBrief : "",
    );

    let liveState: {
      configured: boolean;
      goal: { text: string; revision: number } | null;
      items: Array<{ id: string; type: "agenda"; text: string; status: "pending"; revision: number }>;
    } = { configured: true, goal: null, items: [] };
    let seq = 1;

    mockReadAllLiveMeetingState.mockImplementation(async () => ({
      ...liveState,
      items: [...liveState.items],
    }));
    mockPostLiveMeetingStateAction.mockImplementation(
      async (_meetingId: string, action: string, payload: Record<string, unknown>) => {
        if (action === "edit" && payload.id === "goal") {
          const patch = payload.patch as { text: string };
          liveState = {
            ...liveState,
            goal: { text: patch.text, revision: (liveState.goal?.revision ?? 0) + 1 },
          };
        } else if (action === "add") {
          liveState = {
            ...liveState,
            items: [
              ...liveState.items,
              { id: `ag-${seq++}`, type: "agenda", text: String(payload.text ?? ""), status: "pending", revision: 1 },
            ],
          };
        }
        return { ...liveState, items: [...liveState.items] };
      },
    );

    const first = render(
      <MeetingPrepWorkspace
        meeting={boundMeeting}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    // 1. Without clicking anything, Goal + all 3 agenda items auto-sync straight into Live State
    await waitFor(() => {
      expect(mockPostLiveMeetingStateAction).toHaveBeenCalledWith(
        "511",
        "edit",
        expect.objectContaining({ id: "goal", patch: { text: "Lock Q4 launch readiness" } }),
      );
      expect(mockPostLiveMeetingStateAction).toHaveBeenCalledWith(
        "511",
        "add",
        expect.objectContaining({ type: "agenda", text: "Review live state rollout" }),
      );
      expect(mockPostLiveMeetingStateAction).toHaveBeenCalledWith(
        "511",
        "add",
        expect.objectContaining({ type: "agenda", text: "Confirm voice agenda test" }),
      );
      expect(mockPostLiveMeetingStateAction).toHaveBeenCalledWith(
        "511",
        "add",
        expect.objectContaining({ type: "agenda", text: "Assign release owner" }),
      );
    });

    const readiness = await screen.findByRole("navigation", { name: "Meeting readiness checklist" });
    await waitFor(() => {
      expect(within(readiness).getByText("Brief ready")).toBeTruthy();
      expect(within(readiness).getByText("Live Agenda")).toBeTruthy();
      expect(within(readiness).getByText("Ready for meeting")).toBeTruthy();
      expect(screen.getByText("Auto-synced from brief")).toBeTruthy();
    });

    // 2. User manually changes Goal + removes item #3 on backend, AND TINA later adds a 4th item to the brief
    first.unmount();
    mockPostLiveMeetingStateAction.mockClear();
    liveState = {
      configured: true,
      goal: { text: "My custom edited goal", revision: 2 },
      items: liveState.items.slice(0, 2),
    };
    currentBrief = [
      "---",
      "type: meeting",
      "id: brief-abc-defg-hij",
      "---",
      "## Upcoming meeting: Weekly TINA Review",
      "- **Goal:** Lock Q4 launch readiness",
      "- **Suggested agenda:** (1) Review live state rollout; (2) Confirm voice agenda test; (3) Assign release owner; (4) Confirm customer beta invite list.",
    ].join("\n");

    render(
      <MeetingPrepWorkspace
        meeting={boundMeeting}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    // Only the brand-new 4th item auto-adds; custom Goal is preserved and previously seen item #3 is NOT re-added
    await waitFor(() => {
      expect(mockPostLiveMeetingStateAction).toHaveBeenCalledTimes(1);
      expect(mockPostLiveMeetingStateAction).toHaveBeenCalledWith(
        "511",
        "add",
        expect.objectContaining({ type: "agenda", text: "Confirm customer beta invite list" }),
      );
    });

    // 3. Because custom Goal & removed item #3 diverge from Brief, manual Sync from brief override stays available
    fireEvent.click(await screen.findByRole("button", { name: /Sync from brief/i }));
    const preview = await screen.findByLabelText("Sync from brief preview");
    expect(within(preview).getByText(/\(replaces current goal\)/i)).toBeTruthy();
    expect(within(preview).getByRole("button", { name: "Apply to Live Agenda (1)" })).toBeTruthy();
  });

  it("stores and reads shared Team Brief per meeting under kg/entities/meeting/ instead of overwriting README.md", async () => {
    const onOpenKnowledgeDoc = vi.fn();
    const boundMeeting: MeetingMock = { ...UPCOMING_MEETING, id: "512", workspace_id: "eng-syncs-a1b2" };
    mockListWorkspaceTree.mockResolvedValue(["README.md", "kg/entities/meeting/brief-abc-defg-hij.md"]);
    mockReadWorkspaceFile.mockImplementation(async (path: string) => {
      if (path === "kg/entities/meeting/brief-abc-defg-hij.md") {
        return "---\ntype: meeting\nid: brief-abc-defg-hij\ntitle: Q4 Architecture Review\nmeeting_id: 512\n---\n# Q4 Architecture Team Brief\n\nDedicated shared meeting doc.";
      }
      return "# Engineering Syncs Overview\n\nGeneral team README that must not be overwritten.";
    });
    mockStreamChatTurn.mockImplementation(async (req: unknown, cb: ChatStreamCallbacks) => {
      cb.onStarting();
      cb.onReply?.("Updated the per-meeting team brief.");
      return { sawVisibleOutput: true, terminal: true, aborted: false, req };
    });

    render(
      <MeetingPrepWorkspace
        meeting={boundMeeting}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onOpenKnowledgeDoc={onOpenKnowledgeDoc}
        onUpdated={vi.fn()}
      />,
    );

    // Loads per-meeting kg file rather than workspace README.md
    expect(await screen.findByText(/Dedicated shared meeting doc/i)).toBeTruthy();
    expect(screen.queryByText(/General team README/i)).toBeNull();

    // Open in Knowledge points to the exact per-meeting file under Meetings
    fireEvent.click(screen.getByRole("button", { name: /Open in Knowledge/i }));
    expect(onOpenKnowledgeDoc).toHaveBeenCalledWith("kg/entities/meeting/brief-abc-defg-hij.md", "eng-syncs-a1b2");

    // Update via chat & follow-up reply both target kg/entities/meeting/brief-abc-defg-hij.md and protect README.md
    fireEvent.click(screen.getByRole("button", { name: /Update via chat/i }));
    await waitFor(() => {
      expect(mockStreamChatTurn).toHaveBeenCalledTimes(1);
    });
    const [updateReq] = mockStreamChatTurn.mock.calls[0] as [{ prompt: string }];
    expect(updateReq.prompt).toContain('"kg/entities/meeting/brief-abc-defg-hij.md"');
    expect(updateReq.prompt).toContain("Do NOT overwrite README.md");

    const composer = screen.getByLabelText("Reply to Brief Assistant");
    fireEvent.change(composer, { target: { value: "Thêm mục chốt lịch release thứ 6." } });
    fireEvent.submit(composer.closest("form")!);
    await waitFor(() => {
      expect(mockStreamChatTurn).toHaveBeenCalledTimes(2);
    });
    const [replyReq] = mockStreamChatTurn.mock.calls[1] as [{ prompt: string }];
    expect(replyReq.prompt).toContain('Update the team brief at "kg/entities/meeting/brief-abc-defg-hij.md"');
    expect(replyReq.prompt).toContain("do NOT overwrite README.md");
  });

  it("blocks README.md fallback once per-meeting briefs exist and never auto-syncs legacy README.md", async () => {
    // 1. Legacy workspace with README.md only: renders legacy brief, marks it legacy, and does NOT auto-sync
    const legacyMeeting: MeetingMock = { ...UPCOMING_MEETING, id: "513", native_id: undefined, workspace_id: "legacy-ws-1234" };
    mockListWorkspaceTree.mockResolvedValue(["README.md"]);
    mockReadWorkspaceFile.mockResolvedValue(
      "## Upcoming meeting: Legacy Review\n- **Goal:** Legacy goal\n- **Suggested agenda:** (1) Legacy item one; (2) Legacy item two.",
    );

    const view = render(
      <MeetingPrepWorkspace
        meeting={legacyMeeting}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    expect(await screen.findByText(/Legacy Review/i)).toBeTruthy();
    expect(screen.getByText(/README\.md \(legacy\)/i)).toBeTruthy();
    // Wait a tick and verify legacy README never auto-posted to Live State
    await waitFor(() => {
      expect(mockReadAllLiveMeetingState).toHaveBeenCalledWith("513", expect.anything());
    });
    expect(mockPostLiveMeetingStateAction).not.toHaveBeenCalled();

    // 2. Migrated workspace with another meeting's brief-*.md: new meeting #514 must NOT inherit README.md
    mockListWorkspaceTree.mockResolvedValue(["README.md", "kg/entities/meeting/brief-row-48.md"]);
    view.rerender(
      <MeetingPrepWorkspace
        meeting={{ ...UPCOMING_MEETING, id: "514", native_id: undefined, title: "New Planning Sync", title_custom: "New Planning Sync", workspace_id: "migrated-ws-5678" }}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    expect(await screen.findByText("No brief yet")).toBeTruthy();
    expect(screen.queryByText(/Legacy Review/i)).toBeNull();
  });

  it("surfaces API errors honestly instead of silently falling back to No brief yet, and clears stale brief on workspace switch", async () => {
    const meetingA: MeetingMock = { ...UPCOMING_MEETING, id: "515", workspace_id: "ws-alpha-1111" };
    mockListWorkspaceTree.mockImplementation(async (opts?: { slug?: string }) => {
      if (opts?.slug === "ws-alpha-1111") return ["kg/entities/meeting/brief-abc-defg-hij.md"];
      throw new Error("500 upstream failure");
    });
    mockReadWorkspaceFile.mockResolvedValue("# Alpha Brief\n\nAlpha workspace details.");

    const view = render(
      <MeetingPrepWorkspace
        meeting={meetingA}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    expect(await screen.findByText(/Alpha workspace details/i)).toBeTruthy();

    // Switch workspace_id on the SAME meeting.id -> stale Alpha brief must clear and API error must render
    view.rerender(
      <MeetingPrepWorkspace
        meeting={{ ...meetingA, workspace_id: "ws-beta-2222" }}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    expect(screen.queryByText(/Alpha workspace details/i)).toBeNull();
    expect(await screen.findByText(/Could not read the shared brief/i)).toBeTruthy();
  });

  it("does not report false Brief ready for shared-workspace meetings without their own brief in HomeView", async () => {
    mockListSharedMemberships.mockResolvedValue([{ workspace_id: "team-ws-9999", role: "owner" }]);
    mockListWorkspaceTree.mockImplementation(async (opts?: { slug?: string }) => {
      if (opts?.slug === "team-ws-9999") return ["README.md", "kg/entities/meeting/brief-row-601.md"];
      return [];
    });

    const briefedShared: MeetingMock = {
      ...UPCOMING_MEETING,
      id: "601",
      native_id: undefined,
      title: "Team Review #1",
      title_custom: "Team Review #1",
      workspace_id: "team-ws-9999",
    };
    const emptyShared: MeetingMock = {
      ...UPCOMING_MEETING,
      id: "602",
      native_id: undefined,
      title: "Team Review #2",
      title_custom: "Team Review #2",
      workspace_id: "team-ws-9999",
    };

    render(
      <HomeView
        firstName="Quang"
        userName="Quang Nguyen"
        meetings={[briefedShared, emptyShared]}
        meetingsOnly={false}
        onOpenMeeting={vi.fn()}
        onAskTina={vi.fn()}
        onNavigate={vi.fn()}
        onOpenCapture={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: /Upcoming/i }));
    expect(await screen.findByText("Brief ready")).toBeTruthy();
    expect(await screen.findByText("No brief yet")).toBeTruthy();
  });

  it("does not emit a false Auto-synced toast or persist seen ledger when Live State POST fails", async () => {
    const toasts: string[] = [];
    const onToast = (e: Event) => {
      const detail = (e as CustomEvent<{ message?: string }>).detail;
      if (detail?.message) toasts.push(detail.message);
    };
    window.addEventListener("tina:web-toast", onToast);
    try {
      const boundMeeting: MeetingMock = { ...UPCOMING_MEETING, id: "516", workspace_id: "eng-syncs-a1b2" };
      mockListWorkspaceTree.mockResolvedValue(["kg/entities/meeting/brief-abc-defg-hij.md"]);
      mockReadWorkspaceFile.mockResolvedValue(
        "## Goal\nAlign [[TINA]] rollout\n## Suggested agenda\n- Review [[Live State]]\n",
      );
      mockReadAllLiveMeetingState.mockResolvedValue({ configured: true, goal: null, items: [] });
      mockPostLiveMeetingStateAction.mockRejectedValue(new Error("Live State HTTP 500"));

      render(
        <MeetingPrepWorkspace
          meeting={boundMeeting}
          meetingsOnly={false}
          firstName="Quang"
          onBack={vi.fn()}
          onUpdated={vi.fn()}
        />,
      );

      expect(await screen.findByText(/Live State HTTP 500/i)).toBeTruthy();
      expect(toasts).toEqual([]);
      expect(window.localStorage.getItem("tina.prep.briefAutoSync.v1.516")).toBeNull();
    } finally {
      window.removeEventListener("tina:web-toast", onToast);
    }
  });

  it("saves Meeting Type Preset via annotate metadata and pushes Carry-over items into Draft Agenda in one click", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
    try {
      mockReadAllLiveMeetingState.mockResolvedValue({ configured: true, goal: null, items: [] });
      mockPostLiveMeetingStateAction.mockResolvedValue({ configured: true, goal: null, items: [] });

      const previousMeeting: MeetingMock = {
        ...UPCOMING_MEETING,
        id: "499",
        status: "past",
        live_status: "completed",
        title: "Weekly TINA Review #14",
        title_custom: "Weekly TINA Review #14",
        when: "Dec 1 · 10:00 AM",
        action_items: [
          { text: "Cập nhật bộ lọc Prompt Injection", owner: "Minh", due: "Thứ Sáu", segment_id: "seg-1" },
        ],
        questions: [
          { text: "Ai duyệt ngân sách quý tới?", status: "open", segment_id: "seg-2" },
        ],
      };

      const onUpdated = vi.fn();
      const onOpenMeeting = vi.fn();
      render(
        <MeetingPrepWorkspace
          meeting={UPCOMING_MEETING}
          allMeetings={[UPCOMING_MEETING, previousMeeting]}
          meetingsOnly={false}
          firstName="Quang"
          onBack={vi.fn()}
          onOpenMeeting={onOpenMeeting}
          onUpdated={onUpdated}
        />,
      );

      // 1. Carry-over card surfaces unfinished action item & open question from the previous meeting.
      const carryoverRegion = await screen.findByRole("region", { name: "Carry-over from previous meeting" });
      expect(carryoverRegion.textContent).toContain("Weekly TINA Review #14");
      expect(carryoverRegion.textContent).toContain("Cập nhật bộ lọc Prompt Injection");
      expect(carryoverRegion.textContent).toContain("@Minh");
      expect(carryoverRegion.textContent).toContain("Ai duyệt ngân sách quý tới?");

      // 2. Clicking "Add 2 to Draft Agenda" pushes both carry-over items into Planned Live Assist.
      const addAgendaBtn = within(carryoverRegion).getByRole("button", { name: /Add 2 to Draft Agenda/i });
      fireEvent.click(addAgendaBtn);
      await waitFor(() => {
        expect(mockPostLiveMeetingStateAction).toHaveBeenCalledWith(
          UPCOMING_MEETING.id,
          "add",
          expect.objectContaining({
            type: "agenda",
            text: "Follow up: Cập nhật bộ lọc Prompt Injection (@Minh · Thứ Sáu)",
          }),
        );
      });

      // 3. Selecting a Meeting Type Preset via ui-kit/Select persists `tina_meeting_type` via /annotate.
      const presetSelect = screen.getByRole("combobox", { name: "Meeting type preset" });
      fireEvent.pointerDown(presetSelect, { button: 0, ctrlKey: false, pointerType: "mouse" });
      fireEvent.click(presetSelect);
      fireEvent.click(await screen.findByRole("option", { name: /Tech Review/i }));
      await waitFor(() => {
        expect(fetchSpy).toHaveBeenCalledWith(
          `/api/meetings/${UPCOMING_MEETING.id}/annotate`,
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ metadata: { tina_meeting_type: "tech_review" } }),
          }),
        );
      });
      expect(onUpdated).toHaveBeenCalled();

      // 4. Clicking "Suggest a focused agenda" injects both preset guidance and carry-over context.
      mockStreamChatTurn.mockClear();
      fireEvent.click(screen.getByRole("button", { name: /Suggest a focused agenda/i }));
      await waitFor(() => expect(mockStreamChatTurn).toHaveBeenCalledTimes(1));
      const sentPrompt = String(mockStreamChatTurn.mock.calls[0]?.[0]?.prompt ?? "");
      expect(sentPrompt).toContain("Meeting template (Tech Review):");
      expect(sentPrompt).toContain("Cập nhật bộ lọc Prompt Injection");
      expect(sentPrompt).toContain("Ai duyệt ngân sách quý tới?");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("emits an error toast instead of a false success toast when carry-over Live State POST fails", async () => {
    const toasts: Array<{ message?: string; tone?: string }> = [];
    const onToast = (e: Event) => {
      const detail = (e as CustomEvent<{ message?: string; tone?: string }>).detail;
      if (detail?.message) toasts.push(detail);
    };
    window.addEventListener("tina:web-toast", onToast);
    try {
      mockReadAllLiveMeetingState.mockResolvedValue({ configured: true, goal: null, items: [] });
      mockPostLiveMeetingStateAction.mockRejectedValue(new Error("Live State HTTP 500"));

      const previousMeeting: MeetingMock = {
        ...UPCOMING_MEETING,
        id: "498",
        status: "past",
        live_status: "completed",
        title: "Weekly TINA Review #13",
        title_custom: "Weekly TINA Review #13",
        action_items: [{ text: "Rà soát quyền S3", owner: "Huy", segment_id: "seg-8" }],
      };

      render(
        <MeetingPrepWorkspace
          meeting={UPCOMING_MEETING}
          allMeetings={[UPCOMING_MEETING, previousMeeting]}
          meetingsOnly={false}
          firstName="Quang"
          onBack={vi.fn()}
          onUpdated={vi.fn()}
        />,
      );

      const carryoverRegion = await screen.findByRole("region", { name: "Carry-over from previous meeting" });
      fireEvent.click(within(carryoverRegion).getByRole("button", { name: /Add 1 to Draft Agenda/i }));
      await waitFor(() => {
        expect(toasts.some((t) => t.tone === "error" && /Could not sync carry-over items/i.test(t.message || ""))).toBe(true);
      });
      expect(toasts.some((t) => t.tone === "success")).toBe(false);
    } finally {
      window.removeEventListener("tina:web-toast", onToast);
    }
  });

  it("mints attendee-restricted invites, clears invite link on workspace switch, and blocks invalid edited links in sendBotNow", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ id: 501 }), { status: 200 }));
    try {
      const boundA: MeetingMock = { ...UPCOMING_MEETING, id: "520", workspace_id: "ws-alpha" };
      const { rerender } = render(
        <MeetingPrepWorkspace
          meeting={boundA}
          meetingsOnly={false}
          firstName="Quang"
          onBack={vi.fn()}
          onUpdated={vi.fn()}
        />,
      );

      // 1. Share with attendees mints a restricted invite bound to meeting attendees.
      fireEvent.click(screen.getByRole("button", { name: /Share with attendees/i }));
      const inviteInput = (await screen.findByLabelText("Workspace invite link")) as HTMLInputElement;
      expect(inviteInput.value).toContain("/?invite=tok_brief_99");
      expect(mockMintInvite).toHaveBeenCalledWith(
        expect.objectContaining({
          workspace_id: "ws-alpha",
          mode: "restricted",
          allowed_emails: ["quang@tina.ai", "jane@acme.io"],
        }),
      );

      // 2. Switching to Workspace B immediately hides Workspace A's invite link.
      rerender(
        <MeetingPrepWorkspace
          meeting={{ ...boundA, workspace_id: "ws-beta" }}
          meetingsOnly={false}
          firstName="Quang"
          onBack={vi.fn()}
          onUpdated={vi.fn()}
        />,
      );
      expect(screen.queryByLabelText("Workspace invite link")).toBeNull();

      // 3. Typing an invalid meeting URL and clicking "Send bot now" refuses dispatch instead of falling back to stale native_id.
      const urlInput = screen.getByLabelText("Meeting link") as HTMLInputElement;
      fireEvent.change(urlInput, { target: { value: "not-a-valid-meeting-url" } });
      fireEvent.click(screen.getByRole("button", { name: /Send bot now/i }));
      expect(await screen.findByRole("alert")).toBeTruthy();
      expect(fetchSpy).not.toHaveBeenCalledWith("/api/bots", expect.anything());

      // 4. Typing a valid edited URL saves the planned meeting URL BEFORE dispatching POST /api/bots.
      const callOrder: string[] = [];
      mockUpdatePlannedMeeting.mockImplementationOnce(async () => {
        callOrder.push("patch");
        return {};
      });
      fetchSpy.mockImplementationOnce(async (input) => {
        if (String(input) === "/api/bots") callOrder.push("bot");
        return new Response(JSON.stringify({ id: 520 }), { status: 200 });
      });
      fireEvent.change(urlInput, { target: { value: "https://meet.google.com/xyz-abcd-efg" } });
      fireEvent.click(screen.getByRole("button", { name: /Send bot now/i }));
      await waitFor(() => expect(callOrder).toEqual(["patch", "bot"]));
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("P1 #7: disables Brief Assistant reply in readOnly meetings and resolves private workspace slug instead of hardcoding personal", async () => {
    mockReadActiveSet.mockResolvedValue({
      subject: "u",
      active: [{ slug: "my-custom-space", path: "/ws/my-custom-space", role: "private", write: true, primary: true }],
    });
    mockStreamChatTurn.mockResolvedValue({ reply: "Updated brief." });

    // 1. Read-only shared meeting disables Brief Assistant textarea & send button
    const ro = render(
      <MeetingPrepWorkspace
        meeting={{ ...UPCOMING_MEETING, shared: true }}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );
    const roTextarea = screen.getByLabelText("Reply to Brief Assistant") as HTMLTextAreaElement;
    expect(roTextarea.disabled).toBe(true);
    ro.unmount();

    // 2. Editable private meeting resolves real private slug ("my-custom-space"), never hardcoded "personal"
    render(
      <MeetingPrepWorkspace
        meeting={{ ...UPCOMING_MEETING, workspace_id: undefined }}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );
    const textarea = screen.getByLabelText("Reply to Brief Assistant") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Focus on Q4 launch risks" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message to Brief Assistant" }));

    await waitFor(() => expect(mockStreamChatTurn).toHaveBeenCalledTimes(1));
    const promptSent = mockStreamChatTurn.mock.calls[0][0].prompt as string;
    expect(promptSent).toContain('"my-custom-space"');
    expect(promptSent).not.toContain('"personal"');
  });

  it("renders upgraded BriefAssistantRail with ScrollFade, clickable Brief updated pill, and Lucian @ / pickers", async () => {
    mockReadActiveSet.mockResolvedValue({
      subject: "u",
      active: [{ slug: "my-space", path: "/ws/my-space", role: "private", write: true, primary: true }],
    });
    mockListWorkspaceTree.mockResolvedValue(["kg/entities/meeting/brief-abc-defg-hij.md", "notes/sprint-notes.md"]);
    mockReadWorkspaceFile.mockResolvedValue("# Sprint Brief\n\nObjective aligned.");
    mockStreamChatTurn.mockImplementation(async (req: unknown, cb: ChatStreamCallbacks) => {
      cb.onStarting();
      cb.onCommit?.("abc1234");
      cb.onReply?.("Updated brief.");
      return { sawVisibleOutput: true, terminal: true, aborted: false, req };
    });

    render(
      <MeetingPrepWorkspace
        meeting={{ ...UPCOMING_MEETING, workspace_id: undefined }}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    const rail = screen.getByLabelText("Brief Assistant chat");
    expect(rail.querySelector(".tina-web-brand-mark")).not.toBeNull();
    expect(rail.querySelector('[data-testid="tina-pet-avatar"]')).not.toBeNull();
    const fade = rail.querySelector('[data-testid="scroll-fade-overlay"]');
    expect(fade).not.toBeNull();
    expect(fade?.getAttribute("data-fade-active")).toBe("false");

    // Open `/` slash picker and verify focused pre-meeting command set
    const slashBtn = screen.getByRole("button", { name: "Slash commands" });
    fireEvent.click(slashBtn);
    const slashPop = await screen.findByTestId("lucian-slash-popover");
    expect(slashPop.className).toContain("is-open");
    expect(slashPop.textContent).toContain("/prep");
    expect(slashPop.textContent).toContain("/research");
    expect(slashPop.textContent).toContain("/tasks");
    expect(slashPop.textContent).toContain("/draft");
    expect(slashPop.textContent).toContain("/ui");

    // Pick `/prep` -> directive chip appears, then submit with `@` mention context
    fireEvent.click(screen.getByRole("option", { name: /\/prep/i }));
    expect(screen.getByTestId("active-slash-chip").textContent).toContain("/prep");

    const mentionBtn = screen.getByRole("button", { name: "Mention meeting or knowledge" });
    fireEvent.click(mentionBtn);
    const mentionPop = await screen.findByTestId("lucian-mention-popover");
    expect(mentionPop.className).toContain("is-open");
    fireEvent.click(screen.getByRole("option", { name: /Today/i }));

    const composer = screen.getByLabelText("Reply to Brief Assistant") as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: `${composer.value}Chốt Sprint Goal` } });
    fireEvent.click(screen.getByRole("button", { name: "Send message to Brief Assistant" }));

    await waitFor(() => expect(mockStreamChatTurn).toHaveBeenCalledTimes(1));
    const sentPrompt = mockStreamChatTurn.mock.calls[0][0].prompt as string;
    expect(sentPrompt).toContain("meeting-prep");
    expect(sentPrompt).toContain("Chốt Sprint Goal");
    expect(sentPrompt).toContain("Referenced context:");
    expect(sentPrompt).toContain("Schedule: include today's and upcoming meetings");

    // `Brief updated` pill is interactive and jumps to brief stage
    const jumpBtn = await screen.findByRole("button", { name: /Brief updated — jump to brief/i });
    expect(rail.querySelector('[data-testid="tina-pet-avatar"]')).not.toBeNull();
    const stage = screen.getByTestId("meeting-brief-stage");
    const scrollSpy = vi.fn();
    stage.scrollIntoView = scrollSpy;
    fireEvent.click(jumpBtn);
    expect(scrollSpy).toHaveBeenCalledTimes(1);
  });

  it("lets users add and remove local draft agenda items and switches mobile Prep / Assistant tabs", async () => {
    render(
      <MeetingPrepWorkspace
        meeting={{ ...UPCOMING_MEETING, id: "530", native_id: undefined, meeting_url: "", platform: "unknown" }}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    const workspace = screen.getByTestId("meeting-prep-workspace");
    expect(workspace.getAttribute("data-mobile-pane")).toBe("prep");

    fireEvent.click(screen.getByRole("tab", { name: "Assistant" }));
    expect(workspace.getAttribute("data-mobile-pane")).toBe("assistant");
    expect(screen.getByRole("button", { name: /Walk me through the brief/i })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Prep" }));
    expect(workspace.getAttribute("data-mobile-pane")).toBe("prep");

    // Add a local draft agenda item, confirm it renders with Draft status, then delete it cleanly.
    fireEvent.click(screen.getByRole("button", { name: /Add agenda item/i }));
    const input = screen.getByLabelText("New agenda item");
    fireEvent.change(input, { target: { value: "Review launch blockers" } });
    fireEvent.submit(input.closest("form")!);

    expect(await screen.findByText("Review launch blockers")).toBeTruthy();
    expect(screen.getByText("Draft")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove draft agenda item" }));
    expect(screen.queryByText("Review launch blockers")).toBeNull();
    expect(screen.getByText(/No agenda items yet/i)).toBeTruthy();
  });

  it("auto-collapses vertical 3-step accordion by readiness state and supports manual toggles", async () => {
    const draftMeeting: MeetingMock = {
      ...UPCOMING_MEETING,
      id: "540",
      native_id: undefined,
      meeting_url: "",
      platform: "unknown",
    };

    const view = render(
      <MeetingPrepWorkspace
        meeting={draftMeeting}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    const step1 = await screen.findByRole("button", { name: /Room & schedule/i });
    const step2 = screen.getByRole("button", { name: /Meeting brief/i });
    const step3 = screen.getByRole("button", { name: /Goal & live agenda/i });

    // Empty meeting (no link): only Step 1 opens
    expect(step1.getAttribute("aria-expanded")).toBe("true");
    expect(step2.getAttribute("aria-expanded")).toBe("false");
    expect(step3.getAttribute("aria-expanded")).toBe("false");

    // Manual toggle opens Step 2 and Step 3 independently
    fireEvent.click(step2);
    expect(step2.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(step3);
    expect(step3.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(step1);
    expect(step1.getAttribute("aria-expanded")).toBe("false");

    // New meeting with link ready (no auto-join error): Step 2 opens, Steps 1 & 3 collapse
    view.rerender(
      <MeetingPrepWorkspace
        meeting={{ ...UPCOMING_MEETING, id: "541" }}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    const s1Ready = await screen.findByRole("button", { name: /Room & schedule/i });
    const s2Ready = screen.getByRole("button", { name: /Meeting brief/i });
    const s3Ready = screen.getByRole("button", { name: /Goal & live agenda/i });
    expect(s1Ready.getAttribute("aria-expanded")).toBe("false");
    expect(s2Ready.getAttribute("aria-expanded")).toBe("true");
    expect(s3Ready.getAttribute("aria-expanded")).toBe("false");

    // Auto-join error forces Step 1 open even when meeting link is detected
    view.rerender(
      <MeetingPrepWorkspace
        meeting={{ ...UPCOMING_MEETING, id: "542", auto_join_error: "Lobby rejected" }}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    const s1Err = await screen.findByRole("button", { name: /Room & schedule/i });
    const s2Err = screen.getByRole("button", { name: /Meeting brief/i });
    expect(s1Err.getAttribute("aria-expanded")).toBe("true");
    expect(s2Err.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText(/Auto-join failed: Lobby rejected/i)).toBeTruthy();

    // Only ONE step ever has aria-current="step" (no double-current when auto_join_error is set)
    const readiness = screen.getByRole("navigation", { name: "Meeting readiness checklist" });
    const currentItems = readiness.querySelectorAll('[aria-current="step"]');
    expect(currentItems.length).toBe(1);
    expect(currentItems[0]?.getAttribute("data-step-id")).toBe("link");

    // Collapsed panels carry inert so keyboard Tab cannot land inside hidden controls
    const step1Panel = document.getElementById(s1Err.getAttribute("aria-controls")!);
    const step2Panel = document.getElementById(s2Err.getAttribute("aria-controls")!);
    expect(step1Panel?.hasAttribute("inert")).toBe(false);
    expect(step2Panel?.hasAttribute("inert")).toBe(true);
  });

  it("keeps Step 1 open while typing/pasting a valid meeting link before save", async () => {
    const draftMeeting: MeetingMock = {
      ...UPCOMING_MEETING,
      id: "544",
      native_id: undefined,
      meeting_url: "",
      platform: "unknown",
    };

    render(
      <MeetingPrepWorkspace
        meeting={draftMeeting}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    const step1 = await screen.findByRole("button", { name: /Room & schedule/i });
    const linkInput = screen.getByLabelText("Meeting link");
    expect(step1.getAttribute("aria-expanded")).toBe("true");

    // Pasting a valid URL updates link detection live WITHOUT collapsing Step 1 mid-edit
    fireEvent.change(linkInput, { target: { value: "https://meet.google.com/abc-defg-hij" } });
    expect(step1.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Google Meet")).toBeTruthy();
  });

  it("renders 2 steps (no Meeting brief) when meetingsOnly is enabled and exposes jumpToBrief reopening Step 2", async () => {
    const { unmount } = render(
      <MeetingPrepWorkspace
        meeting={{ ...UPCOMING_MEETING, id: "545", native_id: undefined, meeting_url: "", platform: "unknown" }}
        meetingsOnly={true}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "Meeting readiness checklist" });
    expect(within(nav).queryByRole("button", { name: /Meeting brief/i })).toBeNull();
    expect(within(nav).getByText("0/2 ready")).toBeTruthy();
    expect(within(nav).getByRole("button", { name: /Room & schedule/i }).getAttribute("aria-expanded")).toBe("true");
    expect(within(nav).getByRole("button", { name: /Goal & live agenda/i }).getAttribute("aria-expanded")).toBe("false");
    unmount();

    mockStreamChatTurn.mockImplementation(async (req: unknown, cb: ChatStreamCallbacks) => {
      cb.onStarting();
      cb.onCommit?.("abc999");
      cb.onReply?.("Updated brief.");
      return { sawVisibleOutput: true, terminal: true, aborted: false, req };
    });

    render(
      <MeetingPrepWorkspace
        meeting={{ ...UPCOMING_MEETING, id: "546" }}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    const step2 = await screen.findByRole("button", { name: /Meeting brief/i });
    fireEvent.click(step2); // collapse Step 2 manually
    expect(step2.getAttribute("aria-expanded")).toBe("false");

    const composer = screen.getByLabelText("Reply to Brief Assistant");
    fireEvent.change(composer, { target: { value: "Summarize goals" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message to Brief Assistant" }));

    const jumpBtn = await screen.findByRole("button", { name: /Brief updated — jump to brief/i });
    fireEvent.click(jumpBtn);
    await waitFor(() => {
      expect(step2.getAttribute("aria-expanded")).toBe("true");
    });
  });

  it("forces Step 3 open when clicking Sync to Live Agenda from Step 2 brief header", async () => {
    mockListWorkspaceTree.mockResolvedValue(["kg/entities/meeting/brief-abc-defg-hij.md"]);
    mockReadWorkspaceFile.mockResolvedValue(
      "## Goal\nAlign on Q4 scope\n## Suggested agenda\n- Review blockers\n",
    );
    mockReadAllLiveMeetingState.mockResolvedValue({
      configured: true,
      goal: { text: "Custom goal", revision: 1 },
      items: [],
    });

    render(
      <MeetingPrepWorkspace
        meeting={{ ...UPCOMING_MEETING, id: "543", workspace_id: "eng-syncs-a1b2" }}
        meetingsOnly={false}
        firstName="Quang"
        onBack={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    const step3 = await screen.findByRole("button", { name: /Goal & live agenda/i });
    expect(step3.getAttribute("aria-expanded")).toBe("false");

    const syncBtn = await screen.findByRole("button", { name: /Sync to Live Agenda/i });
    fireEvent.click(syncBtn);

    await waitFor(() => {
      expect(step3.getAttribute("aria-expanded")).toBe("true");
    });
  });
});
