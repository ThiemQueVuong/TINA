"use client";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Collapsible } from "@base-ui/react/collapsible";
import { Popover } from "@base-ui/react/popover";
import { DiffWords } from "react-diff-components";
import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  FileText,
  Globe,
  Hash,
  HelpCircle,
  KanbanSquare,
  Lightbulb,
  Link2,
  List,
  Layers,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  SquareCheck,
  X,
} from "lucide-react";
import { Select, type SelectOption } from "../ui-kit/Select";
import { LiveMeetingState } from "./LiveMeetingState";
import {
  describeFreshnessError,
  LIVE_ASSIST_COPY,
  liveAssistDetailLabel,
  liveAssistStatusLabel,
  liveAssistTypeLabel,
  type LiveAssistLocale,
} from "./liveAssistCopy";
import {
  LiveLookupTray,
  sanitizeLookupUrl,
  type LiveLookupEntry,
  type WebLookupPreviewState,
} from "../web/LiveLookupTray";
import styles from "./liveAssistRunningView.module.css";
import {
  getSuggestionKind,
  type LiveMeetingItem,
  type LiveMeetingStateSnapshot,
  type PlannedLiveAssistDraft,
} from "./liveMeetingStateApi";

const agendaStatuses = ["pending", "in_progress", "completed", "deferred", "uncertain"];

function SummaryIcon({
  size = 14,
  strokeWidth = 1.9,
  className,
}: {
  size?: number;
  strokeWidth?: number;
  className?: string;
}) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className ? `lucide lucide-summary ${className}` : "lucide lucide-summary"}
      aria-hidden="true"
    >
      <path d="M15 4H7" />
      <path d="m18 16 3 3-3 3" />
      <path d="M3 4v13a2 2 0 0 0 2 2h16" />
      <path d="M7 14h7" />
      <path d="M7 9h12" />
    </svg>
  );
}
const AGENDA_STATUS_OPTIONS: ReadonlyArray<SelectOption> = agendaStatuses.map((status) => ({
  value: status,
  label: status.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase()),
}));

const itemStatuses: Record<string, string[]> = {
  question: ["open", "answered", "deferred", "withdrawn"],
  task: ["proposed", "accepted", "in_progress", "blocked", "completed", "cancelled", "uncertain"],
  conclusion: ["proposed", "tentative", "agreed", "contested", "unresolved", "deferred", "superseded"],
  decision: ["proposed", "tentative", "agreed", "contested", "unresolved", "deferred", "superseded"],
};

export type LiveAssistTypeCategory = "all" | "decisions" | "tasks" | "questions" | "suggestions" | "claims" | "topics";

type QuickAddKind = "agenda" | "task" | "question" | "decision";

const QUICK_ADD_KINDS: ReadonlyArray<{ id: QuickAddKind; label: string; placeholder: string }> = [
  { id: "agenda", label: "Agenda", placeholder: "Add an agenda item" },
  { id: "task", label: "Task", placeholder: "Add an action item" },
  { id: "question", label: "Question", placeholder: "Add an open question" },
  { id: "decision", label: "Decision", placeholder: "Record a decision" },
];

type ProposalEntry = NonNullable<LiveMeetingStateSnapshot["proposals"]>[number];
type LinkEntry = NonNullable<LiveMeetingStateSnapshot["links"]>[number];

interface ItemRelationPill {
  key: string;
  targetId: string;
  label: string;
  targetText: string;
  tone: "warn" | "done" | "neutral";
}

export interface PromoteTaskPayload {
  assignee?: string;
  due?: string;
  segmentId?: string;
}

const TYPE_CATEGORY_ORDER: ReadonlyArray<{
  id: Exclude<LiveAssistTypeCategory, "all">;
  label: string;
  bucketTitle: string;
}> = [
  { id: "decisions", label: "Decisions", bucketTitle: "Decisions & conclusions" },
  { id: "tasks", label: "Tasks", bucketTitle: "Tasks & commitments" },
  { id: "questions", label: "Questions", bucketTitle: "Questions" },
  { id: "suggestions", label: "Suggestions", bucketTitle: "Suggestions" },
  { id: "claims", label: "Claims", bucketTitle: "Claims & context" },
  { id: "topics", label: "Topics", bucketTitle: "Topics" },
];

export function itemTypeCategory(type: string): Exclude<LiveAssistTypeCategory, "all"> {
  if (type === "decision" || type === "conclusion" || type === "agreement") return "decisions";
  if (type === "task" || type === "commitment") return "tasks";
  if (type === "question") return "questions";
  if (type === "suggestion") return "suggestions";
  if (type === "topic") return "topics";
  return "claims";
}

