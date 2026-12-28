import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { LiveAssistRunningView, normalizeTaskTextKey } from "../LiveAssistRunningView";
import { EMPTY_LIVE_ASSIST_DRAFT, type LiveMeetingStateSnapshot } from "../liveMeetingStateApi";

describe("LiveAssistRunningView Nhóm 1 upgrades", () => {
  afterEach(() => cleanup());

  const makeRichState = (readonly = false): LiveMeetingStateSnapshot => ({
    configured: true,
    enabled: true,
    can_configure: true,
    readonly,
    revision: 5,
    summaries: {
      meeting: "Team aligned on Q4 release timeline and assigned staging verification.",
      current: "Currently clarifying rollback timing for database migrations.",
      current_revision: 2,
      meeting_revision: 3,
      stale: false,
    },
    items: [
      {
        id: "dec-1",
        type: "decision",
        text: "Ship v2.4 on Thursday after staging soak",
        status: "agreed",
        revision: 2,
        human: false,
        provisional: false,
        stale: false,
        evidence: [{ quote: "Let's ship v2.4 on Thursday.", speaker_name: "Minh", start_ms: 12_000, segment_id: "s-1" }],
      },
      {
        id: "task-1",
        type: "task",
        text: "Verify rollback migration script on staging",
        status: "proposed",
        revision: 1,
        human: false,
        provisional: false,
        stale: false,
        details: { assignees_text: ["An"], deadline_text: "Wednesday 5pm" },
        evidence: [{ quote: "An will verify the rollback script by Wednesday 5pm.", speaker_name: "Minh", start_ms: 25_000, segment_id: "s-2" }],
      },
      {
        id: "q-1",
        type: "question",
        text: "Does the canary check cover Redis failover?",
        status: "open",
        revision: 3,
        human: false,
        provisional: false,
        stale: false,
        evidence: [{ quote: "Does canary cover Redis failover?", speaker_name: "Lan", start_ms: 40_000, segment_id: "s-3" }],
      },
      {
        id: "claim-1",
        type: "claim",
        text: "Staging Redis runs single-node today",
        status: "proposed",
        revision: 1,
        human: false,
        provisional: false,
        stale: false,
        evidence: [],
      },
      {
        id: "claim-2",
        type: "claim",
        text: "Previous deploy took 8 minutes",
        status: "proposed",
        revision: 1,
        human: false,
        provisional: false,
        stale: false,
        evidence: [],
      },
      {
        id: "claim-3",
        type: "claim",
        text: "Canary monitors HTTP 5xx latency",
        status: "proposed",
        revision: 1,
        human: false,
        provisional: false,
        stale: false,
        evidence: [],
      },
    ],
    links: [
      {
        from: "claim-3",
        to: "q-1",
        kind: "answers",
        from_text: "Canary monitors HTTP 5xx latency",
        to_text: "Does the canary check cover Redis failover?",
        evidence: [],
      },
      {
        from: "task-1",
        to: "dec-1",
        kind: "depends_on",
        from_text: "Verify rollback migration script on staging",
        to_text: "Ship v2.4 on Thursday after staging soak",
        evidence: [],
      },
    ],
    proposals: [
      {
        id: "prop-task-1",
        item_id: "task-1",
        patch: { text: "Verify rollback migration script on staging and record timings" },
        status: "pending",
      },
      {
        id: "prop-summary",
        item_id: "summary-meeting",
        patch: { text: "Team agreed on Thursday release contingent on staging rollback verification." },
        status: "pending",
      },
    ],
  });

  it("renders inline summary band, direct Approve/Reject proposals, relation pills, smart buckets, and 1-click actions", async () => {
    const onAction = vi.fn(async () => true);
    const onPromoteTaskToBoard = vi.fn(async () => true);

    render(
      <LiveAssistRunningView
        meetingId="88"
        meetingTitle="Release Sync"
        state={makeRichState(false)}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        onAction={onAction}
        onRetryDraft={vi.fn()}
        onPromoteTaskToBoard={onPromoteTaskToBoard}
        lookupEntries={[
          {
            id: "lk-1",
            itemId: "q-1",
            query: "Does the canary check cover Redis failover?",
            source: "internal",
            status: "ready",
            summary: "Canary checks HTTP endpoints only; Redis failover is validated separately.",
            citations: [],
            createdAtMs: Date.now(),
          },
        ]}
      />,
    );

    // 1. Inline Live Summary band shows Meeting so far and switches to Current discussion
    const summaryBand = screen.getByRole("region", { name: "Live meeting summary" });
    expect(within(summaryBand).getByText(/Team aligned on Q4 release timeline/)).toBeTruthy();
    fireEvent.click(within(summaryBand).getByRole("button", { name: "Current topic" }));
    expect(within(summaryBand).getByText(/Currently clarifying rollback timing/)).toBeTruthy();

    // 2. Inline summary proposal Approve button calls vote action directly
    const summaryApprove = within(summaryBand).getByRole("button", { name: "Approve" });
    fireEvent.click(summaryApprove);
    expect(onAction).toHaveBeenCalledWith("vote", { id: "prop-summary", approve: true });

    // 3. Smart priority buckets collapse 3+ claims by default when actionable items exist
    expect(screen.getByText("Decisions & conclusions")).toBeTruthy();
    expect(screen.getByText("Tasks & commitments")).toBeTruthy();
    expect(screen.queryByText("Staging Redis runs single-node today")).toBeNull();

    // Clicking an incoming relation pill ("Answered by") expands Claims & highlights claim-3
    const answeredByPill = screen.getByRole("button", { name: /Answered by.*Canary monitors HTTP 5xx latency/i });
    fireEvent.click(answeredByPill);
    expect(screen.getByText("Staging Redis runs single-node today")).toBeTruthy();
    expect(document.querySelector('[data-item-id="claim-3"][data-highlighted="true"]')).toBeTruthy();

    // 4. Item-level conflict proposal Approve / Reject works inline
    const taskCard = document.querySelector('[data-item-id="task-1"]') as HTMLElement;
    expect(taskCard).toBeTruthy();
    fireEvent.click(within(taskCard).getByRole("button", { name: "Reject" }));
    expect(onAction).toHaveBeenCalledWith("vote", { id: "prop-task-1", approve: false });

    // 5. 1-click "Add to Tasks Board" forwards assignee, due, segmentId and updates button state
    fireEvent.click(within(taskCard).getByRole("button", { name: "Add to Tasks Board" }));
    await waitFor(() => {
      expect(onPromoteTaskToBoard).toHaveBeenCalledWith(
        expect.objectContaining({ id: "task-1" }),
        { assignee: "An", due: "Wednesday 5pm", segmentId: "s-2" },
      );
      expect(within(taskCard).getByRole("button", { name: "On Tasks Board" }).hasAttribute("disabled")).toBe(true);
    });

    // 6. 1-click "Mark answered" works both on Lookup Tray and Question card
    const lookupRegion = screen.getByRole("region", { name: "Lookup results" });
    fireEvent.click(within(lookupRegion).getByRole("button", { name: "Mark answered" }));
    expect(onAction).toHaveBeenCalledWith("edit", {
      id: "q-1",
      expected_revision: 3,
      patch: { status: "answered" },
    });

    // 7. Type filter chips narrow the list accurately
    const typeFilters = screen.getByRole("group", { name: "Filter by item type" });
    fireEvent.click(within(typeFilters).getByRole("button", { name: /Decisions/i }));
    expect(document.querySelector('[data-item-id="dec-1"]')).toBeTruthy();
    expect(document.querySelector('[data-item-id="task-1"]')).toBeNull();
  });

  it("respects readonly mode (hides Approve/Reject and Mark answered) while keeping board task dedup", () => {
    const onAction = vi.fn(async () => true);
    const onPromoteTaskToBoard = vi.fn(async () => true);

    render(
      <LiveAssistRunningView
        meetingId="88"
        meetingTitle="Release Sync"
        state={makeRichState(true)}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        boardTaskTexts={new Set([normalizeTaskTextKey("Verify rollback migration script on staging")])}
        onAction={onAction}
        onRetryDraft={vi.fn()}
        onPromoteTaskToBoard={onPromoteTaskToBoard}
      />,
    );

    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reject" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Mark answered" })).toBeNull();
    // Already on Tasks Board shows disabled confirmed chip even in post-meeting view
    const boardBtn = screen.getByRole("button", { name: "On Tasks Board" });
    expect(boardBtn.hasAttribute("disabled")).toBe(true);
  });

  it("surfaces goal/agenda proposals, status/withdrawn diffs, review counts, and hides contradictory empty state", () => {
    const onAction = vi.fn(async () => true);
    const state: LiveMeetingStateSnapshot = {
      configured: true,
      enabled: true,
      can_configure: true,
      readonly: false,
      revision: 9,
      goal: { text: "Ship v2.4 safely", revision: 2, human: true },
      summaries: {
        meeting: "Nhóm đang chốt kế hoạch release v2.4.",
        current: "",
        stale: false,
      },
      items: [
        {
          id: "ag-1",
          type: "agenda",
          text: "Release readiness",
          status: "in_progress",
          revision: 2,
          human: false,
          provisional: false,
          stale: false,
          evidence: [],
        },
        {
          id: "t-1",
          type: "task",
          text: "Verify rollback script",
          status: "blocked",
          revision: 2,
          human: true,
          provisional: false,
          stale: false,
          details: { agenda_ids: ["ag-1"] },
          evidence: [],
        },
        {
          id: "c-1",
          type: "claim",
          text: "Old latency assumption",
          status: "proposed",
          revision: 2,
          human: true,
          provisional: false,
          stale: false,
          details: { agenda_ids: [] },
          evidence: [],
        },
        {
          id: "top-1",
          type: "topic",
          text: "Standalone unlinked topic",
          status: "proposed",
          revision: 1,
          human: false,
          provisional: false,
          stale: false,
          details: { agenda_ids: [] },
          evidence: [],
        },
      ],
      links: [
        {
          from: "c-1",
          to: "ag-1",
          kind: "supports",
          from_text: "Old latency assumption",
          to_text: "Release readiness",
          evidence: [],
        },
      ],
      proposals: [
        {
          id: "prop-goal",
          item_id: "goal",
          patch: { text: "Ship v2.4 after Redis soak test" },
          status: "pending",
        },
        {
          id: "prop-ag-status",
          item_id: "ag-1",
          patch: { text: "Release readiness", status: "completed" },
          status: "pending",
        },
        {
          id: "prop-withdraw",
          item_id: "c-1",
          patch: { text: "Old latency assumption", withdrawn: true },
          status: "pending",
        },
        {
          id: "prop-summary-only",
          item_id: "summary-meeting",
          patch: { text: "Nhóm đã đồng ý dời lịch sang thứ Sáu." },
          status: "pending",
        },
      ],
    };

    render(
      <LiveAssistRunningView
        meetingId="89"
        meetingTitle="Release Review"
        state={state}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        onAction={onAction}
        onRetryDraft={vi.fn()}
      />,
    );

    // Goal proposal renders inline and approves via vote
    const goalRegion = screen.getByRole("region", { name: "Pending meeting goal proposals" });
    expect(within(goalRegion).getByText("Ship v2.4 after Redis soak test")).toBeTruthy();
    fireEvent.click(within(goalRegion).getByRole("button", { name: "Approve" }));
    expect(onAction).toHaveBeenCalledWith("vote", { id: "prop-goal", approve: true });

    // reviewCount includes item (1) + agenda (1) + summary (1) + goal (1) = 4
    const filterGroup = screen.getByRole("group", { name: "Filter meeting items" });
    expect(within(filterGroup).getByRole("button", { name: /Needs review\s*4/i })).toBeTruthy();

    // All types chip count matches typed items only (task + claim = 2, excluding standalone topic)
    const typeGroup = screen.getByRole("group", { name: "Filter by item type" });
    expect(within(typeGroup).getByRole("button", { name: /All types\s*2/i })).toBeTruthy();

    // Agenda status-only proposal displays "Status → Completed" diff pill & header shows "Approval needed"
    const agendaHeader = document.querySelector('[data-item-id="ag-1"]') as HTMLElement;
    expect(agendaHeader).toBeTruthy();
    expect(within(agendaHeader).getByText("Approval needed")).toBeTruthy();
    expect(screen.getByText("Status → Completed")).toBeTruthy();

    // Withdrawn proposal shows "Withdraw item" diff pill
    const claimCard = document.querySelector('[data-item-id="c-1"]') as HTMLElement;
    expect(within(claimCard).getByText("Withdraw item")).toBeTruthy();

    // Clicking a relation pill pointing to Agenda highlights the agenda header
    fireEvent.click(within(claimCard).getByRole("button", { name: /Supports.*Release readiness/i }));
    expect(document.querySelector('[data-item-id="ag-1"][data-highlighted="true"]')).toBeTruthy();
  });

  it("does not show empty filter notice when Needs review only has summary proposals", () => {
    const state: LiveMeetingStateSnapshot = {
      configured: true,
      enabled: true,
      can_configure: true,
      readonly: false,
      revision: 3,
      summaries: { meeting: "Summary text", current: "" },
      items: [
        {
          id: "t-1",
          type: "task",
          text: "Clean task without proposals",
          status: "open",
          revision: 1,
          human: false,
          provisional: false,
          stale: false,
          evidence: [],
        },
      ],
      proposals: [
        {
          id: "prop-sum",
          item_id: "summary-meeting",
          patch: { text: "Updated summary text" },
          status: "pending",
        },
      ],
    };

    render(
      <LiveAssistRunningView
        meetingId="90"
        meetingTitle="Sync"
        state={state}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        onAction={vi.fn(async () => true)}
        onRetryDraft={vi.fn()}
      />,
    );

    const filterGroup = screen.getByRole("group", { name: "Filter meeting items" });
    fireEvent.click(within(filterGroup).getByRole("button", { name: /Needs review\s*1/i }));
    expect(screen.queryByText("No meeting items match these filters.")).toBeNull();
    expect(screen.getByText("Updated summary text")).toBeTruthy();
  });

  it("serializes task promotion, tracks reactive board deletion, and keeps Mark answered disabled without unmounting while busy", async () => {
    let resolvePromote!: (ok: boolean) => void;
    const onPromoteTaskToBoard = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePromote = resolve;
        }),
    );

    const baseState: LiveMeetingStateSnapshot = {
      configured: true,
      enabled: true,
      can_configure: true,
      readonly: false,
      revision: 4,
      items: [
        {
          id: "t-1",
          type: "task",
          text: "First task",
          status: "proposed",
          revision: 1,
          human: false,
          provisional: false,
          stale: false,
          evidence: [],
        },
        {
          id: "t-2",
          type: "task",
          text: "Second task",
          status: "proposed",
          revision: 1,
          human: false,
          provisional: false,
          stale: false,
          evidence: [],
        },
        {
          id: "q-1",
          type: "question",
          text: "Is failover tested?",
          status: "open",
          revision: 1,
          human: false,
          provisional: false,
          stale: false,
          evidence: [],
        },
      ],
    };

    const lookupEntries = [
      {
        id: "lk-1",
        itemId: "q-1",
        query: "Is failover tested?",
        source: "internal" as const,
        status: "ready" as const,
        summary: "Yes, tested yesterday.",
        citations: [],
        createdAtMs: Date.now(),
      },
    ];

    const { rerender } = render(
      <LiveAssistRunningView
        meetingId="91"
        meetingTitle="Ops"
        state={baseState}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        boardTaskTexts={new Set()}
        boardTaskSourceIds={new Set()}
        lookupEntries={lookupEntries}
        onAction={vi.fn(async () => true)}
        onRetryDraft={vi.fn()}
        onPromoteTaskToBoard={onPromoteTaskToBoard}
      />,
    );

    // Click Add on first task -> second task's button is disabled while first is in-flight
    const firstCard = document.querySelector('[data-item-id="t-1"]') as HTMLElement;
    const secondCard = document.querySelector('[data-item-id="t-2"]') as HTMLElement;
    fireEvent.click(within(firstCard).getByRole("button", { name: "Add to Tasks Board" }));
    expect(within(firstCard).getByRole("button", { name: "Adding…" }).hasAttribute("disabled")).toBe(true);
    expect(within(secondCard).getByRole("button", { name: "Add to Tasks Board" }).hasAttribute("disabled")).toBe(true);

    resolvePromote(true);
    await waitFor(() => {
      expect(within(secondCard).getByRole("button", { name: "Add to Tasks Board" }).hasAttribute("disabled")).toBe(false);
    });

    // Controlled reactive dedup via sourceActionId: present -> On Tasks Board; removed -> Add to Tasks Board again
    rerender(
      <LiveAssistRunningView
        meetingId="91"
        meetingTitle="Ops"
        state={baseState}
        busy={true}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        boardTaskTexts={new Set()}
        boardTaskSourceIds={new Set(["live-assist:t-1"])}
        lookupEntries={lookupEntries}
        onAction={vi.fn(async () => true)}
        onRetryDraft={vi.fn()}
        onPromoteTaskToBoard={onPromoteTaskToBoard}
      />,
    );
    expect(within(firstCard).getByRole("button", { name: "On Tasks Board" }).hasAttribute("disabled")).toBe(true);
    // While busy={true}, Mark answered inside Lookup Tray stays mounted and disabled (no layout jump)
    const lookupRegion = screen.getByRole("region", { name: "Lookup results" });
    expect(within(lookupRegion).getByRole("button", { name: "Mark answered" }).hasAttribute("disabled")).toBe(true);

    // Removing the task from boardTaskSourceIds re-enables Add to Tasks Board immediately
    rerender(
      <LiveAssistRunningView
        meetingId="91"
        meetingTitle="Ops"
        state={baseState}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        boardTaskTexts={new Set()}
        boardTaskSourceIds={new Set()}
        lookupEntries={lookupEntries}
        onAction={vi.fn(async () => true)}
        onRetryDraft={vi.fn()}
        onPromoteTaskToBoard={onPromoteTaskToBoard}
      />,
    );
    expect(within(firstCard).getByRole("button", { name: "Add to Tasks Board" }).hasAttribute("disabled")).toBe(false);
  });

  it("applies Gói 1 declutter: exception-only badges, no duplicate status pills, hidden empty chrome, 1-click Copy/Export, and clickable Quick check", () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const liveState: LiveMeetingStateSnapshot = {
      configured: true,
      enabled: true,
      can_configure: true,
      readonly: false,
      revision: 6,
      summaries: { meeting: "Tóm tắt cuộc họp tuần này.", current: "" },
      items: [
        {
          id: "q-open",
          type: "question",
          text: "Có cần chạy lại migration không?",
          status: "open",
          revision: 1,
          human: false,
          provisional: false,
          stale: false,
          evidence: [],
        },
        {
          id: "c-draft",
          type: "claim",
          text: "Redis cluster mới có 3 node",
          status: "proposed",
          revision: 1,
          human: false,
          provisional: true,
          stale: false,
          evidence: [],
        },
      ],
    };

    const { rerender } = render(
      <LiveAssistRunningView
        meetingId="92"
        meetingTitle="Weekly Infra"
        state={liveState}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        onAction={vi.fn(async () => true)}
        onRetryDraft={vi.fn()}
      />,
    );

    // No default "Grounded" stamp; provisional item gets "Draft" badge instead
    expect(screen.queryByText("Grounded")).toBeNull();
    expect(screen.getByText("Draft")).toBeTruthy();

    // No empty "Agenda" heading or "No goal set" text; shows compact "+ Set goal" & "Meeting items (2)"
    expect(screen.queryByText("No goal set")).toBeNull();
    expect(screen.getByRole("button", { name: "Set meeting goal" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Agenda" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Meeting items (2)" })).toBeTruthy();

    // 1-click Export Markdown link + compact settings button
    const exportLink = screen.getByRole("link", { name: "Export Markdown" }) as HTMLAnchorElement;
    expect(exportLink.getAttribute("href")).toBe("/api/transcripts/by-id/92/state/export");
    expect(screen.getByRole("button", { name: "Advanced controls" })).toBeTruthy();

    // 1-click Copy summary copies text and switches label to Copied
    const copyBtn = screen.getByRole("button", { name: "Copy summary" });
    fireEvent.click(copyBtn);
    expect(writeText).toHaveBeenCalledWith("Tóm tắt cuộc họp tuần này.");
    expect(screen.getByRole("button", { name: "Summary copied" })).toBeTruthy();

    // Clicking Quick check highlights the open question card
    const quickCheckBtn = screen.getByRole("button", { name: /Quick check:.*Có cần chạy lại migration không\?/i });
    fireEvent.click(quickCheckBtn);
    expect(document.querySelector('[data-item-id="q-open"][data-highlighted="true"]')).toBeTruthy();

    // Readonly post-meeting hides Quick check strip and Set goal button
    rerender(
      <LiveAssistRunningView
        meetingId="92"
        meetingTitle="Weekly Infra"
        state={{ ...liveState, readonly: true }}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        onAction={vi.fn(async () => true)}
        onRetryDraft={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /Quick check:/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Set meeting goal" })).toBeNull();
    expect(screen.getByText("Final snapshot")).toBeTruthy();
  });

  it("supports Gói 2: Add all tasks batch promote, clickable On Tasks Board jump, and 1-click Dismiss on tasks/questions", async () => {
    const onAction = vi.fn(async () => true);
    const onPromoteTaskToBoard = vi.fn(async () => true);
    const onPromoteTasksBatchDone = vi.fn();
    const onOpenBoardTask = vi.fn();

    const state: LiveMeetingStateSnapshot = {
      configured: true,
      enabled: true,
      can_configure: true,
      readonly: false,
      revision: 8,
      items: [
        {
          id: "t-board",
          type: "task",
          text: "Already tracked task",
          status: "accepted",
          revision: 1,
          human: false,
          provisional: false,
          stale: false,
          evidence: [],
        },
        {
          id: "t-new-1",
          type: "task",
          text: "Run staging soak test",
          status: "proposed",
          revision: 2,
          human: false,
          provisional: false,
          stale: false,
          details: { assignees_text: ["Minh"] },
          evidence: [],
        },
        {
          id: "t-new-2",
          type: "commitment",
          text: "Share rollback checklist",
          status: "proposed",
          revision: 1,
          human: false,
          provisional: false,
          stale: false,
          evidence: [],
        },
        {
          id: "t-cancelled",
          type: "task",
          text: "Deprecated smoke script",
          status: "cancelled",
          revision: 3,
          human: false,
          provisional: false,
          stale: false,
          evidence: [],
        },
        {
          id: "q-noisy",
          type: "question",
          text: "Anyone want coffee?",
          status: "open",
          revision: 4,
          human: false,
          provisional: false,
          stale: false,
          evidence: [],
        },
        {
          id: "c-only",
          type: "claim",
          text: "Redis runs on port 6379",
          status: "proposed",
          revision: 1,
          human: false,
          provisional: false,
          stale: false,
          evidence: [],
        },
      ],
    };

    render(
      <LiveAssistRunningView
        meetingId="93"
        meetingTitle="Release Ops"
        state={state}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        boardTaskKeysBySourceId={new Map([["live-assist:t-board", "team::kg/entities/task/t-board.md"]])}
        onOpenBoardTask={onOpenBoardTask}
        onAction={onAction}
        onRetryDraft={vi.fn()}
        onPromoteTaskToBoard={onPromoteTaskToBoard}
        onPromoteTasksBatchDone={onPromoteTasksBatchDone}
      />,
    );

    // 1. Clicking "On Tasks Board" on tracked task opens that exact task key
    const trackedCard = document.querySelector('[data-item-id="t-board"]') as HTMLElement;
    const onBoardBtn = within(trackedCard).getByRole("button", { name: "On Tasks Board" });
    expect(onBoardBtn.hasAttribute("disabled")).toBe(false);
    fireEvent.click(onBoardBtn);
    expect(onOpenBoardTask).toHaveBeenCalledWith("team::kg/entities/task/t-board.md");

    // 2. Cancelled task shows data-dismissed="true", hides Add to Tasks Board & Dismiss
    const cancelledCard = document.querySelector('[data-item-id="t-cancelled"]') as HTMLElement;
    expect(cancelledCard.dataset.dismissed).toBe("true");
    expect(within(cancelledCard).queryByRole("button", { name: "Add to Tasks Board" })).toBeNull();
    expect(within(cancelledCard).queryByRole("button", { name: "Dismiss task" })).toBeNull();

    // 3. Add all tasks (2) promotes ONLY the 2 unpromoted active tasks (skips on-board & cancelled)
    const batchBtn = screen.getByRole("button", { name: "Add all tasks (2)" });
    fireEvent.click(batchBtn);
    await waitFor(() => {
      expect(onPromoteTaskToBoard).toHaveBeenCalledTimes(2);
      expect(onPromoteTaskToBoard).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ id: "t-new-1" }),
        { assignee: "Minh" },
        { silent: true },
      );
      expect(onPromoteTaskToBoard).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ id: "t-new-2" }),
        {},
        { silent: true },
      );
      expect(onPromoteTasksBatchDone).toHaveBeenCalledWith(2, 2);
    });

    // 4. 1-click Dismiss on Task sends status: "cancelled"; on Question sends status: "withdrawn"; Claim has no Dismiss
    const taskCard = document.querySelector('[data-item-id="t-new-1"]') as HTMLElement;
    fireEvent.click(within(taskCard).getByRole("button", { name: "Dismiss task" }));
    expect(onAction).toHaveBeenCalledWith("edit", {
      id: "t-new-1",
      expected_revision: 2,
      patch: { status: "cancelled" },
    });

    const questionCard = document.querySelector('[data-item-id="q-noisy"]') as HTMLElement;
    fireEvent.click(within(questionCard).getByRole("button", { name: "Dismiss question" }));
    expect(onAction).toHaveBeenCalledWith("edit", {
      id: "q-noisy",
      expected_revision: 4,
      patch: { status: "withdrawn" },
    });

    const claimCard = document.querySelector('[data-item-id="c-only"]') as HTMLElement;
    fireEvent.click(within(claimCard).getByRole("button", { name: "Dismiss claim" }));
    expect(onAction).toHaveBeenCalledWith("edit", {
      id: "c-only",
      expected_revision: 1,
      patch: { withdrawn: true },
    });
  });

  it("surfaces freshness running indicator, failure alert banner, and owner-only Retry button", async () => {
    const onAction = vi.fn().mockResolvedValue(true);

    // 1. Active running stage displays subtle status pill without error banner
    const runningState: LiveMeetingStateSnapshot = {
      ...makeRichState(),
      freshness: {
        fast: { status: "running", covered: 4 },
        reason: { status: "idle", covered: 2 },
      },
    };
    const { rerender } = render(
      <LiveAssistRunningView
        meetingId="96"
        meetingTitle="Live Freshness"
        state={runningState}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        onAction={onAction}
        onRetryDraft={vi.fn()}
      />,
    );
    expect(screen.getByText("Extracting…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    // 2. Failed stage shows human-readable error banner + Retry button for owner
    const failedOwnerState: LiveMeetingStateSnapshot = {
      ...makeRichState(),
      can_configure: true,
      freshness: {
        fast: { status: "failed", error: "model_unavailable", covered: 4 },
        reason: { status: "idle", covered: 2 },
      },
    };
    rerender(
      <LiveAssistRunningView
        meetingId="96"
        meetingTitle="Live Freshness"
        state={failedOwnerState}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        onAction={onAction}
        onRetryDraft={vi.fn()}
      />,
    );
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Extraction paused:");
    expect(alert.textContent).toContain("AI model temporarily unavailable");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(onAction).toHaveBeenCalledWith("retry", {});

    // 3. Non-owner viewer sees the alert banner without the Retry button
    rerender(
      <LiveAssistRunningView
        meetingId="96"
        meetingTitle="Live Freshness"
        state={{ ...failedOwnerState, can_configure: false }}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        onAction={onAction}
        onRetryDraft={vi.fn()}
      />,
    );
    const viewerAlert = screen.getByRole("alert");
    expect(viewerAlert.textContent).toContain("Extraction paused:");
    expect(within(viewerAlert).queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("supports inline Agenda edit, quick Add item for Task/Decision/Question, and Dismiss on Suggestion", async () => {
    const onAction = vi.fn().mockResolvedValue(true);
    const state: LiveMeetingStateSnapshot = {
      ...makeRichState(),
      items: [
        {
          id: "ag-1",
          type: "agenda",
          text: "Release checklist",
          status: "in_progress",
          revision: 3,
          human: true,
          provisional: false,
          stale: false,
          evidence: [],
        },
        {
          id: "sug-1",
          type: "suggestion",
          text: "Check staging metrics before cutover",
          status: "proposed",
          revision: 2,
          human: false,
          provisional: false,
          stale: false,
          details: { suggestion_kind: "angle" },
          evidence: [],
        },
      ],
    };

    render(
      <LiveAssistRunningView
        meetingId="97"
        meetingTitle="Gói B Controls"
        state={state}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        onAction={onAction}
        onRetryDraft={vi.fn()}
      />,
    );

    // 1. Inline edit Agenda title
    fireEvent.click(screen.getByRole("button", { name: "Edit agenda" }));
    const agendaInput = screen.getByLabelText("Edit agenda Release checklist") as HTMLInputElement;
    fireEvent.change(agendaInput, { target: { value: "Release & rollback checklist" } });
    fireEvent.submit(agendaInput.closest("form")!);
    await waitFor(() => {
      expect(onAction).toHaveBeenCalledWith("edit", {
        id: "ag-1",
        expected_revision: 3,
        patch: { text: "Release & rollback checklist" },
      });
    });

    // 2. Quick Add item supports switching type to Task
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("button", { name: "Task" }));
    const taskInput = screen.getByLabelText("New task item") as HTMLInputElement;
    fireEvent.change(taskInput, { target: { value: "Prepare rollback runbook" } });
    fireEvent.submit(taskInput.closest("form")!);
    await waitFor(() => {
      expect(onAction).toHaveBeenCalledWith("add", {
        type: "task",
        text: "Prepare rollback runbook",
        details: {},
      });
    });

    // 3. 1-click Dismiss on Suggestion sends patch: { withdrawn: true }
    const sugCard = document.querySelector('[data-item-id="sug-1"]') as HTMLElement;
    fireEvent.click(within(sugCard).getByRole("button", { name: "Dismiss suggestion" }));
    expect(onAction).toHaveBeenCalledWith("edit", {
      id: "sug-1",
      expected_revision: 2,
      patch: { withdrawn: true },
    });
  });
});
