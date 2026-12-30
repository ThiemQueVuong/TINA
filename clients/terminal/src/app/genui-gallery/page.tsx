"use client";
/** /genui-gallery — Standalone interactive showcase for TINA's GenUI cards, Viz charts,
 *  OpenUI Canvas, Execution Plans, HITL prompts, and inline semantic tags using sample fixtures.
 *  Switches `data-theme` / `data-ui-theme` in-memory without touching localStorage. */
import { useEffect, useState } from "react";
import "../../web/tina-web.css";
import { OPEN_ENTITY_EVENT, OPEN_MEETING_EVENT, OPEN_VIEW_EVENT } from "../../canvas/actions";
import {
  EntityGraphCard,
  MeetingListCard,
  NavigationActionCard,
  RoutineListCard,
  TaskListCard,
  TaskMutationCard,
  ToolCardDensityContext,
  TranscriptExcerptCard,
} from "../../web/ToolResultCards";
import { ChartCard, ComparisonTableCard, KpiGridCard } from "../../web/VizCards";
import { HitlQuestionCard } from "../../web/HitlCards";
import { ExecutionPlanCard } from "../../web/ExecutionPlanCard";
import { WorkspaceCommitCard } from "../../web/WorkspaceCommitCard";
import { ChatMarkdown } from "../../web/openui/ChatMarkdown";
import styles from "./genuiGallery.module.css";

type ThemePreset = "dark-default" | "light-default" | "dark-tet" | "light-tet";
type WidthPreset = "wide" | "chat" | "drawer";
type SectionFilter = "all" | "inline" | "cards" | "viz" | "openui" | "plans";

const THEME_OPTIONS: ReadonlyArray<{ id: ThemePreset; label: string; theme: "dark" | "light"; uiTheme: "default" | "tet-2027" }> = [
  { id: "dark-default", label: "Dark", theme: "dark", uiTheme: "default" },
  { id: "light-default", label: "Light", theme: "light", uiTheme: "default" },
  { id: "dark-tet", label: "Tết Dark", theme: "dark", uiTheme: "tet-2027" },
  { id: "light-tet", label: "Tết Light", theme: "light", uiTheme: "tet-2027" },
];

const WIDTH_OPTIONS: ReadonlyArray<{ id: WidthPreset; label: string; maxWidth: number }> = [
  { id: "wide", label: "Wide · 760px", maxWidth: 760 },
  { id: "chat", label: "Chat · 560px", maxWidth: 560 },
  { id: "drawer", label: "Drawer · 360px", maxWidth: 360 },
];

const FILTER_OPTIONS: ReadonlyArray<{ id: SectionFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "inline", label: "Inline Tags" },
  { id: "cards", label: "Cards" },
  { id: "viz", label: "Viz" },
  { id: "openui", label: "OpenUI" },
  { id: "plans", label: "Plans & Diff" },
];

const INLINE_TAGS_SAMPLE = [
  'Tóm tắt: quyết định chốt ở <meeting id="122" ts="04:12" label="Sprint Sync" />, theo dõi bởi <task path="kg/entities/task/ship-api.md" ws="seed" label="Ship API" /> và ghi chú <note path="notes/q1-plan.md" ws="_global" label="Quy ước push code" />.',
  "",
  'Code mẫu giữ nguyên: `<meeting id="99" label="Code" />` · Đường dẫn lỗi bị chặn: <note path="../etc/passwd.md" label="Unsafe" /> · Trong link: [xem <meeting id="12" label="InLink" />](https://example.com).',
  "",
  "| Nội dung | Nguồn |",
  "| --- | --- |",
  '| Chốt scope API v2 cho bản pilot tuần tới | <meeting id="123" ts="00:05" label="Zoom · 89866783217" /> |',
  '| Rà soát tài liệu hướng dẫn và slide demo dài hơn mức bình thường | <task path="kg/entities/task/long-demo-task.md" label="Practice presentation skills for fundraising as future investors may use AI" /> |',
].join("\n");

