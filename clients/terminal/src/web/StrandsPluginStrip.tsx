"use client";
/** StrandsPluginStrip — Structured live checklist for Strands `todo_write`, status pills for
 *  background tasks (`_background_execution` + `strands_manage_background_task`), and active
 *  playbook badges for `skills`. Designed to sit quietly inside AgentActivitySteps across all
 *  chat surfaces (Ask Tina, Meeting SidePanel, Knowledge Copilot, Brief Assistant). */
import { useId, useState } from "react";
import { Check, Circle, CircleDot, Loader2 } from "lucide-react";
import type { ToolStepRecord } from "../surfaces/chatMeta";
import { WebIcon } from "./Icons";
import styles from "./strandsPluginStrip.module.css";

export type StrandsTodoStatus = "pending" | "in_progress" | "completed";

export interface StrandsTodoItem {
  content: string;
  activeForm?: string;
  status: StrandsTodoStatus;
}

export interface StrandsTodoSnapshot {
  items: StrandsTodoItem[];
  completedCount: number;
  inProgressCount: number;
  totalCount: number;
  overflowCount: number;
  cleared: boolean;
  running: boolean;
  error?: string;
}

export interface StrandsBackgroundTaskPill {
  id: string;
  label: string;
  detail?: string;
  status: "running" | "done" | "error" | "cancelled";
}

export interface StrandsSkillBadge {
  name: string;
  status: "running" | "done" | "error";
}

export interface StrandsPluginState {
  todo: StrandsTodoSnapshot | null;
  backgroundTasks: StrandsBackgroundTaskPill[];
  skills: StrandsSkillBadge[];
  lastTodoStepIdx: number;
  lastBackgroundStepIdx: number;
  lastSkillStepIdx: number;
}

export const STRANDS_PLUGIN_STRIP_TOOLS = new Set([
  "todo_write",
  "strands_manage_background_task",
  "manage_background_tasks",
  "skills",
]);

const OVERFLOW_ENTRY_RE = /\(\+(\d+)\s+more\)/i;
const SUMMARY_TODO_LINE_RE = /^\s*\[(pending|in_progress|completed)\]\s+(.+)$/i;
const INITIAL_COLLAPSED_TODOS = 4;

function normalizeToolName(raw: string): string {
  const trimmed = raw.trim();
  const mcpMatch = /^mcp__(?:tina[-_](?:workspace|reach))__(.+)$/i.exec(trimmed);
  return (mcpMatch ? mcpMatch[1] : trimmed).toLowerCase();
}

function normalizeTodoStatus(raw: unknown): StrandsTodoStatus {
  const clean = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (clean === "completed" || clean === "done") return "completed";
  if (clean === "in_progress" || clean === "running") return "in_progress";
  return "pending";
}