export function normalizeTaskTextKey(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function extractTaskMeta(item: LiveMeetingItem): PromoteTaskPayload {
  const details = item.details || {};
  const rawAssignee = details.assignees_text ?? details.owner;
  const assignee = Array.isArray(rawAssignee)
    ? rawAssignee.map((v) => String(v).trim()).find(Boolean)
    : typeof rawAssignee === "string" && rawAssignee.trim()
      ? rawAssignee.trim()
      : undefined;
  const rawDue = details.deadline_date ?? details.deadline_text ?? details.due;
  const due = Array.isArray(rawDue)
    ? rawDue.map((v) => String(v).trim()).find(Boolean)
    : typeof rawDue === "string" && rawDue.trim()
      ? rawDue.trim()
      : undefined;
  const segmentId = item.evidence?.find((ev) => Boolean(ev.segment_id))?.segment_id;
  return {
    ...(assignee ? { assignee } : {}),
    ...(due ? { due } : {}),
    ...(segmentId ? { segmentId } : {}),
  };
}

function relationLabel(kind: string, direction: "out" | "in"): { label: string; tone: "warn" | "done" | "neutral" } {
  const k = kind.toLowerCase();
  if (k === "contradicts") return { label: direction === "out" ? "Contradicts" : "Contradicted by", tone: "warn" };
  if (k === "answers") return { label: direction === "out" ? "Answers" : "Answered by", tone: "done" };
  if (k === "supports") return { label: direction === "out" ? "Supports" : "Supported by", tone: "done" };
  if (k === "clarifies") return { label: direction === "out" ? "Clarifies" : "Clarified by", tone: "neutral" };
  if (k === "depends_on") return { label: direction === "out" ? "Depends on" : "Blocks", tone: "warn" };
  if (k === "tests") return { label: direction === "out" ? "Tests" : "Tested by", tone: "neutral" };
  return { label: "Related", tone: "neutral" };
}

function withCurrentStatusOption(
  options: ReadonlyArray<SelectOption>,
  current: string,
): ReadonlyArray<SelectOption> {
  if (!current || options.some((opt) => opt.value === current)) return options;
  return [{ value: current, label: titleCaseWord(current) }, ...options];
}

const HIDDEN_DETAIL_KEYS = new Set([
  "agenda_ids",
  "agenda_id",
  "topic_id",
  "suggestion_kind",
  "question_id",
  "claim_type",
  "source_status",
  "evidence_status",
  "item_id",
  "request_id",
  "segment_id",
]);

const RAW_ID_VALUE_RE = /^[0-9a-f]{24,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function titleCaseWord(raw: string): string {
  const spaced = raw.replaceAll("_", " ").trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : "";
}

const DETAIL_FIELD_LABELS: Record<string, string> = {
  assignees_text: "Assignee",
  assignee: "Assignee",
  owner: "Owner",
  deadline_text: "Due",
  deadline_date: "Due date",
  due: "Due",
  definition_of_done: "Done criteria",
  deliverables: "Deliverables",
  timezone: "Timezone",
  tags: "Tags",
};

function detailFieldLabel(key: string): string {
  return DETAIL_FIELD_LABELS[key.toLowerCase()] || titleCaseWord(key);
}

function formatEvidenceTimestamp(startMs?: number): string {
  if (typeof startMs !== "number" || !Number.isFinite(startMs) || startMs < 0) return "";
  if (startMs > 1e12) {
    return new Date(startMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  const totalSec = Math.floor(startMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function shortEvidenceLabel(evidence: NonNullable<LiveMeetingItem["evidence"]>[number]): string {
  if (evidence.document_id) {
    const raw = (evidence.path || "").split("/").filter(Boolean).pop() || "Source doc";
    return raw.length > 26 ? `${raw.slice(0, 23)}…` : raw;
  }
  const time = formatEvidenceTimestamp(evidence.start_ms);
  const speaker = (evidence.speaker_name || "").trim();
  if (speaker && time) return `${speaker} · ${time}`;
  if (speaker) return speaker;
  if (time) return time;
  return "Transcript";
}

function ItemTypeIcon({ type }: { type: string }) {
  const tone = itemTypeTone(type);
  if (type === "decision" || type === "conclusion" || type === "agreement") {
    return <CheckCircle2 size={14} strokeWidth={1.8} aria-hidden="true" className={styles.stateItemIcon} data-tone={tone} />;
  }
  if (type === "task" || type === "commitment") {
    return <SquareCheck size={14} strokeWidth={1.8} aria-hidden="true" className={styles.stateItemIcon} data-tone={tone} />;
  }
  if (type === "question") {
    return <HelpCircle size={14} strokeWidth={1.8} aria-hidden="true" className={styles.stateItemIcon} data-tone={tone} />;
  }
  if (type === "suggestion") {
    return <Sparkles size={14} strokeWidth={1.8} aria-hidden="true" className={styles.stateItemIcon} data-tone="suggestion" />;
  }
  if (type === "topic") {
    return <Hash size={13} strokeWidth={1.8} aria-hidden="true" className={styles.stateItemIcon} data-tone="neutral" />;
  }
  return <CircleDot size={13} strokeWidth={1.7} aria-hidden="true" className={styles.stateItemIcon} data-tone={tone} />;
}

function itemTypeTone(type: string): "claim" | "question" | "task" | "conclusion" | "neutral" {
  if (type === "claim" || type === "correction" || type === "answer") return "claim";
  if (type === "question") return "question";
  if (type === "task" || type === "commitment") return "task";
  if (type === "conclusion" || type === "decision" || type === "agreement") return "conclusion";
  return "neutral";
}

function itemStatusTone(status: string): "done" | "warn" | "active" | "neutral" {
  if (status === "agreed" || status === "completed" || status === "answered" || status === "accepted") return "done";
  if (status === "in_progress" || status === "open") return "active";
  if (status === "proposed" || status === "tentative" || status === "uncertain" || status === "blocked" || status === "contested") return "warn";
  return "neutral";
}

function filterDisplayDetails(details: LiveMeetingItem["details"]): Array<[string, string]> {
  if (!details) return [];
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(details)) {
    if (HIDDEN_DETAIL_KEYS.has(key.toLowerCase())) continue;
    if (Array.isArray(value)) {
      const cleanParts = value
        .filter((entry) => entry !== null && entry !== undefined && typeof entry !== "object")
        .map((entry) => String(entry).trim())
        .filter((entry) => entry.length > 0 && !RAW_ID_VALUE_RE.test(entry));
      if (!cleanParts.length) continue;
      out.push([key, cleanParts.join(", ")]);
      continue;
    }
    if (value === null || value === undefined || typeof value === "object") continue;
    const trimmed = String(value).trim();
    if (!trimmed || RAW_ID_VALUE_RE.test(trimmed)) continue;
    out.push([key, trimmed]);
  }
  return out;
}

export function linkedAgendaIds(item: LiveMeetingItem, byId: Map<string, LiveMeetingItem>, seen = new Set<string>()): string[] {
  if (seen.has(item.id)) return [];
  seen.add(item.id);
  if (Array.isArray(item.details?.agenda_ids)) {
    return [...new Set(item.details.agenda_ids)].filter((id) => byId.get(id)?.type === "agenda");
  }
  const raw = item.details?.agenda_ids ?? item.details?.agenda_id;
  const ids = new Set(Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : []);
  for (const ref of [item.details?.topic_id, item.details?.question_id]) {
    if (typeof ref !== "string") continue;
    const related = byId.get(ref);
    if (related) linkedAgendaIds(related, byId, seen).forEach((id) => ids.add(id));
  }
  return [...ids].filter((id) => byId.get(id)?.type === "agenda");
}

function topicFor(item: LiveMeetingItem, byId: Map<string, LiveMeetingItem>): string | null {
  if (typeof item.details?.topic_id === "string") return item.details.topic_id;
  const questionId = item.details?.question_id;
  const question = typeof questionId === "string" ? byId.get(questionId) : undefined;
  return typeof question?.details?.topic_id === "string" ? question.details.topic_id : null;
}

function itemMatchesText(item: LiveMeetingItem, query: string): boolean {
  if (!query) return true;
  const details = Object.values(item.details || {}).flatMap((value) => (Array.isArray(value) ? value : [value])).join(" ");
  const evidence = (item.evidence || []).map((source) => [source.quote, source.path, source.speaker_name].join(" ")).join(" ");
  return [item.type, item.text, item.status, details, evidence].join(" ").toLocaleLowerCase().includes(query);
}

function needsReview(item: LiveMeetingItem, state: LiveMeetingStateSnapshot): boolean {
  return item.stale || item.details?.source_status === "stale" || (state.proposals || []).some((proposal) => proposal.item_id === item.id);
}

const LIFECYCLE_ITEM_TYPES = new Set(["task", "commitment", "question", "decision", "conclusion", "agreement"]);

function isOpenItem(item: LiveMeetingItem): boolean {
  if (!LIFECYCLE_ITEM_TYPES.has(item.type)) return false;
  return ["open", "proposed", "in_progress", "blocked", "uncertain", "tentative"].includes(item.status);
}

function relativeSyncTime(timestamp: number | null, now: number, locale: LiveAssistLocale): string {
  if (!timestamp) return locale === "vi" ? "Chờ đồng bộ đầu tiên" : "Waiting for first sync";
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 5) return locale === "vi" ? "Vừa đồng bộ" : "Synced just now";
  if (seconds < 60) return locale === "vi" ? `Đồng bộ ${seconds} giây trước` : `Synced ${seconds}s ago`;
  const mins = Math.floor(seconds / 60);
  return locale === "vi" ? `Đồng bộ ${mins} phút trước` : `Synced ${mins}m ago`;
}

function evidenceStableKey(evidence: NonNullable<LiveMeetingItem["evidence"]>[number], index: number): string {
  if (evidence.document_id) return `doc:${evidence.document_id}:${evidence.path || ""}:${index}`;
  if (evidence.segment_id) return `seg:${evidence.segment_id}`;
  return `src:${evidence.speaker_name || ""}:${evidence.start_ms ?? ""}:${evidence.quote.slice(0, 32)}:${index}`;
}

function describeProposalChanges(
  proposal: ProposalEntry,
  currentItem?: { text?: string; status?: string; type?: string },
): { changes: string[]; showText: boolean; diffFrom: string | null } {
  const changes: string[] = [];
  if (proposal.patch.withdrawn === true) {
    changes.push("Withdraw item");
  }
  if (proposal.patch.type && proposal.patch.type !== currentItem?.type) {
    changes.push(`Type → ${titleCaseWord(proposal.patch.type)}`);
  }
  if (proposal.patch.status && proposal.patch.status !== currentItem?.status) {
    changes.push(`Status → ${titleCaseWord(proposal.patch.status)}`);
  }
  if (proposal.patch.details) {
    for (const [key, value] of filterDisplayDetails(proposal.patch.details)) {
      changes.push(`${detailFieldLabel(key)}: ${value}`);
    }
  }
  const proposedText = (proposal.patch.text || "").trim();
  const currentText = (currentItem?.text || "").trim();
  const textChanged = Boolean(proposedText && proposedText !== currentText);
  return {
    changes,
    showText: Boolean(proposedText) && (textChanged || changes.length === 0),
    diffFrom: currentText && textChanged ? currentText : null,
  };
}

function ProposalCallout({
  proposals,
  currentItem,
  currentTextByItemId,
  locale,
  busy,
  canVote,
  label,
  onVote,
}: {
  proposals: ProposalEntry[];
  currentItem?: { text?: string; status?: string; type?: string };
  currentTextByItemId?: Record<string, string>;
  locale: LiveAssistLocale;
  busy: boolean;
  canVote: boolean;
  label?: string;
  onVote: (proposalId: string, approve: boolean) => void;
}) {
  if (!proposals.length) return null;
  const copy = LIVE_ASSIST_COPY[locale];
  return (
    <div className={styles.proposalList} role="region" aria-label={label || "Pending AI update proposals"}>
      {proposals.map((proposal) => {
        const baselineItem =
          currentTextByItemId && Object.prototype.hasOwnProperty.call(currentTextByItemId, proposal.item_id)
            ? { ...currentItem, text: currentTextByItemId[proposal.item_id] }
            : currentItem;
        const { changes, showText, diffFrom } = describeProposalChanges(proposal, baselineItem);
        const heading =
          proposal.item_id === "summary-current"
            ? "Proposed discussion summary update"
            : proposal.item_id === "summary-meeting"
              ? "Proposed meeting summary update"
              : proposal.item_id === "goal"
                ? "Proposed meeting goal update"
                : "Proposed AI update";
        return (
          <div key={proposal.id} className={styles.proposalCallout}>
            <div className={styles.proposalCopy}>
              <span className={styles.proposalHeading}>
                <AlertTriangle size={12} strokeWidth={2} aria-hidden="true" />
                <span>{heading}</span>
              </span>
              {changes.length > 0 && (
                <div className={styles.proposalDiffRow}>
                  {changes.map((change) => (
                    <span key={change} className={styles.proposalDiffChip}>
                      {change}
                    </span>
                  ))}
                </div>
              )}
              {showText &&
                (diffFrom ? (
                  <p className={styles.proposalText}>
                    <DiffWords
                      from={diffFrom}
                      to={(proposal.patch.text || "").trim()}
                      unstyled
                      classNames={{
                        root: styles.proposalDiffProse,
                        equal: styles.proposalDiffEqual,
                      }}
                      srLabelAdded={false}
                      srLabelRemoved={false}
                      renderAdded={(value, part) => (
                        <ins key={part.key} className={styles.proposalDiffAdded}>
                          <span className={styles.srOnly}>{copy.diffAddedSr}</span>
                          {value}
                        </ins>
                      )}
                      renderRemoved={(value, part) => (
                        <del key={part.key} className={styles.proposalDiffRemoved}>
                          <span className={styles.srOnly}>{copy.diffRemovedSr}</span>
                          {value}
                        </del>
                      )}
                    />
                  </p>
                ) : (
                  <p className={styles.proposalText}>{proposal.patch.text}</p>
                ))}
              {proposal.roster_changed && (
                <p className={styles.proposalNote} role="status">
                  Voting authorization changed; removed participants no longer count.
                </p>
              )}
            </div>
            {canVote && (
              <div className={styles.proposalActions}>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onVote(proposal.id, true)}
                  className={`${styles.proposalBtn} ${styles.proposalBtnApprove}`}
                >
                  <Check size={12} strokeWidth={2.2} aria-hidden="true" />
                  <span>Approve</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onVote(proposal.id, false)}
                  className={styles.proposalBtn}
                >
                  <X size={12} strokeWidth={2} aria-hidden="true" />
                  <span>Reject</span>
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function EvidencePreview({
  item,
  locale,
  onJumpToSource,
  trailingActions,
}: {
  item: LiveMeetingItem;
  locale: LiveAssistLocale;
  onJumpToSource?: (target: { segmentId?: string; startMs?: number }) => void;
  trailingActions?: ReactNode;
}) {
  const copy = LIVE_ASSIST_COPY[locale];
  const idPrefix = useId();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [inWeb, setInWeb] = useState(false);
  const [openTriggerId, setOpenTriggerId] = useState<string | null>(null);
  const [carouselIdx, setCarouselIdx] = useState(0);
  const sources = item.evidence || [];
  const hasSources = sources.length > 0;
  useEffect(() => {
    if (!hasSources) return;
    setInWeb(Boolean(wrapperRef.current?.closest(".tina-web")));
  }, [hasSources]);
  if (!hasSources) return trailingActions ? <>{trailingActions}</> : null;

  const keyed = sources.map((evidence, index) => ({
    evidence,
    index,
    key: evidenceStableKey(evidence, index),
    triggerId: `${idPrefix}-cite-${index}`,
  }));

  const anchorEntry =
    openTriggerId !== null ? keyed.find((entry) => entry.triggerId === openTriggerId) ?? null : null;
  const isOpen = anchorEntry !== null;
  const safeCarouselIdx =
    keyed.length > 0 ? ((carouselIdx % keyed.length) + keyed.length) % keyed.length : 0;
  const activeEntry = isOpen ? keyed[safeCarouselIdx] ?? anchorEntry : null;
  const active = activeEntry?.evidence ?? null;
  const validStartMs =
    active && typeof active.start_ms === "number" && Number.isFinite(active.start_ms) && active.start_ms >= 0
      ? active.start_ms
      : undefined;
  const activeCanJump = Boolean(
    active &&
      !active.document_id &&
      onJumpToSource &&
      (active.segment_id || validStartMs !== undefined),
  );
  const activeDocPath = (active?.path || "").trim();

  const stepCitation = (delta: number) => {
    if (keyed.length <= 1) return;
    setCarouselIdx((cur) => ((cur + delta) % keyed.length + keyed.length) % keyed.length);
  };

  return (
    <div ref={wrapperRef} className={styles.citedBlock} aria-label="Evidence citations">
      <Popover.Root
        open={isOpen}
        triggerId={anchorEntry?.triggerId ?? null}
        onOpenChange={(nextOpen, eventDetails) => {
          if (nextOpen) {
            setInWeb(Boolean(wrapperRef.current?.closest(".tina-web")));
            const triggerEl = eventDetails.trigger;
            const matched =
              (triggerEl ? keyed.find((entry) => entry.triggerId === triggerEl.id) : undefined) ?? keyed[0];
            if (matched) {
              setOpenTriggerId(matched.triggerId);
              setCarouselIdx(matched.index);
            }
            return;
          }
          setOpenTriggerId(null);
        }}
      >
        <div className={styles.citedChipRow}>
          {keyed.map(({ evidence, index, key, triggerId }) => {
            const isChipActive = anchorEntry?.triggerId === triggerId;
            const isDoc = Boolean(evidence.document_id);
            return (
              <Popover.Trigger
                key={key}
                id={triggerId}
                openOnHover
                delay={160}
                closeDelay={120}
                render={
                  <button
                    type="button"
                    className={styles.citedChip}
                    data-active={isChipActive ? "true" : undefined}
                  >
                    <span className={styles.citedIndex}>{index + 1}</span>
                    {isDoc ? (
                      <FileText size={11} strokeWidth={1.8} className={styles.citedIcon} aria-hidden="true" />
                    ) : (
                      <MessageSquare size={11} strokeWidth={1.8} className={styles.citedIcon} aria-hidden="true" />
                    )}
                    <span className={styles.citedLabel}>{shortEvidenceLabel(evidence)}</span>
                  </button>
                }
              />
            );
          })}
          {trailingActions}
        </div>

        <Popover.Portal>
          <Popover.Positioner
            side="top"
            align="start"
            sideOffset={6}
            collisionPadding={12}
            className={inWeb ? `${styles.citedPreviewPositioner} tina-web-portal` : styles.citedPreviewPositioner}
          >
            <Popover.Popup
              className={styles.citedPreviewPopup}
              aria-label={
                activeEntry
                  ? `${copy.citationLabel(activeEntry.index + 1, keyed.length)} for ${item.text.slice(0, 48)}`
                  : "Citation preview"
              }
            >
              {active && activeEntry && (
                <>
                  <div className={styles.citedPreviewHead}>
                    {active.document_id ? (
                      activeDocPath ? (
                        <a
                          href={`/api/workspace/file?path=${encodeURIComponent(activeDocPath)}&slug=${encodeURIComponent(active.workspace_id || "")}`}
                          target="_blank"
                          rel="noreferrer"
                          className={styles.evidenceLink}
                        >
                          {activeDocPath}
                        </a>
                      ) : (
                        <span className={styles.citedSourceMeta}>{copy.sourceDoc}</span>
                      )
                    ) : (
                      <span className={styles.citedSourceMeta}>
                        <span>{active.speaker_name || "Transcript source"}</span>
                        {formatEvidenceTimestamp(validStartMs) && (
                          <span className={styles.citedSourceTime}>{formatEvidenceTimestamp(validStartMs)}</span>
                        )}
                      </span>
                    )}
                    <div className={styles.citedPreviewActions}>
                      {keyed.length > 1 && (
                        <div className={styles.citedPreviewNav} role="group" aria-label="Citation navigation">
                          <button
                            type="button"
                            className={styles.citedPreviewNavBtn}
                            aria-label={copy.prevCitation}
                            onClick={() => stepCitation(-1)}
                          >
                            <ChevronLeft size={12} strokeWidth={2} aria-hidden="true" />
                          </button>
                          <span className={styles.citedPreviewCount}>
                            {activeEntry.index + 1}/{keyed.length}
                          </span>
                          <button
                            type="button"
                            className={styles.citedPreviewNavBtn}
                            aria-label={copy.nextCitation}
                            onClick={() => stepCitation(1)}
                          >
                            <ChevronRight size={12} strokeWidth={2} aria-hidden="true" />
                          </button>
                        </div>
                      )}
                      {activeCanJump && (
                        <button
                          type="button"
                          className={styles.citedJumpBtn}
                          onClick={() => {
                            onJumpToSource?.({
                              segmentId: active.segment_id || undefined,
                              startMs: validStartMs,
                            });
                            setOpenTriggerId(null);
                          }}
                        >
                          <Play size={10} strokeWidth={2.2} aria-hidden="true" />
                          <span>{copy.jump}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <blockquote className={styles.evidenceQuote}>{active.quote}</blockquote>
                </>
              )}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}

function StateItem({
  item,
  locale,
  busy,
  readonly,
  canVote,
  researchAvailable,
  meetingsOnly,
  proposals,
  relations,
  highlighted,
  onTasksBoard,
  boardTaskKey,
  promotingToBoard,
  anyPromotingToBoard,
  onAction,
  onPromoteTaskToBoard,
  onOpenBoardTask,
  onLookupInternal,
  onOpenWebLookup,
  onAskSuggestion,
  onJumpToSource,
  onFocusItem,
  registerWebLookupTrigger,
}: {
  item: LiveMeetingItem;
  locale: LiveAssistLocale;
  busy: boolean;
  readonly: boolean;
  canVote: boolean;
  researchAvailable: boolean;
  meetingsOnly: boolean;
  proposals: ProposalEntry[];
  relations: ItemRelationPill[];
  highlighted: boolean;
  onTasksBoard: boolean;
  boardTaskKey?: string | null;
  promotingToBoard: boolean;
  anyPromotingToBoard: boolean;
  onAction: (action: string, payload: unknown) => Promise<boolean>;
  onPromoteTaskToBoard?: (item: LiveMeetingItem, meta: PromoteTaskPayload) => Promise<boolean>;
  onOpenBoardTask?: (taskKey?: string) => void;
  onLookupInternal?: (item: LiveMeetingItem) => void;
  onOpenWebLookup?: (item: LiveMeetingItem) => void;
  onAskSuggestion?: (item: LiveMeetingItem, kind: "stall" | "angle") => void;
  onJumpToSource?: (target: { segmentId?: string; startMs?: number }) => void;
  onFocusItem?: (itemId: string) => void;
  registerWebLookupTrigger?: (itemId: string, node: HTMLButtonElement | null) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(item.text);
  const [showAllRelations, setShowAllRelations] = useState(false);
  useEffect(() => {
    if (!editing) setText(item.text);
  }, [item.text, editing]);
  useEffect(() => {
    if (readonly || item.stale) {
      setEditing(false);
      setText(item.text);
    }
  }, [readonly, item.stale, item.text]);
  const copy = LIVE_ASSIST_COPY[locale];
  const statuses = itemStatuses[item.type];
  const statusOptions: ReadonlyArray<SelectOption> | undefined = statuses
    ? withCurrentStatusOption(
        statuses.map((s) => ({ value: s, label: liveAssistStatusLabel(s, locale) })),
        item.status,
      )
    : undefined;
  const visibleDetails = filterDisplayDetails(item.details);
  const suggestionKind = getSuggestionKind(item);
  const isDismissed = item.status === "withdrawn" || item.status === "cancelled";
  const dismissPatch: { status?: string; withdrawn?: boolean } | null =
    !readonly && !item.stale && !isDismissed
      ? item.type === "question" && item.status !== "answered"
        ? { status: "withdrawn" }
        : item.type === "task" && item.status !== "completed"
          ? { status: "cancelled" }
          : item.type === "claim" || item.type === "suggestion"
            ? { withdrawn: true }
            : null
      : null;
  const showInternalLookup =
    !meetingsOnly &&
    !item.stale &&
    !isDismissed &&
    Boolean(onLookupInternal) &&
    ((item.type === "question" && item.status === "open") || suggestionKind === "research");
  const showWebLookup =
    !meetingsOnly &&
    !item.stale &&
    !isDismissed &&
    researchAvailable &&
    Boolean(onOpenWebLookup) &&
    suggestionKind === "research";
  const showStallAction =
    !meetingsOnly && !item.stale && !isDismissed && Boolean(onAskSuggestion) && suggestionKind === "stall";
  const showAngleAction =
    !meetingsOnly && !item.stale && !isDismissed && Boolean(onAskSuggestion) && suggestionKind === "angle";
  const showMarkAnswered =
    !readonly && !item.stale && item.type === "question" && item.status === "open";
  const showPromoteTask =
    !meetingsOnly &&
    !item.stale &&
    (item.type === "task" || item.type === "commitment") &&
    (onTasksBoard ? Boolean(onPromoteTaskToBoard || onOpenBoardTask) : !isDismissed && Boolean(onPromoteTaskToBoard));
  const hasQuickActions =
    showInternalLookup ||
    showWebLookup ||
    showStallAction ||
    showAngleAction ||
    showMarkAnswered ||
    showPromoteTask;

  const visibleRelations = showAllRelations ? relations : relations.slice(0, 3);
  const hiddenRelationsCount = Math.max(0, relations.length - visibleRelations.length);

  const cancel = () => {
    setText(item.text);
    setEditing(false);
  };

  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (readonly || item.stale) {
      cancel();
      return;
    }
    const clean = text.trim();
    if (!clean || clean === item.text.trim()) {
      cancel();
      return;
    }
    if (await onAction("edit", { id: item.id, expected_revision: item.revision, patch: { text: clean } })) {
      setEditing(false);
    }
  };

  return (
    <article
      className={styles.stateItem}
      data-item-id={item.id}
      data-highlighted={highlighted ? "true" : undefined}
      data-dismissed={isDismissed ? "true" : undefined}
    >
      <div className={styles.stateItemRow}>
        <ItemTypeIcon type={item.type} />
        <div className={styles.stateItemBody}>
          <div className={styles.stateItemBadges}>
            <span className={styles.typeBadge} data-tone={itemTypeTone(item.type)}>
              {liveAssistTypeLabel(item.type, locale)}
            </span>
            {!statusOptions && item.status && item.status !== "proposed" && (
              <span className={styles.statusBadge} data-tone={itemStatusTone(item.status)}>
                {liveAssistStatusLabel(item.status, locale)}
              </span>
            )}
            {item.provisional && !item.stale && (
              <span className={styles.groundBadge} data-tone="draft">
                <span>{copy.draft}</span>
              </span>
            )}
            {item.stale && (
              <span className={styles.groundBadge} data-tone="stale">
                <AlertTriangle size={10.5} strokeWidth={2} aria-hidden="true" />
                <span>{copy.stale}</span>
              </span>
            )}
            {proposals.length > 0 && (
              <span className={styles.groundBadge} data-tone="stale">
                <AlertTriangle size={10.5} strokeWidth={2} aria-hidden="true" />
                <span>{copy.approvalNeeded}</span>
              </span>
            )}
          </div>
          {editing && !readonly && !item.stale ? (
            <form className={styles.stateItemEditForm} onSubmit={(event) => void save(event)}>
              <input
                autoFocus
                aria-label={`Edit ${item.type} text`}
                value={text}
                maxLength={2000}
                disabled={busy}
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    cancel();
                  }
                }}
                className={styles.textInput}
              />
              <button
                type="submit"
                disabled={busy || !text.trim()}
                className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
              >
                Save
              </button>
              <button type="button" disabled={busy} onClick={cancel} className={styles.actionBtn}>
                Cancel
              </button>
            </form>
          ) : (
            <p className={styles.stateItemText}>{item.text}</p>
          )}
          {visibleDetails.length > 0 && (
            <div className={styles.stateItemDetailRow}>
              {visibleDetails.map(([key, value]) => (
                <span key={key} className={styles.stateItemDetailChip}>
                  <span className={styles.stateItemDetailKey}>{liveAssistDetailLabel(key, locale)}:</span>{" "}
                  <span>{value}</span>
                </span>
              ))}
            </div>
          )}
          {visibleRelations.length > 0 && (
            <div className={styles.relationRow} role="group" aria-label="Related meeting items">
              {visibleRelations.map((rel) => (
                <button
                  key={rel.key}
                  type="button"
                  className={styles.relationPill}
                  data-tone={rel.tone}
                  title={`${rel.label}: ${rel.targetText}`}
                  onClick={() => onFocusItem?.(rel.targetId)}
                >
                  <Link2 size={10.5} strokeWidth={1.9} aria-hidden="true" className={styles.relationIcon} />
                  <span className={styles.relationKind}>{rel.label}</span>
                  <span className={styles.relationTarget}>{rel.targetText}</span>
                  <ArrowUpRight size={10.5} strokeWidth={1.9} aria-hidden="true" className={styles.relationJumpIcon} />
                </button>
              ))}
              {hiddenRelationsCount > 0 && (
                <button
                  type="button"
                  className={styles.relationMoreBtn}
                  onClick={() => setShowAllRelations(true)}
                >
                  +{hiddenRelationsCount} more
                </button>
              )}
            </div>
          )}
          <ProposalCallout
            proposals={proposals}
            currentItem={{ text: item.text, status: item.status, type: item.type }}
            locale={locale}
            busy={busy}
            canVote={canVote}
            onVote={(proposalId, approve) => void onAction("vote", { id: proposalId, approve })}
          />
          <EvidencePreview
            item={item}
            locale={locale}
            onJumpToSource={onJumpToSource}
            trailingActions={
              hasQuickActions ? (
                <div className={styles.stateItemQuickActions} role="group" aria-label="Quick actions">
                  {showInternalLookup && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onLookupInternal?.(item)}
                      className={styles.quickActionChip}
                    >
                      <BookOpen size={11} strokeWidth={1.8} aria-hidden="true" />
                      <span>{copy.checkWikiTasks}</span>
                    </button>
                  )}
                  {showWebLookup && (
                    <button
                      ref={(node) => registerWebLookupTrigger?.(item.id, node)}
                      type="button"
                      disabled={busy}
                      onClick={() => onOpenWebLookup?.(item)}
                      className={styles.quickActionChip}
                    >
                      <Globe size={11} strokeWidth={1.8} aria-hidden="true" />
                      <span>{copy.webLookup}</span>
                    </button>
                  )}
                  {showMarkAnswered && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void onAction("edit", {
                          id: item.id,
                          expected_revision: item.revision,
                          patch: { status: "answered" },
                        })
                      }
                      className={`${styles.quickActionChip} ${styles.quickActionChipAccent}`}
                    >
                      <CheckCircle2 size={11} strokeWidth={1.9} aria-hidden="true" />
                      <span>{copy.markAnswered}</span>
                    </button>
                  )}
                  {showPromoteTask &&
                    (onTasksBoard ? (
                      <button
                        type="button"
                        disabled={!onOpenBoardTask}
                        title={onOpenBoardTask ? "Open task on Tasks Board" : "Already on Tasks Board"}
                        onClick={() => onOpenBoardTask?.(boardTaskKey ?? undefined)}
                        className={`${styles.quickActionChip} ${styles.quickActionChipDone} ${
                          onOpenBoardTask ? styles.quickActionChipDoneInteractive : ""
                        }`}
                      >
                        <Check size={11} strokeWidth={2.2} aria-hidden="true" />
                        <span>{copy.onTasksBoard}</span>
                        {onOpenBoardTask && <ArrowUpRight size={11} strokeWidth={1.9} aria-hidden="true" />}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={busy || anyPromotingToBoard}
                        onClick={() => void onPromoteTaskToBoard?.(item, extractTaskMeta(item))}
                        className={`${styles.quickActionChip} ${styles.quickActionChipAccent}`}
                      >
                        <KanbanSquare size={11} strokeWidth={1.8} aria-hidden="true" />
                        <span>{promotingToBoard ? copy.adding : copy.addToTasksBoard}</span>
                      </button>
                    ))}
                  {showStallAction && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onAskSuggestion?.(item, "stall")}
                      className={styles.quickActionChip}
                    >
                      <Lightbulb size={11} strokeWidth={1.8} aria-hidden="true" />
                      <span>{copy.breakStall}</span>
                    </button>
                  )}
                  {showAngleAction && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onAskSuggestion?.(item, "angle")}
                      className={styles.quickActionChip}
                    >
                      <MessageSquare size={11} strokeWidth={1.8} aria-hidden="true" />
                      <span>{copy.askAngle}</span>
                    </button>
                  )}
                </div>
              ) : undefined
            }
          />
        </div>
        <div className={styles.stateItemControls}>
          {statusOptions &&
            (readonly || item.stale ? (
              <span
                className={styles.readonlyStatusPill}
                data-tone={itemStatusTone(item.status)}
                aria-label={`${item.type} status: ${liveAssistStatusLabel(item.status, locale)}`}
              >
                {itemStatusTone(item.status) === "done" && (
                  <Check size={11.5} strokeWidth={2.2} aria-hidden="true" />
                )}
                <span>{liveAssistStatusLabel(item.status, locale)}</span>
              </span>
            ) : (
              <Select
                ariaLabel={`${item.type} status`}
                size="sm"
                fieldClassName={styles.statusSelectField}
                className={styles.statusSelectTrigger}
                value={item.status}
                disabled={busy}
                onValueChange={(nextStatus) =>
                  void onAction("edit", { id: item.id, expected_revision: item.revision, patch: { status: nextStatus } })
                }
                options={statusOptions}
              />
            ))}
          {!editing && !readonly && !item.stale && (
            <button
              type="button"
              aria-label={`Edit ${item.type}`}
              title="Edit"
              disabled={busy}
              onClick={() => setEditing(true)}
              className={styles.iconBtn}
            >
              <Pencil size={13} strokeWidth={1.7} aria-hidden="true" />
            </button>
          )}
          {!editing && dismissPatch && (
            <button
              type="button"
              aria-label={`Dismiss ${item.type}`}
              title={item.type === "task" ? "Cancel task" : `Dismiss ${item.type}`}
              disabled={busy}
              onClick={() =>
                void onAction("edit", {
                  id: item.id,
                  expected_revision: item.revision,
                  patch: dismissPatch,
                })
              }
              className={`${styles.iconBtn} ${styles.iconBtnDanger}`}
            >
              <X size={13} strokeWidth={1.85} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

export function LiveAssistRunningView({
  meetingId,
  meetingTitle,
  state,
  busy,
  error,
  syncedAt,
  pendingDraft,
  onAction,
  onRetryDraft,
  embedded = false,
  meetingsOnly = false,
  locale,
  streamConnected = false,
  streamRevision,
  lookupEntries = [],
  webLookupPreview = null,
  boardTaskTexts,
  boardTaskSourceIds,
  boardTaskKeysByText,
  boardTaskKeysBySourceId,
  onOpenBoardTask,
  onPromoteTaskToBoard,
  onPromoteTasksBatchDone,
  onLookupInternal,
  onOpenWebLookup,
  onConfirmWebLookup,
  onCancelWebLookup,
  onAskSuggestion,
  onJumpToSource,
  onCopyLookup,
  onSendLookupToChat,
  onDismissLookup,
  onClearLookups,
}: {
  meetingId: string;
  meetingTitle: string;
  state: LiveMeetingStateSnapshot;
  busy: boolean;
  error: string;
  syncedAt: number | null;
  pendingDraft: PlannedLiveAssistDraft;
  onAction: (action: string, payload: unknown) => Promise<boolean>;
  onRetryDraft: () => void;
  embedded?: boolean;
  meetingsOnly?: boolean;
  locale?: LiveAssistLocale;
  streamConnected?: boolean;
  streamRevision?: number;
  lookupEntries?: LiveLookupEntry[];
  webLookupPreview?: WebLookupPreviewState | null;
  boardTaskTexts?: ReadonlySet<string>;
  boardTaskSourceIds?: ReadonlySet<string>;
  boardTaskKeysByText?: ReadonlyMap<string, string>;
  boardTaskKeysBySourceId?: ReadonlyMap<string, string>;
  onOpenBoardTask?: (taskKey?: string) => void;
  onPromoteTaskToBoard?: (
    item: LiveMeetingItem,
    meta: PromoteTaskPayload,
    opts?: { silent?: boolean },
  ) => Promise<boolean>;
  onPromoteTasksBatchDone?: (addedCount: number, totalCount: number) => void;
  onLookupInternal?: (item: LiveMeetingItem) => void;
  onOpenWebLookup?: (item: LiveMeetingItem) => void;
  onConfirmWebLookup?: (query: string) => void;
  onCancelWebLookup?: () => void;
  onAskSuggestion?: (item: LiveMeetingItem, kind: "stall" | "angle") => void;
  onJumpToSource?: (target: { segmentId?: string; startMs?: number }) => void;
  onCopyLookup?: (entry: LiveLookupEntry) => void;
  onSendLookupToChat?: (entry: LiveLookupEntry) => void;
  onDismissLookup?: (entryId: string) => void;
  onClearLookups?: () => void;
}) {
  const idPrefix = useId();
  const rootRef = useRef<HTMLElement>(null);
  const effectiveLocale: LiveAssistLocale = locale === "vi" ? "vi" : "en";
  const copy = LIVE_ASSIST_COPY[effectiveLocale];
  const effectiveDraft: PlannedLiveAssistDraft = state.readonly
    ? { goal: null, agendaItems: [], agendaEdits: [] }
    : pendingDraft;
  const [goalEditing, setGoalEditing] = useState(false);
  const [goal, setGoal] = useState(effectiveDraft.goal ?? state.goal?.text ?? "");
  const [addingItem, setAddingItem] = useState(false);
  const [addKind, setAddKind] = useState<QuickAddKind>("agenda");
  const [addText, setAddText] = useState("");
  const addInputRef = useRef<HTMLInputElement>(null);
  const [editingAgendaId, setEditingAgendaId] = useState<string | null>(null);
  const [editingAgendaText, setEditingAgendaText] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "review" | "open">("all");
  const [typeFilter, setTypeFilter] = useState<LiveAssistTypeCategory>("all");
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const [otherLayout, setOtherLayout] = useState<"grouped" | "timeline">("grouped");
  const [claimsExpanded, setClaimsExpanded] = useState<boolean | null>(null);
  const [topicsExpanded, setTopicsExpanded] = useState<boolean | null>(null);
  const [summarySlot, setSummarySlot] = useState<"meeting" | "current">("meeting");
  const [summaryOpen, setSummaryOpen] = useState(true);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [highlightedItemId, setHighlightedItemId] = useState<string | null>(null);
  const [promotingItemId, setPromotingItemId] = useState<string | null>(null);
  const [batchPromoteProgress, setBatchPromoteProgress] = useState<{ done: number; total: number } | null>(null);
  const [localPromotedIds, setLocalPromotedIds] = useState<Record<string, boolean>>({});
  const [now, setNow] = useState(Date.now());
  const [openAgendas, setOpenAgendas] = useState<Record<string, boolean>>({});
  const autoExpandedActiveRef = useRef<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const webLookupTriggersRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const prevWebPreviewItemIdRef = useRef<string | null>(null);

  const registerWebLookupTrigger = (itemId: string, node: HTMLButtonElement | null) => {
    if (node) webLookupTriggersRef.current.set(itemId, node);
    else webLookupTriggersRef.current.delete(itemId);
  };

  useEffect(() => {
    const prevId = prevWebPreviewItemIdRef.current;
    const nextId = webLookupPreview?.itemId ?? null;
    prevWebPreviewItemIdRef.current = nextId;
    if (prevId && !nextId) {
      webLookupTriggersRef.current.get(prevId)?.focus();
    }
  }, [webLookupPreview?.itemId]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const pendingAgendaEdits = new Map(effectiveDraft.agendaEdits.map((item) => [item.id, item.text]));
  const items = (state.items || []).map((item) =>
    pendingAgendaEdits.has(item.id) ? { ...item, text: pendingAgendaEdits.get(item.id)! } : item,
  );
  const itemById = new Map(items.map((item) => [item.id, item]));
  const agendas = items.filter((item) => item.type === "agenda");
  const activeAgenda = agendas.find((item) => item.status === "in_progress");
  const openQuestion = items.find((item) => item.type === "question" && item.status === "open" && !item.stale);
  const canVote = !state.readonly && state.enabled;

  // Proposals grouped by target item id (+ summary slots)
  const proposalsByItemId = useMemo(() => {
    const map = new Map<string, ProposalEntry[]>();
    for (const proposal of state.proposals || []) {
      const list = map.get(proposal.item_id) || [];
      list.push(proposal);
      map.set(proposal.item_id, list);
    }
    return map;
  }, [state.proposals]);

  const summaryProposals = useMemo(
    () => [
      ...(proposalsByItemId.get("summary-meeting") || []),
      ...(proposalsByItemId.get("summary-current") || []),
    ],
    [proposalsByItemId],
  );
  const goalProposals = useMemo(() => proposalsByItemId.get("goal") || [], [proposalsByItemId]);

  // Reasoned relationships indexed by item id (outgoing + incoming)
  const relationsByItemId = useMemo(() => {
    const map = new Map<string, ItemRelationPill[]>();
    const links: LinkEntry[] = state.links || [];
    const seen = new Set<string>();
    const addRel = (ownerId: string, rel: ItemRelationPill) => {
      const dedupe = `${ownerId}:${rel.targetId}:${rel.label}`;
      if (seen.has(dedupe)) return;
      seen.add(dedupe);
      const list = map.get(ownerId) || [];
      list.push(rel);
      map.set(ownerId, list);
    };
    for (const link of links) {
      if (!link.from || !link.to || link.from === link.to) continue;
      const outMeta = relationLabel(link.kind, "out");
      const inMeta = relationLabel(link.kind, "in");
      if (link.to_text?.trim()) {
        addRel(link.from, {
          key: `out:${link.from}:${link.to}:${link.kind}`,
          targetId: link.to,
          label: outMeta.label,
          targetText: link.to_text.trim(),
          tone: outMeta.tone,
        });
      }
      if (link.from_text?.trim()) {
        addRel(link.to, {
          key: `in:${link.to}:${link.from}:${link.kind}`,
          targetId: link.from,
          label: inMeta.label,
          targetText: link.from_text.trim(),
          tone: inMeta.tone,
        });
      }
    }
    return map;
  }, [state.links]);

  // Count from one consistent base set of displayable non-agenda, non-nested-topic items so
  // reviewCount and openCount can never exceed allCount and always match rendered cards.
  const displayItems = items.filter(
    (item) =>
      item.type !== "agenda" &&
      (item.type !== "topic" || (!linkedAgendaIds(item, itemById).length && Array.isArray(item.details?.agenda_ids))),
  );
  const allCount = displayItems.length;
  const agendaReviewCount = agendas.filter((agenda) => needsReview(agenda, state)).length;
  const reviewCount =
    displayItems.filter((item) => needsReview(item, state)).length +
    agendaReviewCount +
    summaryProposals.length +
    goalProposals.length;
  const openCount = displayItems.filter(isOpenItem).length;
  const openQuestionCount = displayItems.filter((item) => item.type === "question" && isOpenItem(item)).length;
  const completedAgendaCount = agendas.filter((agenda) => agenda.status === "completed").length;
  const filterSegments: ReadonlyArray<{ id: "all" | "review" | "open"; label: string; count: number; warn?: boolean }> = [
    { id: "all", label: copy.filterAll, count: allCount },
    ...(reviewCount > 0 || filter === "review"
      ? [{ id: "review" as const, label: copy.filterReview, count: reviewCount, warn: reviewCount > 0 }]
      : []),
    { id: "open", label: copy.filterOpen, count: openCount },
  ];

  // Category counts for type filter pills — covers every displayable item so All === All types.
  const categoryCounts = useMemo(() => {
    const counts: Record<Exclude<LiveAssistTypeCategory, "all">, number> = {
      decisions: 0,
      tasks: 0,
      questions: 0,
      suggestions: 0,
      claims: 0,
      topics: 0,
    };
    for (const item of displayItems) {
      counts[itemTypeCategory(item.type)] += 1;
    }
    return counts;
  }, [displayItems]);

  const typedCategoryTotal = Object.values(categoryCounts).reduce((sum, count) => sum + count, 0);
  const activeCategoryDefs = TYPE_CATEGORY_ORDER.filter((cat) => categoryCounts[cat.id] > 0);
  const showTypeFilters = activeCategoryDefs.length >= 2;
  const showFilterBar =
    !state.readonly ||
    displayItems.length > 5 ||
    reviewCount > 0 ||
    filtersExpanded ||
    filter !== "all" ||
    typeFilter !== "all" ||
    query.trim().length > 0;

  useEffect(() => {
    if (typeFilter !== "all" && categoryCounts[typeFilter] === 0) {
      setTypeFilter("all");
    }
  }, [categoryCounts, typeFilter]);

  const normalizedQuery = query.trim().toLocaleLowerCase();

  // Default-expand newly active agenda once without collapsing it if the user changes its status.
  useEffect(() => {
    const activeId = activeAgenda?.id ?? null;
    if (activeId && autoExpandedActiveRef.current !== activeId) {
      autoExpandedActiveRef.current = activeId;
      setOpenAgendas((prev) => (prev[activeId] === undefined ? { ...prev, [activeId]: true } : prev));
    }
  }, [activeAgenda?.id]);

  const itemMatchesFilter = (item: LiveMeetingItem) => {
    const statusOk =
      filter === "all" || (filter === "review" && needsReview(item, state)) || (filter === "open" && isOpenItem(item));
    if (!statusOk) return false;
    if (typeFilter === "all") return true;
    return itemTypeCategory(item.type) === typeFilter;
  };

  const visibleAgendas = agendas.filter((agenda) => {
    const linked = items.filter((item) => item.type !== "agenda" && linkedAgendaIds(item, itemById).includes(agenda.id));
    const hasReview = [agenda, ...linked].some((item) => needsReview(item, state));
    const hasOpen = linked.some(isOpenItem) || !["completed", "deferred"].includes(agenda.status);
    const hasTypeMatch =
      typeFilter === "all" || linked.some((item) => item.type !== "topic" && itemTypeCategory(item.type) === typeFilter);
    const matchesFilter =
      hasTypeMatch &&
      (filter === "all" || (filter === "review" && hasReview) || (filter === "open" && hasOpen));
    return (
      matchesFilter &&
      (!normalizedQuery || itemMatchesText(agenda, normalizedQuery) || linked.some((item) => itemMatchesText(item, normalizedQuery)))
    );
  });

  const unlinkedItems = items
    .filter(
      (item) =>
        item.type !== "agenda" &&
        !linkedAgendaIds(item, itemById).length &&
        (item.type !== "topic" || Array.isArray(item.details?.agenda_ids)),
    )
    .filter((item) => itemMatchesFilter(item) && itemMatchesText(item, normalizedQuery));

  // Smart priority buckets for Other meeting items
  const groupedUnlinked = useMemo(() => {
    const buckets: Record<Exclude<LiveAssistTypeCategory, "all">, LiveMeetingItem[]> = {
      decisions: [],
      tasks: [],
      questions: [],
      suggestions: [],
      claims: [],
      topics: [],
    };
    for (const item of unlinkedItems) {
      buckets[itemTypeCategory(item.type)].push(item);
    }
    return buckets;
  }, [unlinkedItems]);

  const nonClaimCount =
    groupedUnlinked.decisions.length +
    groupedUnlinked.tasks.length +
    groupedUnlinked.questions.length +
    groupedUnlinked.suggestions.length;
  const distinctUnlinkedBuckets = TYPE_CATEGORY_ORDER.filter((cat) => groupedUnlinked[cat.id].length > 0).length;
  const useGroupedBuckets = otherLayout === "grouped" && typeFilter === "all" && distinctUnlinkedBuckets >= 2;
  const defaultClaimsOpen =
    normalizedQuery.length > 0 ||
    filter !== "all" ||
    nonClaimCount === 0 ||
    groupedUnlinked.claims.length < 3;
  const isClaimsOpen = claimsExpanded ?? defaultClaimsOpen;
  const defaultTopicsOpen =
    normalizedQuery.length > 0 ||
    filter !== "all" ||
    nonClaimCount === 0 ||
    groupedUnlinked.topics.length < 3;
  const isTopicsOpen = topicsExpanded ?? defaultTopicsOpen;

  // Inline Live Summary Band data
  const meetingSummary = (state.summaries?.meeting || "").trim();
  const currentSummary = (state.summaries?.current || "").trim();
  const hasBothSummaries = Boolean(meetingSummary && currentSummary && meetingSummary !== currentSummary);
  const activeSummarySlot: "meeting" | "current" =
    summarySlot === "current" && currentSummary
      ? "current"
      : meetingSummary
        ? "meeting"
        : "current";
  const activeSummaryText = activeSummarySlot === "current" ? currentSummary : meetingSummary;
  const showSummaryBand = Boolean(meetingSummary || currentSummary || summaryProposals.length > 0);
  const summaryBodyId = `${idPrefix}-summary-body`;
  const sourcesPanelId = `${idPrefix}-sources-panel`;

  const aggregatedSources = useMemo(() => {
    type AggregatedSource =
      | {
          key: string;
          kind: "transcript";
          label: string;
          quote: string;
          segmentId?: string;
          startMs?: number;
        }
      | {
          key: string;
          kind: "doc";
          label: string;
          quote: string;
          href: string;
        }
      | {
          key: string;
          kind: "web";
          label: string;
          quote: string;
          href: string;
        };
    const out: AggregatedSource[] = [];
    const seen = new Set<string>();
    const addEvidence = (ev: NonNullable<LiveMeetingItem["evidence"]>[number]) => {
      if (ev.document_id) {
        const cleanPath = (ev.path || "").trim();
        const key = `doc:${ev.document_id}:${cleanPath}`;
        if (seen.has(key)) return;
        seen.add(key);
        const label = cleanPath.split("/").filter(Boolean).pop() || cleanPath || copy.sourceDoc;
        out.push({
          key,
          kind: "doc",
          label,
          quote: ev.quote || "",
          href: cleanPath
            ? `/api/workspace/file?path=${encodeURIComponent(cleanPath)}&slug=${encodeURIComponent(ev.workspace_id || "")}`
            : "",
        });
        return;
      }
      const validStart =
        typeof ev.start_ms === "number" && Number.isFinite(ev.start_ms) && ev.start_ms >= 0
          ? ev.start_ms
          : undefined;
      const key = ev.segment_id
        ? `seg:${ev.segment_id}`
        : `tx:${ev.speaker_name || ""}:${validStart ?? ""}:${(ev.quote || "").slice(0, 32)}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({
        key,
        kind: "transcript",
        label: shortEvidenceLabel(ev),
        quote: ev.quote || "",
        segmentId: ev.segment_id || undefined,
        startMs: validStart,
      });
    };
    for (const ev of state.goal?.evidence || []) addEvidence(ev);
    for (const item of items) {
      for (const ev of item.evidence || []) addEvidence(ev);
    }
    for (const entry of lookupEntries) {
      if (entry.status !== "ready") continue;
      for (const cite of entry.citations || []) {
        if (cite.kind === "external") {
          const safeHref = sanitizeLookupUrl(cite.href);
          if (!safeHref) continue;
          const key = `web:${safeHref}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({
            key,
            kind: "web",
            label: cite.label || safeHref,
            quote: entry.query || "",
            href: safeHref,
          });
        } else if (cite.kind === "workspace" && cite.href.startsWith("/api/workspace/file?")) {
          const key = `doc:${cite.workspacePath || cite.href}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const rawLabel = cite.label || cite.workspacePath || copy.sourceDoc;
          const label = rawLabel.split("/").filter(Boolean).pop() || rawLabel;
          out.push({
            key,
            kind: "doc",
            label,
            quote: entry.query || "",
            href: cite.href,
          });
        }
      }
    }
    return out;
  }, [copy.sourceDoc, items, lookupEntries, state.goal?.evidence]);

  useEffect(() => {
    if (filter === "review" && summaryProposals.length > 0) {
      setSummaryOpen(true);
    }
  }, [filter, summaryProposals.length]);

  useEffect(() => {
    if (!goalEditing) setGoal(effectiveDraft.goal ?? state.goal?.text ?? "");
  }, [effectiveDraft.goal, state.goal?.text, goalEditing]);

  useEffect(() => {
    if (state.readonly) {
      setGoalEditing(false);
      setAddingItem(false);
      setEditingAgendaId(null);
    }
  }, [state.readonly]);

  useEffect(() => {
    if (!editingAgendaId) return;
    const current = (state.items || []).find((item) => item.id === editingAgendaId && item.type === "agenda");
    if (!current || current.stale) {
      setEditingAgendaId(null);
      setEditingAgendaText("");
    }
  }, [editingAgendaId, state.items]);

  useEffect(() => {
    if (state.readonly) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, [state.readonly]);

  const cancelGoal = () => {
    setGoal(effectiveDraft.goal ?? state.goal?.text ?? "");
    setGoalEditing(false);
  };

  const saveGoal = async (event?: FormEvent) => {
    event?.preventDefault();
    if (state.readonly) {
      cancelGoal();
      return;
    }
    const clean = goal.trim();
    const baseline = (effectiveDraft.goal ?? state.goal?.text ?? "").trim();
    if (clean === baseline && effectiveDraft.goal === null) {
      setGoalEditing(false);
      return;
    }
    if (await onAction("edit", { id: "goal", expected_revision: state.goal?.revision || 0, patch: { text: clean } })) {
      setGoalEditing(false);
    }
  };

  const submitQuickAdd = async (event: FormEvent) => {
    event.preventDefault();
    if (state.readonly || !addText.trim()) return;
    if (await onAction("add", { type: addKind, text: addText.trim(), details: {} })) {
      setAddText("");
      setAddingItem(false);
    }
  };

  const cancelAgendaEdit = () => {
    setEditingAgendaId(null);
    setEditingAgendaText("");
  };

  const saveAgendaEdit = async (agenda: LiveMeetingItem, event: FormEvent) => {
    event.preventDefault();
    if (state.readonly || agenda.stale) {
      cancelAgendaEdit();
      return;
    }
    const clean = editingAgendaText.trim();
    if (!clean || clean === agenda.text.trim()) {
      cancelAgendaEdit();
      return;
    }
    if (await onAction("edit", { id: agenda.id, expected_revision: agenda.revision, patch: { text: clean } })) {
      cancelAgendaEdit();
    }
  };

  const hasControlledBoardTracking =
    boardTaskSourceIds !== undefined ||
    boardTaskTexts !== undefined ||
    boardTaskKeysBySourceId !== undefined ||
    boardTaskKeysByText !== undefined;

  const resolveBoardTaskKey = (item: LiveMeetingItem): string | null => {
    const bySource = boardTaskKeysBySourceId?.get(`live-assist:${item.id}`);
    if (bySource) return bySource;
    const byText = boardTaskKeysByText?.get(normalizeTaskTextKey(item.text));
    if (byText) return byText;
    return null;
  };

  const isItemOnTasksBoard = (item: LiveMeetingItem): boolean => {
    if (hasControlledBoardTracking) {
      return Boolean(
        resolveBoardTaskKey(item) ||
          boardTaskSourceIds?.has(`live-assist:${item.id}`) ||
          boardTaskTexts?.has(normalizeTaskTextKey(item.text)),
      );
    }
    return Boolean(localPromotedIds[item.id]);
  };

  const isEligibleToPromote = (item: LiveMeetingItem): boolean =>
    !meetingsOnly &&
    !item.stale &&
    (item.type === "task" || item.type === "commitment") &&
    item.status !== "cancelled" &&
    item.status !== "withdrawn" &&
    !isItemOnTasksBoard(item);

  const handlePromoteTask = async (item: LiveMeetingItem, meta: PromoteTaskPayload): Promise<boolean> => {
    if (!onPromoteTaskToBoard || promotingItemId !== null || batchPromoteProgress !== null) return false;
    setPromotingItemId(item.id);
    try {
      const ok = await onPromoteTaskToBoard(item, meta);
      if (ok && !hasControlledBoardTracking) {
        setLocalPromotedIds((prev) => ({ ...prev, [item.id]: true }));
      }
      return ok;
    } finally {
      setPromotingItemId((cur) => (cur === item.id ? null : cur));
    }
  };

  const handlePromoteBatch = async (targets: LiveMeetingItem[]) => {
    if (!onPromoteTaskToBoard || promotingItemId !== null || batchPromoteProgress !== null || !targets.length) return;
    let added = 0;
    setBatchPromoteProgress({ done: 0, total: targets.length });
    try {
      for (let i = 0; i < targets.length; i += 1) {
        const target = targets[i];
        setPromotingItemId(target.id);
        const ok = await onPromoteTaskToBoard(target, extractTaskMeta(target), { silent: true });
        if (ok) {
          added += 1;
          if (!hasControlledBoardTracking) {
            setLocalPromotedIds((prev) => ({ ...prev, [target.id]: true }));
          }
        }
        setBatchPromoteProgress({ done: i + 1, total: targets.length });
      }
    } finally {
      setPromotingItemId(null);
      setBatchPromoteProgress(null);
      onPromoteTasksBatchDone?.(added, targets.length);
    }
  };

  const handleFocusRelatedItem = (targetId: string) => {
    const targetItem = itemById.get(targetId);
    if (!targetItem) return;
    // Clear active filters if they would hide the target item
    if (targetItem.type === "agenda" ? filter !== "all" || typeFilter !== "all" : !itemMatchesFilter(targetItem)) {
      setFilter("all");
      setTypeFilter("all");
    }
    if (normalizedQuery && !itemMatchesText(targetItem, normalizedQuery)) {
      setQuery("");
    }
    // Expand target agenda, parent agenda, or Claims bucket if needed
    if (targetItem.type === "agenda") {
      setOpenAgendas((prev) => ({ ...prev, [targetItem.id]: true }));
    } else {
      const parentAgendas = linkedAgendaIds(targetItem, itemById);
      if (parentAgendas.length > 0) {
        setOpenAgendas((prev) => {
          const next = { ...prev };
          for (const aid of parentAgendas) next[aid] = true;
          return next;
        });
      } else if (itemTypeCategory(targetItem.type) === "claims") {
        setClaimsExpanded(true);
      } else if (itemTypeCategory(targetItem.type) === "topics") {
        setTopicsExpanded(true);
      }
    }
    setHighlightedItemId(targetId);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedItemId((cur) => (cur === targetId ? null : cur));
    }, 2000);
    window.requestAnimationFrame(() => {
      const node = Array.from(rootRef.current?.querySelectorAll<HTMLElement>("[data-item-id]") ?? []).find(
        (el) => el.dataset.itemId === targetId,
      );
      if (node && typeof node.scrollIntoView === "function") {
        const reduced =
          typeof window !== "undefined" &&
          typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        node.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
      }
    });
  };

  const canMarkLookupAnswered = (itemId?: string): boolean => {
    if (!itemId || state.readonly) return false;
    const target = itemById.get(itemId);
    return Boolean(target && !target.stale && target.type === "question" && target.status === "open");
  };

  const handleMarkLookupAnswered = (entry: LiveLookupEntry) => {
    if (!entry.itemId || state.readonly || busy) return;
    const target = itemById.get(entry.itemId);
    if (!target || target.stale || target.type !== "question" || target.status !== "open") return;
    void onAction("edit", {
      id: target.id,
      expected_revision: target.revision,
      patch: { status: "answered" },
    });
  };

  const renderStateItem = (item: LiveMeetingItem) => (
    <StateItem
      key={item.id}
      item={item}
      locale={effectiveLocale}
      busy={busy}
      readonly={state.readonly}
      canVote={canVote}
      researchAvailable={state.research_available === true}
      meetingsOnly={meetingsOnly}
      proposals={proposalsByItemId.get(item.id) || []}
      relations={relationsByItemId.get(item.id) || []}
      highlighted={highlightedItemId === item.id}
      onTasksBoard={isItemOnTasksBoard(item)}
      boardTaskKey={resolveBoardTaskKey(item)}
      promotingToBoard={promotingItemId === item.id}
      anyPromotingToBoard={promotingItemId !== null || batchPromoteProgress !== null}
      onAction={onAction}
      onPromoteTaskToBoard={onPromoteTaskToBoard ? handlePromoteTask : undefined}
      onOpenBoardTask={!meetingsOnly ? onOpenBoardTask : undefined}
      onLookupInternal={onLookupInternal}
      onOpenWebLookup={onOpenWebLookup}
      onAskSuggestion={onAskSuggestion}
      onJumpToSource={onJumpToSource}
      onFocusItem={handleFocusRelatedItem}
      registerWebLookupTrigger={registerWebLookupTrigger}
    />
  );

  const visibleAgendaUnpromotedTasks = (() => {
    const seenIds = new Set<string>();
    const out: LiveMeetingItem[] = [];
    for (const agenda of visibleAgendas) {
      const agendaSelfMatched = !normalizedQuery || itemMatchesText(agenda, normalizedQuery);
      for (const item of items) {
        if (
          seenIds.has(item.id) ||
          item.type === "agenda" ||
          item.type === "topic" ||
          !linkedAgendaIds(item, itemById).includes(agenda.id) ||
          !(agendaSelfMatched || itemMatchesText(item, normalizedQuery)) ||
          !itemMatchesFilter(item) ||
          !isEligibleToPromote(item)
        ) {
          continue;
        }
        seenIds.add(item.id);
        out.push(item);
      }
    }
    return out;
  })();
  const unpromotedBucketTasks = groupedUnlinked.tasks.filter(isEligibleToPromote);
  const unpromotedUnlinkedTasks = unlinkedItems.filter(isEligibleToPromote);
  const anyPromoteBusy = busy || promotingItemId !== null || batchPromoteProgress !== null;

  const pendingCount =
    (effectiveDraft.goal !== null ? 1 : 0) + effectiveDraft.agendaItems.length + effectiveDraft.agendaEdits.length;
  const displayGoal = goalEditing && !state.readonly ? goal : (effectiveDraft.goal ?? state.goal?.text ?? "");
  const hasActiveFilters = filter !== "all" || typeFilter !== "all" || normalizedQuery.length > 0;
  const filteredDisplayItemCount = (() => {
    const matchedIds = new Set<string>();
    for (const item of unlinkedItems) matchedIds.add(item.id);
    for (const agenda of visibleAgendas) {
      const linked = items.filter((item) => item.type !== "agenda" && linkedAgendaIds(item, itemById).includes(agenda.id));
      const agendaSelfMatched = !normalizedQuery || itemMatchesText(agenda, normalizedQuery);
      for (const item of linked) {
        if (item.type === "topic") continue;
        if ((agendaSelfMatched || itemMatchesText(item, normalizedQuery)) && itemMatchesFilter(item)) {
          matchedIds.add(item.id);
        }
      }
    }
    return matchedIds.size;
  })();
  const clearAllFilters = () => {
    setFilter("all");
    setTypeFilter("all");
    setQuery("");
  };
  const showReadonlyGoalRow = Boolean(displayGoal) || !state.readonly;
  const showLiveFocusStrip = !state.readonly && Boolean(activeAgenda || openQuestion);
  const isIncompleteSnapshot = Boolean(state.readonly && state.final && state.final !== "complete");
  const syncLabel = state.readonly
    ? isIncompleteSnapshot
      ? copy.incompleteSnapshot
      : null
    : relativeSyncTime(syncedAt, now, effectiveLocale);

  const fastFreshness = state.freshness?.fast;
  const reasonFreshness = state.freshness?.reason;
  const failedFreshnessStages = [
    ...(fastFreshness?.status === "failed"
      ? [{ role: "fast", label: copy.freshnessStages.fast, reason: describeFreshnessError(fastFreshness.error, effectiveLocale) }]
      : []),
    ...(reasonFreshness?.status === "failed"
      ? [{ role: "reason", label: copy.freshnessStages.reason, reason: describeFreshnessError(reasonFreshness.error, effectiveLocale) }]
      : []),
    ...(state.readonly && state.wiki === "failed"
      ? [{ role: "publish", label: copy.freshnessStages.publish, reason: copy.freshnessStages.wikiFailedReason }]
      : []),
  ];
  const liveStageBadge =
    !state.readonly && state.enabled && failedFreshnessStages.length === 0
      ? fastFreshness?.status === "running"
        ? copy.extracting
        : reasonFreshness?.status === "running"
          ? copy.reconciling
          : fastFreshness?.status === "waiting_for_previous" || reasonFreshness?.status === "waiting_for_previous"
            ? copy.catchingUp
            : null
      : null;

  return (
    <section
      ref={rootRef}
      aria-label={`Live Assist for ${meetingTitle}`}
      className={embedded ? styles.rootEmbedded : styles.root}
    >
      <div className={styles.inner}>
        <header className={styles.folioHead}>
          <div className={styles.folioTopRow}>
            <div className={styles.folioTitleGroup}>
              {showReadonlyGoalRow && <span className={styles.goalKicker}>{copy.goalKicker}</span>}
              {!state.readonly && displayGoal && !goalEditing && (
                <button
                  type="button"
                  aria-label={copy.editGoalAria}
                  title={copy.editGoalAria}
                  disabled={busy}
                  onClick={() => setGoalEditing(true)}
                  className={styles.folioEditBtn}
                >
                  <Pencil size={12} strokeWidth={1.7} aria-hidden="true" />
                </button>
              )}
            </div>

            <div className={styles.folioActions}>
              {!state.readonly && (
                <button
                  type="button"
                  className={styles.folioActionLink}
                  aria-expanded={addingItem}
                  title="Add agenda, task, question, or decision"
                  disabled={busy}
                  onClick={() => setAddingItem((value) => !value)}
                >
                  <Plus size={13} strokeWidth={1.65} aria-hidden="true" />
                  <span>{copy.add}</span>
                </button>
              )}
              <LiveMeetingState
                meetingId={meetingId}
                meetingTitle={meetingTitle}
                onSourceJump={onJumpToSource ? (segmentId) => onJumpToSource({ segmentId }) : undefined}
                advanced={!state.readonly}
                label={state.readonly ? copy.snapshotFull : undefined}
                streamConnected={streamConnected}
                streamRevision={streamRevision}
                compact
                compactLabel={state.readonly ? copy.snapshot : undefined}
                locale={effectiveLocale}
              />
            </div>
          </div>

          {showReadonlyGoalRow && (
            <div className={styles.folioGoalRow}>
              {goalEditing && !state.readonly ? (
                <form className={styles.inlineForm} onSubmit={(event) => void saveGoal(event)}>
                  <input
                    autoFocus
                    aria-label="Meeting goal text"
                    placeholder="What should this meeting decide?"
                    value={goal}
                    maxLength={2000}
                    disabled={busy}
                    onChange={(event) => setGoal(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        cancelGoal();
                      }
                    }}
                    className={styles.textInput}
                  />
                  <button type="submit" disabled={busy} className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}>
                    {copy.save}
                  </button>
                  <button type="button" disabled={busy} onClick={cancelGoal} className={styles.actionBtn}>
                    {copy.cancel}
                  </button>
                </form>
              ) : displayGoal ? (
                <p className={styles.goalHeadline}>{displayGoal}</p>
              ) : (
                <button
                  type="button"
                  aria-label="Set meeting goal"
                  disabled={busy}
                  onClick={() => setGoalEditing(true)}
                  className={styles.subtleActionBtn}
                >
                  <Plus size={12.5} strokeWidth={1.8} aria-hidden="true" />
                  <span>{copy.setGoal}</span>
                </button>
              )}
            </div>
          )}

          <div className={styles.folioMetaRow}>
            <div className={styles.outcomeChips}>
              {agendas.length > 0 && completedAgendaCount > 0 && (
                <span className={styles.outcomeText}>
                  {copy.outcomeAgendasDone(completedAgendaCount)}
                </span>
              )}
              {agendas.length === 0 && categoryCounts.tasks > 0 && (
                <button
                  type="button"
                  className={styles.outcomeLinkBtn}
                  data-tone="task"
                  data-active={typeFilter === "tasks" ? "true" : undefined}
                  aria-pressed={typeFilter === "tasks"}
                  onClick={() => {
                    setFiltersExpanded(true);
                    setFilter("all");
                    setTypeFilter(typeFilter === "tasks" ? "all" : "tasks");
                  }}
                >
                  {copy.outcomeTasks(categoryCounts.tasks)}
                </button>
              )}
              {openCount > 0 && (
                <button
                  type="button"
                  className={styles.outcomeLinkBtn}
                  data-tone={openQuestionCount > 0 ? "blue" : "mint"}
                  data-active={filter === "open" ? "true" : undefined}
                  aria-pressed={filter === "open"}
                  onClick={() => {
                    setFiltersExpanded(true);
                    setTypeFilter("all");
                    setFilter(filter === "open" ? "all" : "open");
                  }}
                >
                  {openQuestionCount > 0 && openQuestionCount === openCount
                    ? copy.outcomeOpenQuestions(openQuestionCount)
                    : copy.outcomeOpen(openCount)}
                </button>
              )}
              {agendas.length === 0 && categoryCounts.claims > 0 && (
                <span className={styles.outcomeMuted}>
                  {`${categoryCounts.claims} ${
                    effectiveLocale === "vi"
                      ? "nhận định"
                      : categoryCounts.claims === 1
                        ? "claim"
                        : "claims"
                  }`}
                </span>
              )}
              {agendas.length === 0 && categoryCounts.topics > 0 && (
                <span className={styles.outcomeMuted}>
                  {`${categoryCounts.topics} ${
                    effectiveLocale === "vi"
                      ? "chủ đề"
                      : categoryCounts.topics === 1
                        ? "topic"
                        : "topics"
                  }`}
                </span>
              )}
              {liveStageBadge && (
                <span className={styles.freshnessLivePill} role="status">
                  <span className={styles.freshnessLiveDot} aria-hidden="true" />
                  <span>{liveStageBadge}</span>
                </span>
              )}
            </div>

            {syncLabel && (
              <span
                className={styles.outcomeSyncNote}
                data-tone={isIncompleteSnapshot ? "warn" : undefined}
              >
                {syncLabel}
              </span>
            )}
          </div>
        </header>
        {failedFreshnessStages.length > 0 && (
          <div role="alert" className={styles.freshnessErrorBanner}>
            <div className={styles.freshnessErrorCopy}>
              <AlertTriangle size={14} strokeWidth={1.9} aria-hidden="true" className={styles.freshnessErrorIcon} />
              <span>
                <strong>
                  {failedFreshnessStages.map((stage) => stage.label).join(" & ")} {copy.pausedSuffix}
                </strong>{" "}
                {failedFreshnessStages.map((stage) => stage.reason).join(" · ")}
              </span>
            </div>
            {state.can_configure && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void onAction("retry", {})}
                className={styles.freshnessRetryBtn}
              >
                <RefreshCw size={12} strokeWidth={2} aria-hidden="true" />
                <span>{busy ? copy.retrying : copy.retry}</span>
              </button>
            )}
          </div>
        )}
        <ProposalCallout
          proposals={goalProposals}
          currentItem={{ text: state.goal?.text }}
          locale={effectiveLocale}
          busy={busy}
          canVote={canVote}
          label={copy.pendingGoalProposalsAria}
          onVote={(proposalId, approve) => void onAction("vote", { id: proposalId, approve })}
        />

        {showLiveFocusStrip && (
          <div className={styles.statusStrip} data-single={Boolean(activeAgenda) !== Boolean(openQuestion) ? "true" : undefined}>
            {activeAgenda && (
              <button
                type="button"
                className={styles.statusCellBtn}
                onClick={() => handleFocusRelatedItem(activeAgenda.id)}
              >
                <span className={styles.statusAccent}>{copy.currentFocus}</span>{" "}
                <span className={styles.statusValue}>{activeAgenda.text}</span>
              </button>
            )}
            {openQuestion && (
              <button
                type="button"
                className={styles.statusCellBtn}
                onClick={() => handleFocusRelatedItem(openQuestion.id)}
              >
                <span className={styles.statusWarn}>{copy.quickCheck}</span>{" "}
                <span className={styles.statusValue}>{openQuestion.text}</span>
              </button>
            )}
          </div>
        )}

        {(() => {
          const sourcesBlock =
            aggregatedSources.length > 0 ? (
              <Collapsible.Root
                open={sourcesOpen}
                onOpenChange={(nextOpen) => setSourcesOpen(nextOpen)}
                render={
                  <section
                    className={showSummaryBand ? styles.sourcesInlineFooter : styles.sourcesBand}
                    aria-label="Meeting sources"
                  />
                }
              >
                <Collapsible.Trigger className={styles.sourcesToggleBtn} aria-controls={sourcesPanelId}>
                  <ChevronRight
                    size={13}
                    strokeWidth={1.9}
                    aria-hidden="true"
                    className={`${styles.agendaChevron} ${sourcesOpen ? styles.agendaChevronOpen : ""}`}
                  />
                  <BookOpen size={12.5} strokeWidth={1.75} aria-hidden="true" className={styles.sourcesIcon} />
                  <span className={styles.sourcesTitle}>{copy.sourcesLabel}</span>
                  <span className={styles.sourcesCount}>{aggregatedSources.length}</span>
                </Collapsible.Trigger>
                <Collapsible.Panel id={sourcesPanelId} className={styles.sourcesPanel}>
                  <ul className={styles.sourcesList}>
                    {aggregatedSources.map((src, idx) => {
                      const canJump =
                        src.kind === "transcript" && Boolean(onJumpToSource && (src.segmentId || src.startMs !== undefined));
                      const hasHref = (src.kind === "doc" || src.kind === "web") && Boolean(src.href);
                      const content = (
                        <>
                          <span className={styles.sourcesIdx}>{idx + 1}</span>
                          {src.kind === "doc" ? (
                            <FileText size={12} strokeWidth={1.75} aria-hidden="true" className={styles.sourcesItemIcon} />
                          ) : src.kind === "web" ? (
                            <Globe size={12} strokeWidth={1.75} aria-hidden="true" className={styles.sourcesItemIcon} />
                          ) : (
                            <MessageSquare size={12} strokeWidth={1.75} aria-hidden="true" className={styles.sourcesItemIcon} />
                          )}
                          <span className={styles.sourcesItemBody}>
                            <span className={styles.sourcesItemLabel}>{src.label}</span>
                            {src.quote && <span className={styles.sourcesItemQuote}>{src.quote}</span>}
                          </span>
                          {(hasHref || canJump) && (
                            <ArrowUpRight size={12} strokeWidth={1.8} aria-hidden="true" className={styles.sourcesArrow} />
                          )}
                        </>
                      );
                      return (
                        <li key={src.key} className={styles.sourcesItem}>
                          {hasHref ? (
                            <a href={src.href} target="_blank" rel="noreferrer" className={styles.sourceRowLink}>
                              {content}
                            </a>
                          ) : canJump ? (
                            <button
                              type="button"
                              className={styles.sourceRowBtn}
                              aria-label={`Jump to source ${src.label}`}
                              onClick={() =>
                                onJumpToSource?.({
                                  segmentId: src.segmentId,
                                  startMs: src.startMs,
                                })
                              }
                            >
                              {content}
                            </button>
                          ) : (
                            <div className={styles.sourceRowStatic}>{content}</div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </Collapsible.Panel>
              </Collapsible.Root>
            ) : null;

          if (!showSummaryBand) return sourcesBlock;

          return (
            <Collapsible.Root
              open={summaryOpen}
              onOpenChange={(nextOpen) => setSummaryOpen(nextOpen)}
              render={<section className={styles.summaryBand} aria-label="Live meeting summary" />}
            >
              <div className={styles.summaryHead}>
                <Collapsible.Trigger className={styles.summaryToggleBtn} aria-controls={summaryBodyId}>
                  <ChevronRight
                    size={13}
                    strokeWidth={1.9}
                    aria-hidden="true"
                    className={`${styles.agendaChevron} ${summaryOpen ? styles.agendaChevronOpen : ""}`}
                  />
                  <SummaryIcon size={14} strokeWidth={1.9} className={styles.summaryIcon} />
                  <span className={styles.summaryTitle}>
                    {activeSummarySlot === "current"
                      ? copy.currentDiscussion
                      : state.readonly
                        ? copy.meetingSummary
                        : copy.meetingSoFar}
                  </span>
                </Collapsible.Trigger>
                {state.summaries?.stale && (
                  <span className={styles.summaryStaleTag}>{copy.updatingFromSpeech}</span>
                )}
                <div className={styles.headSpacer} />
                {hasBothSummaries && summaryOpen && (
                  <div className={styles.summaryTabs} role="group" aria-label="Summary view">
                    <button
                      type="button"
                      className={styles.summaryTabBtn}
                      data-active={activeSummarySlot === "meeting" ? "true" : undefined}
                      aria-pressed={activeSummarySlot === "meeting"}
                      onClick={() => setSummarySlot("meeting")}
                    >
                      {state.readonly ? copy.summaryTab : copy.soFarTab}
                    </button>
                    <button
                      type="button"
                      className={styles.summaryTabBtn}
                      data-active={activeSummarySlot === "current" ? "true" : undefined}
                      aria-pressed={activeSummarySlot === "current"}
                      onClick={() => setSummarySlot("current")}
                    >
                      {copy.currentTopicTab}
                    </button>
                  </div>
                )}
              </div>
              <Collapsible.Panel id={summaryBodyId} hiddenUntilFound className={styles.summaryBody}>
                {activeSummaryText && (
                  <p key={activeSummarySlot} className={styles.summaryText}>
                    {activeSummaryText}
                  </p>
                )}
                <ProposalCallout
                  proposals={summaryProposals}
                  currentTextByItemId={{
                    "summary-meeting": meetingSummary,
                    "summary-current": currentSummary,
                  }}
                  locale={effectiveLocale}
                  busy={busy}
                  canVote={canVote}
                  label={copy.pendingSummaryProposalsAria}
                  onVote={(proposalId, approve) => void onAction("vote", { id: proposalId, approve })}
                />
              </Collapsible.Panel>
              {sourcesBlock}
            </Collapsible.Root>
          );
        })()}

        <LiveLookupTray
          entries={lookupEntries}
          webPreview={webLookupPreview}
          meetingsOnly={meetingsOnly}
          researchAvailable={state.research_available === true}
          canMarkAnswered={canMarkLookupAnswered}
          markAnsweredDisabled={busy}
          onMarkAnswered={handleMarkLookupAnswered}
          onConfirmWebLookup={onConfirmWebLookup}
          onCancelWebLookup={onCancelWebLookup}
          onJumpToSource={onJumpToSource}
          onCopy={onCopyLookup}
          onSendToChat={onSendLookupToChat}
          onDismiss={onDismissLookup}
          onClearAll={onClearLookups}
        />

        {error && (
          <div role="alert" className={styles.errorBanner}>
            {error}
          </div>
        )}
        {pendingCount > 0 && !state.readonly && (
          <div role="status" className={styles.draftBanner}>
            <span>
              {pendingCount} planned {pendingCount === 1 ? "edit is" : "edits are"} still saved in this browser.
              {effectiveDraft.goal !== null && <> Goal: {effectiveDraft.goal || "(cleared)"}.</>}
              {effectiveDraft.agendaItems.map((item) => (
                <span key={item.id}> Agenda draft: {item.text}.</span>
              ))}
              {effectiveDraft.agendaEdits.map((item) => (
                <span key={item.id}> Updated agenda: {item.text}.</span>
              ))}
            </span>
            <button type="button" disabled={busy} onClick={onRetryDraft} className={styles.actionBtn}>
              {copy.retrySync}
            </button>
          </div>
        )}

        {addingItem && !state.readonly && (() => {
          const activeKindMeta = QUICK_ADD_KINDS.find((k) => k.id === addKind) ?? QUICK_ADD_KINDS[0];
          return (
            <form onSubmit={(event) => void submitQuickAdd(event)} className={styles.addForm}>
              <div className={styles.addKindGroup} role="group" aria-label="New item type">
                {QUICK_ADD_KINDS.map((kind) => (
                  <button
                    key={kind.id}
                    type="button"
                    className={styles.addKindBtn}
                    data-active={addKind === kind.id ? "true" : undefined}
                    aria-pressed={addKind === kind.id}
                    disabled={busy}
                    onClick={() => {
                      setAddKind(kind.id);
                      addInputRef.current?.focus();
                    }}
                  >
                    {copy.quickAdd[kind.id].label}
                  </button>
                ))}
              </div>
              <div className={styles.addInputRow}>
                <input
                  ref={addInputRef}
                  autoFocus
                  value={addText}
                  maxLength={3000}
                  disabled={busy}
                  onChange={(event) => setAddText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setAddingItem(false);
                      setAddText("");
                    }
                  }}
                  placeholder={copy.quickAdd[activeKindMeta.id].placeholder}
                  aria-label={`New ${addKind} item`}
                  className={styles.textInput}
                />
                <button
                  type="submit"
                  disabled={busy || !addText.trim()}
                  className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                >
                  {copy.add}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setAddingItem(false);
                    setAddText("");
                  }}
                  className={styles.actionBtn}
                >
                  {copy.cancel}
                </button>
              </div>
            </form>
          );
        })()}

        {showFilterBar && (
          <div className={styles.filterRow}>
            <div className={styles.searchWrap}>
              <Search size={14} strokeWidth={1.8} className={styles.searchIcon} aria-hidden="true" />
              <input
                type="search"
                aria-label={copy.searchPlaceholder}
                placeholder={copy.searchPlaceholder}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                className={styles.searchInput}
              />
            </div>
            <div className={styles.segmentedControl} role="group" aria-label={copy.filterItemsAria}>
              {filterSegments.map((seg) => {
                const active = filter === seg.id;
                return (
                  <button
                    key={seg.id}
                    type="button"
                    className={styles.segmentBtn}
                    data-active={active ? "true" : undefined}
                    aria-pressed={active}
                    onClick={() => setFilter(seg.id)}
                  >
                    <span>{seg.label}</span>
                    <span className={`${styles.segmentCount} ${seg.warn ? styles.segmentCountWarn : ""}`}>
                      {seg.count}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {showFilterBar && showTypeFilters && (
          <div className={styles.typeFilterRow} role="group" aria-label={copy.filterTypeAria}>
            <button
              type="button"
              className={styles.typeFilterBtn}
              data-active={typeFilter === "all" ? "true" : undefined}
              aria-pressed={typeFilter === "all"}
              onClick={() => setTypeFilter("all")}
            >
              <span>{copy.allTypes}</span>{" "}
              <span className={styles.typeFilterCount}>{typedCategoryTotal}</span>
            </button>
            {activeCategoryDefs.map((cat) => {
              const active = typeFilter === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  className={styles.typeFilterBtn}
                  data-tone={cat.id}
                  data-active={active ? "true" : undefined}
                  aria-pressed={active}
                  onClick={() => setTypeFilter(cat.id)}
                >
                  <span>{copy.categories[cat.id].label}</span>{" "}
                  <span className={styles.typeFilterCount}>{categoryCounts[cat.id]}</span>
                </button>
              );
            })}
          </div>
        )}

        {hasActiveFilters && (
          <div className={styles.filterReconcileRow} role="status">
            <span>{copy.showingItemsCount(filteredDisplayItemCount, displayItems.length)}</span>
            <button type="button" className={styles.clearFiltersBtn} onClick={clearAllFilters}>
              {copy.clearFilters}
            </button>
          </div>
        )}

        {visibleAgendas.length > 0 && (
          <div className={styles.sectionSubhead}>
            <h2 className={styles.sectionTitle}>{copy.agenda}</h2>
            <span className={styles.bucketCount}>
              {hasActiveFilters && visibleAgendas.length !== agendas.length
                ? `${visibleAgendas.length}/${agendas.length}`
                : visibleAgendas.length}
            </span>
            {onPromoteTaskToBoard && visibleAgendaUnpromotedTasks.length >= 2 && (
              <>
                <div className={styles.headSpacer} />
                <button
                  type="button"
                  disabled={anyPromoteBusy}
                  onClick={() => void handlePromoteBatch(visibleAgendaUnpromotedTasks)}
                  className={styles.batchPromoteBtn}
                >
                  <KanbanSquare size={11.5} strokeWidth={1.85} aria-hidden="true" />
                  <span>
                    {batchPromoteProgress
                      ? copy.addingBatch(batchPromoteProgress.done, batchPromoteProgress.total)
                      : copy.addAllTasks(visibleAgendaUnpromotedTasks.length)}
                  </span>
                </button>
              </>
            )}
          </div>
        )}

        {visibleAgendas.length === 0 &&
          unlinkedItems.length === 0 &&
          !(filter === "review" && (summaryProposals.length > 0 || goalProposals.length > 0)) && (
          <div className={styles.emptyStateWrap}>
            <p className={styles.emptyState}>
              {agendas.length || hasActiveFilters ? copy.emptyFiltered : copy.emptyDefault}
            </p>
            {hasActiveFilters && (
              <button type="button" className={styles.actionBtn} onClick={clearAllFilters}>
                {copy.clearFilters}
              </button>
            )}
          </div>
        )}
        {visibleAgendas.map((agenda, index) => {
          const allLinked = items.filter((item) => item.type !== "agenda" && linkedAgendaIds(item, itemById).includes(agenda.id));
          const agendaProposals = proposalsByItemId.get(agenda.id) || [];
          const agendaHasReview = needsReview(agenda, state) || allLinked.some((item) => needsReview(item, state));
          const agendaSelfMatched = !normalizedQuery || itemMatchesText(agenda, normalizedQuery);
          const filteredLinked = allLinked.filter((item) => {
            const textOk = agendaSelfMatched || itemMatchesText(item, normalizedQuery);
            if (!textOk) return false;
            if (item.type === "topic") return true;
            return itemMatchesFilter(item);
          });
          const topics = filteredLinked.filter((item) => {
            if (item.type !== "topic") return false;
            if (filter === "all" && typeFilter === "all" && (!normalizedQuery || itemMatchesText(item, normalizedQuery))) return true;
            return filteredLinked.some((child) => child.type !== "topic" && topicFor(child, itemById) === item.id);
          });
          const directItems = filteredLinked.filter(
            (item) => item.type !== "topic" && !topics.some((topic) => topicFor(item, itemById) === topic.id),
          );
          const hasQueryChildMatch = Boolean(normalizedQuery) && allLinked.some((item) => itemMatchesText(item, normalizedQuery));
          const agendaOpenQuestions = allLinked.filter((item) => item.type === "question" && isOpenItem(item)).length;
          const agendaOpenTasks = allLinked.filter((item) => (item.type === "task" || item.type === "commitment") && isOpenItem(item)).length;
          const agendaClaimsCount = allLinked.filter((item) => item.type === "claim").length;
          const agendaTopicsCount = allLinked.filter((item) => item.type === "topic").length;
          const hasOpenLinked = allLinked.some((item) => item.type !== "topic" && isOpenItem(item));
          const isOpen =
            openAgendas[agenda.id] ??
            (agenda.id === activeAgenda?.id ||
              hasQueryChildMatch ||
              (filter === "review" && agendaHasReview) ||
              (state.readonly && hasOpenLinked));
          const panelId = `${idPrefix}-agenda-${index}`;

          const isEditingAgenda = editingAgendaId === agenda.id && !state.readonly && !agenda.stale;

          return (
            <Collapsible.Root
              key={agenda.id}
              open={isOpen}
              onOpenChange={(nextOpen) => setOpenAgendas((prev) => ({ ...prev, [agenda.id]: nextOpen }))}
              className={styles.agendaGroup}
            >
              <div
                className={styles.agendaHeader}
                data-item-id={agenda.id}
                data-highlighted={highlightedItemId === agenda.id ? "true" : undefined}
              >
                {isEditingAgenda ? (
                  <form className={styles.agendaEditForm} onSubmit={(event) => void saveAgendaEdit(agenda, event)}>
                    <input
                      autoFocus
                      aria-label={`Edit agenda ${agenda.text}`}
                      value={editingAgendaText}
                      maxLength={2000}
                      disabled={busy}
                      onChange={(event) => setEditingAgendaText(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          cancelAgendaEdit();
                        }
                      }}
                      className={styles.textInput}
                    />
                    <button
                      type="submit"
                      disabled={busy || !editingAgendaText.trim()}
                      className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                    >
                      Save
                    </button>
                    <button type="button" disabled={busy} onClick={cancelAgendaEdit} className={styles.actionBtn}>
                      Cancel
                    </button>
                  </form>
                ) : (
                  <>
                    <Collapsible.Trigger className={styles.agendaToggleBtn} aria-controls={panelId}>
                      <ChevronRight
                        size={14}
                        strokeWidth={1.9}
                        aria-hidden="true"
                        className={`${styles.agendaChevron} ${isOpen ? styles.agendaChevronOpen : ""}`}
                      />
                      <span className={styles.agendaMain}>
                        <span className={styles.agendaSummaryText}>
                          <span className={styles.srOnly}>{index + 1}. </span>
                          {agenda.text}
                        </span>
                        {(agendaOpenQuestions > 0 || agendaOpenTasks > 0 || agendaClaimsCount > 0 || agendaTopicsCount > 0) && (
                          <span className={styles.agendaPreview}>
                            {agendaOpenQuestions > 0 && (
                              <span className={styles.agendaPreviewOpen}>{copy.agendaPreviewOpenQ(agendaOpenQuestions)}</span>
                            )}
                            {agendaOpenTasks > 0 && (
                              <span className={styles.agendaPreviewOpen}>{copy.agendaPreviewOpenT(agendaOpenTasks)}</span>
                            )}
                            {agendaClaimsCount > 0 && <span>{copy.agendaPreviewClaims(agendaClaimsCount)}</span>}
                            {agendaTopicsCount > 0 && <span>{copy.agendaPreviewTopics(agendaTopicsCount)}</span>}
                          </span>
                        )}
                      </span>
                    </Collapsible.Trigger>
                    {!agenda.human && (
                      <span className={styles.inferredPill} title={copy.autoPillTitle}>
                        {copy.autoPill}
                      </span>
                    )}
                    {agendaProposals.length > 0 && (
                      <span className={styles.groundBadge} data-tone="stale">
                        <AlertTriangle size={10.5} strokeWidth={2} aria-hidden="true" />
                        <span>{copy.approvalNeeded}</span>
                      </span>
                    )}
                    {!state.readonly && !agenda.stale && (
                      <button
                        type="button"
                        aria-label={copy.editAgendaAria}
                        title={copy.editAgendaAria}
                        disabled={busy}
                        onClick={() => {
                          setEditingAgendaId(agenda.id);
                          setEditingAgendaText(agenda.text);
                        }}
                        className={styles.iconBtn}
                      >
                        <Pencil size={12.5} strokeWidth={1.7} aria-hidden="true" />
                      </button>
                    )}
                    {state.readonly || agenda.stale ? (
                      itemStatusTone(agenda.status) === "done" ? (
                        <span
                          className={styles.agendaStatusInline}
                          aria-label={`Agenda status for ${agenda.text}: ${liveAssistStatusLabel(agenda.status, effectiveLocale)}`}
                        >
                          <Check size={12.5} strokeWidth={2.3} aria-hidden="true" />
                          <span>{liveAssistStatusLabel(agenda.status, effectiveLocale)}</span>
                        </span>
                      ) : (
                        <span
                          className={styles.readonlyStatusPill}
                          data-tone={itemStatusTone(agenda.status)}
                          aria-label={`Agenda status for ${agenda.text}: ${liveAssistStatusLabel(agenda.status, effectiveLocale)}`}
                        >
                          <span>{liveAssistStatusLabel(agenda.status, effectiveLocale)}</span>
                        </span>
                      )
                    ) : (
                      <Select
                        ariaLabel={`Agenda status for ${agenda.text}`}
                        size="sm"
                        fieldClassName={styles.statusSelectField}
                        className={styles.statusSelectTrigger}
                        value={agenda.status}
                        disabled={busy}
                        onValueChange={(nextStatus) =>
                          void onAction("edit", { id: agenda.id, expected_revision: agenda.revision, patch: { status: nextStatus } })
                        }
                        options={withCurrentStatusOption(
                          AGENDA_STATUS_OPTIONS.map((opt) => ({
                            value: opt.value,
                            label: liveAssistStatusLabel(opt.value, effectiveLocale),
                          })),
                          agenda.status,
                        )}
                      />
                    )}
                  </>
                )}
              </div>
              <Collapsible.Panel id={panelId} hiddenUntilFound className={styles.agendaBody}>
                <ProposalCallout
                  proposals={agendaProposals}
                  currentItem={{ text: agenda.text, status: agenda.status, type: agenda.type }}
                  locale={effectiveLocale}
                  busy={busy}
                  canVote={canVote}
                  onVote={(proposalId, approve) => void onAction("vote", { id: proposalId, approve })}
                />
                {topics.map((topic) => {
                  const topicItems = filteredLinked.filter((item) => item.type !== "topic" && topicFor(item, itemById) === topic.id);
                  return (
                    <div key={topic.id} className={styles.topicGroup}>
                      <div
                        className={styles.topicTitle}
                        data-item-id={topic.id}
                        data-highlighted={highlightedItemId === topic.id ? "true" : undefined}
                      >
                        <Hash size={12} strokeWidth={1.9} aria-hidden="true" className={styles.topicIcon} />
                        <span className={styles.srOnly}>{copy.topicPrefix}: </span>
                        <span className={styles.topicText}>{topic.text}</span>
                      </div>
                      {topicItems.map(renderStateItem)}
                    </div>
                  );
                })}
                {directItems.map(renderStateItem)}
                {topics.length === 0 && directItems.length === 0 && (
                  <p className={styles.emptyAgendaNote}>
                    {allLinked.length > 0 ? copy.emptyAgendaFiltered : copy.emptyAgenda}
                  </p>
                )}
              </Collapsible.Panel>
            </Collapsible.Root>
          );
        })}

        {unlinkedItems.length > 0 && (
          <section className={styles.otherSection}>
            <div className={styles.otherHead}>
              <h3 className={styles.otherTitle}>
                {agendas.length > 0
                  ? copy.otherMeetingItems(unlinkedItems.length)
                  : copy.meetingItems(unlinkedItems.length)}
              </h3>
              <div className={styles.otherHeadActions}>
                {!useGroupedBuckets && onPromoteTaskToBoard && unpromotedUnlinkedTasks.length >= 2 && (
                  <button
                    type="button"
                    disabled={anyPromoteBusy}
                    onClick={() => void handlePromoteBatch(unpromotedUnlinkedTasks)}
                    className={styles.batchPromoteBtn}
                  >
                    <KanbanSquare size={11.5} strokeWidth={1.85} aria-hidden="true" />
                    <span>
                      {batchPromoteProgress
                        ? copy.addingBatch(batchPromoteProgress.done, batchPromoteProgress.total)
                        : copy.addAllTasks(unpromotedUnlinkedTasks.length)}
                    </span>
                  </button>
                )}
                {typeFilter === "all" && distinctUnlinkedBuckets >= 2 && (
                  <div className={styles.viewModeSwitch} role="group" aria-label={copy.itemsLayoutAria}>
                    <button
                      type="button"
                      className={styles.viewModeBtn}
                      data-active={otherLayout === "grouped" ? "true" : undefined}
                      aria-pressed={otherLayout === "grouped"}
                      onClick={() => setOtherLayout("grouped")}
                    >
                      <Layers size={11.5} strokeWidth={1.8} aria-hidden="true" />
                      <span>{copy.grouped}</span>
                    </button>
                    <button
                      type="button"
                      className={styles.viewModeBtn}
                      data-active={otherLayout === "timeline" ? "true" : undefined}
                      aria-pressed={otherLayout === "timeline"}
                      onClick={() => setOtherLayout("timeline")}
                    >
                      <List size={11.5} strokeWidth={1.8} aria-hidden="true" />
                      <span>{copy.timeline}</span>
                    </button>
                  </div>
                )}
              </div>
            </div>

            {useGroupedBuckets ? (
              <div className={styles.bucketStack}>
                {TYPE_CATEGORY_ORDER.map((cat) => {
                  const bucketItems = groupedUnlinked[cat.id];
                  if (!bucketItems.length) return null;
                  if (cat.id === "claims" || cat.id === "topics") {
                    const isClaimsBucket = cat.id === "claims";
                    const expanded = isClaimsBucket ? isClaimsOpen : isTopicsOpen;
                    const setExpanded = isClaimsBucket ? setClaimsExpanded : setTopicsExpanded;
                    const bucketPanelId = `${idPrefix}-${cat.id}-bucket`;
                    return (
                      <Collapsible.Root
                        key={cat.id}
                        open={expanded}
                        onOpenChange={(nextOpen) => setExpanded(nextOpen)}
                        className={styles.itemBucket}
                      >
                        <Collapsible.Trigger className={styles.bucketToggleBtn} aria-controls={bucketPanelId}>
                          <ChevronRight
                            size={13}
                            strokeWidth={1.9}
                            aria-hidden="true"
                            className={`${styles.agendaChevron} ${expanded ? styles.agendaChevronOpen : ""}`}
                          />
                          <span className={styles.bucketTitle}>{copy.categories[cat.id].bucket}</span>
                          <span className={styles.bucketCount}>{bucketItems.length}</span>
                          {!expanded && (
                            <span className={styles.bucketHint}>
                              {isClaimsBucket ? copy.showClaims : copy.showTopics}
                            </span>
                          )}
                        </Collapsible.Trigger>
                        <Collapsible.Panel id={bucketPanelId} hiddenUntilFound className={styles.bucketItems}>
                          {bucketItems.map(renderStateItem)}
                        </Collapsible.Panel>
                      </Collapsible.Root>
                    );
                  }
                  return (
                    <div key={cat.id} className={styles.itemBucket}>
                      <div className={styles.bucketHead}>
                        <span className={styles.bucketTitle}>{copy.categories[cat.id].bucket}</span>
                        <span className={styles.bucketCount}>{bucketItems.length}</span>
                        {cat.id === "tasks" && onPromoteTaskToBoard && unpromotedBucketTasks.length >= 2 && (
                          <>
                            <div className={styles.headSpacer} />
                            <button
                              type="button"
                              disabled={anyPromoteBusy}
                              onClick={() => void handlePromoteBatch(unpromotedBucketTasks)}
                              className={styles.batchPromoteBtn}
                            >
                              <KanbanSquare size={11.5} strokeWidth={1.85} aria-hidden="true" />
                              <span>
                                {batchPromoteProgress
                                  ? copy.addingBatch(batchPromoteProgress.done, batchPromoteProgress.total)
                                  : copy.addAllTasks(unpromotedBucketTasks.length)}
                              </span>
                            </button>
                          </>
                        )}
                      </div>
                      <div className={styles.bucketItems}>{bucketItems.map(renderStateItem)}</div>
                    </div>
                  );
                })}
              </div>
            ) : (
              unlinkedItems.map(renderStateItem)
            )}
          </section>
        )}
      </div>
    </section>
  );
}