const OPENUI_SAMPLE = [
  "```openui",
  'root = Canvas("Q1 Readiness (Sample)", [tabs, callout])',
  'tabs = Tabs([TabItem("Overview", [kpis, compare], "New"), TabItem("Timeline", [tl], "3"), TabItem("Notes", [txt], "Ignored long status")])',
  'kpis = KpiRow([KpiItem("Completion", "82%", "+9%"), KpiItem("Meetings", "14", "this week"), KpiItem("Open tasks", "6", "2 high")])',
  'compare = CompareCards([CompareOption("Ship A+B", "Recommended", ["Fast rollout", "Zero API change"], ["No offline cache"], true), CompareOption("Full Rewrite", "Deferred", ["Unified schema"], ["3-week freeze"], false)])',
  'tl = Timeline([TimelineItem("Dec 24", "Kickoff", "Scoped deliverables", "done"), TimelineItem("Dec 30", "GenUI review", "Verified dark/light/tet", "active"), TimelineItem("Jan 6", "Pilot launch", "Open to team workspace", "pending")])',
  'txt = TextBlock("Sample OpenUI block rendered offline with zero network requests.")',
  'callout = Callout("Sample fixtures", "All metrics above are sample fixtures for visual QA.", "info")',
  "```",
].join("\n");