function parseTodosFromArgs(rawTodos: unknown): {
  items: StrandsTodoItem[];
  overflowCount: number;
  isExplicitEmpty: boolean;
} | null {
  if (!Array.isArray(rawTodos)) return null;
  if (rawTodos.length === 0) {
    return { items: [], overflowCount: 0, isExplicitEmpty: true };
  }
  const items: StrandsTodoItem[] = [];
  let overflowCount = 0;
  for (const entry of rawTodos) {
    if (typeof entry === "string") {
      const m = OVERFLOW_ENTRY_RE.exec(entry);
      if (m) overflowCount += Number(m[1]) || 0;
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const content = typeof rec.content === "string" ? rec.content.trim().replace(/\s+/g, " ") : "";
    if (!content) continue;
    const status = normalizeTodoStatus(rec.status);
    const activeForm =
      typeof rec.activeForm === "string" && rec.activeForm.trim()
        ? rec.activeForm.trim().replace(/\s+/g, " ")
        : undefined;
    items.push({ content, status, ...(activeForm ? { activeForm } : {}) });
  }
  if (items.length === 0 && overflowCount === 0) return null;
  return { items, overflowCount, isExplicitEmpty: false };
}

function parseTodosFromSummary(summary: string | undefined): {
  items: StrandsTodoItem[];
  cleared: boolean;
} | null {
  if (!summary || !summary.trim()) return null;
  const trimmed = summary.trim();
  if (/^todo list cleared\b/i.test(trimmed)) {
    return { items: [], cleared: true };
  }
  const items: StrandsTodoItem[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const m = SUMMARY_TODO_LINE_RE.exec(line);
    if (!m) continue;
    const status = normalizeTodoStatus(m[1]);
    const text = m[2].trim();
    if (!text) continue;
    items.push({
      content: text,
      status,
      ...(status === "in_progress" ? { activeForm: text } : {}),
    });
  }
  if (items.length === 0) return null;
  return { items, cleared: false };
}

function prettyToolShortName(rawTool: string): string {
  const norm = normalizeToolName(rawTool);
  switch (norm) {
    case "reach_web_search":
      return "Web search";
    case "reach_web_read":
      return "Web read";
    case "reach_github_search":
    case "reach_github_read":
      return "GitHub lookup";
    case "search_transcript":
      return "Transcript search";
    case "get_transcript_window":
      return "Transcript window";
    case "consult_wiki_researcher":
      return "Wiki researcher";
    case "consult_meeting_analyst":
      return "Meeting analyst";
    case "consult_web_researcher":
      return "Web researcher";
    default:
      return norm
        .replace(/[_-]+/g, " ")
        .trim()
        .replace(/^\w/, (c) => c.toUpperCase());
  }
}

function inferBgStatus(
  step: ToolStepRecord,
  streaming: boolean,
  mode?: string,
): StrandsBackgroundTaskPill["status"] {
  if (streaming && step.status === "running") return "running";
  if (step.status === "error") return "error";
  const summary = (step.summary ?? "").toLowerCase();
  if (mode === "cancel" || /\bcancell?ed\b/.test(summary)) return "cancelled";
  if (/\b(?:working|queued|running|in_progress)\b/.test(summary) && streaming) return "running";
  return "done";
}

export function extractStrandsPluginState(
  toolSteps?: ToolStepRecord[],
  streaming = false,
): StrandsPluginState | null {
  if (!toolSteps || toolSteps.length === 0) return null;

  let todo: StrandsTodoSnapshot | null = null;
  let lastTodoStepIdx = -1;
  let lastBackgroundStepIdx = -1;
  let lastSkillStepIdx = -1;

  const skillMap = new Map<string, StrandsSkillBadge>();
  const bgMap = new Map<string, StrandsBackgroundTaskPill>();

  toolSteps.forEach((step, idx) => {
    const norm = normalizeToolName(step.tool);
    const isRunning = streaming && step.status === "running";

    if (norm === "todo_write") {
      lastTodoStepIdx = idx;
      const fromArgs = parseTodosFromArgs(step.args?.todos);
      const fromSummary = !fromArgs ? parseTodosFromSummary(step.summary) : null;

      if (step.status === "error" && !fromArgs && !fromSummary) {
        if (!todo) {
          todo = {
            items: [],
            completedCount: 0,
            inProgressCount: 0,
            totalCount: 0,
            overflowCount: 0,
            cleared: false,
            running: false,
            error: step.summary?.trim() || "Todo update failed",
          };
        }
        return;
      }

      if (fromArgs) {
        const completedCount = fromArgs.items.filter((i) => i.status === "completed").length;
        const inProgressCount = fromArgs.items.filter((i) => i.status === "in_progress").length;
        todo = {
          items: fromArgs.items,
          completedCount,
          inProgressCount,
          totalCount: fromArgs.items.length + fromArgs.overflowCount,
          overflowCount: fromArgs.overflowCount,
          cleared: fromArgs.isExplicitEmpty,
          running: isRunning,
          ...(step.status === "error" ? { error: step.summary?.trim() || "Todo update failed" } : {}),
        };
      } else if (fromSummary) {
        const completedCount = fromSummary.items.filter((i) => i.status === "completed").length;
        const inProgressCount = fromSummary.items.filter((i) => i.status === "in_progress").length;
        todo = {
          items: fromSummary.items,
          completedCount,
          inProgressCount,
          totalCount: fromSummary.items.length,
          overflowCount: 0,
          cleared: fromSummary.cleared,
          running: isRunning,
        };
      }
      return;
    }

    if (norm === "skills") {
      lastSkillStepIdx = idx;
      const rawName = typeof step.args?.skill_name === "string" ? step.args.skill_name.trim() : "";
      if (!rawName) return;
      const status: StrandsSkillBadge["status"] = isRunning
        ? "running"
        : step.status === "error"
          ? "error"
          : "done";
      skillMap.set(rawName.toLowerCase(), { name: rawName, status });
      return;
    }

    if (norm === "strands_manage_background_task" || norm === "manage_background_tasks") {
      lastBackgroundStepIdx = idx;
      const mode = typeof step.args?.mode === "string" ? step.args.mode.trim().toLowerCase() : "list";
      const taskId = typeof step.args?.task_id === "string" ? step.args.task_id.trim() : "";
      const key = taskId ? `task:${taskId}` : `manage:${mode}`;
      const label =
        mode === "cancel"
          ? "Cancelled background task"
          : mode === "get"
            ? isRunning
              ? "Waiting on background task"
              : "Collected background result"
            : isRunning
              ? "Checking background tasks"
              : "Background tasks";
      const detail = taskId ? `#${taskId.slice(0, 10)}` : step.summary?.trim().slice(0, 48);
      bgMap.set(key, {
        id: key,
        label,
        ...(detail ? { detail } : {}),
        status: inferBgStatus(step, streaming, mode),
      });
      return;
    }

    if (step.args?._background_execution === true) {
      lastBackgroundStepIdx = idx;
      const key = step.callId ? `bg:${step.callId}` : `bg:${norm}:${idx}`;
      const argHint =
        typeof step.args.query === "string"
          ? step.args.query.trim()
          : typeof step.args.q === "string"
            ? step.args.q.trim()
            : typeof step.args.question === "string"
              ? step.args.question.trim()
              : "";
      const detail = argHint.length > 30 ? `${argHint.slice(0, 29)}…` : argHint;
      bgMap.set(key, {
        id: key,
        label: prettyToolShortName(step.tool),
        ...(detail ? { detail } : {}),
        status: inferBgStatus(step, streaming),
      });
    }
  });

  const skills = Array.from(skillMap.values());
  const backgroundTasks = Array.from(bgMap.values());

  if (!todo && skills.length === 0 && backgroundTasks.length === 0) return null;

  return {
    todo,
    backgroundTasks,
    skills,
    lastTodoStepIdx,
    lastBackgroundStepIdx,
    lastSkillStepIdx,
  };
}

export function formatTodoArgSummary(rawTodos: unknown): string {
  const parsed = parseTodosFromArgs(rawTodos);
  if (!parsed) return "";
  if (parsed.isExplicitEmpty) return "Cleared";
  const total = parsed.items.length + parsed.overflowCount;
  const done = parsed.items.filter((i) => i.status === "completed").length;
  const active = parsed.items.find((i) => i.status === "in_progress");
  if (active) {
    const label = active.activeForm || active.content;
    return `${done}/${total} · ${label}`;
  }
  return `${done}/${total} done`;
}

export function StrandsPluginStrip({
  state,
  streaming = false,
  embedded = false,
  sections = "all",
}: {
  state: StrandsPluginState;
  streaming?: boolean;
  embedded?: boolean;
  sections?: "all" | "todo" | "pills";
}) {
  const [showAllTodos, setShowAllTodos] = useState(false);
  const listId = useId();

  const showTodo = (sections === "all" || sections === "todo") && Boolean(state.todo);
  const showPills =
    (sections === "all" || sections === "pills") &&
    (state.skills.length > 0 || state.backgroundTasks.length > 0);

  if (!showTodo && !showPills) return null;

  const todo = state.todo;
  const shouldTruncateTodos =
    Boolean(todo) &&
    !streaming &&
    !showAllTodos &&
    (todo?.items.length ?? 0) > INITIAL_COLLAPSED_TODOS;
  const visibleTodos = todo
    ? shouldTruncateTodos
      ? todo.items.slice(0, INITIAL_COLLAPSED_TODOS)
      : todo.items
    : [];
  const hiddenTodosCount = todo ? Math.max(0, todo.items.length - visibleTodos.length) : 0;
  const progressPct =
    todo && todo.totalCount > 0 ? Math.min(100, Math.round((todo.completedCount / todo.totalCount) * 100)) : 0;

  return (
    <div
      className={`${styles.strip} ${embedded ? styles.embedded : ""}`.trim()}
      data-testid="strands-plugin-strip"
    >
      {showPills && (
        <div className={styles.pillRow} role="group" aria-label="Active skills and background tasks">
          {state.skills.map((skill) => (
            <span
              key={`skill-${skill.name}`}
              className={`${styles.badge} ${styles.skillBadge} ${
                skill.status === "running"
                  ? styles.badgeRun
                  : skill.status === "error"
                    ? styles.badgeErr
                    : ""
              }`.trim()}
              data-testid="strands-skill-badge"
              data-skill={skill.name}
              data-status={skill.status}
              title={
                skill.status === "running"
                  ? `Loading skill ${skill.name}…`
                  : skill.status === "error"
                    ? `Skill ${skill.name} failed to load`
                    : `Skill playbook active: ${skill.name}`
              }
            >
              <span className={styles.badgeIcon} aria-hidden="true">
                {streaming && skill.status === "running" ? (
                  <Loader2 size={11} strokeWidth={1.9} className={styles.spin} />
                ) : (
                  <WebIcon name="skills" size={11} />
                )}
              </span>
              <span className={styles.badgeKind}>Skill</span>
              <span className={styles.badgeName}>{skill.name}</span>
            </span>
          ))}

          {state.backgroundTasks.map((bg) => (
            <span
              key={bg.id}
              className={`${styles.badge} ${styles.bgBadge} ${
                bg.status === "running"
                  ? styles.badgeRun
                  : bg.status === "error"
                    ? styles.badgeErr
                    : bg.status === "cancelled"
                      ? styles.badgeMuted
                      : ""
              }`.trim()}
              data-testid="strands-bg-pill"
              data-status={bg.status}
              title={bg.detail ? `${bg.label}: ${bg.detail}` : bg.label}
            >
              <span className={styles.badgeIcon} aria-hidden="true">
                {streaming && bg.status === "running" ? (
                  <Loader2 size={11} strokeWidth={1.9} className={styles.spin} />
                ) : bg.status === "error" ? (
                  <WebIcon name="close" size={11} />
                ) : bg.status === "cancelled" ? (
                  <WebIcon name="stop" size={10} />
                ) : (
                  <WebIcon name="clock" size={11} />
                )}
              </span>
              <span className={styles.badgeKind}>BG</span>
              <span className={styles.badgeName}>{bg.label}</span>
              {bg.detail && <span className={styles.badgeDetail}>{bg.detail}</span>}
            </span>
          ))}
        </div>
      )}

      {showTodo && todo && (
        todo.cleared && todo.items.length === 0 ? (
          <div className={styles.clearedRow} data-testid="strands-todo-cleared">
            <span className={styles.badgeIcon} aria-hidden="true">
              <WebIcon name="listChecks" size={11} />
            </span>
            <span>Plan checklist cleared</span>
          </div>
        ) : todo.items.length > 0 ? (
          <div
            className={`${styles.todoCard} ${streaming && todo.inProgressCount > 0 ? styles.todoCardLive : ""}`.trim()}
            data-testid="strands-todo-card"
            role="region"
            aria-label="Agent task checklist"
          >
            <div className={styles.todoHeader}>
              <span className={styles.todoHeaderTitle}>
                <span className={styles.todoHeaderIcon} aria-hidden="true">
                  <WebIcon name="tasks" size={12} />
                </span>
                <span>Plan</span>
              </span>
              <div className={styles.todoMeta}>
                <div
                  className={styles.progressTrack}
                  role="progressbar"
                  aria-label="Plan progress"
                  aria-valuenow={todo.completedCount}
                  aria-valuemin={0}
                  aria-valuemax={todo.totalCount}
                >
                  <div className={styles.progressFill} style={{ width: `${progressPct}%` }} />
                </div>
                <span className={styles.todoCount} data-testid="strands-todo-count">
                  {todo.completedCount}/{todo.totalCount}
                </span>
              </div>
            </div>

            <ul id={listId} className={styles.todoList}>
              {visibleTodos.map((item, idx) => {
                const isLiveStep = streaming && item.status === "in_progress";
                const label = isLiveStep && item.activeForm ? item.activeForm : item.content;
                return (
                  <li
                    key={`${idx}-${item.content.slice(0, 32)}`}
                    className={`${styles.todoItem} ${
                      item.status === "completed"
                        ? styles.todoDone
                        : item.status === "in_progress"
                          ? styles.todoActive
                          : styles.todoPending
                    }`}
                    data-todo-status={item.status}
                    data-live={isLiveStep ? "true" : "false"}
                  >
                    <span className={styles.todoIcon} aria-hidden="true">
                      {item.status === "completed" ? (
                        <Check size={11} strokeWidth={2.2} />
                      ) : isLiveStep ? (
                        <Loader2 size={11} strokeWidth={2} className={styles.spin} data-testid="strands-todo-spinner" />
                      ) : item.status === "in_progress" ? (
                        <CircleDot size={11} strokeWidth={2} data-testid="strands-todo-paused" />
                      ) : (
                        <Circle size={9} strokeWidth={1.8} />
                      )}
                    </span>
                    <span className={styles.todoLabel}>{label}</span>
                  </li>
                );
              })}
            </ul>

            {(hiddenTodosCount > 0 || showAllTodos || todo.overflowCount > 0) && (
              <div className={styles.todoFooter}>
                {(hiddenTodosCount > 0 || showAllTodos) && (
                  <button
                    type="button"
                    className={styles.todoToggle}
                    aria-expanded={showAllTodos}
                    aria-controls={listId}
                    onClick={() => setShowAllTodos((v) => !v)}
                  >
                    {showAllTodos ? "Show fewer" : `+${hiddenTodosCount} more steps`}
                  </button>
                )}
                {todo.overflowCount > 0 && (
                  <span className={styles.todoOverflow}>+{todo.overflowCount} additional items</span>
                )}
              </div>
            )}
          </div>
        ) : todo.error ? (
          <div className={styles.errorRow} data-testid="strands-todo-error">
            <WebIcon name="close" size={11} />
            <span>{todo.error}</span>
          </div>
        ) : null
      )}
    </div>
  );
}
