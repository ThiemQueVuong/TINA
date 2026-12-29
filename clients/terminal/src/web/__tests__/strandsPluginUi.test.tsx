// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { compactToolArgs, type ToolStepRecord } from "../../surfaces/chatMeta";
import { AgentActivitySteps, describeAgentTool, extractToolArgPreview } from "../AgentActivitySteps";
import { extractStrandsPluginState } from "../StrandsPluginStrip";

afterEach(() => {
  cleanup();
});

describe("Strands plugin UI (3A: todos, background_tasks, skills, memory, context)", () => {
  it("preserves up to 15 todo items in compactToolArgs without truncating the todos key", () => {
    const todos = Array.from({ length: 12 }, (_, idx) => ({
      content: `Step ${idx + 1}: verify meeting decision #${idx + 1} with stakeholders and wiki docs`,
      activeForm: `Verifying step ${idx + 1} against meeting transcript and wiki`,
      status: idx < 5 ? "completed" : idx === 5 ? "in_progress" : "pending",
    }));

    const compacted = compactToolArgs({ todos });
    expect(compacted).toBeDefined();
    expect(Array.isArray(compacted?.todos)).toBe(true);
    expect((compacted?.todos as unknown[]).length).toBe(12);
    expect((compacted?.todos as Array<Record<string, string>>)[5]).toMatchObject({
      status: "in_progress",
      activeForm: "Verifying step 6 against meeting transcript and wiki",
    });

    // Explicit empty list (clear checklist) is also preserved
    expect(compactToolArgs({ todos: [] })).toEqual({ todos: [] });
  });

  it("maps all 5 Strands runtime/plugin tools to friendly descriptors and arg previews", () => {
    expect(describeAgentTool("todo_write")).toMatchObject({
      icon: "tasks",
      done: "Updated plan checklist",
    });
    expect(describeAgentTool("strands_manage_background_task")).toMatchObject({
      icon: "clock",
      done: "Checked background tasks",
    });
    expect(describeAgentTool("skills")).toMatchObject({
      icon: "skills",
      done: "Loaded skill playbook",
    });
    expect(describeAgentTool("search_memory")).toMatchObject({
      icon: "memory",
      done: "Searched long-term memory",
    });
    expect(describeAgentTool("retrieve_context")).toMatchObject({
      icon: "layers",
      done: "Recalled archived context",
    });

    expect(extractToolArgPreview({ skill_name: "meeting-coach" })).toBe("meeting-coach");
    expect(extractToolArgPreview({ mode: "get", task_id: "bg_task_9912345" })).toBe("get #bg_task_99");
    expect(
      extractToolArgPreview({
        todos: [
          { content: "Read transcript", status: "completed" },
          { content: "Draft summary", activeForm: "Drafting summary", status: "in_progress" },
        ],
      }),
    ).toBe("1/2 · Drafting summary");
  });

  it("consolidates multiple todo_write calls into the latest snapshot and extracts skill & background pills", () => {
    const steps: ToolStepRecord[] = [
      {
        callId: "sk_1",
        tool: "skills",
        args: { skill_name: "meeting-prep" },
        status: "done",
        summary: "Loaded skill 'meeting-prep'",
      },
      {
        callId: "td_1",
        tool: "todo_write",
        args: {
          todos: [
            { content: "Fetch attendees", activeForm: "Fetching attendees", status: "in_progress" },
            { content: "Draft agenda", status: "pending" },
          ],
        },
        status: "done",
      },
      {
        callId: "bg_run_1",
        tool: "search_transcript",
        args: { query: "Q4 budget", _background_execution: true },
        status: "done",
        summary: "3 matching segments",
      },
      {
        callId: "bg_mgr_1",
        tool: "strands_manage_background_task",
        args: { mode: "get", task_id: "task-abc12345" },
        status: "done",
        summary: "completed",
      },
      {
        callId: "td_2",
        tool: "todo_write",
        args: {
          todos: [
            { content: "Fetch attendees", status: "completed" },
            { content: "Draft agenda", activeForm: "Drafting focused agenda", status: "in_progress" },
          ],
        },
        status: "done",
      },
    ];

    const state = extractStrandsPluginState(steps, true);
    expect(state).not.toBeNull();
    expect(state?.lastTodoStepIdx).toBe(4);
    expect(state?.todo).toMatchObject({
      completedCount: 1,
      inProgressCount: 1,
      totalCount: 2,
      cleared: false,
    });
    expect(state?.todo?.items[1].activeForm).toBe("Drafting focused agenda");
    expect(state?.skills).toEqual([{ name: "meeting-prep", status: "done" }]);
    expect(state?.backgroundTasks).toHaveLength(2);
    expect(state?.backgroundTasks[0]).toMatchObject({
      label: "Transcript search",
      detail: "Q4 budget",
      status: "done",
    });
    expect(state?.backgroundTasks[1]).toMatchObject({
      label: "Collected background result",
      detail: "#task-abc12",
      status: "done",
    });
  });

  it("falls back to parsing todo_write summary lines when args.todos is absent", () => {
    const steps: ToolStepRecord[] = [
      {
        callId: "td_sum",
        tool: "todo_write",
        status: "done",
        summary: "1 todos remaining\n  [completed] Review PR\n  [in_progress] Running tests",
      },
    ];
    const state = extractStrandsPluginState(steps, false);
    expect(state?.todo?.completedCount).toBe(1);
    expect(state?.todo?.totalCount).toBe(2);
    expect(state?.todo?.items[1]).toMatchObject({ status: "in_progress", content: "Running tests" });
  });

  it("renders live checklist, skill badge, and BG pill in AgentActivitySteps without duplicating inlineChips", () => {
    const steps: ToolStepRecord[] = [
      {
        callId: "sk_1",
        tool: "skills",
        args: { skill_name: "meeting-coach" },
        status: "done",
        summary: "Loaded skill 'meeting-coach'",
      },
      {
        callId: "mem_1",
        tool: "search_memory",
        args: { query: "Pydantic v2" },
        status: "done",
        summary: "Retrieved long-term memory (180 chars)",
      },
      {
        callId: "bg_1",
        tool: "strands_manage_background_task",
        args: { mode: "list" },
        status: "done",
        summary: "0 active tasks",
      },
      {
        callId: "td_1",
        tool: "todo_write",
        args: {
          todos: [
            { content: "Review transcript", status: "completed" },
            { content: "Check wiki notes", status: "completed" },
            { content: "Prepare coaching scorecard", activeForm: "Preparing coaching scorecard", status: "in_progress" },
            { content: "Suggest follow-up questions", status: "pending" },
            { content: "Verify action owners", status: "pending" },
          ],
        },
        status: "done",
      },
    ];

    // Collapsed (done) view: renders StrandsPluginStrip once + search_memory as inlineChip (no duplicate skills/todo_write chips)
    render(<AgentActivitySteps toolSteps={steps} streaming={false} hasAnswerText />);

    const todoCards = screen.getAllByTestId("strands-todo-card");
    expect(todoCards).toHaveLength(1);
    expect(screen.getByTestId("strands-todo-count").textContent).toBe("2/5");
    // Finished turn (streaming=false) shows imperative content + static paused icon (NO endless spinner)
    expect(screen.getByText("Prepare coaching scorecard")).toBeTruthy();
    expect(screen.queryByTestId("strands-todo-spinner")).toBeNull();
    expect(screen.getByTestId("strands-todo-paused")).toBeTruthy();

    // Collapsed truncation toggle shows +1 more steps and expands cleanly
    const moreBtn = screen.getByRole("button", { name: "+1 more steps" });
    fireEvent.click(moreBtn);
    expect(screen.getByText("Verify action owners")).toBeTruthy();

    // Skill badge & BG pill rendered
    const skillBadge = screen.getByTestId("strands-skill-badge");
    expect(skillBadge.getAttribute("data-skill")).toBe("meeting-coach");
    const bgPill = screen.getByTestId("strands-bg-pill");
    expect(bgPill.textContent).toContain("Background tasks");

    // Inline chips only include search_memory (not duplicated skills/todo_write/bg)
    const chipRow = screen.getByTestId("agent-tool-chips");
    expect(within(chipRow).getByText("Searched long-term memory")).toBeTruthy();
    expect(within(chipRow).queryByText("Updated plan checklist")).toBeNull();
    expect(within(chipRow).queryByText("Loaded skill playbook")).toBeNull();

    // Expanding the CoT timeline moves the strip inside the panel without creating duplicate cards
    const trigger = screen.getByRole("button", { expanded: false });
    fireEvent.click(trigger);
    expect(screen.getAllByTestId("strands-todo-card")).toHaveLength(1);
    expect(screen.getAllByTestId("strands-skill-badge")).toHaveLength(1);
    expect(screen.getAllByTestId("strands-bg-pill")).toHaveLength(1);
  });

  it("spins activeForm only while streaming and stops spinning once the turn finishes", () => {
    const steps: ToolStepRecord[] = [
      {
        callId: "td_live",
        tool: "todo_write",
        args: {
          todos: [
            {
              content: "Rà soát các cuộc họp gần đây",
              activeForm: "Đang rà soát các cuộc họp gần đây",
              status: "in_progress",
            },
            { content: "Tìm kiếm các task quá hạn", status: "pending" },
          ],
        },
        status: "done",
      },
    ];

    const { rerender } = render(
      <AgentActivitySteps toolSteps={steps} streaming={true} hasAnswerText={false} />,
    );
    expect(screen.getByText("Đang rà soát các cuộc họp gần đây")).toBeTruthy();
    expect(screen.getByTestId("strands-todo-spinner")).toBeTruthy();
    expect(screen.queryByTestId("strands-todo-paused")).toBeNull();

    // Once streaming stops, spinner halts and switches back to imperative content
    rerender(<AgentActivitySteps toolSteps={steps} streaming={false} hasAnswerText={true} />);
    expect(screen.getByText("Rà soát các cuộc họp gần đây")).toBeTruthy();
    expect(screen.queryByTestId("strands-todo-spinner")).toBeNull();
    expect(screen.getByTestId("strands-todo-paused")).toBeTruthy();
  });
});