export default function GenUiGalleryPage() {
  const [themePreset, setThemePreset] = useState<ThemePreset>("dark-default");
  const [widthPreset, setWidthPreset] = useState<WidthPreset>("wide");
  const [compact, setCompact] = useState(true);
  const [filter, setFilter] = useState<SectionFilter>("all");
  const [lastEvent, setLastEvent] = useState("No click events yet");

  // Capture initial document theme once and restore it cleanly on unmount without flashing during switches.
  useEffect(() => {
    const html = document.documentElement;
    const prevTheme = html.getAttribute("data-theme");
    const prevUiTheme = html.getAttribute("data-ui-theme");
    return () => {
      if (prevTheme !== null) html.setAttribute("data-theme", prevTheme);
      else html.removeAttribute("data-theme");
      if (prevUiTheme !== null) html.setAttribute("data-ui-theme", prevUiTheme);
      else html.removeAttribute("data-ui-theme");
    };
  }, []);

  useEffect(() => {
    const html = document.documentElement;
    const next = THEME_OPTIONS.find((t) => t.id === themePreset) ?? THEME_OPTIONS[0];
    html.setAttribute("data-theme", next.theme);
    html.setAttribute("data-ui-theme", next.uiTheme);
  }, [themePreset]);

  // Intercept navigation events so clicking gallery chips logs intent without leaving the gallery.
  useEffect(() => {
    const onMeeting = (e: Event) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      setLastEvent(`open-meeting ${JSON.stringify((e as CustomEvent).detail)}`);
    };
    const onEntity = (e: Event) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      setLastEvent(`open-entity ${JSON.stringify((e as CustomEvent).detail)}`);
    };
    const onView = (e: Event) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      setLastEvent(`open-view ${JSON.stringify((e as CustomEvent).detail)}`);
    };
    window.addEventListener(OPEN_MEETING_EVENT, onMeeting, true);
    window.addEventListener(OPEN_ENTITY_EVENT, onEntity, true);
    window.addEventListener(OPEN_VIEW_EVENT, onView, true);
    return () => {
      window.removeEventListener(OPEN_MEETING_EVENT, onMeeting, true);
      window.removeEventListener(OPEN_ENTITY_EVENT, onEntity, true);
      window.removeEventListener(OPEN_VIEW_EVENT, onView, true);
    };
  }, []);

  const maxWidth = WIDTH_OPTIONS.find((w) => w.id === widthPreset)?.maxWidth ?? 760;
  const show = (id: Exclude<SectionFilter, "all">) => filter === "all" || filter === id;

  return (
    <div className={`tina-web ${styles.page}`}>
      <header className={styles.toolbar}>
        <div className={styles.titleGroup}>
          <h1 className={styles.title}>GenUI Gallery</h1>
          <p className={styles.subtitle}>
            Sample fixtures only — themes apply in memory without overwriting saved settings.
          </p>
        </div>

        <div className={styles.controls}>
          <div className={styles.segmented} role="group" aria-label="Theme preset">
            {THEME_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`${styles.segBtn} ${themePreset === opt.id ? styles.segBtnActive : ""}`}
                aria-pressed={themePreset === opt.id}
                onClick={() => setThemePreset(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className={styles.segmented} role="group" aria-label="Container width">
            {WIDTH_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`${styles.segBtn} ${widthPreset === opt.id ? styles.segBtnActive : ""}`}
                aria-pressed={widthPreset === opt.id}
                onClick={() => setWidthPreset(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className={styles.segmented} role="group" aria-label="Card density">
            <button
              type="button"
              className={`${styles.segBtn} ${compact ? styles.segBtnActive : ""}`}
              aria-pressed={compact}
              onClick={() => setCompact(true)}
            >
              Compact
            </button>
            <button
              type="button"
              className={`${styles.segBtn} ${!compact ? styles.segBtnActive : ""}`}
              aria-pressed={!compact}
              onClick={() => setCompact(false)}
            >
              Default
            </button>
          </div>
        </div>
      </header>

      <div className={styles.subBar}>
        <div className={styles.filters} role="group" aria-label="Filter card families">
          {FILTER_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={`${styles.filterBtn} ${filter === opt.id ? styles.filterBtnActive : ""}`}
              aria-pressed={filter === opt.id}
              onClick={() => setFilter(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <div className={styles.eventLog} role="status" aria-live="polite" data-testid="gallery-event-log">
          <strong>Event:</strong> {lastEvent}
        </div>
      </div>

      <main className={styles.canvas}>
        <ToolCardDensityContext.Provider value={{ compact }}>
          <div className={styles.stage} style={{ maxWidth }}>
            {show("inline") && (
              <section className={styles.section} aria-label="Inline semantic tags">
                <div className={styles.sectionHead}>
                  <h2 className={styles.sectionTitle}>Inline Semantic Tags</h2>
                  <p className={styles.sectionDesc}>
                    <code>&lt;meeting/&gt;</code>, <code>&lt;task ws=&quot;seed&quot;/&gt;</code>, <code>&lt;note/&gt;</code> + table width cap (240px)
                  </p>
                </div>
                <div className={`tina-web-agent-prose ${styles.proseCard}`}>
                  <ChatMarkdown>{INLINE_TAGS_SAMPLE}</ChatMarkdown>
                </div>
              </section>
            )}

            {show("cards") && (
              <section className={styles.section} aria-label="Core tool result cards">
                <div className={styles.sectionHead}>
                  <h2 className={styles.sectionTitle}>Core Tool Result Cards</h2>
                  <p className={styles.sectionDesc}>Tasks, Meetings, Transcripts, Entities, Routines, Receipts &amp; Shortcuts</p>
                </div>
                <div className={styles.stack}>
                  <TaskListCard
                    payload={{
                      kind: "task_list",
                      version: 1,
                      workspace: "*",
                      total: 6,
                      truncated: false,
                      items: [
                        {
                          id: "task/ship-api",
                          path: "kg/entities/task/ship-api.md",
                          workspace: "seed",
                          title: "Ship Teams avatar fallback",
                          status: "done",
                          done: true,
                          priority: "high",
                          assignee: "Quang",
                          due: "Dec 29",
                        },
                        {
                          id: "task/genui-qa",
                          path: "kg/entities/task/genui-qa.md",
                          workspace: "team-alpha",
                          title: "Audit GenUI cards in light + Tết",
                          status: "open",
                          done: false,
                          priority: "high",
                          assignee: "An",
                          due: "Dec 28",
                          overdue: true,
                        },
                        {
                          id: "task/brief-prep",
                          path: "kg/entities/task/brief-prep.md",
                          workspace: "personal",
                          title: "Refine weekly brief agenda template",
                          status: "open",
                          done: false,
                          priority: "medium",
                          assignee: "Minh",
                          due: "Jan 2",
                        },
                      ],
                    }}
                  />

                  <MeetingListCard
                    payload={{
                      kind: "meeting_list",
                      version: 1,
                      total: 10,
                      truncated: false,
                      items: [
                        {
                          meeting_id: 123,
                          title: "Zoom · 89866783217",
                          platform: "zoom",
                          status: "completed",
                          scheduled_at: "2026-12-30T06:50:00Z",
                          local_time: "13:50",
                          shared: false,
                          has_summary: true,
                          summary_preview: "Discussed engineering positioning and documentation workflows.",
                          action_item_count: 3,
                          decision_count: 1,
                        },
                        {
                          meeting_id: 122,
                          title: "Teams · 9326252912771",
                          platform: "teams",
                          status: "completed",
                          scheduled_at: "2026-12-30T06:43:00Z",
                          local_time: "13:43",
                          shared: false,
                          has_summary: true,
                          action_item_count: 2,
                          decision_count: 0,
                        },
                        {
                          meeting_id: 121,
                          title: "Weekly TINA Review",
                          platform: "google_meet",
                          status: "live",
                          bucket: "live",
                          scheduled_at: "2026-12-30T09:00:00Z",
                          local_time: "16:00",
                          shared: true,
                          has_summary: false,
                          action_item_count: 0,
                          decision_count: 0,
                        },
                      ],
                    }}
                  />

                  <TranscriptExcerptCard
                    payload={{
                      kind: "transcript_window",
                      version: 1,
                      meeting_id: 123,
                      title: "Zoom · 89866783217",
                      total: 12,
                      truncated: true,
                      segments: [
                        {
                          segment_id: "seg-1",
                          speaker: "Quang Thanh",
                          start_ms: 1735541444000,
                          end_ms: 1735541452000,
                          text: "Phần khó nhất vẫn là giữ tài liệu kỹ thuật bám sát quyết định thực tế.",
                        },
                        {
                          segment_id: "seg-2",
                          speaker: "Quang Thanh",
                          start_ms: 1735541473000,
                          end_ms: 1735541481000,
                          text: "Khi chuyển sang inline tags, người đọc bấm thẳng vào đúng mốc cần nghe.",
                        },
                        {
                          segment_id: "seg-3",
                          speaker: "Minh Tran",
                          start_ms: 1735541490000,
                          end_ms: 1735541498000,
                          text: "Đồng ý, nhớ giữ label ngắn để bảng không bị kéo lệch cột.",
                        },
                        {
                          segment_id: "seg-4",
                          speaker: "Minh Tran",
                          start_ms: 1735541510000,
                          end_ms: 1735541518000,
                          text: "Đóng gói thêm một trang gallery để soi nhanh cả 4 theme luôn.",
                        },
                      ],
                    }}
                  />

                  <EntityGraphCard
                    payload={{
                      kind: "entity_list",
                      version: 1,
                      workspace: "team-alpha",
                      total: 6,
                      truncated: false,
                      counts_by_type: { person: 2, project: 2, task: 2 },
                      items: [
                        { id: "person/quang", type: "person", title: "Quang Thanh", path: "kg/entities/person/quang.md", workspace: "team-alpha" },
                        { id: "person/minh", type: "person", title: "Minh Tran", path: "kg/entities/person/minh.md", workspace: "team-alpha" },
                        { id: "project/meettina", type: "project", title: "MeetTINA Web", path: "kg/entities/project/meettina.md", workspace: "team-alpha" },
                        { id: "task/gallery", type: "task", title: "Ship GenUI Gallery", path: "kg/entities/task/gallery.md", workspace: "team-alpha" },
                      ],
                    }}
                  />

                  <RoutineListCard
                    payload={{
                      kind: "routine_list",
                      version: 1,
                      total: 2,
                      truncated: false,
                      items: [
                        {
                          id: "r-daily",
                          routine_name: "daily_brief",
                          name: "Morning Daily Brief",
                          prompt: "Summarize today's meetings and overdue tasks.",
                          cron: "0 8 * * 1-5",
                          timezone: "Asia/Ho_Chi_Minh",
                          enabled: true,
                          editable: false,
                          next_run: 1798678800,
                        },
                        {
                          id: "r-weekly",
                          routine_name: "weekly_recap",
                          name: "Friday Recap Digest",
                          prompt: "Compile shipped decisions into Memory.",
                          cron: "0 17 * * 5",
                          timezone: "Asia/Ho_Chi_Minh",
                          enabled: false,
                          editable: false,
                        },
                      ],
                    }}
                  />

                  <TaskMutationCard
                    payload={{
                      kind: "task_mutation",
                      version: 1,
                      action: "created",
                      id: "task/gallery",
                      path: "kg/entities/task/gallery.md",
                      workspace: "seed",
                      title: "Verify GenUI Gallery in 4 themes",
                      status: "open",
                      done: false,
                      priority: "medium",
                      due: "Dec 30",
                    }}
                  />

                  <NavigationActionCard
                    payload={{
                      kind: "ui_navigation",
                      version: 1,
                      target: "view",
                      view: "knowledge",
                      label: "Open Memory",
                      reason: "Review saved meeting briefs",
                    }}
                  />

                  <HitlQuestionCard
                    payload={{
                      kind: "hitl_question",
                      version: 1,
                      question: "Which follow-up should we tackle after the gallery?",
                      context: "Sample HITL prompt — selecting an option logs the answer above.",
                      mode: "single",
                      allow_custom: true,
                      options: [
                        { id: "opt-1", label: "Upgrade QuestionDock", description: "Persist draft choices across sessions" },
                        { id: "opt-2", label: "Auto figure carousels", description: "Group consecutive meeting screenshots" },
                        { id: "opt-3", label: "Live-refresh embeds", description: "Sync meeting/task status in place" },
                      ],
                    }}
                    hitlCtxOverride={{
                      isLatestAgentTurn: true,
                      onAnswer: (answer) => {
                        setLastEvent(`hitl-answer "${answer}"`);
                        return true;
                      },
                    }}
                  />
                </div>
              </section>
            )}

            {show("viz") && (
              <section className={styles.section} aria-label="Visualization cards">
                <div className={styles.sectionHead}>
                  <h2 className={styles.sectionTitle}>Visualization Cards</h2>
                  <p className={styles.sectionDesc}>KPI grid (standalone + embedded), Table facets, Stacked Bar, Line, Grouped Bar, Progress Ring &amp; Donut</p>
                </div>
                <div className={styles.stack}>
                  <KpiGridCard
                    payload={{
                      kind: "viz_kpi",
                      version: 1,
                      title: "Weekly Snapshot",
                      items: [
                        { label: "Meetings", value: "14", delta: "+22%", tone: "positive" },
                        { label: "Action items", value: "28", delta: "82% done", tone: "neutral" },
                        { label: "Overdue", value: "2", delta: "-1", tone: "warn" },
                      ],
                    }}
                  />

                  <div className={`${styles.proseCard} ${styles.proseCardCompact}`}>
                    <KpiGridCard
                      embedded
                      payload={{
                        kind: "viz_kpi",
                        version: 1,
                        title: "Embedded Hairline KPI",
                        items: [
                          { label: "Pass rate", value: "100%", tone: "positive" },
                          { label: "Avg latency", value: "1.4s", tone: "neutral" },
                          { label: "Gates green", value: "14/14", tone: "positive" },
                        ],
                      }}
                    />
                  </div>

                  <ComparisonTableCard
                    payload={{
                      kind: "viz_table",
                      version: 1,
                      title: "Surface Audit",
                      columns: [
                        { key: "surface", label: "Surface", align: "left", kind: "text" },
                        { key: "status", label: "Status", align: "left", kind: "badge" },
                        { key: "coverage", label: "Coverage", align: "right", kind: "number" },
                      ],
                      rows: [
                        [{ text: "Ask Tina" }, { text: "Ready", tone: "accent" }, { text: "96%" }],
                        [{ text: "Meeting Side Panel" }, { text: "Ready", tone: "accent" }, { text: "92%" }],
                        [{ text: "Memory Copilot" }, { text: "In review", tone: "warn" }, { text: "78%" }],
                        [{ text: "Brief Assistant" }, { text: "Ready", tone: "accent" }, { text: "88%" }],
                      ],
                    }}
                  />

                  <ChartCard
                    payload={{
                      kind: "viz_chart",
                      version: 1,
                      title: "Task Throughput (Stacked)",
                      chart_type: "stacked_bar",
                      categories: ["W1", "W2", "W3", "W4"],
                      series: [
                        { name: "Done", values: [6, 9, 8, 12], tone: "mint" },
                        { name: "Open", values: [4, 3, 2, 2], tone: "sky" },
                      ],
                      unit: "tasks",
                    }}
                  />

                  <ChartCard
                    payload={{
                      kind: "viz_chart",
                      version: 1,
                      title: "Multi-Series Activity (Line)",
                      chart_type: "line",
                      categories: ["Mon", "Tue", "Wed", "Thu", "Fri"],
                      series: [
                        { name: "Meetings", values: [2, 4, 3, 5, 4], tone: "mint" },
                        { name: "Notes", values: [3, 3, 5, 4, 6], tone: "indigo" },
                      ],
                    }}
                  />

                  <ChartCard
                    payload={{
                      kind: "viz_chart",
                      version: 1,
                      title: "Sprint Completion (Ring)",
                      chart_type: "progress_ring",
                      categories: ["UI Polish", "A11y", "Tests"],
                      series: [{ name: "Done", values: [92, 86, 100], tone: "mint" }],
                      unit: "%",
                    }}
                  />

                  <ChartCard
                    payload={{
                      kind: "viz_chart",
                      version: 1,
                      title: "Meeting Platforms (Donut)",
                      chart_type: "donut",
                      categories: ["Google Meet", "Zoom", "Teams"],
                      series: [{ name: "Calls", values: [18, 9, 6] }],
                      unit: "calls",
                    }}
                  />
                </div>
              </section>
            )}

            {show("openui") && (
              <section className={styles.section} aria-label="OpenUI Canvas">
                <div className={styles.sectionHead}>
                  <h2 className={styles.sectionTitle}>OpenUI Canvas</h2>
                  <p className={styles.sectionDesc}>Underline Tabs, numeric + short-word badges, CompareCards, Timeline &amp; Callout</p>
                </div>
                <div className="tina-web-agent-prose">
                  <ChatMarkdown>{OPENUI_SAMPLE}</ChatMarkdown>
                </div>
              </section>
            )}

            {show("plans") && (
              <section className={styles.section} aria-label="Execution plans and commit cards">
                <div className={styles.sectionHead}>
                  <h2 className={styles.sectionTitle}>Execution Plans &amp; Commit Card</h2>
                  <p className={styles.sectionDesc}>Done, Running, and Error states (light-mode #b91c1c check) + workspace commit summary</p>
                </div>
                <div className={styles.stack}>
                  <ExecutionPlanCard
                    userPrompt="Check workspace status and summarize changes"
                    hasAnswerText
                    toolSteps={[
                      { callId: "p-1", tool: "list_meetings", status: "done" },
                      { callId: "p-2", tool: "get_meeting_summary", status: "done" },
                    ]}
                  />
                  <ExecutionPlanCard
                    streaming
                    userPrompt="/research Compare OpenResearch inline tags with OpenUI"
                    research
                    toolSteps={[
                      { callId: "p-3", tool: "reach_web_search", status: "done" },
                      { callId: "p-4", tool: "reach_web_read", status: "running" },
                    ]}
                  />
                  <ExecutionPlanCard
                    hasError
                    userPrompt="Update blocked task in read-only workspace"
                    toolSteps={[
                      { callId: "p-5", tool: "list_tasks", status: "done" },
                      { callId: "p-6", tool: "update_task", status: "error" },
                    ]}
                  />
                  <WorkspaceCommitCard
                    commit="537b7288"
                    slug="team-alpha"
                    summaryLabel="Sample workspace commit"
                    toolSteps={[
                      { callId: "c-1", tool: "create_wiki", status: "done", args: { path: "notes/genui-gallery.md" } },
                      { callId: "c-2", tool: "create_task", status: "done", args: { path: "kg/entities/task/audit-light-mode.md" } },
                    ]}
                  />
                </div>
              </section>
            )}
          </div>
        </ToolCardDensityContext.Provider>
      </main>
    </div>
  );
}
