"use client";
/** KnowledgeView — Notion-style Non-Tech Knowledge Hub (v3) for TINA's Production Web UI (`/?nav=knowledge`).
 *  - Compact Workspace Picker dropdown (`My Space`, Team Spaces, `Templates & Guides`, `+ Create new space`)
 *  - Single Unified Smart Search (filters titles immediately + searches content seamlessly)
 *  - Clean Topic-Based Sidebar (`Overview`, `Connections Map`, `Pages & Notes`, `Meeting Notes`,
 *    `Projects`, `People`, `Tasks`, `Uploaded Files`) with zero developer jargon by default
 *  - Friendly Library Overview home screen + clean single-bar Page Reader + YAML-free Page Editor
 *  - Inline Ask Tina Copilot drawer, Connections Map, Drag-and-Drop file uploads, Activity & Settings
 *    (with collapsible `Advanced · GitHub Sync`), and a subtle `Developer view` switch (OFF by default). */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  KnowledgeIcon,
  resolveKnowledgeSpaceIconName,
  type KnowledgeIconName,
} from "./okf-workspace/KnowledgeIcon";
import {
  CompanyLogo,
  SourceBrandMark,
  detectSourceBrand,
  resolveCompanyDomain,
  resolveMeetingBrand,
} from "./okf-workspace/OkfBrandMarks";
import { TinaPetAvatar } from "../ui-kit/TinaPetAvatar";
import { KnowledgeGraphCanvas } from "./KnowledgeGraphCanvas";
import { usePublishTinaUiState } from "./TinaCopilotProvider";
import { KnowledgeCopilotDrawer } from "./KnowledgeCopilotDrawer";
import { KnowledgeDocEditor } from "./KnowledgeDocEditor";
import { OkfObjectWorkspace } from "./okf-workspace/OkfObjectWorkspace";
import type { OkfCellPatch } from "./okf-workspace/OkfObjectTable";
import { OkfRecordDrawer, type OkfPropertyPatch } from "./okf-workspace/OkfRecordDrawer";
import { OkfMemoryInbox } from "./okf-workspace/OkfMemoryInbox";
import { OkfDocLinkPreviewBridge, OkfEntityPreviewProvider, OkfHoverCard } from "./okf-workspace/OkfHoverCard";
import { readOkfSplitShare, writeOkfSplitShare } from "./okf-workspace/OkfResizeHandle";
import { OkfUndoToast, type OkfUndoBatch, type OkfUndoSnapshot } from "./okf-workspace/OkfUndoToast";
import { OkfAiInlineEdit } from "./okf-workspace/OkfAiInlineEdit";
import { applyDocumentSliceEdit } from "./okf-workspace/okfAiDiff";
import {
  buildRowEnrichPrompt,
  parseEnrichResponse,
  type OkfEnrichRowFn,
} from "./okf-workspace/okfEnrichColumn";
import { streamChatTurn } from "../surfaces/chatStream";
import { ConfirmMorph } from "../ui-kit/arc/confirm-morph";
import { InlineEdit } from "../ui-kit/arc/inline-edit";
import { ResizablePanel, ResizablePanels } from "../ui-kit/arc/resizable-panels";
import {
  buildOkfWorkspaceRecords,
  getDrawerEditableFields,
  getObjectDisplayMeta,
  getPersonAvatarTone,
  getRecordMonogram,
  inferEntityTypeFromPath,
  type OkfMeetingPlatformRef,
  type OkfObjectDef,
  type OkfObjectId,
} from "./okf-workspace/okfWorkspaceModel";
import okfWsStyles from "./okf-workspace/okfObjectWorkspace.module.css";
import { LucianSpaceSwitcher, type SpaceSwitcherSection } from "./lucian/LucianSpaceSwitcher";
import { LucianBreadcrumb, type BreadcrumbStep } from "./lucian/LucianBreadcrumb";
import { LucianScrollToc } from "./lucian/LucianScrollToc";
import { LucianSelectionTooltip } from "./lucian/LucianSelectionTooltip";
import { LucianSkeletonList } from "./lucian/LucianSkeletonCard";
import { LucianEmptyState } from "./lucian/LucianEmptyState";
import { LucianGlidingTooltipGroup } from "./lucian/LucianGlidingTooltip";
import { LucianSlidingTabs, type SlidingTabOption } from "./lucian/LucianSlidingTabs";
import { LucianMorphingNewMenu, type MorphingMenuAction } from "./lucian/LucianMorphingNewMenu";
import { LucianUploadDropOverlay } from "./lucian/LucianUploadDropOverlay";
import { LucianUploadProgressPanel, type UploadTaskItem } from "./lucian/LucianUploadProgressPanel";
import { LucianTypeNameConfirm } from "./lucian/LucianTypeNameConfirm";
import { LucianActivityChangelog } from "./lucian/LucianActivityChangelog";
import { LucianCopyInvite } from "./lucian/LucianCopyInvite";
import { LucianCheckbox, LucianSwitch } from "./lucian/LucianFormControls";
import { emitWebToast } from "./lucian/webToast";
import { readKnowledgeCopilotOpen, writeKnowledgeCopilotOpen } from "./askSessionPersistence";
import {
  CATEGORY_BY_ID,
  LIBRARY_CATEGORIES,
  buildFriendlyMovePath,
  buildNewPageTemplate,
  categorizePath,
  ensureEntityFrontmatterForPath,
  extractDocumentDateKey,
  fileExtensionBadge,
  formatOkfDateInput,
  formatShortIsoDate,
  friendlyPageTitle,
  humanizeSlug,
  inferSourceMeetingId,
  isOkfConceptPath,
  needsNoteTitleHydration,
  friendlyRoleLabel,
  friendlyWorkspaceLabel,
  isUploadedOrNonMarkdown,
  parseDocumentClean,
  patchFrontmatterField,
  renameDocumentTitle,
  safeExternalHttpUrl,
  sectionFromPath,
  upsertFrontmatterField,
  upsertFrontmatterList,
  visibleHumanMetadata,
  type LibraryCategory,
  type NewPageKind,
} from "./knowledgeFriendly";
import { MdxDoc } from "../ui-kit/MdxDoc";
import { ScrollArea } from "../ui-kit/ScrollArea";
import { ScrollFade, useScrollFade } from "../ui-kit/ScrollFade";
import { TreeView, type TreeNode as UiTreeNode } from "../ui-kit/TreeView";
import {
  DocMetaContext,
  DocNavContext,
  invalidateDocLinkCaches,
  resolveDocRef,
  type DocNavigate,
} from "../ui-kit/docLinks";
import { meetingSourceClock, meetingWikiReference, useMeetingWikiSource } from "../surfaces/meetingWikiSource";
import type { MeetingMock } from "../surfaces/meetingModel";
import { ApiError, presentError } from "../surfaces/apiClient";
import {
  activateWorkspace,
  archiveWorkspace,
  createSharedWorkspace,
  createWorkspace,
  deactivateWorkspace,
  deleteWorkspace,
  deleteWorkspaceDocument,
  exportWorkspaceOkfZip,
  getGitToken,
  gitRemoteStatus,
  importWorkspaceOkfZip,
  leaveWorkspace,
  listSharedMemberships,
  listWorkspaceMembers,
  listWorkspaceMemory,
  listWorkspaceTree,
  mintInvite,
  moveWorkspaceDocument,
  previewMoveWorkspaceDocument,
  publishWorkspace,
  pullWorkspace,
  pushWorkspace,
  readActiveSet,
  readAttachedWorkspaces,
  readWorkspaceDocument,
  readWorkspaceFile,
  readWorkspaceGit,
  readWorkspaceGitDiff,
  readWorkspaceOkfStatus,
  readWorkspacePurpose,
  renameWorkspace,
  saveWorkspaceDocument,
  searchWorkspaceContent,
  setSharedActive,
  shareEnableWorkspace,
  supersedeWorkspaceDocument,
  unshareWorkspace,
  upgradeWorkspaceOkfBundle,
  uploadWorkspaceFiles,
  validateWorkspaceOkfBundle,
  verifyWorkspaceDocument,
  writeWorkspacePurpose,
  type ActiveMount,
  type AttachedWorkspaces,
  type DocumentMovePreview,
  type GitRemoteStatus,
  type GitState,
  type Membership,
  type SavedGitToken,
  type WorkspaceDocument,
  type WorkspaceMember,
  type WorkspaceMemoryList,
  type WorkspaceOkfStatus,
  type WorkspaceOkfValidationIssue,
  type WorkspaceOkfValidationResult,
  type WorkspaceSearchHit,
} from "../surfaces/workspaceApi";
import styles from "./knowledgeView.module.css";

type KnowledgeTab = "documents" | "graph" | "sync";

const CONTEXT_RAIL_TABS: ReadonlyArray<SlidingTabOption<"outline" | "sources">> = [
  { id: "outline", label: "Outline" },
  { id: "sources", label: "Sources" },
];

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback below
    }
  }
  if (typeof document === "undefined" || typeof document.execCommand !== "function") return false;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(ta);
  }
  return ok;
}

function MeetingSourceList({ check, meeting, limit }: {
  check: ReturnType<typeof useMeetingWikiSource>;
  meeting: string;
  limit?: number;
}) {
  const [openSource, setOpenSource] = useState<string | null>(null);
  const citations = check?.citations
    .filter((item) => item.kind === "transcript" && Number.isFinite(item.start_ms))
    .slice(0, limit);
  if (!citations?.length) {
    return <p className={styles.sourceHint}>{check
      ? "No verified transcript excerpts to show."
      : "Checking transcript sources…"}</p>;
  }
  return (
    <ul className={styles.sourceList}>
      {citations.map((item) => {
        const time = meetingSourceClock(item.start_ms);
        const sourceMeeting = item.meeting_id ?? meeting;
        const expanded = openSource === item.id;
        return (
          <li key={item.id}>
            <button type="button" className={styles.sourceJump} aria-expanded={expanded}
              onClick={() => setOpenSource(expanded ? null : item.id)}>
              <span className={styles.sourceTime}>{time}</span>
              <span className={styles.sourceExcerpt}>
                {item.meeting_title && String(sourceMeeting) !== meeting && <small>{item.meeting_title}</small>}
                <span>{item.quote}</span>
              </span>
            </button>
            {expanded && (
              <div className={styles.sourceDetail}>
                {item.speaker_name && <small>{item.speaker_name}</small>}
                <blockquote>{item.quote}</blockquote>
                {item.audio_available && item.segment_id && (
                  <audio controls preload="none" aria-label={`Play source audio at ${time}`}
                    src={`/api/transcripts/by-id/${encodeURIComponent(sourceMeeting)}/segments/${encodeURIComponent(item.segment_id)}/audio`} />
                )}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

interface WorkspaceEntry {
  id: string;
  slug?: string;
  slotSlug?: string;
  rawName: string;
  name: string;
  kind: "personal" | "extra" | "shared" | "global";
  role?: string;
  roleLabel: string;
  mounted: boolean;
  readOnly: boolean;
}

interface ArchivedSpaceEntry {
  slotSlug: string;
  rawName: string;
  name: string;
}

type SpaceLifecycleModal =
  | {
      action: "delete";
      kind: "extra" | "shared" | "archived";
      slug: string;
      name: string;
      rawName: string;
    }
  | {
      action: "unshare";
      workspaceId: string;
      name: string;
      rawName: string;
    }
  | {
      action: "leave";
      workspaceId: string;
      name: string;
    };

interface TreeNode {
  name: string;
  path: string;
  isDir: boolean;
  children: TreeNode[];
}

interface CrossSearchHit extends WorkspaceSearchHit {
  wsId: string;
  wsName: string;
}

interface HistoryEntry {
  wsId: string;
  path: string;
}

interface OutlineHeading {
  level: 2 | 3 | 4;
  text: string;
}

export interface KnowledgeDeepLink {
  ws?: string;
  doc?: string;
  tab?: KnowledgeTab;
}

const DEV_VIEW_STORAGE_KEY = "tina.knowledge.devView";
const LAYOUT_MODE_STORAGE_KEY = "tina.knowledge.layoutMode";

function readInitialDevView(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(DEV_VIEW_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function readInitialLayoutMode(): "objects" | "classic" {
  if (typeof window === "undefined") return "objects";
  try {
    const raw = window.localStorage.getItem(LAYOUT_MODE_STORAGE_KEY);
    return raw === "classic" ? "classic" : "objects";
  } catch {
    return "objects";
  }
}

function buildTree(paths: string[]): TreeNode[] {
  const root: TreeNode = { name: "", path: "", isDir: true, children: [] };
  for (const raw of [...paths].sort()) {
    const parts = raw.split("/").filter(Boolean);
    let cur = root;
    parts.forEach((part, idx) => {
      const isLeaf = idx === parts.length - 1;
      const curPath = parts.slice(0, idx + 1).join("/");
      let next = cur.children.find((c) => c.name === part && c.isDir === !isLeaf);
      if (!next) {
        next = { name: part, path: curPath, isDir: !isLeaf, children: [] };
        cur.children.push(next);
      }
      cur = next;
    });
  }
  const sortNodes = (nodes: TreeNode[]): TreeNode[] =>
    nodes
      .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name))
      .map((n) => (n.isDir ? { ...n, children: sortNodes(n.children) } : n));
  return sortNodes(root.children);
}

function titleCacheKey(wsId: string | undefined, slug: string | undefined, path: string): string {
  return `${wsId ?? ""}:${slug ?? ""}:${path}`;
}

function sortHydrationCandidates(paths: string[]): string[] {
  return [...paths].sort((a, b) => {
    const da = a.match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? "";
    const db = b.match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? "";
    if (da !== db) return db.localeCompare(da);
    return a.localeCompare(b);
  });
}

function extractHeadings(markdown: string): OutlineHeading[] {
  const headings: OutlineHeading[] = [];
  let inFence = false;
  for (const raw of markdown.split(/\r?\n/)) {
    if (raw.trim().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = raw.match(/^(#{2,4})\s+(.+?)\s*#*\s*$/);
    if (m) {
      headings.push({
        level: m[1].length as 2 | 3 | 4,
        text: m[2]
          .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
          .replace(/[*_`[\]]/g, "")
          .trim(),
      });
    }
  }
  return headings;
}

function toRawUiTreeNodes(nodes: TreeNode[]): UiTreeNode[] {
  return nodes.map((node) =>
    node.isDir
      ? {
          id: node.path,
          label: node.name,
          title: node.path,
          badge: node.children.length,
          children: toRawUiTreeNodes(node.children),
        }
      : {
          id: node.path,
          label: node.name,
          title: node.path,
        },
  );
}

function renderDiffLines(diff: string): ReactNode {
  return diff.split("\n").map((line, i) => {
    const isMeta =
      line.startsWith("@@") ||
      line.startsWith("diff ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ");
    const cls = isMeta
      ? styles.diffMeta
      : line.startsWith("+")
        ? styles.diffAdd
        : line.startsWith("-")
          ? styles.diffDel
          : "";
    return (
      <div key={i} className={cls}>
        {line || " "}
      </div>
    );
  });
}

function readUrlDeepLink(): KnowledgeDeepLink {
  if (typeof window === "undefined") return {};
  const sp = new URLSearchParams(window.location.search);
  const tabRaw = sp.get("tab");
  const tab: KnowledgeTab | undefined =
    tabRaw === "documents" || tabRaw === "graph" || tabRaw === "sync" ? tabRaw : undefined;
  return {
    ws: sp.get("ws") || undefined,
    doc: sp.get("doc") || undefined,
    tab,
  };
}

function syncKnowledgeUrl(wsSlug: string | undefined, docPath: string | null, tab: KnowledgeTab) {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (url.pathname !== "/") return;
  url.searchParams.set("nav", "knowledge");
  if (wsSlug) url.searchParams.set("ws", wsSlug);
  else url.searchParams.delete("ws");
  if (docPath) url.searchParams.set("doc", docPath);
  else url.searchParams.delete("doc");
  if (tab !== "documents" || docPath) url.searchParams.set("tab", tab);
  else url.searchParams.delete("tab");
  const next = `${url.pathname}?${url.searchParams.toString()}${url.hash}`;
  if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== next) {
    try {
      window.history.replaceState(window.history.state, "", next);
    } catch {
      /* ignore sandboxed history */
    }
  }
}

function resolveWorkspaceIdBySlug(workspaces: WorkspaceEntry[], wsParam?: string): string | null {
  if (!wsParam || wsParam === "personal") return "personal";
  if (wsParam === "_global" || wsParam === "global") return "global";
  const match = workspaces.find((w) => w.slug === wsParam || w.slotSlug === wsParam || w.id === wsParam);
  return match?.id ?? null;
}

const NEW_PAGE_CARDS: ReadonlyArray<{
  kind: NewPageKind;
  title: string;
  desc: string;
  placeholder: string;
  icon: KnowledgeIconName;
}> = [
  { kind: "company", title: "Company", desc: "Account, partner, or vendor", placeholder: "Company name (e.g., Acme Corp)", icon: "building" },
  { kind: "person", title: "Person", desc: "Contact, teammate, or decision maker", placeholder: "Full name (e.g., Jane Liu)", icon: "user" },
  { kind: "research", title: "Research", desc: "Deep dive, benchmark, or synthesis note", placeholder: "Research topic (e.g., Strands Agent Comparison)", icon: "bookOpen" },
  { kind: "meeting", title: "Meeting", desc: "Meeting summary, attendees, and action items", placeholder: "Meeting title (e.g., Q1 Roadmap Sync)", icon: "video" },
  { kind: "task", title: "Task", desc: "Action item with priority, owner, and due date", placeholder: "Task title (e.g., Send pilot proposal)", icon: "checkSquare" },
  { kind: "project", title: "Project", desc: "Initiative with goals, phase, and milestones", placeholder: "Project name (e.g., Mobile Checkout v2)", icon: "project" },
  { kind: "decision", title: "Decision", desc: "Recorded decision with owner and rationale", placeholder: "Decision title (e.g., Adopt Postgres for analytics)", icon: "decision" },
  { kind: "concept", title: "Concept", desc: "Playbook, convention, or technical spec", placeholder: "Concept name (e.g., Release Checklist)", icon: "concept" },
  { kind: "notes", title: "Quick Note", desc: "Scratchpad, ideas, or working draft", placeholder: "Note title (e.g., Onboarding Ideas)", icon: "notePencil" },
  { kind: "wiki", title: "Wiki Page", desc: "General guide or team documentation", placeholder: "Page title (e.g., Q4 Product Plan)", icon: "fileText" },
];

interface NewDocQuickFieldDef {
  key: string;
  label: string;
  kind: "text" | "date" | "email" | "select";
  placeholder: string;
  options?: readonly string[];
}

const NEW_DOC_QUICK_FIELDS: Readonly<Record<NewPageKind, readonly NewDocQuickFieldDef[]>> = {
  company: [
    { key: "domain", label: "Domain", kind: "text", placeholder: "acme.io" },
    { key: "industry", label: "Industry", kind: "text", placeholder: "Logistics" },
    { key: "owner", label: "Owner", kind: "text", placeholder: "Jane Liu" },
    { key: "tags", label: "Tags", kind: "text", placeholder: "prospect, enterprise" },
  ],
  person: [
    { key: "role", label: "Role", kind: "text", placeholder: "VP Engineering" },
    { key: "company", label: "Company", kind: "text", placeholder: "Acme Corp" },
    { key: "email", label: "Email", kind: "email", placeholder: "jane@acme.io" },
    { key: "tags", label: "Tags", kind: "text", placeholder: "decision-maker" },
  ],
  research: [
    { key: "owner", label: "Owner", kind: "text", placeholder: "Your name" },
    { key: "tags", label: "Tags", kind: "text", placeholder: "research, ai" },
  ],
  meeting: [
    { key: "date", label: "Date", kind: "date", placeholder: "" },
    { key: "participants", label: "Participants", kind: "text", placeholder: "Jane, Ryan" },
  ],
  task: [
    { key: "priority", label: "Priority", kind: "select", placeholder: "None", options: ["high", "medium", "low"] },
    { key: "due", label: "Due date", kind: "date", placeholder: "" },
    { key: "assignee", label: "Assignee", kind: "text", placeholder: "Jane Liu" },
    { key: "tags", label: "Tags", kind: "text", placeholder: "followup, q1" },
  ],
  project: [
    { key: "phase", label: "Phase", kind: "text", placeholder: "Planning" },
    { key: "owner", label: "Owner", kind: "text", placeholder: "Ryan" },
  ],
  decision: [
    { key: "owner", label: "Owner", kind: "text", placeholder: "Ryan" },
    { key: "phase", label: "Phase", kind: "text", placeholder: "Proposal" },
  ],
  concept: [
    { key: "owner", label: "Owner", kind: "text", placeholder: "Ryan" },
    { key: "tags", label: "Tags", kind: "text", placeholder: "playbook, spec" },
  ],
  notes: [
    { key: "tags", label: "Tags", kind: "text", placeholder: "draft, ideas" },
  ],
  wiki: [
    { key: "tags", label: "Tags", kind: "text", placeholder: "guide, team" },
  ],
};

const CUSTOM_OBJECT_QUICK_FIELDS: readonly NewDocQuickFieldDef[] = [
  { key: "owner", label: "Owner", kind: "text", placeholder: "Assign owner" },
  { key: "tags", label: "Tags", kind: "text", placeholder: "tag1, tag2" },
];

const FULL_PAGE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface FullPagePropertyRow {
  key: string;
  label: string;
  value: string;
  href?: string;
  external?: boolean;
  warn?: boolean;
}

function normalizeFullPageDomainHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  return safeExternalHttpUrl(candidate);
}

const HEALTH_ISSUE_META: Readonly<Record<string, { title: string; summary: string }>> = {
  invalid_yaml: {
    title: "Formatting error in page header",
    summary: "Metadata at the top of these pages could not be parsed.",
  },
  missing_type: {
    title: "Missing object type",
    summary: "Pages in the knowledge folder need a type such as Company, Person, or Task.",
  },
  missing_title: {
    title: "Missing page title",
    summary: "Add a title so these pages show cleanly in tables and search.",
  },
  broken_superseded_by: {
    title: "Broken replacement link",
    summary: "These deprecated pages point to a replacement that is missing or invalid.",
  },
  supersession_cycle: {
    title: "Circular replacement link",
    summary: "Replacement links loop back to an earlier page.",
  },
  superseded_without_deprecated: {
    title: "Replacement set on active page",
    summary: "A replacement page is linked, but the status is not marked deprecated.",
  },
  malformed_stale_after: {
    title: "Invalid review date",
    summary: "Review date could not be read and is treated as overdue.",
  },
  stale_document: {
    title: "Overdue for review",
    summary: "Scheduled review date has passed — open and re-verify.",
  },
  contested_decision: {
    title: "Conflicting decision",
    summary: "Conflicting statements were detected across meetings — review sources to resolve.",
  },
  bundle_legacy_version: {
    title: "Space metadata upgrade available",
    summary: "Upgrade once so Obsidian, Claude Code, and external tools recognize this space.",
  },
  index_forbidden_type: {
    title: "Unexpected field in index file",
    summary: "Reserved index files should not declare an entity type.",
  },
  log_forbidden_type: {
    title: "Unexpected field in log file",
    summary: "Reserved log files should not declare an entity type.",
  },
  malformed_generated: {
    title: "Invalid creation timestamp",
    summary: "Generated metadata has an unreadable date or actor.",
  },
  malformed_verified: {
    title: "Invalid verification entry",
    summary: "One or more verification records are missing an actor or valid date.",
  },
  unsafe_source_uri: {
    title: "Unsafe source link",
    summary: "Remove unsupported link protocols from cited sources.",
  },
  invalid_source: {
    title: "Incomplete source citation",
    summary: "A listed source entry is missing its resource link.",
  },
  broken_source_link: {
    title: "Missing cited source",
    summary: "A cited source file could not be found in this space.",
  },
  non_okf_status: {
    title: "Legacy status labels",
    summary: "Uses older status values (such as open or active) instead of draft, stable, or deprecated.",
  },
  unknown_status: {
    title: "Unrecognized status value",
    summary: "Expected draft, stable, or deprecated.",
  },
  needs_reverification: {
    title: "Edited since last review",
    summary: "Re-verify these pages to restore Human-reviewed trust.",
  },
};

interface HealthIssueGroup {
  key: string;
  code: string;
  severity: WorkspaceOkfValidationIssue["severity"];
  title: string;
  summary: string;
  defaultOpen: boolean;
  allSameMessage: boolean;
  items: WorkspaceOkfValidationIssue[];
}

const HEALTH_GROUP_INITIAL_LIMIT = 5;

const HEALTH_SEVERITY_RANK: Readonly<Record<WorkspaceOkfValidationIssue["severity"], number>> = {
  error: 0,
  warning: 1,
  info: 2,
};

function groupHealthIssues(issues: readonly WorkspaceOkfValidationIssue[]): HealthIssueGroup[] {
  const byKey = new Map<string, HealthIssueGroup>();
  for (const issue of issues) {
    const code = issue.code || "unknown";
    const key = `${issue.severity}:${code}`;
    let group = byKey.get(key);
    if (!group) {
      const meta = HEALTH_ISSUE_META[code];
      group = {
        key,
        code,
        severity: issue.severity,
        title: meta?.title ?? humanizeSlug(code),
        summary: meta?.summary ?? "",
        defaultOpen: issue.severity !== "info",
        allSameMessage: true,
        items: [],
      };
      byKey.set(key, group);
    }
    group.items.push(issue);
  }
  const groups = Array.from(byKey.values());
  for (const g of groups) {
    if (g.severity === "info" && g.items.length < 2) {
      g.defaultOpen = true;
    }
    const firstMsg = g.items[0]?.message.trim() ?? "";
    g.allSameMessage = g.items.length > 1 && Boolean(g.summary) && g.items.every((it) => it.message.trim() === firstMsg);
  }
  groups.sort((a, b) => {
    const sevDiff = HEALTH_SEVERITY_RANK[a.severity] - HEALTH_SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    return b.items.length - a.items.length;
  });
  return groups;
}

export function KnowledgeView({
  onAskTina,
  onOpenGitHubSettings,
  onOpenMeeting,
  meetings,
  initialTarget,
  onConsumeInitialTarget,
  onActiveWorkspaceChange,
  initialLayoutMode,
}: {
  onAskTina: (prompt: string, mode?: "send" | "draft") => void;
  onOpenGitHubSettings?: () => void;
  onOpenMeeting?: (meetingId: string) => void;
  meetings?: readonly (Pick<MeetingMock, "id" | "title"> &
    Partial<Pick<MeetingMock, "platform" | "meeting_url">>)[];
  initialTarget?: KnowledgeDeepLink | null;
  onConsumeInitialTarget?: () => void;
  onActiveWorkspaceChange?: (wsSlug: string) => void;
  initialLayoutMode?: "objects" | "classic";
}) {
  const bootLink = useMemo(() => initialTarget ?? readUrlDeepLink(), []); // eslint-disable-line react-hooks/exhaustive-deps
  const pendingDeepLinkRef = useRef<KnowledgeDeepLink | null>(
    bootLink.ws || bootLink.doc || bootLink.tab ? bootLink : null,
  );
  const [pendingDeepLinkWs, setPendingDeepLinkWs] = useState<string | null>(() =>
    bootLink.ws ? bootLink.ws : null,
  );
  const awaitingDeepLinkWs = Boolean(pendingDeepLinkWs);

  // ── Twenty-style OKF Object Workspace vs Classic Tree layout mode ────
  const [layoutMode, setLayoutMode] = useState<"objects" | "classic">(
    () => initialLayoutMode ?? readInitialLayoutMode(),
  );
  const [activeObjectId, setActiveObjectId] = useState<OkfObjectId>("all");
  const [fullPageReader, setFullPageReader] = useState<boolean>(() => Boolean(bootLink.doc));
  const [memoryData, setMemoryData] = useState<WorkspaceMemoryList | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [bulkOkfBusy, setBulkOkfBusy] = useState(false);
  const [bulkOkfStatus, setBulkOkfStatus] = useState<string | null>(null);
  const [quickVerifyingPath, setQuickVerifyingPath] = useState<string | null>(null);
  const [patchingPropertyDocKey, setPatchingPropertyDocKey] = useState<string | null>(null);
  const [newDocCustomEntityType, setNewDocCustomEntityType] = useState<string | null>(null);

  const switchLayoutMode = useCallback((next: "objects" | "classic") => {
    setLayoutMode(next);
    if (next === "objects") {
      setFullPageReader(false);
      setActiveTab("documents");
      setSelectedPath((prev) => (prev && isUploadedOrNonMarkdown(prev) ? null : prev));
    }
    try {
      window.localStorage.setItem(LAYOUT_MODE_STORAGE_KEY, next);
    } catch {
      /* ignore storage errors */
    }
  }, []);

  const refreshMemoryInbox = useCallback(async () => {
    setMemoryLoading(true);
    try {
      const next = await listWorkspaceMemory();
      setMemoryData(next);
    } catch {
      // Non-fatal: keep previous memory list if endpoint is unavailable
    } finally {
      setMemoryLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshMemoryInbox();
  }, [refreshMemoryInbox]);

  // ── Developer view preference (OFF by default) ───────────────────────
  const [devView, setDevView] = useState<boolean>(readInitialDevView);
  const toggleDevView = useCallback(() => {
    setDevView((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(DEV_VIEW_STORAGE_KEY, next ? "1" : "0");
      } catch {
        /* ignore storage errors */
      }
      return next;
    });
  }, []);

  // ── Workspaces & Picker state ────────────────────────────────────────
  const [attached, setAttached] = useState<AttachedWorkspaces>({ active: null, slots: {} });
  const [activeSet, setActiveSet] = useState<ActiveMount[]>([]);
  const [memberships, setMemberships] = useState<Membership[]>([]);
  const [hasGlobal, setHasGlobal] = useState(false);
  const [selectedWsId, setSelectedWsId] = useState<string>("personal");
  const [wsLoading, setWsLoading] = useState(true);
  const [wsMenuOpen, setWsMenuOpen] = useState(false);
  const [pageMenuOpen, setPageMenuOpen] = useState(false);
  const [mobileRailOpen, setMobileRailOpen] = useState(false);

  // Create space & lifecycle confirmation modals
  const [createWsOpen, setCreateWsOpen] = useState(false);
  const [newWsName, setNewWsName] = useState("");
  const [newWsShared, setNewWsShared] = useState(false);
  const [createWsError, setCreateWsError] = useState<string | null>(null);
  const [lifecycleModal, setLifecycleModal] = useState<SpaceLifecycleModal | null>(null);
  const [deleteConfirmInput, setDeleteConfirmInput] = useState("");
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const [spaceMembers, setSpaceMembers] = useState<WorkspaceMember[]>([]);
  const archivedSectionRef = useRef<HTMLElement>(null);

  // ── Library & Unified Search state ───────────────────────────────────
  const [files, setFiles] = useState<string[]>([]);
  const [treeLoading, setTreeLoading] = useState(false);
  const [loadedTreeId, setLoadedTreeId] = useState<string | null>(null);
  const treeRequest = useRef(0);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set(["kg", "kg/entities", "docs", "wiki"]));
  const [collapsedCats, setCollapsedCats] = useState<Set<LibraryCategory>>(() => new Set());
  const [searchQuery, setSearchQuery] = useState("");
  const [meetingNotesOnly, setMeetingNotesOnly] = useState(false);
  const [libraryLimit, setLibraryLimit] = useState(24);
  const [searchAllSpaces, setSearchAllSpaces] = useState(false);
  const [contentResults, setContentResults] = useState<{ key: string; hits: CrossSearchHit[] } | null>(null);
  const searchRequest = useRef(0);

  // ── Main pane navigation, Document, Copilot & History state ──────────
  const [activeTab, setActiveTab] = useState<KnowledgeTab>(bootLink.tab ?? "documents");
  const [selectedPath, setSelectedPath] = useState<string | null>(bootLink.doc ?? null);
  // Reset fullPageReader cleanly whenever selectedPath clears (delete, space switch, etc.)
  useEffect(() => {
    if (!selectedPath && fullPageReader) {
      setFullPageReader(false);
    }
  }, [selectedPath, fullPageReader]);
  const [documentValue, setDoc] = useState<WorkspaceDocument | null>(null);
  const [loadedDocKey, setLoadedDocKey] = useState<string | null>(null);
  const docRequest = useRef(0);
  const [docLoading, setDocLoading] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [commitOnSave, setCommitOnSave] = useState(true);
  const [commitMsg, setCommitMsg] = useState("");
  const [copilotOpen, setCopilotOpen] = useState<boolean>(() => readKnowledgeCopilotOpen());
  const [copilotSeedPrompt, setCopilotSeedPrompt] = useState<string | null>(null);
  const [contextView, setContextView] = useState<"outline" | "sources" | null>("outline");
  const contextRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    writeKnowledgeCopilotOpen(copilotOpen);
  }, [copilotOpen]);
  const [graphRefreshKey, setGraphRefreshKey] = useState(0);
  const [undoBatch, setUndoBatch] = useState<OkfUndoBatch | null>(null);
  const undoBatchIdRef = useRef(0);
  const pushUndoSnapshots = useCallback((entries: readonly OkfUndoSnapshot[]) => {
    if (entries.length === 0) return;
    setUndoBatch((prev) => {
      const sameWs =
        prev &&
        prev.entries.length > 0 &&
        prev.entries[0]!.wsId === entries[0]!.wsId &&
        prev.entries[0]!.slug === entries[0]!.slug;
      if (sameWs && prev) {
        const merged = new Map<string, OkfUndoSnapshot>();
        for (const e of prev.entries) merged.set(e.path, e);
        for (const e of entries) {
          if (!merged.has(e.path)) merged.set(e.path, e);
        }
        return {
          id: prev.id,
          revision: prev.revision + 1,
          entries: Array.from(merged.values()),
        };
      }
      undoBatchIdRef.current += 1;
      return {
        id: undoBatchIdRef.current,
        revision: 1,
        entries: [...entries],
      };
    });
  }, []);
  const [initialOutlineShare] = useState<number>(() => readOkfSplitShare("outline", 22, 14, 38));
  const [isDesktopDocSplit, setIsDesktopDocSplit] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
    const mq = window.matchMedia("(min-width: 1181px)");
    return mq.matches || window.innerWidth >= 1181;
  });
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 1181px)");
    const sync = () => setIsDesktopDocSplit(mq.matches || window.innerWidth >= 1181);
    sync();
    mq.addEventListener?.("change", sync);
    window.addEventListener("resize", sync);
    return () => {
      mq.removeEventListener?.("change", sync);
      window.removeEventListener("resize", sync);
    };
  }, []);
  const [backlinks, setBacklinks] = useState<WorkspaceSearchHit[]>([]);
  const [backlinksLoading, setBacklinksLoading] = useState(false);

  // Reading history stack (Back / Forward) — combined state avoids nested setState inside updaters
  const [navState, setNavState] = useState<{ items: HistoryEntry[]; index: number }>({ items: [], index: -1 });
  const navHistory = navState.items;
  const navIndex = navState.index;
  const navigatingHistoryRef = useRef(false);

  // Drag & drop upload state + #075 per-file upload progress queue
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);
  const [uploadTasks, setUploadTasks] = useState<UploadTaskItem[]>([]);
  const [uploadPanelHovered, setUploadPanelHovered] = useState(false);
  const uploadTasksRef = useRef<UploadTaskItem[]>([]);
  uploadTasksRef.current = uploadTasks;
  const uploadIntervalsRef = useRef<Map<string, number>>(new Map());
  const uploadDismissTimerRef = useRef<number>(0);
  const pendingUploadsRef = useRef(0);

  useEffect(() => {
    const intervals = uploadIntervalsRef.current;
    return () => {
      for (const timerId of intervals.values()) window.clearInterval(timerId);
      intervals.clear();
      if (uploadDismissTimerRef.current) window.clearTimeout(uploadDismissTimerRef.current);
    };
  }, []);

  // Guard against missed dragleave events (fast pointer exit, outside drop, or Esc) so #032 overlay never sticks
  useEffect(() => {
    if (!dragActive) return;
    const clearDrag = () => {
      dragDepthRef.current = 0;
      setDragActive(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") clearDrag();
    };
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("drop", clearDrag);
    window.addEventListener("blur", clearDrag);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("drop", clearDrag);
      window.removeEventListener("blur", clearDrag);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [dragActive]);

  // Auto-dismiss completed upload panel after 6s only when every item succeeded AND user isn't hovering/focusing it
  useEffect(() => {
    if (uploadDismissTimerRef.current) {
      window.clearTimeout(uploadDismissTimerRef.current);
      uploadDismissTimerRef.current = 0;
    }
    if (!uploadPanelHovered && uploadTasks.length > 0 && uploadTasks.every((t) => t.status === "ok")) {
      uploadDismissTimerRef.current = window.setTimeout(() => {
        uploadDismissTimerRef.current = 0;
        setUploadTasks((prev) => (prev.every((t) => t.status === "ok") ? [] : prev));
      }, 6000);
    }
  }, [uploadPanelHovered, uploadTasks]);

  // ── Modals: Create Page & Rename/Move Page ───────────────────────────
  const [newDocOpen, setNewDocOpen] = useState(false);
  const [newDocKind, setNewDocKind] = useState<NewPageKind>("wiki");
  const [newDocTitle, setNewDocTitle] = useState("");
  const [newDocFields, setNewDocFields] = useState<Record<string, string>>({});
  const [newDocCustomPath, setNewDocCustomPath] = useState("");
  const [newDocError, setNewDocError] = useState<string | null>(null);

  const [moveOpen, setMoveOpen] = useState(false);
  const [moveName, setMoveName] = useState("");
  const [moveSection, setMoveSection] = useState<"wiki" | "notes" | "project" | "person" | "task">("wiki");
  const [moveDest, setMoveDest] = useState("");
  const [moveUpdateLinks, setMoveUpdateLinks] = useState(true);
  const [movePreview, setMovePreview] = useState<DocumentMovePreview | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);

  // ── Activity, Settings & Advanced GitHub Sync state ──────────────────
  const [gitState, setGitState] = useState<GitState | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);
  const gitRequestRef = useRef(0);
  const [remoteStatus, setRemoteStatus] = useState<GitRemoteStatus | null>(null);
  const [gitToken, setGitToken] = useState<SavedGitToken>({ set: false, masked: null });
  const [advancedSyncOpen, setAdvancedSyncOpen] = useState(false);
  const [expandedSha, setExpandedSha] = useState<string | null>(null);
  const [showDiffSha, setShowDiffSha] = useState<string | null>(null);
  const [diffsBySha, setDiffsBySha] = useState<Record<string, string>>({});
  const [diffErrorsBySha, setDiffErrorsBySha] = useState<Record<string, string>>({});
  const diffWorkspaceRef = useRef<string | undefined>(undefined);
  const [purpose, setPurpose] = useState("");
  const [purposeDraft, setPurposeDraft] = useState("");
  const [renameDraft, setRenameDraft] = useState("");
  const [publishRepoName, setPublishRepoName] = useState("");
  const [publishPrivate, setPublishPrivate] = useState(true);
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [inviteCopied, setInviteCopied] = useState(false);
  const inviteCopyTimerRef = useRef<number>(0);

  useEffect(() => {
    setInviteCopied(false);
    if (inviteCopyTimerRef.current) {
      window.clearTimeout(inviteCopyTimerRef.current);
      inviteCopyTimerRef.current = 0;
    }
    return () => {
      if (inviteCopyTimerRef.current) {
        window.clearTimeout(inviteCopyTimerRef.current);
        inviteCopyTimerRef.current = 0;
      }
    };
  }, [inviteLink]);

  // ── Global status banners & OKF v0.3 review workflow ─────────────────
  const [busy, setBusy] = useState(false);
  const [verifyingDocKey, setVerifyingDocKey] = useState<string | null>(null);
  const [supersedingDocKey, setSupersedingDocKey] = useState<string | null>(null);
  const [supersedeOpen, setSupersedeOpen] = useState(false);
  const [supersedeTarget, setSupersedeTarget] = useState("");
  const [supersedeQuery, setSupersedeQuery] = useState("");
  const [supersedeError, setSupersedeError] = useState<string | null>(null);
  const [upgradingBundleWsId, setUpgradingBundleWsId] = useState<string | null>(null);
  const [exportingBundleWsIds, setExportingBundleWsIds] = useState<Set<string>>(() => new Set());
  const exportingBundleWsRef = useRef<Set<string>>(new Set());
  const [importingBundleWsIds, setImportingBundleWsIds] = useState<Set<string>>(() => new Set());
  const importingBundleWsRef = useRef<Set<string>>(new Set());
  const [okfExportAll, setOkfExportAll] = useState(false);
  const [okfImportOverwrite, setOkfImportOverwrite] = useState(false);
  const [pendingOverwriteImport, setPendingOverwriteImport] = useState<{ file: File; ws: WorkspaceEntry } | null>(null);
  const [pendingDiscardAction, setPendingDiscardAction] = useState<(() => void) | null>(null);
  const okfImportInputRef = useRef<HTMLInputElement>(null);
  const [okfStatus, setOkfStatus] = useState<WorkspaceOkfStatus | null>(null);
  const [okfFilter, setOkfFilter] = useState<"all" | "needs_review" | "stale" | "deprecated">("all");
  const okfRequestRef = useRef(0);
  const [okfValidation, setOkfValidation] = useState<WorkspaceOkfValidationResult | null>(null);
  const [okfValidationLoading, setOkfValidationLoading] = useState(false);
  const [okfValidationError, setOkfValidationError] = useState<string | null>(null);
  const [healthSeverityFilter, setHealthSeverityFilter] = useState<"all" | "error" | "warning" | "info">("all");
  const [healthGroupOverrides, setHealthGroupOverrides] = useState<Record<string, boolean>>({});
  const [healthGroupShowAll, setHealthGroupShowAll] = useState<Record<string, boolean>>({});
  const okfValidateReqRef = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ message: string; tone: "warn" | "info" | "success" } | null>(null);
  const notifySuccess = useCallback((message: string, tone: "success" | "info" = "success") => {
    setNotice(null);
    emitWebToast({ message, tone });
  }, []);
  const notifyInline = useCallback((message: string, tone: "warn" | "info" | "success" = "warn") => {
    setNotice({ message, tone });
  }, []);
  const [copilotSelection, setCopilotSelection] = useState<{ text: string; docPath: string } | null>(null);
  const [readerAiEdit, setReaderAiEdit] = useState<{ text: string; anchor: { x: number; y: number } } | null>(null);
  const [aiAppliedFlash, setAiAppliedFlash] = useState(false);
  const aiAppliedTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const docScrollRef = useRef<HTMLDivElement>(null);
  const docProseRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setCopilotSelection(null);
    setReaderAiEdit(null);
  }, [selectedPath, selectedWsId]);

  useEffect(() => {
    return () => {
      if (aiAppliedTimerRef.current !== null) window.clearTimeout(aiAppliedTimerRef.current);
    };
  }, []);

  const triggerAiAppliedSweep = useCallback(() => {
    setAiAppliedFlash(false);
    window.requestAnimationFrame(() => setAiAppliedFlash(true));
    if (aiAppliedTimerRef.current !== null) window.clearTimeout(aiAppliedTimerRef.current);
    aiAppliedTimerRef.current = window.setTimeout(() => {
      setAiAppliedFlash(false);
      aiAppliedTimerRef.current = null;
    }, 950);
  }, []);

  // Automatically expand Advanced GitHub Sync when Developer view is enabled
  useEffect(() => {
    if (devView) setAdvancedSyncOpen(true);
  }, [devView]);

  // Reset modal-local errors and quick fields whenever Create modal opens or closes
  useEffect(() => {
    setNewDocError(null);
    if (!newDocOpen) {
      setNewDocTitle("");
      setNewDocCustomPath("");
      setNewDocCustomEntityType(null);
      setNewDocFields({});
    }
  }, [newDocOpen]);
  useEffect(() => {
    setNotice(null);
    setBulkOkfStatus(null);
    setQuickVerifyingPath(null);
    setHealthSeverityFilter("all");
    setHealthGroupOverrides({});
    setHealthGroupShowAll({});
    pendingSupersedePathRef.current = null;
  }, [selectedWsId]);
  useEffect(() => {
    if (!bulkOkfStatus) return;
    const timer = window.setTimeout(() => setBulkOkfStatus(null), 4500);
    return () => window.clearTimeout(timer);
  }, [bulkOkfStatus]);
  useEffect(() => {
    setMoveError(null);
  }, [moveOpen]);
  useEffect(() => {
    setCreateWsError(null);
  }, [createWsOpen]);
  useEffect(() => {
    setSupersedeError(null);
  }, [supersedeOpen]);
  useEffect(() => {
    setSupersedeOpen(false);
    setSupersedeError(null);
  }, [selectedWsId, selectedPath]);
  useEffect(() => {
    setOkfExportAll(false);
    setOkfImportOverwrite(false);
  }, [selectedWsId]);
  useEffect(() => {
    if (activeTab !== "sync") setOkfImportOverwrite(false);
  }, [activeTab]);

  const supersedeRadioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  useEffect(() => {
    if (!supersedeOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !supersedingDocKey) {
        setSupersedeOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [supersedeOpen, supersedingDocKey]);

  const openLifecycleModal = useCallback((next: SpaceLifecycleModal) => {
    setLifecycleModal(next);
    setDeleteConfirmInput("");
    setLifecycleError(null);
  }, []);

  const closeLifecycleModal = useCallback(() => {
    if (busy) return;
    setLifecycleModal(null);
    setDeleteConfirmInput("");
    setLifecycleError(null);
  }, [busy]);

  // Close Create Page modal on Escape when idle (matches N -> Escape keyboard round-trip)
  useEffect(() => {
    if (!newDocOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        setNewDocOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [newDocOpen, busy]);

  // Close Rename/Move and Create Space modals on Escape when idle
  useEffect(() => {
    if (!moveOpen && !createWsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        if (moveOpen) setMoveOpen(false);
        if (createWsOpen) setCreateWsOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [moveOpen, createWsOpen, busy]);

  // Close Space Lifecycle confirmation modal on Escape when idle
  useEffect(() => {
    if (!lifecycleModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        setLifecycleModal(null);
        setDeleteConfirmInput("");
        setLifecycleError(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lifecycleModal, busy]);

  // Close popovers on Escape or outside click
  useEffect(() => {
    if (!wsMenuOpen && !pageMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setWsMenuOpen(false);
        setPageMenuOpen(false);
      }
    };
    const onClick = () => {
      setWsMenuOpen(false);
      setPageMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("click", onClick);
    };
  }, [wsMenuOpen, pageMenuOpen]);

  const workspaces = useMemo<WorkspaceEntry[]>(() => {
    const entries: WorkspaceEntry[] = [];
    const primaryMount = activeSet.find((m) => m.primary);
    const seedSlug = attached.active ?? "seed";
    const seedMeta = attached.slots[seedSlug];
    const personalRaw = seedMeta?.name || primaryMount?.name || "Personal";
    entries.push({
      id: "personal",
      slug: undefined,
      slotSlug: seedSlug,
      rawName: personalRaw,
      name: friendlyWorkspaceLabel(personalRaw, "personal"),
      kind: "personal",
      roleLabel: friendlyRoleLabel(undefined, "personal"),
      mounted: Boolean(primaryMount) || activeSet.length === 0,
      readOnly: false,
    });

    const sharedIds = new Set(memberships.map((m) => m.workspace_id));
    for (const [slotSlug, meta] of Object.entries(attached.slots)) {
      if (meta.archived || slotSlug === seedSlug || slotSlug === "seed-prev" || sharedIds.has(slotSlug)) continue;
      const isMounted = activeSet.some((m) => m.slug === slotSlug && m.role !== "shared");
      const raw = meta.name || meta.repo || slotSlug;
      entries.push({
        id: `extra:${slotSlug}`,
        slug: slotSlug,
        slotSlug,
        rawName: raw,
        name: friendlyWorkspaceLabel(raw, "extra"),
        kind: "extra",
        roleLabel: friendlyRoleLabel(undefined, "extra"),
        mounted: isMounted,
        readOnly: false,
      });
    }

    const sharedLabelCounts = new Map<string, number>();
    for (const mem of memberships) {
      const base = friendlyWorkspaceLabel(mem.workspace_id, "shared");
      sharedLabelCounts.set(base, (sharedLabelCounts.get(base) ?? 0) + 1);
    }

    for (const mem of memberships) {
      const isMounted = activeSet.some((m) => m.role === "shared" && m.slug === mem.workspace_id);
      const baseName = friendlyWorkspaceLabel(mem.workspace_id, "shared");
      const hashMatch = /-([0-9a-f]{6,8})$/i.exec(mem.workspace_id);
      const displayName =
        (sharedLabelCounts.get(baseName) ?? 0) > 1 && hashMatch?.[1]
          ? `${baseName} (${hashMatch[1].slice(0, 6)})`
          : baseName;
      entries.push({
        id: `shared:${mem.workspace_id}`,
        slug: mem.workspace_id,
        slotSlug: mem.workspace_id,
        rawName: mem.workspace_id,
        name: displayName,
        kind: "shared",
        role: mem.role,
        roleLabel: friendlyRoleLabel(mem.role, "shared"),
        mounted: isMounted,
        readOnly: mem.role !== "owner" && mem.role !== "contributor",
      });
    }

    if (hasGlobal) {
      entries.push({
        id: "global",
        slug: "_global",
        slotSlug: "_global",
        rawName: "Platform Guide (_global)",
        name: friendlyWorkspaceLabel("Platform Guide", "global"),
        kind: "global",
        role: "read-only",
        roleLabel: friendlyRoleLabel("read-only", "global"),
        mounted: true,
        readOnly: true,
      });
    }

    return entries;
  }, [attached, activeSet, memberships, hasGlobal]);

  const archivedSpaces = useMemo<ArchivedSpaceEntry[]>(() => {
    const seedSlug = attached.active ?? "seed";
    const sharedIds = new Set(memberships.map((m) => m.workspace_id));
    const list: ArchivedSpaceEntry[] = [];
    for (const [slotSlug, meta] of Object.entries(attached.slots)) {
      if (!meta.archived || slotSlug === seedSlug || slotSlug === "seed-prev" || sharedIds.has(slotSlug)) continue;
      const raw = meta.name || meta.repo || slotSlug;
      list.push({
        slotSlug,
        rawName: raw,
        name: friendlyWorkspaceLabel(raw, "extra"),
      });
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }, [attached, memberships]);

  const activeWs = useMemo<WorkspaceEntry>(
    () => workspaces.find((w) => w.id === selectedWsId) ?? workspaces[0],
    [workspaces, selectedWsId],
  );
  const activeTreeWorkspace = useRef(activeWs);
  const activeDocKeyRef = useRef(`${activeWs.slug ?? ""}/${selectedPath ?? ""}`);
  const editingRef = useRef(editing);
  const activeTabRef = useRef(activeTab);
  useLayoutEffect(() => {
    const previous = activeTreeWorkspace.current;
    if (previous.id !== activeWs.id || previous.slug !== activeWs.slug || previous.slotSlug !== activeWs.slotSlug) {
      treeRequest.current += 1;
      okfRequestRef.current += 1;
    }
    activeTreeWorkspace.current = activeWs;
    activeDocKeyRef.current = `${activeWs.slug ?? ""}/${selectedPath ?? ""}`;
    editingRef.current = editing;
    activeTabRef.current = activeTab;
  }, [activeWs, selectedPath, editing, activeTab]);
  const doc = loadedDocKey === `${activeWs.slug ?? ""}/${selectedPath}` ? documentValue : null;

  // Scoped Cmd/Ctrl+K in Full-page Reader: activates ONLY when text is selected inside docProseRef on a writable page
  useEffect(() => {
    const canEditCurrentReader = Boolean(
      selectedPath &&
        doc?.writable &&
        !editing &&
        !activeWs.readOnly &&
        activeWs.kind !== "global" &&
        !isUploadedOrNonMarkdown(selectedPath),
    );
    if (!canEditCurrentReader) return;

    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "k") return;
      const container = docProseRef.current;
      if (!container) return;
      const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const anchorNode = sel.anchorNode;
      const focusNode = sel.focusNode;
      if (!anchorNode || !focusNode || !container.contains(anchorNode) || !container.contains(focusNode)) {
        return;
      }
      const text = sel.toString().replace(/\s+/g, " ").trim();
      if (text.length < 3) return;
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      e.preventDefault();
      e.stopPropagation();
      setReaderAiEdit({
        text: text.slice(0, 1800),
        anchor: {
          x: rect.left + rect.width / 2,
          y: rect.bottom,
        },
      });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [selectedPath, doc?.writable, editing, activeWs.readOnly, activeWs.kind]);

  const isUnsaved = editing && doc !== null && draft !== doc.content;
  useEffect(() => {
    if (!isUnsaved) setPendingDiscardAction(null);
  }, [isUnsaved]);
  const confirmDiscardDraft = useCallback(
    (onProceed?: () => void): boolean => {
      if (!isUnsaved) return true;
      setPendingDiscardAction(() => onProceed ?? (() => {}));
      return false;
    },
    [isUnsaved],
  );
  const handleConfirmDiscardDraft = useCallback(() => {
    const proceed = pendingDiscardAction;
    setPendingDiscardAction(null);
    setEditing(false);
    if (doc) setDraft(doc.content);
    proceed?.();
  }, [doc, pendingDiscardAction]);

  // ── Apply external deep-link (e.g. from Cmd+K Global Search or Sidebar) ─
  useEffect(() => {
    if (!initialTarget) return;
    pendingDeepLinkRef.current = initialTarget;
    if (initialTarget.tab) setActiveTab(initialTarget.tab);
    const resolvedWs = resolveWorkspaceIdBySlug(workspaces, initialTarget.ws);
    if (resolvedWs) {
      if (!initialTarget.doc && resolvedWs !== selectedWsId) {
        setSelectedPath("");
      }
      setSelectedWsId(resolvedWs);
      pendingDeepLinkRef.current = { ...initialTarget, ws: undefined };
      setPendingDeepLinkWs(null);
    } else if (initialTarget.ws) {
      setPendingDeepLinkWs(initialTarget.ws);
    } else {
      setPendingDeepLinkWs(null);
    }
    if (initialTarget.doc) setSelectedPath(initialTarget.doc);
    onConsumeInitialTarget?.();
  }, [initialTarget, workspaces, selectedWsId, onConsumeInitialTarget]);

  // ── Load workspace catalog ───────────────────────────────────────────
  const loadWorkspaces = useCallback(async () => {
    setWsLoading(true);
    try {
      const [att, act, mem, globalTree] = await Promise.all([
        readAttachedWorkspaces().catch(() => ({ active: null, slots: {} })),
        readActiveSet().catch(() => ({ subject: "", active: [] })),
        listSharedMemberships().catch(() => []),
        listWorkspaceTree({ slug: "_global" }).catch(() => null),
      ]);
      setAttached(att);
      setActiveSet(act.active);
      setMemberships(mem);
      setHasGlobal(Array.isArray(globalTree) && globalTree.length > 0);
    } finally {
      setWsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadWorkspaces();
  }, [loadWorkspaces]);

  // Honor URL `?ws=` once workspace list is hydrated
  useEffect(() => {
    if (wsLoading || !pendingDeepLinkWs) return;
    const targetId = resolveWorkspaceIdBySlug(workspaces, pendingDeepLinkWs);
    if (targetId) {
      setSelectedWsId(targetId);
      if (pendingDeepLinkRef.current) {
        pendingDeepLinkRef.current = { ...pendingDeepLinkRef.current, ws: undefined };
      }
    } else {
      pendingDeepLinkRef.current = null;
      setSelectedPath(null);
      setNotice({
        message: `Space "${pendingDeepLinkWs}" is not available; showing your current space.`,
        tone: "warn",
      });
    }
    setPendingDeepLinkWs(null);
  }, [wsLoading, pendingDeepLinkWs, workspaces]);

  // Sync URL query params on navigation
  useEffect(() => {
    if (wsLoading || awaitingDeepLinkWs || !activeWs) return;
    syncKnowledgeUrl(activeWs.slug, selectedPath, activeTab);
    onActiveWorkspaceChange?.(activeWs.slug ?? "");
  }, [wsLoading, awaitingDeepLinkWs, activeWs, selectedPath, activeTab, onActiveWorkspaceChange]);

  // Record Back / Forward reading history whenever a page opens
  const knowledgeUiState = useMemo(
    () =>
      activeWs
        ? {
            active_workspace_slug: activeWs.slug || "personal",
            ...(selectedPath ? { active_doc_path: selectedPath } : {}),
          }
        : null,
    [activeWs, selectedPath],
  );
  usePublishTinaUiState("knowledge", knowledgeUiState);

  useEffect(() => {
    if (!activeWs || !selectedPath) return;
    if (navigatingHistoryRef.current) {
      navigatingHistoryRef.current = false;
      return;
    }
    setNavState((prev) => {
      const cur = prev.items[prev.index];
      if (cur && cur.wsId === activeWs.id && cur.path === selectedPath) return prev;
      const trimmed = prev.items.slice(0, prev.index + 1);
      const next = [...trimmed, { wsId: activeWs.id, path: selectedPath }].slice(-40);
      return { items: next, index: next.length - 1 };
    });
  }, [activeWs?.id, selectedPath]);

  const canGoBack = navIndex > 0;
  const canGoForward = navIndex >= 0 && navIndex < navHistory.length - 1;

  const goHistory = useCallback(
    (delta: -1 | 1) => {
      const targetIdx = navIndex + delta;
      const entry = navHistory[targetIdx];
      if (!entry) return;
      const proceed = () => {
        navigatingHistoryRef.current = true;
        setNavState((prev) => ({ ...prev, index: targetIdx }));
        setEditing(false);
        setSelectedWsId(entry.wsId);
        setSelectedPath(entry.path);
        setActiveTab("documents");
      };
      if (!confirmDiscardDraft(proceed)) return;
      proceed();
    },
    [navIndex, navHistory, confirmDiscardDraft],
  );

  // Alt+Left / Alt+Right shortcuts for Back / Forward
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && e.key === "ArrowLeft" && canGoBack) {
        e.preventDefault();
        goHistory(-1);
      } else if (e.altKey && e.key === "ArrowRight" && canGoForward) {
        e.preventDefault();
        goHistory(1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canGoBack, canGoForward, goHistory]);

  // ── Load file list & space metadata ──────────────────────────────────
  const loadTreeAndMeta = useCallback(async (ws: WorkspaceEntry, keepSelection = true): Promise<boolean> => {
    const active = activeTreeWorkspace.current;
    if (ws.id !== active.id || ws.slug !== active.slug || ws.slotSlug !== active.slotSlug) return false;
    const request = ++treeRequest.current;
    setTreeLoading(true);
    setError(null);
    try {
      const opts = ws.slug ? { slug: ws.slug } : undefined;
      const okfReq = ++okfRequestRef.current;
      const [treeFiles, wsPurpose, nextOkfStatus] = await Promise.all([
        listWorkspaceTree(opts),
        ws.kind === "global"
          ? Promise.resolve("Built-in starter guides, handbooks, and email templates available across every space.")
          : readWorkspacePurpose(opts).catch(() => ""),
        readWorkspaceOkfStatus(opts).catch(() => null),
      ]);
      if (request !== treeRequest.current) return false;
      setFiles(treeFiles);
      setLoadedTreeId(ws.id);
      if (okfReq === okfRequestRef.current) setOkfStatus(nextOkfStatus);
      setPurpose(wsPurpose);
      setPurposeDraft(wsPurpose);
      setRenameDraft(ws.name);
      setPublishRepoName(
        `tina-${ws.rawName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "knowledge"}`,
      );
      const pendingDoc = pendingDeepLinkRef.current?.doc;
      if (pendingDoc && treeFiles.includes(pendingDoc)) {
        pendingDeepLinkRef.current = { ...pendingDeepLinkRef.current, doc: undefined };
        setSelectedPath(pendingDoc);
      } else {
        if (pendingDoc) {
          pendingDeepLinkRef.current = { ...pendingDeepLinkRef.current, doc: undefined };
          setNotice({
            message: `Page "${friendlyPageTitle(pendingDoc)}" was not found in ${ws.name}.`,
            tone: "warn",
          });
        }
        setSelectedPath((prev) => {
          if (keepSelection && prev && treeFiles.includes(prev)) return prev;
          return null; // Land on the friendly Library Overview!
        });
      }
      return true;
    } catch (err) {
      if (request !== treeRequest.current) return false;
      setFiles([]);
      setLoadedTreeId(ws.id);
      setSelectedPath(null);
      setError(presentError(err).headline);
      return false;
    } finally {
      if (request === treeRequest.current) setTreeLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!activeWs || awaitingDeepLinkWs) return;
    gitRequestRef.current += 1;
    diffWorkspaceRef.current = activeWs.id;
    setEditing(false);
    setInviteLink(null);
    setSpaceMembers([]);
    setGitState(null);
    setGitError(null);
    setGitLoading(false);
    setExpandedSha(null);
    setShowDiffSha(null);
    setDiffsBySha({});
    setDiffErrorsBySha({});
    okfRequestRef.current += 1;
    okfValidateReqRef.current += 1;
    setOkfFilter("all");
    setOkfStatus(null);
    setOkfValidation(null);
    setOkfValidationError(null);
    void loadTreeAndMeta(activeWs, Boolean(pendingDeepLinkRef.current?.doc));
  }, [activeWs?.id, activeWs?.slug, activeWs?.slotSlug, awaitingDeepLinkWs]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Load selected document ───────────────────────────────────────────
  const loadDocument = useCallback(async (path: string | null, slug?: string, wsId?: string) => {
    const request = ++docRequest.current;
    if (!path) {
      setDoc(null);
      setLoadedDocKey(null);
      setDocLoading(false);
      setDraft("");
      return;
    }
    setDocLoading(true);
    setEditing(false);
    const cacheKey = titleCacheKey(wsId ?? activeTreeWorkspace.current.id, slug, path);
    try {
      const loaded = await readWorkspaceDocument(path, slug ? { slug } : undefined);
      if (request !== docRequest.current) return;
      setDoc(loaded);
      setDraft(loaded.content);
      setError(null);
      if (loaded.content) {
        const title = friendlyPageTitle(path, loaded.content);
        titleHydrateAttemptedRef.current.add(cacheKey);
        setResolvedTitles((prev) => (prev[cacheKey] === title ? prev : { ...prev, [cacheKey]: title }));
      }
    } catch {
      if (request !== docRequest.current) return;
      try {
        const raw = await readWorkspaceFile(path, slug ? { slug } : undefined);
        if (request !== docRequest.current) return;
        if (raw === null) {
          setDoc(null);
          setDraft("");
        } else {
          setDoc({ content: raw, sha256: "", writable: false });
          setDraft(raw);
          const title = friendlyPageTitle(path, raw);
          titleHydrateAttemptedRef.current.add(cacheKey);
          setResolvedTitles((prev) => (prev[cacheKey] === title ? prev : { ...prev, [cacheKey]: title }));
        }
      } catch (err) {
        if (request !== docRequest.current) return;
        setDoc(null);
        setError(presentError(err).headline);
      }
    } finally {
      if (request === docRequest.current) {
        setLoadedDocKey(`${slug ?? ""}/${path}`);
        setDocLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (awaitingDeepLinkWs) return;
    void loadDocument(selectedPath, activeWs?.slug, activeWs?.id);
  }, [selectedPath, activeWs?.slug, activeWs?.id, awaitingDeepLinkWs, loadDocument]);

  // ── Parsed document, TOC outline, meeting provenance & backlinks ─────
  const parsedDoc = useMemo(
    () => (doc && selectedPath ? parseDocumentClean(doc.content, selectedPath) : null),
    [doc, selectedPath],
  );
  const outlineHeadings = useMemo(
    () => (parsedDoc ? extractHeadings(parsedDoc.bodyWithoutLeadingH1) : []),
    [parsedDoc],
  );
  const humanMeta = useMemo(
    () => (parsedDoc ? visibleHumanMetadata(parsedDoc.fieldMap) : []),
    [parsedDoc],
  );
  const selectedSource = selectedPath && parsedDoc && doc
    ? meetingWikiReference(selectedPath, doc.content) : null;

  useEffect(() => {
    setContextView("outline");
  }, [selectedPath, activeWs?.id]);

  useEffect(() => {
    if (!selectedPath || !activeWs || activeTab !== "documents" || isUploadedOrNonMarkdown(selectedPath)) {
      setBacklinks([]);
      return;
    }
    const queryTerm = parsedDoc?.explicitTitle || (selectedPath.split("/").pop() ?? "").replace(/\.md$/i, "");
    if (!queryTerm || queryTerm.length < 2 || queryTerm.toLowerCase() === "readme" || queryTerm === "Space Home") {
      setBacklinks([]);
      return;
    }
    let alive = true;
    setBacklinksLoading(true);
    void searchWorkspaceContent(`[[${queryTerm}`, activeWs.slug ? { slug: activeWs.slug } : undefined)
      .then((res) => {
        if (!alive) return;
        const uniqueByPath = new Map<string, WorkspaceSearchHit>();
        for (const hit of res.hits) {
          if (hit.path !== selectedPath && !uniqueByPath.has(hit.path)) {
            uniqueByPath.set(hit.path, hit);
          }
        }
        setBacklinks([...uniqueByPath.values()].slice(0, 12));
      })
      .catch(() => {
        if (alive) setBacklinks([]);
      })
      .finally(() => {
        if (alive) setBacklinksLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [selectedPath, activeWs, activeTab, parsedDoc]);

  // ── Unified Smart Search (debounced full-text + instant title filter) ─
  const contentQuery = searchQuery.trim();
  const contentSearchKey = JSON.stringify([activeWs.id, activeWs.slotSlug, searchAllSpaces, contentQuery]);
  const currentResults = contentResults?.key === contentSearchKey ? contentResults : null;
  const contentHits = currentResults?.hits ?? [];
  const searchingContent = contentQuery.length >= 2 && !currentResults;
  const executeContentSearch = useCallback(async () => {
    if (contentQuery.length < 2) return;
    const request = ++searchRequest.current;
    const targets = searchAllSpaces ? workspaces : [activeWs];
    const settled = await Promise.all(targets.map(async (ws) => {
      try {
        const res = await searchWorkspaceContent(contentQuery, ws.slug ? { slug: ws.slug } : undefined);
        return res.hits.map<CrossSearchHit>((hit) => ({ ...hit, wsId: ws.id, wsName: ws.name }));
      } catch {
        return [];
      }
    }));
    if (request !== searchRequest.current) return;
    const dedup = new Map<string, CrossSearchHit>();
    for (const hit of settled.flat()) {
      const key = `${hit.wsId}:${hit.path}`;
      if (!dedup.has(key)) dedup.set(key, hit);
    }
    setContentResults({ key: contentSearchKey, hits: [...dedup.values()].slice(0, 40) });
  }, [activeWs, contentQuery, contentSearchKey, searchAllSpaces, workspaces]);

  useEffect(() => {
    if (contentQuery.length < 2) return;
    const timer = window.setTimeout(() => {
      void executeContentSearch();
    }, 200);
    return () => window.clearTimeout(timer);
  }, [contentQuery, executeContentSearch]);

  // ── Load Activity & GitHub Sync when on Activity & Settings view ─────
  const loadGitAndSync = useCallback(async (ws: WorkspaceEntry) => {
    const req = ++gitRequestRef.current;
    setGitLoading(true);
    setGitError(null);
    const opts = ws.slug ? { slug: ws.slug } : undefined;
    const [gitOutcome, rs, tok, members] = await Promise.all([
      readWorkspaceGit(opts)
        .then((data) => ({ ok: true as const, data }))
        .catch((err: unknown) => ({ ok: false as const, message: presentError(err).headline })),
      ws.kind === "global" ? Promise.resolve(null) : gitRemoteStatus(opts).catch(() => null),
      ws.kind === "global"
        ? Promise.resolve({ set: false, masked: null })
        : getGitToken().catch(() => ({ set: false, masked: null })),
      ws.kind === "shared" && ws.slug
        ? listWorkspaceMembers(ws.slug).catch(() => [])
        : Promise.resolve([]),
    ]);
    if (req !== gitRequestRef.current) return;
    if (gitOutcome.ok) {
      setGitState(gitOutcome.data);
      setGitError(null);
    } else {
      setGitError(gitOutcome.message);
    }
    setRemoteStatus(rs);
    setGitToken(tok);
    setSpaceMembers(members);
    setGitLoading(false);
  }, []);

  const loadOkfValidation = useCallback(async (ws: WorkspaceEntry) => {
    const req = ++okfValidateReqRef.current;
    setOkfValidationLoading(true);
    setOkfValidationError(null);
    try {
      const opts = ws.slug ? { slug: ws.slug } : undefined;
      const result = await validateWorkspaceOkfBundle(opts);
      if (req !== okfValidateReqRef.current) return;
      setOkfValidation(result);
    } catch (err) {
      if (req !== okfValidateReqRef.current) return;
      setOkfValidationError(presentError(err).headline);
    } finally {
      if (req === okfValidateReqRef.current) setOkfValidationLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeTab === "sync" && activeWs) {
      void loadGitAndSync(activeWs);
      void loadOkfValidation(activeWs);
      return () => {
        gitRequestRef.current += 1;
        okfValidateReqRef.current += 1;
      };
    }
    gitRequestRef.current += 1;
    okfValidateReqRef.current += 1;
    setGitLoading(false);
    setOkfValidationLoading(false);
  }, [activeTab, activeWs, loadGitAndSync, loadOkfValidation]);

  // Refresh after inline Ask Tina commits edits or promotes/extracts memories
  const handleWorkspaceMutated = useCallback(() => {
    if (!activeWs) return;
    const prefix = `${activeWs.id}:${activeWs.slug ?? ""}:`;
    for (const k of Array.from(titleHydrateAttemptedRef.current)) {
      if (k.startsWith(prefix)) titleHydrateAttemptedRef.current.delete(k);
    }
    setTitleHydrationEpoch((n) => n + 1);
    invalidateDocLinkCaches();
    setGraphRefreshKey((k) => k + 1);
    void loadTreeAndMeta(activeWs, true);
    void refreshMemoryInbox();
    if (activeTabRef.current === "sync") void loadOkfValidation(activeWs);
    if (selectedPath) void loadDocument(selectedPath, activeWs.slug, activeWs.id);
  }, [activeWs, selectedPath, loadTreeAndMeta, loadDocument, loadOkfValidation, refreshMemoryInbox]);

  // ── In-place [[wikilink]] navigation ─────────────────────────────────
  const handleDocNavigate: DocNavigate = useCallback(
    (detail) => {
      if (!confirmDiscardDraft()) return;
      void (async () => {
        const targetSlug = "slug" in detail ? detail.slug : activeWs?.slug;
        const resolved = await resolveDocRef(
          { path: detail.path, wikilink: detail.wikilink },
          { path: selectedPath ?? undefined, slug: targetSlug },
        );
        if (!resolved) {
          setError(`Page not found: ${detail.wikilink || detail.path || ""}`);
          return;
        }
        if (resolved.slug && resolved.slug !== activeWs?.slug) {
          const match = workspaces.find((w) => w.slug === resolved.slug);
          if (match) setSelectedWsId(match.id);
        }
        if (isUploadedOrNonMarkdown(resolved.path)) {
          setFullPageReader(true);
        }
        setActiveTab("documents");
        setSelectedPath(resolved.path);
      })();
    },
    [activeWs?.slug, selectedPath, workspaces, confirmDiscardDraft],
  );

  // ── Library grouping (non-tech mode) & raw tree (developer view) ─────
  const okfFilterPaths = useMemo(() => {
    if (okfFilter === "all" || !okfStatus) return null;
    const set = new Set<string>();
    for (const item of okfStatus.items) {
      if (okfFilter === "needs_review" && item.needs_review) set.add(item.path);
      else if (okfFilter === "stale" && item.stale) set.add(item.path);
      else if (okfFilter === "deprecated" && item.lifecycle_status === "deprecated") set.add(item.path);
    }
    return set;
  }, [okfFilter, okfStatus]);

  // Keep workspace-wide `userVisibleFiles` unfiltered so Overview empty-state, Connections Map counts,
  // Search, and Featured Meeting stay coherent while the sidebar tree applies the OKF review filter.
  const userVisibleFiles = useMemo(
    () => (devView ? files : files.filter((f) => categorizePath(f) !== "system")),
    [files, devView],
  );

  const sidebarVisibleFiles = useMemo(
    () => (okfFilterPaths ? userVisibleFiles.filter((f) => okfFilterPaths.has(f)) : userVisibleFiles),
    [userVisibleFiles, okfFilterPaths],
  );

  const groupedLibrary = useMemo(() => {
    const map = new Map<LibraryCategory, string[]>();
    for (const cat of LIBRARY_CATEGORIES) map.set(cat.id, []);
    for (const f of sidebarVisibleFiles) {
      const cat = categorizePath(f);
      if (cat === "system") continue;
      map.set(cat, [...(map.get(cat) ?? []), f]);
    }
    return LIBRARY_CATEGORIES.map((meta) => ({
      meta,
      items: (map.get(meta.id) ?? []).sort((a, b) =>
        friendlyPageTitle(a).localeCompare(friendlyPageTitle(b)),
      ),
    })).filter((g) => g.items.length > 0);
  }, [sidebarVisibleFiles]);

  const devFilteredFiles = useMemo(
    () => (okfFilterPaths ? files.filter((f) => okfFilterPaths.has(f)) : files),
    [files, okfFilterPaths],
  );
  const treeNodes = useMemo(() => buildTree(devFilteredFiles), [devFilteredFiles]);
  const rawUiTreeNodes = useMemo(() => toRawUiTreeNodes(treeNodes), [treeNodes]);
  const expandedDirIds = useMemo(() => [...expandedDirs], [expandedDirs]);

  const handleExpandedDirsChange = useCallback((ids: string[]) => {
    setExpandedDirs(new Set(ids));
  }, []);

  useEffect(() => {
    if (!selectedPath) return;
    const cat = categorizePath(selectedPath);
    if (cat !== "system") {
      setCollapsedCats((prev) => {
        if (!prev.has(cat)) return prev;
        const next = new Set(prev);
        next.delete(cat);
        return next;
      });
    }
    const segs = selectedPath.split("/").filter(Boolean);
    if (segs.length > 1) {
      setExpandedDirs((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (let k = 0; k < segs.length - 1; k++) {
          const dir = segs.slice(0, k + 1).join("/");
          if (!next.has(dir)) {
            next.add(dir);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [selectedPath]);

  const openPage = useCallback(
    (path: string, targetWsId?: string) => {
      const proceed = () => {
        if (targetWsId && targetWsId !== activeWs?.id) {
          pendingDeepLinkRef.current = { doc: path };
          setSelectedWsId(targetWsId);
        }
        if (isUploadedOrNonMarkdown(path)) {
          setFullPageReader(true);
        }
        setEditing(false);
        setSelectedPath(path);
        setActiveTab("documents");
        setMobileRailOpen(false);
      };
      if (!confirmDiscardDraft(proceed)) return;
      proceed();
    },
    [activeWs?.id, confirmDiscardDraft],
  );

  // ── Document mutations ───────────────────────────────────────────────
  const handleSaveDoc = useCallback(async () => {
    if (!selectedPath || !doc?.writable || !activeWs) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const titleLabel = friendlyPageTitle(selectedPath, draft);
      const res = await saveWorkspaceDocument({
        path: selectedPath,
        content: draft,
        expected_sha256: doc.sha256 || null,
        slug: activeWs.slug,
        commit: devView ? commitOnSave : true,
        commit_message: (devView && commitMsg.trim()) || `Update ${titleLabel}`,
      });
      setDoc({ content: draft, sha256: res.sha256, writable: true });
      const savedKey = titleCacheKey(activeWs.id, activeWs.slug, selectedPath);
      titleHydrateAttemptedRef.current.add(savedKey);
      setResolvedTitles((prev) => (prev[savedKey] === titleLabel ? prev : { ...prev, [savedKey]: titleLabel }));
      setEditing(false);
      setCommitMsg("");
      invalidateDocLinkCaches();
      setGraphRefreshKey((k) => k + 1);
      const curWs = activeTreeWorkspace.current;
      const sameWs =
        curWs.id === activeWs.id && curWs.slug === activeWs.slug && curWs.slotSlug === activeWs.slotSlug;
      if (sameWs) {
        const okfReq = ++okfRequestRef.current;
        void readWorkspaceOkfStatus(activeWs.slug ? { slug: activeWs.slug } : undefined)
          .then((next) => {
            const nowWs = activeTreeWorkspace.current;
            const stillSameWs =
              nowWs.id === activeWs.id && nowWs.slug === activeWs.slug && nowWs.slotSlug === activeWs.slotSlug;
            if (stillSameWs && okfReq === okfRequestRef.current) setOkfStatus(next);
          })
          .catch(() => {});
        if (res.commit_error) {
          notifyInline(res.commit_error, "warn");
        } else {
          notifySuccess(
            devView && res.commit
              ? `Saved & committed (${res.commit.slice(0, 7)})`
              : "Saved your changes",
          );
        }
      }
    } catch (err) {
      const curWs = activeTreeWorkspace.current;
      if (curWs.id === activeWs.id && curWs.slug === activeWs.slug && curWs.slotSlug === activeWs.slotSlug) {
        setError(presentError(err).headline);
      }
    } finally {
      setBusy(false);
    }
  }, [selectedPath, doc, activeWs, draft, devView, commitOnSave, commitMsg, notifyInline, notifySuccess]);

  const currentDocKey = `${activeWs?.slug ?? ""}/${selectedPath ?? ""}`;
  const verifyingCurrentDoc = Boolean(selectedPath && verifyingDocKey === currentDocKey);
  const supersedingCurrentDoc = Boolean(selectedPath && supersedingDocKey === currentDocKey);
  const patchingCurrentProperty = Boolean(selectedPath && patchingPropertyDocKey === currentDocKey);
  const selectedPathRef = useRef<string | null>(selectedPath);
  selectedPathRef.current = selectedPath;
  const pendingSupersedePathRef = useRef<string | null>(null);
  const upgradingCurrentBundle = Boolean(activeWs && upgradingBundleWsId === activeWs.id);
  const exportingCurrentBundle = Boolean(activeWs && exportingBundleWsIds.has(activeWs.id));
  const importingCurrentBundle = Boolean(activeWs && importingBundleWsIds.has(activeWs.id));
  const canImportOkfBundle = Boolean(
    activeWs &&
      activeWs.kind !== "global" &&
      !activeWs.readOnly &&
      (okfValidation ? okfValidation.writable : okfStatus?.writable === true),
  );

  const handleQuickPatchTableCell = useCallback(
    async (patch: OkfCellPatch): Promise<boolean> => {
      if (!activeWs || activeWs.readOnly || activeWs.kind === "global") return false;
      const targetWs = activeWs;
      const targetPath = patch.path;
      const docKey = `${targetWs.slug ?? ""}/${targetPath}`;
      const isSameWs = () => {
        const cur = activeTreeWorkspace.current;
        return cur.id === targetWs.id && cur.slug === targetWs.slug && cur.slotSlug === targetWs.slotSlug;
      };
      setError(null);
      try {
        const loaded = await readWorkspaceDocument(targetPath, targetWs.slug ? { slug: targetWs.slug } : undefined);
        if (!loaded.writable || !loaded.sha256) return false;
        const parsedBefore = parseDocumentClean(loaded.content, targetPath);
        let nextContent = upsertFrontmatterField(loaded.content, targetPath, patch.key, patch.value);
        if (nextContent === loaded.content) return true;
        if (patch.key.toLowerCase() !== "updated" && parsedBefore.fieldMap.updated !== undefined) {
          nextContent = patchFrontmatterField(nextContent, "updated", new Date().toISOString());
        }
        const titleLabel = friendlyPageTitle(targetPath, nextContent);
        const res = await saveWorkspaceDocument({
          path: targetPath,
          content: nextContent,
          expected_sha256: loaded.sha256,
          slug: targetWs.slug,
          commit: true,
          commit_message: `Update ${patch.label} on ${titleLabel}`,
        });
        invalidateDocLinkCaches();
        setGraphRefreshKey((k) => k + 1);
        if (isSameWs() && activeDocKeyRef.current === docKey) {
          setDoc({ content: nextContent, sha256: res.sha256, writable: true });
          if (!editingRef.current) setDraft(nextContent);
        }
        if (isSameWs()) {
          const okfReq = ++okfRequestRef.current;
          void readWorkspaceOkfStatus(targetWs.slug ? { slug: targetWs.slug } : undefined)
            .then((next) => {
              if (isSameWs() && okfReq === okfRequestRef.current) setOkfStatus(next);
            })
            .catch(() => {});
        }
        return true;
      } catch (err) {
        if (isSameWs()) setError(presentError(err).headline);
        return false;
      }
    },
    [activeWs],
  );

  const handleEnrichTableRow = useCallback<OkfEnrichRowFn>(
    async (row, ctx) => {
      if (!activeWs || activeWs.readOnly || activeWs.kind === "global") {
        throw new Error("View-only space");
      }
      const targetWs = activeWs;
      ctx.setActivity(`Reading ${row.title}…`);
      const loaded = await readWorkspaceDocument(row.path, targetWs.slug ? { slug: targetWs.slug } : undefined);
      if (ctx.signal.aborted) throw new Error("Stopped");
      if (!loaded.writable) throw new Error("Read-only file");

      ctx.setActivity(`Extracting ${ctx.column.name}…`);
      const prompt = buildRowEnrichPrompt({
        row,
        column: ctx.column,
        pageContent: loaded.content,
      });
      const safeSlug = (targetWs.slug || "personal").replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 18);
      const session = `kb-enrich-${safeSlug}-${Date.now().toString(36)}-${ctx.attempt}`;
      let accum = "";
      let finalReply = "";
      let streamErr: string | null = null;

      await streamChatTurn(
        {
          prompt,
          session,
          active: { kind: "file", ref: `@file:${row.path}` },
          context: {
            tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
            surface: { list: "files", tab: { kind: "doc" } },
            focus: { kind: "file", ref: `@file:${row.path}` },
          },
        },
        {
          onDelta: (chunk) => {
            accum += chunk;
          },
          onReply: (reply) => {
            if (reply) finalReply = reply;
          },
          onTool: (tool) => {
            if (tool) ctx.setActivity(`Checking ${tool.replace(/_/g, " ")}…`);
          },
          onCommit: () => {},
          onRejected: () => {
            streamErr = "Not allowed in this space";
          },
          onModelFailure: (reply) => {
            streamErr = reply || "Tina could not enrich row";
          },
          onError: (msg) => {
            streamErr = msg || "Enrich request failed";
          },
          onStarting: () => {},
        },
        { signal: ctx.signal },
      );

      if (ctx.signal.aborted) throw new Error("Stopped");
      if (streamErr) throw new Error(streamErr);

      const parsed = parseEnrichResponse(finalReply || accum, ctx.column.targetKey);
      if (!parsed) {
        throw new Error("No info found in page");
      }

      ctx.setActivity("Saving to OKF…");
      const ok = await handleQuickPatchTableCell({
        path: row.path,
        key: ctx.column.targetKey,
        label: ctx.column.name,
        value: parsed.value,
      });
      if (!ok) {
        throw new Error("Could not save to OKF");
      }
      return parsed;
    },
    [activeWs, handleQuickPatchTableCell],
  );

  const handleRenameCurrentDocTitle = useCallback(
    async (nextTitle: string): Promise<void> => {
      if (!selectedPath || !doc?.writable || !doc.sha256 || !activeWs || editingRef.current) {
        throw new Error("Document is not writable.");
      }
      const cleanTitle = nextTitle.replace(/\s+/g, " ").trim();
      if (!cleanTitle) throw new Error("Title cannot be empty.");
      const targetWs = activeWs;
      const targetPath = selectedPath;
      const startDocKey = `${targetWs.slug ?? ""}/${targetPath}`;
      const startDocReq = docRequest.current;

      const parsedBefore = parseDocumentClean(doc.content, targetPath);
      let nextContent = renameDocumentTitle(doc.content, targetPath, cleanTitle);
      if (nextContent === doc.content) return;
      if (parsedBefore.fieldMap.updated !== undefined) {
        nextContent = patchFrontmatterField(nextContent, "updated", new Date().toISOString());
      }

      const res = await saveWorkspaceDocument({
        path: targetPath,
        content: nextContent,
        expected_sha256: doc.sha256,
        slug: targetWs.slug,
        commit: true,
        commit_message: `Rename page to ${cleanTitle}`,
      });
      invalidateDocLinkCaches();
      setGraphRefreshKey((k) => k + 1);

      const curWs = activeTreeWorkspace.current;
      const sameWs =
        curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug;
      const sameDoc = startDocReq === docRequest.current && activeDocKeyRef.current === startDocKey;
      const cacheKey = titleCacheKey(targetWs.id, targetWs.slug, targetPath);
      setResolvedTitles((prev) => ({ ...prev, [cacheKey]: cleanTitle }));
      if (sameWs && sameDoc) {
        setDoc({ content: nextContent, sha256: res.sha256, writable: true });
        if (!editingRef.current) setDraft(nextContent);
      }
      if (sameWs) {
        const okfReq = ++okfRequestRef.current;
        void readWorkspaceOkfStatus(targetWs.slug ? { slug: targetWs.slug } : undefined)
          .then((next) => {
            const nowWs = activeTreeWorkspace.current;
            const stillSameWs =
              nowWs.id === targetWs.id && nowWs.slug === targetWs.slug && nowWs.slotSlug === targetWs.slotSlug;
            if (stillSameWs && okfReq === okfRequestRef.current) setOkfStatus(next);
          })
          .catch(() => {});
      }
    },
    [selectedPath, doc, activeWs],
  );

  const handleUndoBatch = useCallback(
    async (entries: readonly OkfUndoSnapshot[]): Promise<void> => {
      if (entries.length === 0) return;
      let restoredCount = 0;
      let recreatedAny = false;
      let lastRestoredDeletePath: string | null = null;
      const targetWsId = entries[0]!.wsId;
      const targetSlug = entries[0]!.slug;

      for (const entry of entries) {
        let expectedSha: string | null = null;
        if (entry.kind === "deprecate" || entry.kind === "ai-edit") {
          const current = await readWorkspaceDocument(entry.path, entry.slug ? { slug: entry.slug } : undefined);
          if (!current.writable || !current.sha256) {
            throw new Error(`Cannot restore ${entry.title}`);
          }
          expectedSha = current.sha256;
        } else if (entry.kind === "delete") {
          // On retry after a partial batch failure, an earlier deleted entry may already be restored.
          const existing = await readWorkspaceDocument(entry.path, entry.slug ? { slug: entry.slug } : undefined).catch(
            () => null,
          );
          if (existing && existing.content === entry.previousContent) {
            restoredCount += 1;
            recreatedAny = true;
            lastRestoredDeletePath = entry.path;
            continue;
          }
        }
        const saved = await saveWorkspaceDocument({
          path: entry.path,
          content: entry.previousContent,
          expected_sha256: expectedSha,
          slug: entry.slug,
          commit: true,
          commit_message:
            entry.kind === "delete"
              ? `Restore deleted page ${entry.title}`
              : entry.kind === "ai-edit"
                ? `Undo AI edit on ${entry.title}`
                : `Restore ${entry.title} from deprecated`,
        });
        restoredCount += 1;
        if (entry.kind === "delete") {
          recreatedAny = true;
          lastRestoredDeletePath = entry.path;
        }
        const curWs = activeTreeWorkspace.current;
        const sameWs = curWs.id === targetWsId && curWs.slug === targetSlug;
        const docKey = `${targetSlug ?? ""}/${entry.path}`;
        if (sameWs && activeDocKeyRef.current === docKey) {
          setDoc({ content: entry.previousContent, sha256: saved.sha256, writable: true });
          if (!editingRef.current) setDraft(entry.previousContent);
        }
      }

      if (restoredCount === 0) {
        throw new Error("Nothing restored");
      }

      invalidateDocLinkCaches();
      setGraphRefreshKey((k) => k + 1);
      const curWs = activeTreeWorkspace.current;
      const sameWs = curWs.id === targetWsId && curWs.slug === targetSlug;
      if (sameWs && activeWs) {
        if (recreatedAny) {
          await loadTreeAndMeta(activeWs, false);
          if (lastRestoredDeletePath && !selectedPath) {
            setSelectedPath(lastRestoredDeletePath);
          }
        } else {
          const okfReq = ++okfRequestRef.current;
          const nextOkf = await readWorkspaceOkfStatus(targetSlug ? { slug: targetSlug } : undefined).catch(() => null);
          if (nextOkf && okfReq === okfRequestRef.current) setOkfStatus(nextOkf);
        }
      }
    },
    [activeWs, loadTreeAndMeta, selectedPath],
  );

  const handleApplyAiDocumentSlice = useCallback(
    async (opts: {
      before: string;
      after: string;
      label: string;
      pushToastUndo?: boolean;
    }): Promise<{ previousContent: string } | null> => {
      if (!selectedPath || !doc?.writable || !doc.sha256 || !activeWs || activeWs.readOnly || editingRef.current) {
        return null;
      }
      const targetWs = activeWs;
      const targetPath = selectedPath;
      const startDocKey = `${targetWs.slug ?? ""}/${targetPath}`;
      const startDocReq = docRequest.current;
      const previousContent = doc.content;

      const parsedBefore = parseDocumentClean(previousContent, targetPath);
      let nextContent = applyDocumentSliceEdit(previousContent, opts.before, opts.after);
      if (!nextContent || nextContent === previousContent) return null;
      if (parsedBefore.fieldMap.updated !== undefined) {
        nextContent = patchFrontmatterField(nextContent, "updated", new Date().toISOString());
      }

      const titleLabel = friendlyPageTitle(targetPath, nextContent);
      const res = await saveWorkspaceDocument({
        path: targetPath,
        content: nextContent,
        expected_sha256: doc.sha256,
        slug: targetWs.slug,
        commit: true,
        commit_message: `Apply AI edit (${opts.label}) on ${titleLabel}`,
      });
      invalidateDocLinkCaches();
      setGraphRefreshKey((k) => k + 1);

      const curWs = activeTreeWorkspace.current;
      const sameWs =
        curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug;
      const sameDoc = startDocReq === docRequest.current && activeDocKeyRef.current === startDocKey;
      if (sameWs && sameDoc) {
        setDoc({ content: nextContent, sha256: res.sha256, writable: true });
        if (!editingRef.current) setDraft(nextContent);
        triggerAiAppliedSweep();
      }
      if (sameWs) {
        const okfReq = ++okfRequestRef.current;
        void readWorkspaceOkfStatus(targetWs.slug ? { slug: targetWs.slug } : undefined)
          .then((next) => {
            const nowWs = activeTreeWorkspace.current;
            const stillSameWs =
              nowWs.id === targetWs.id && nowWs.slug === targetWs.slug && nowWs.slotSlug === targetWs.slotSlug;
            if (stillSameWs && okfReq === okfRequestRef.current) setOkfStatus(next);
          })
          .catch(() => {});
      }
      if (opts.pushToastUndo) {
        pushUndoSnapshots([
          {
            path: targetPath,
            title: titleLabel,
            previousContent,
            kind: "ai-edit",
            slug: targetWs.slug,
            wsId: targetWs.id,
          },
        ]);
      }
      return { previousContent };
    },
    [selectedPath, doc, activeWs, triggerAiAppliedSweep, pushUndoSnapshots],
  );

  const handleUndoAiDocumentContent = useCallback(
    async (target: { path: string; slug?: string; previousContent: string }): Promise<void> => {
      const targetPath = target.path;
      const targetSlug = target.slug;
      const targetWs = targetSlug
        ? workspaces.find((w) => w.slug === targetSlug)
        : workspaces.find((w) => !w.slug);
      if (!targetPath || !targetWs || targetWs.readOnly) {
        throw new Error("Could not undo edit: target space is read-only or unavailable.");
      }
      const startDocKey = `${targetSlug ?? ""}/${targetPath}`;
      const current = await readWorkspaceDocument(targetPath, targetSlug ? { slug: targetSlug } : undefined);
      if (!current.writable || !current.sha256) {
        throw new Error("Could not undo edit on this document.");
      }
      const titleLabel = friendlyPageTitle(targetPath, target.previousContent);
      const saved = await saveWorkspaceDocument({
        path: targetPath,
        content: target.previousContent,
        expected_sha256: current.sha256,
        slug: targetSlug,
        commit: true,
        commit_message: `Undo AI edit on ${titleLabel}`,
      });
      invalidateDocLinkCaches();
      setGraphRefreshKey((k) => k + 1);
      const curWs = activeTreeWorkspace.current;
      const sameWs =
        curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug;
      if (sameWs && activeDocKeyRef.current === startDocKey) {
        setDoc({ content: target.previousContent, sha256: saved.sha256, writable: true });
        if (!editingRef.current) setDraft(target.previousContent);
        triggerAiAppliedSweep();
      }
      if (sameWs) {
        const okfReq = ++okfRequestRef.current;
        void readWorkspaceOkfStatus(targetSlug ? { slug: targetSlug } : undefined)
          .then((next) => {
            if (okfReq === okfRequestRef.current) setOkfStatus(next);
          })
          .catch(() => {});
      }
    },
    [workspaces, triggerAiAppliedSweep],
  );

  const handlePatchDrawerProperty = useCallback(
    async (patch: OkfPropertyPatch): Promise<boolean> => {
      if (!selectedPath || !doc?.writable || !doc.sha256 || !activeWs || editingRef.current) return false;
      const targetWs = activeWs;
      const targetPath = selectedPath;
      const startDocKey = `${targetWs.slug ?? ""}/${targetPath}`;
      if (patchingPropertyDocKey === startDocKey) return false;
      const startDocReq = docRequest.current;

      const parsedBefore = parseDocumentClean(doc.content, targetPath);
      let nextContent =
        patch.list !== undefined
          ? upsertFrontmatterList(doc.content, targetPath, patch.key, patch.list)
          : upsertFrontmatterField(doc.content, targetPath, patch.key, patch.value ?? "");
      if (nextContent === doc.content) return true;
      if (patch.key.toLowerCase() !== "updated" && parsedBefore.fieldMap.updated !== undefined) {
        nextContent = patchFrontmatterField(nextContent, "updated", new Date().toISOString());
      }

      setPatchingPropertyDocKey(startDocKey);
      setError(null);
      try {
        const titleLabel = friendlyPageTitle(targetPath, nextContent);
        const res = await saveWorkspaceDocument({
          path: targetPath,
          content: nextContent,
          expected_sha256: doc.sha256,
          slug: targetWs.slug,
          commit: true,
          commit_message: `Update ${patch.label} on ${titleLabel}`,
        });
        invalidateDocLinkCaches();
        setGraphRefreshKey((k) => k + 1);
        const curWs = activeTreeWorkspace.current;
        const sameWs =
          curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug;
        const sameDoc = startDocReq === docRequest.current && activeDocKeyRef.current === startDocKey;
        if (sameWs && sameDoc) {
          setDoc({ content: nextContent, sha256: res.sha256, writable: true });
          if (!editingRef.current) setDraft(nextContent);
        }
        if (sameWs) {
          const okfReq = ++okfRequestRef.current;
          void readWorkspaceOkfStatus(targetWs.slug ? { slug: targetWs.slug } : undefined)
            .then((next) => {
              const nowWs = activeTreeWorkspace.current;
              const stillSameWs =
                nowWs.id === targetWs.id && nowWs.slug === targetWs.slug && nowWs.slotSlug === targetWs.slotSlug;
              if (stillSameWs && okfReq === okfRequestRef.current) setOkfStatus(next);
            })
            .catch(() => {});
        }
        return true;
      } catch (err) {
        const curWs = activeTreeWorkspace.current;
        if (curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug) {
          setError(presentError(err).headline);
        }
        return false;
      } finally {
        setPatchingPropertyDocKey((prev) => (prev === startDocKey ? null : prev));
      }
    },
    [selectedPath, doc, activeWs, patchingPropertyDocKey],
  );

  const handleVerifyDoc = useCallback(async () => {
    if (!selectedPath || !doc?.writable || !doc.sha256 || !activeWs || !parsedDoc) return;
    const targetWs = activeWs;
    const startDocKey = `${targetWs.slug ?? ""}/${selectedPath}`;
    if (verifyingDocKey === startDocKey) return;
    const startDocReq = docRequest.current;
    const shouldClearStale = parsedDoc.okf.isStale;
    setVerifyingDocKey(startDocKey);
    setError(null);
    setNotice(null);
    try {
      const titleLabel = friendlyPageTitle(selectedPath, doc.content);
      const res = await verifyWorkspaceDocument({
        path: selectedPath,
        expected_sha256: doc.sha256,
        slug: targetWs.slug,
        commit: true,
        commit_message: `Verify ${titleLabel} (OKF v0.3)`,
        clear_stale_after: shouldClearStale,
      });
      invalidateDocLinkCaches();
      setGraphRefreshKey((k) => k + 1);
      const curWs = activeTreeWorkspace.current;
      const sameWs =
        curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug;
      const sameDoc = startDocReq === docRequest.current && activeDocKeyRef.current === startDocKey;
      if (sameWs && sameDoc) {
        setDoc({ content: res.content, sha256: res.sha256, writable: true });
        if (!editingRef.current) {
          setDraft(res.content);
        }
      }
      if (sameWs) {
        if (res.log_updated) {
          setFiles((prev) => (prev.includes("kg/log.md") ? prev : [...prev, "kg/log.md"].sort()));
        }
        const okfReq = ++okfRequestRef.current;
        void readWorkspaceOkfStatus(targetWs.slug ? { slug: targetWs.slug } : undefined)
          .then((next) => {
            const nowWs = activeTreeWorkspace.current;
            const stillSameWs =
              nowWs.id === targetWs.id && nowWs.slug === targetWs.slug && nowWs.slotSlug === targetWs.slotSlug;
            if (stillSameWs && okfReq === okfRequestRef.current) setOkfStatus(next);
          })
          .catch(() => {});
        if (res.commit_error) {
          notifyInline(res.commit_error, "warn");
        } else if (res.okf.stale) {
          notifyInline(
            `Verified "${titleLabel}" as human-reviewed — update or remove stale_after to clear Stale.`,
            "warn",
          );
        } else {
          notifySuccess(`Verified “${titleLabel}” as human-reviewed`);
        }
      }
    } catch (err) {
      const curWs = activeTreeWorkspace.current;
      if (curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug) {
        setError(presentError(err).headline);
      }
    } finally {
      setVerifyingDocKey((prev) => (prev === startDocKey ? null : prev));
    }
  }, [selectedPath, doc, activeWs, parsedDoc, verifyingDocKey, notifyInline, notifySuccess]);

  const handleUpgradeOkfBundle = useCallback(async () => {
    if (!activeWs || activeWs.readOnly || upgradingBundleWsId === activeWs.id) return;
    const targetWs = activeWs;
    setUpgradingBundleWsId(targetWs.id);
    setError(null);
    setNotice(null);
    try {
      const res = await upgradeWorkspaceOkfBundle({ slug: targetWs.slug, commit: true });
      invalidateDocLinkCaches();
      await loadTreeAndMeta(targetWs, true);
      const curWs = activeTreeWorkspace.current;
      if (curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug) {
        if (activeTabRef.current === "sync") void loadOkfValidation(targetWs);
        if (res.commit_error) {
          notifyInline(res.commit_error, "warn");
        } else if (res.upgraded) {
          notifySuccess("Upgraded knowledge graph to OKF v0.3", "success");
        } else {
          notifySuccess("Knowledge graph already uses OKF v0.3", "info");
        }
      }
    } catch (err) {
      const curWs = activeTreeWorkspace.current;
      if (curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug) {
        setError(presentError(err).headline);
      }
    } finally {
      setUpgradingBundleWsId((prev) => (prev === targetWs.id ? null : prev));
    }
  }, [activeWs, upgradingBundleWsId, loadTreeAndMeta, loadOkfValidation, notifyInline, notifySuccess]);

  const handleExportOkfBundle = useCallback(async () => {
    if (
      !activeWs ||
      activeWs.kind === "global" ||
      exportingBundleWsRef.current.has(activeWs.id) ||
      importingBundleWsRef.current.has(activeWs.id)
    ) {
      return;
    }
    const targetWs = activeWs;
    const scope = okfExportAll ? "all" : "kg";
    exportingBundleWsRef.current.add(targetWs.id);
    setExportingBundleWsIds(new Set(exportingBundleWsRef.current));
    setError(null);
    setNotice(null);
    try {
      const res = await exportWorkspaceOkfZip({ slug: targetWs.slug, scope });
      if (typeof window !== "undefined" && typeof URL.createObjectURL === "function") {
        const blobUrl = URL.createObjectURL(res.blob);
        try {
          const link = document.createElement("a");
          link.href = blobUrl;
          link.download = res.filename;
          link.rel = "noopener";
          link.style.display = "none";
          document.body.appendChild(link);
          link.click();
          link.remove();
        } finally {
          window.setTimeout(() => {
            if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(blobUrl);
          }, 60_000);
        }
      }
      const curWs = activeTreeWorkspace.current;
      if (curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug) {
        const countText = res.count > 0 ? `${res.count} ${res.count === 1 ? "file" : "files"} ` : "";
        if (res.truncated) {
          notifyInline(`Exported ${countText}as ${res.filename} (archive truncated at export limit).`, "warn");
        } else {
          notifySuccess(`Exported ${countText}as ${res.filename}`);
        }
      }
    } catch (err) {
      const curWs = activeTreeWorkspace.current;
      if (curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug) {
        setError(presentError(err).headline);
      }
    } finally {
      exportingBundleWsRef.current.delete(targetWs.id);
      setExportingBundleWsIds(new Set(exportingBundleWsRef.current));
    }
  }, [activeWs, okfExportAll, notifyInline, notifySuccess]);

  const runImportOkfZip = useCallback(
    async (file: File, targetWs: WorkspaceEntry, mode: "merge" | "overwrite") => {
      if (importingBundleWsRef.current.has(targetWs.id)) return;
      importingBundleWsRef.current.add(targetWs.id);
      setImportingBundleWsIds(new Set(importingBundleWsRef.current));
      setError(null);
      setNotice(null);
      try {
        const res = await importWorkspaceOkfZip({
          file,
          slug: targetWs.slug,
          mode,
          commit: true,
        });
        const mutatedPaths = new Set([...res.imported, ...res.overwritten]);
        if (res.log_updated) mutatedPaths.add("kg/log.md");
        const cachePrefix = `${targetWs.id}:${targetWs.slug ?? ""}:`;
        for (const p of mutatedPaths) {
          titleHydrateAttemptedRef.current.delete(`${cachePrefix}${p}`);
        }
        if (mutatedPaths.size > 0) {
          setResolvedTitles((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const p of mutatedPaths) {
              const key = `${cachePrefix}${p}`;
              if (key in next) {
                delete next[key];
                changed = true;
              }
            }
            return changed ? next : prev;
          });
          setTitleHydrationEpoch((n) => n + 1);
          setFeaturedDoc((prev) =>
            prev && prev.workspace === targetWs.id && prev.slug === targetWs.slug && mutatedPaths.has(prev.path)
              ? null
              : prev,
          );
        }
        invalidateDocLinkCaches();
        setGraphRefreshKey((k) => k + 1);
        const treeReloaded = await loadTreeAndMeta(targetWs, true);
        const curWs = activeTreeWorkspace.current;
        if (curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug) {
          if (activeTabRef.current === "sync") {
            void loadOkfValidation(targetWs);
            void loadGitAndSync(targetWs);
          }
          const curPath = selectedPathRef.current;
          let openPageWarn = "";
          if (curPath && mutatedPaths.has(curPath)) {
            if (editingRef.current) {
              openPageWarn = ` Open draft "${friendlyPageTitle(curPath)}" was updated on disk — reload before saving.`;
            } else {
              void loadDocument(curPath, targetWs.slug, targetWs.id);
            }
          }
          const parts: string[] = [];
          if (res.imported.length > 0) parts.push(`${res.imported.length} new`);
          if (res.overwritten.length > 0) parts.push(`${res.overwritten.length} overwritten`);
          const skippedParts: string[] = [];
          if (res.skipped_existing.length > 0) skippedParts.push(`${res.skipped_existing.length} already existed`);
          if (res.skipped_invalid.length > 0) {
            const sample = res.skipped_invalid
              .slice(0, 2)
              .map((it) => `${it.path}: ${it.reason}`)
              .join("; ");
            skippedParts.push(`${res.skipped_invalid.length} skipped invalid (${sample})`);
          }
          if (res.skipped_other > 0 && res.total_imported === 0) {
            skippedParts.push(`${res.skipped_other} non-Markdown/ignored`);
          }
          let msg: string;
          if (parts.length > 0) {
            msg = `Imported ${parts.join(", ")} page(s)${skippedParts.length ? ` (${skippedParts.join(", ")})` : ""}.`;
          } else if (res.skipped_existing.length > 0) {
            msg = `No new pages imported (${skippedParts.length ? `${skippedParts.join(", ")} — enable Overwrite to replace` : "enable Overwrite to replace"}).`;
          } else {
            msg = `No pages imported${skippedParts.length ? ` (${skippedParts.join(", ")})` : ""}.`;
          }
          if (treeReloaded) {
            if (openPageWarn || res.commit_error) {
              notifyInline(`${msg}${openPageWarn}${res.commit_error ? ` ${res.commit_error}` : ""}`, "warn");
            } else if (res.total_imported === 0) {
              notifyInline(msg, "info");
            } else {
              notifySuccess(msg.replace(/\.$/, ""));
            }
          }
        }
      } catch (err) {
        const curWs = activeTreeWorkspace.current;
        if (curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug) {
          setError(presentError(err).headline);
        }
      } finally {
        if (mode === "overwrite") setOkfImportOverwrite(false);
        setPendingOverwriteImport(null);
        importingBundleWsRef.current.delete(targetWs.id);
        setImportingBundleWsIds(new Set(importingBundleWsRef.current));
      }
    },
    [
      loadTreeAndMeta,
      loadOkfValidation,
      loadGitAndSync,
      loadDocument,
      notifyInline,
      notifySuccess,
    ],
  );

  const handleImportOkfZipChange = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file || !activeWs || !canImportOkfBundle || importingBundleWsRef.current.has(activeWs.id)) {
        return;
      }
      if (file.size > 15 * 1024 * 1024) {
        setNotice(null);
        setError("OKF bundle archive exceeds 15 MB limit.");
        return;
      }
      const targetWs = activeWs;
      const mode = okfImportOverwrite ? "overwrite" : "merge";
      if (mode === "overwrite") {
        setPendingOverwriteImport({ file, ws: targetWs });
        return;
      }
      await runImportOkfZip(file, targetWs, mode);
    },
    [activeWs, canImportOkfBundle, okfImportOverwrite, runImportOkfZip],
  );

  const handleCreateDoc = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeWs || activeWs.readOnly) return;
    const tpl = buildNewPageTemplate(newDocKind, newDocTitle, newDocCustomEntityType, newDocFields);
    const targetPath = (devView && newDocCustomPath.trim() ? newDocCustomPath.trim() : tpl.path).replace(/^\/+/, "");
    if (!targetPath.endsWith(".md")) {
      setNewDocError("Page path must end with .md");
      return;
    }
    if (files.includes(targetPath)) {
      setNewDocError("A page with this name already exists in this section. Choose a different title.");
      return;
    }
    setBusy(true);
    setNewDocError(null);
    setError(null);
    setNotice(null);
    try {
      await saveWorkspaceDocument({
        path: targetPath,
        content: tpl.content,
        expected_sha256: null,
        slug: activeWs.slug,
        commit: true,
        commit_message: `Create ${newDocTitle.trim() || friendlyPageTitle(targetPath)}`,
      });
      const createdKey = titleCacheKey(activeWs.id, activeWs.slug, targetPath);
      const createdTitle = friendlyPageTitle(targetPath, tpl.content);
      titleHydrateAttemptedRef.current.add(createdKey);
      setResolvedTitles((prev) => (prev[createdKey] === createdTitle ? prev : { ...prev, [createdKey]: createdTitle }));
      invalidateDocLinkCaches();
      setGraphRefreshKey((k) => k + 1);
      setNewDocOpen(false);
      setNewDocTitle("");
      setNewDocFields({});
      setNewDocCustomPath("");
      setNewDocCustomEntityType(null);
      setNewDocError(null);
      await loadTreeAndMeta(activeWs, true);
      setActiveTab("documents");
      setSelectedPath(targetPath);
      notifySuccess(`Created “${newDocTitle.trim() || friendlyPageTitle(targetPath)}”`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setNewDocError("A page with this name already exists in this section. Choose a different title.");
      } else {
        setNewDocError(presentError(err).headline);
      }
    } finally {
      setBusy(false);
    }
  };

  const openMoveDialog = () => {
    if (!selectedPath) return;
    setPageMenuOpen(false);
    setMoveName(friendlyPageTitle(selectedPath, doc?.content));
    setMoveSection(sectionFromPath(selectedPath));
    setMoveDest(selectedPath);
    setMovePreview(null);
    setMoveError(null);
    setMoveOpen(true);
  };

  const effectiveMoveDest = devView
    ? moveDest.trim()
    : buildFriendlyMovePath(moveSection, moveName || "Untitled");

  const ensureEntityBeforeMove = async (): Promise<string> => {
    if (!selectedPath || !doc?.sha256 || !activeWs) return doc?.sha256 ?? "";
    const upgraded = ensureEntityFrontmatterForPath(
      doc.content,
      effectiveMoveDest,
      devView ? undefined : moveName,
    );
    if (upgraded === doc.content) return doc.sha256;
    const saved = await saveWorkspaceDocument({
      path: selectedPath,
      content: upgraded,
      expected_sha256: doc.sha256,
      slug: activeWs.slug,
      commit: false,
      commit_message: `Prepare ${friendlyPageTitle(effectiveMoveDest)} entity metadata`,
    });
    setDoc({ content: upgraded, sha256: saved.sha256, writable: doc.writable });
    setDraft(upgraded);
    return saved.sha256;
  };

  const handlePreviewMove = async () => {
    if (!selectedPath || !doc?.sha256 || !effectiveMoveDest || !activeWs) return;
    setBusy(true);
    setMoveError(null);
    setError(null);
    try {
      const currentSha = await ensureEntityBeforeMove();
      const preview = await previewMoveWorkspaceDocument({
        path: selectedPath,
        destination: effectiveMoveDest,
        expected_sha256: currentSha,
        slug: activeWs.slug,
        update_links: moveUpdateLinks,
      });
      setMovePreview(preview);
    } catch (err) {
      setMoveError(presentError(err).headline);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmMove = async () => {
    if (!selectedPath || !doc?.sha256 || !effectiveMoveDest || !activeWs) return;
    setBusy(true);
    setMoveError(null);
    setError(null);
    setNotice(null);
    try {
      const currentSha = await ensureEntityBeforeMove();
      let plan = movePreview;
      // In non-tech mode (or if frontmatter was just upgraded), automatically preview + apply in one click.
      if (moveUpdateLinks && (!plan || currentSha !== doc.sha256)) {
        plan = await previewMoveWorkspaceDocument({
          path: selectedPath,
          destination: effectiveMoveDest,
          expected_sha256: currentSha,
          slug: activeWs.slug,
          update_links: true,
        });
      }
      const res = await moveWorkspaceDocument({
        path: selectedPath,
        destination: effectiveMoveDest,
        expected_sha256: currentSha,
        slug: activeWs.slug,
        update_links: moveUpdateLinks && Boolean(plan),
        expected_plan: plan?.fingerprint ?? null,
      });
      const oldKey = titleCacheKey(activeWs.id, activeWs.slug, selectedPath);
      const newKey = titleCacheKey(activeWs.id, activeWs.slug, res.path);
      titleHydrateAttemptedRef.current.delete(oldKey);
      titleHydrateAttemptedRef.current.delete(newKey);
      setResolvedTitles((prev) => {
        const next = { ...prev };
        delete next[oldKey];
        if (doc?.content) {
          next[newKey] = friendlyPageTitle(res.path, doc.content);
        } else {
          delete next[newKey];
        }
        return next;
      });
      invalidateDocLinkCaches();
      setGraphRefreshKey((k) => k + 1);
      setMoveOpen(false);
      setMovePreview(null);
      setMoveError(null);
      await loadTreeAndMeta(activeWs, false);
      setSelectedPath(res.path);
      notifySuccess(
        res.updated_links
          ? `Moved to “${friendlyPageTitle(res.path)}” (${res.updated_links} ${res.updated_links === 1 ? "link" : "links"} updated)`
          : `Moved to “${friendlyPageTitle(res.path)}”`,
      );
    } catch (err) {
      setMoveError(presentError(err).headline);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteDoc = async () => {
    if (!selectedPath || !doc?.sha256 || !doc.writable || !activeWs) return;
    setPageMenuOpen(false);
    const targetWs = activeWs;
    const targetPath = selectedPath;
    const previousContent = doc.content;
    const label = friendlyPageTitle(targetPath, previousContent);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await deleteWorkspaceDocument({
        path: targetPath,
        expected_sha256: doc.sha256,
        slug: targetWs.slug,
      });
      const delKey = titleCacheKey(targetWs.id, targetWs.slug, targetPath);
      titleHydrateAttemptedRef.current.delete(delKey);
      setResolvedTitles((prev) => {
        if (!(delKey in prev)) return prev;
        const next = { ...prev };
        delete next[delKey];
        return next;
      });
      invalidateDocLinkCaches();
      setGraphRefreshKey((k) => k + 1);
      setFullPageReader(false);
      pushUndoSnapshots([
        {
          path: targetPath,
          title: label,
          previousContent,
          kind: "delete",
          slug: targetWs.slug,
          wsId: targetWs.id,
        },
      ]);
      await loadTreeAndMeta(targetWs, false);
    } catch (err) {
      setError(presentError(err).headline);
    } finally {
      setBusy(false);
    }
  };

  const runSingleFileUpload = useCallback(
    async (task: UploadTaskItem): Promise<{ ok: boolean; count: number; error?: string }> => {
      const prevTimer = uploadIntervalsRef.current.get(task.id);
      if (prevTimer) window.clearInterval(prevTimer);
      const tickId = window.setInterval(() => {
        setUploadTasks((prev) =>
          prev.map((item) =>
            item.id === task.id && item.status === "uploading"
              ? { ...item, progress: Math.min(0.88, item.progress + (0.88 - item.progress) * 0.28) }
              : item,
          ),
        );
      }, 180);
      uploadIntervalsRef.current.set(task.id, tickId);

      try {
        const res = await uploadWorkspaceFiles([task.file], task.slug ? { slug: task.slug } : undefined);
        const activeTick = uploadIntervalsRef.current.get(task.id);
        if (activeTick) {
          window.clearInterval(activeTick);
          uploadIntervalsRef.current.delete(task.id);
        }
        setUploadTasks((prev) =>
          prev.map((item) =>
            item.id === task.id ? { ...item, status: "ok", progress: 1, error: undefined } : item,
          ),
        );
        return { ok: true, count: Math.max(1, res.files.length) };
      } catch (err) {
        const activeTick = uploadIntervalsRef.current.get(task.id);
        if (activeTick) {
          window.clearInterval(activeTick);
          uploadIntervalsRef.current.delete(task.id);
        }
        const headline = presentError(err).headline;
        setUploadTasks((prev) =>
          prev.map((item) =>
            item.id === task.id ? { ...item, status: "bad", error: headline } : item,
          ),
        );
        return { ok: false, count: 0, error: headline };
      }
    },
    [],
  );

  const performUpload = useCallback(
    async (fileList: File[]) => {
      if (!fileList.length || !activeWs || activeWs.readOnly) return;
      const targetWs = activeWs;
      pendingUploadsRef.current += 1;
      setBusy(true);
      setError(null);
      setNotice(null);
      const now = Date.now();
      const batch: UploadTaskItem[] = fileList.map((file, idx) => ({
        id: `up-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
        file,
        name: file.name,
        size: file.size,
        workspaceName: targetWs.name,
        workspaceId: targetWs.id,
        slug: targetWs.slug,
        progress: 0.14,
        status: "uploading",
      }));
      // Keep every active or failed task visible (never silently drop retryable files); cap only finished history
      setUploadTasks((prev) => {
        const keepActiveOrFailed = prev.filter((item) => item.status !== "ok");
        const keepRecentDone = prev.filter((item) => item.status === "ok").slice(0, 6);
        return [...batch, ...keepActiveOrFailed, ...keepRecentDone];
      });
      try {
        const UPLOAD_CONCURRENCY = 3;
        const results: Array<{ ok: boolean; count: number; error?: string }> = new Array(batch.length);
        let cursor = 0;
        const worker = async () => {
          while (cursor < batch.length) {
            const idx = cursor++;
            results[idx] = await runSingleFileUpload(batch[idx]);
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(UPLOAD_CONCURRENCY, batch.length) }, () => worker()),
        );
        const uploadedCount = results.reduce((sum, r) => sum + (r?.ok ? r.count : 0), 0);
        const firstErr = results.find((r) => r && !r.ok)?.error;
        if (uploadedCount > 0) {
          invalidateDocLinkCaches();
          await loadTreeAndMeta(targetWs, true);
          notifySuccess(
            `Uploaded ${uploadedCount} ${uploadedCount === 1 ? "file" : "files"} to ${targetWs.name}`,
          );
        }
        if (firstErr && uploadedCount === 0) {
          const curWs = activeTreeWorkspace.current;
          if (curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug) {
            setError(firstErr);
          }
        }
      } finally {
        pendingUploadsRef.current = Math.max(0, pendingUploadsRef.current - 1);
        if (pendingUploadsRef.current === 0) setBusy(false);
      }
    },
    [activeWs, loadTreeAndMeta, notifySuccess, runSingleFileUpload],
  );

  const handleRetryUpload = useCallback(
    async (taskId: string) => {
      const target = uploadTasksRef.current.find((item) => item.id === taskId);
      if (!target || target.status === "uploading") return;
      pendingUploadsRef.current += 1;
      setBusy(true);
      setError(null);
      setUploadTasks((prev) =>
        prev.map((item) =>
          item.id === taskId ? { ...item, status: "uploading", progress: 0.14, error: undefined } : item,
        ),
      );
      try {
        const result = await runSingleFileUpload({ ...target, status: "uploading", progress: 0.14, error: undefined });
        if (result.ok) {
          invalidateDocLinkCaches();
          const matchingWs = workspaces.find((w) => w.id === target.workspaceId);
          if (matchingWs) await loadTreeAndMeta(matchingWs, true);
          notifySuccess(
            `Uploaded ${result.count} ${result.count === 1 ? "file" : "files"} to ${target.workspaceName}`,
          );
        } else if (result.error) {
          if (activeTreeWorkspace.current.id === target.workspaceId) {
            setError(result.error);
          }
        }
      } finally {
        pendingUploadsRef.current = Math.max(0, pendingUploadsRef.current - 1);
        if (pendingUploadsRef.current === 0) setBusy(false);
      }
    },
    [loadTreeAndMeta, notifySuccess, runSingleFileUpload, workspaces],
  );

  const handleUploadChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(e.target.files ?? []);
    e.target.value = "";
    await performUpload(selected);
  };

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (activeWs?.readOnly || !e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragActive(true);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (activeWs?.readOnly || !e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!dragActive) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragActive(false);
    if (activeWs?.readOnly) return;
    const dropped = Array.from(e.dataTransfer?.files ?? []);
    if (dropped.length) void performUpload(dropped);
  };

  // ── Space & GitHub Sync mutations ────────────────────────────────────
  const runAction = async (fn: () => Promise<void>, ok?: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (ok) notifySuccess(ok.replace(/\.$/, ""));
    } catch (err) {
      setError(presentError(err).headline);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateWorkspace = async (e: FormEvent) => {
    e.preventDefault();
    const label = newWsName.trim();
    if (!label) return;
    setBusy(true);
    setCreateWsError(null);
    setError(null);
    setNotice(null);
    try {
      if (newWsShared) {
        const created = await createSharedWorkspace(label);
        await loadWorkspaces();
        setSelectedWsId(`shared:${created.workspace_id}`);
      } else {
        const created = await createWorkspace(label);
        await loadWorkspaces();
        setSelectedWsId(`extra:${created.slug}`);
      }
      setNewWsName("");
      setCreateWsOpen(false);
      setCreateWsError(null);
      setActiveTab("documents");
      setSelectedPath(null);
      notifySuccess(`Created ${newWsShared ? "team" : "private"} space “${label}”`);
    } catch (err) {
      setCreateWsError(presentError(err).headline);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleMount = (ws: WorkspaceEntry) => {
    if (ws.kind === "global") return;
    void runAction(async () => {
      if (ws.kind === "shared" && ws.slug) {
        await setSharedActive(ws.slug, !ws.mounted);
      } else if (ws.slotSlug) {
        if (ws.mounted) await deactivateWorkspace(ws.slotSlug);
        else await activateWorkspace({ slug: ws.slotSlug });
      }
      invalidateDocLinkCaches();
      await loadWorkspaces();
    }, ws.mounted ? `Paused Tina access for "${ws.name}".` : `Tina can now read "${ws.name}".`);
  };

  const pruneHistoryForWorkspace = useCallback((removedWsId: string) => {
    setNavState((prev) => {
      const filtered = prev.items.filter((item) => item.wsId !== removedWsId);
      return { items: filtered, index: Math.min(prev.index, filtered.length - 1) };
    });
  }, []);

  const handleArchiveSpace = (ws: WorkspaceEntry) => {
    if (ws.kind !== "extra" || !ws.slotSlug) return;
    if (!confirmDiscardDraft()) return;
    void runAction(async () => {
      await archiveWorkspace(ws.slotSlug!, true);
      invalidateDocLinkCaches();
      await loadWorkspaces();
      pruneHistoryForWorkspace(ws.id);
      setSelectedPath(null);
      setEditing(false);
      setInviteLink(null);
      setSelectedWsId("personal");
    }, `Archived "${ws.name}". You can restore or delete it anytime under Archived Spaces.`);
  };

  const handleRestoreArchivedSpace = (entry: ArchivedSpaceEntry) => {
    void runAction(async () => {
      await archiveWorkspace(entry.slotSlug, false);
      invalidateDocLinkCaches();
      await loadWorkspaces();
      setSelectedWsId(`extra:${entry.slotSlug}`);
    }, `Restored "${entry.name}".`);
  };

  const isDeleteConfirmMatch = useMemo(() => {
    if (lifecycleModal?.action !== "delete") return false;
    const typed = deleteConfirmInput.trim().toLowerCase();
    if (!typed) return false;
    return (
      typed === lifecycleModal.name.trim().toLowerCase() ||
      typed === lifecycleModal.rawName.trim().toLowerCase()
    );
  }, [lifecycleModal, deleteConfirmInput]);

  const handleConfirmLifecycleModal = async (e: FormEvent) => {
    e.preventDefault();
    if (!lifecycleModal) return;
    if (lifecycleModal.action === "delete" && !isDeleteConfirmMatch) return;

    setBusy(true);
    setLifecycleError(null);
    setError(null);
    setNotice(null);
    try {
      if (lifecycleModal.action === "delete") {
        if (lifecycleModal.kind === "shared") {
          const unshared = await unshareWorkspace(lifecycleModal.slug);
          try {
            await deleteWorkspace(unshared.slug);
          } catch (delErr) {
            invalidateDocLinkCaches();
            await loadWorkspaces();
            pruneHistoryForWorkspace(`shared:${lifecycleModal.slug}`);
            setSelectedWsId(`extra:${unshared.slug}`);
            setSelectedPath(null);
            setEditing(false);
            setInviteLink(null);
            setLifecycleModal({
              action: "delete",
              kind: "extra",
              slug: unshared.slug,
              name: lifecycleModal.name,
              rawName: lifecycleModal.rawName,
            });
            setLifecycleError(
              `Stopped sharing "${lifecycleModal.name}", but final deletion failed: ${presentError(delErr).headline}. It is now in your Private spaces — click "Permanently delete" again to retry.`,
            );
            return;
          }
          invalidateDocLinkCaches();
          await loadWorkspaces();
          pruneHistoryForWorkspace(`shared:${lifecycleModal.slug}`);
          setSelectedWsId("personal");
          setSelectedPath(null);
          setEditing(false);
          setInviteLink(null);
        } else {
          await deleteWorkspace(lifecycleModal.slug);
          invalidateDocLinkCaches();
          await loadWorkspaces();
          if (lifecycleModal.kind === "extra") {
            pruneHistoryForWorkspace(`extra:${lifecycleModal.slug}`);
            if (activeWs?.id === `extra:${lifecycleModal.slug}`) {
              setSelectedWsId("personal");
              setSelectedPath(null);
              setEditing(false);
              setInviteLink(null);
            }
          }
        }
        const deletedName = lifecycleModal.name;
        setLifecycleModal(null);
        setDeleteConfirmInput("");
        setNotice(null);
        notifySuccess(`Permanently deleted “${deletedName}”`);
      } else if (lifecycleModal.action === "unshare") {
        const res = await unshareWorkspace(lifecycleModal.workspaceId);
        invalidateDocLinkCaches();
        await loadWorkspaces();
        pruneHistoryForWorkspace(`shared:${lifecycleModal.workspaceId}`);
        setSelectedWsId(`extra:${res.slug}`);
        setSelectedPath(null);
        setEditing(false);
        setInviteLink(null);
        const unsharedName = lifecycleModal.name;
        setLifecycleModal(null);
        setNotice(null);
        notifySuccess(`Stopped sharing “${unsharedName}” — now private`);
      } else if (lifecycleModal.action === "leave") {
        await leaveWorkspace(lifecycleModal.workspaceId);
        invalidateDocLinkCaches();
        await loadWorkspaces();
        pruneHistoryForWorkspace(`shared:${lifecycleModal.workspaceId}`);
        setSelectedWsId("personal");
        setSelectedPath(null);
        setEditing(false);
        setInviteLink(null);
        const leftName = lifecycleModal.name;
        setLifecycleModal(null);
        setNotice(null);
        notifySuccess(`Left “${leftName}”`);
      }
    } catch (err) {
      setLifecycleError(presentError(err).headline);
    } finally {
      setBusy(false);
    }
  };

  const loadDiffIfNeeded = async (sha: string, force = false) => {
    if ((!force && diffsBySha[sha]) || !activeWs) return;
    const targetWsId = activeWs.id;
    const targetSlug = activeWs.slug;
    setDiffErrorsBySha((prev) => {
      if (!prev[sha]) return prev;
      const next = { ...prev };
      delete next[sha];
      return next;
    });
    try {
      const res = await readWorkspaceGitDiff({ sha, slug: targetSlug });
      if (diffWorkspaceRef.current !== targetWsId) return;
      setDiffsBySha((prev) => ({ ...prev, [sha]: res.diff || "(no diff)" }));
    } catch (err) {
      if (diffWorkspaceRef.current !== targetWsId) return;
      setDiffErrorsBySha((prev) => ({ ...prev, [sha]: presentError(err).headline }));
    }
  };

  const handleToggleCommitRow = async (sha: string) => {
    if (expandedSha === sha) {
      setExpandedSha(null);
      return;
    }
    setExpandedSha(sha);
    if (devView) {
      setShowDiffSha(sha);
      await loadDiffIfNeeded(sha);
    }
  };

  const scrollToHeading = (headingText: string, headingIndex?: number) => {
    const container = docProseRef.current;
    if (!container) return;
    const norm = (s: string) => s.replace(/[\u200B-\u200D\uFEFF]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
    const candidates = Array.from(container.querySelectorAll<HTMLElement>("h1, h2, h3, h4, [data-md-heading]"));
    let match: HTMLElement | undefined;
    if (typeof headingIndex === "number" && headingIndex >= 0 && headingIndex < outlineHeadings.length) {
      let cursor = 0;
      for (let i = 0; i <= headingIndex; i++) {
        const needle = norm(outlineHeadings[i].text);
        let found: HTMLElement | undefined;
        for (let j = cursor; j < candidates.length; j++) {
          if (norm(candidates[j].textContent || "") === needle) {
            found = candidates[j];
            cursor = j + 1;
            break;
          }
        }
        if (i === headingIndex) match = found;
      }
    }
    if (!match) {
      const needle = norm(headingText);
      match = candidates.find((el) => norm(el.textContent || "") === needle);
    }
    if (!match) return;
    const sc = docScrollRef.current;
    if (sc && sc.scrollHeight > sc.clientHeight + 2 && typeof sc.scrollTo === "function") {
      const scRect = sc.getBoundingClientRect();
      const matchRect = match.getBoundingClientRect();
      const targetTop = Math.max(0, sc.scrollTop + (matchRect.top - scRect.top) - 20);
      sc.scrollTo({ top: targetTop, behavior: "smooth" });
      return;
    }
    match.scrollIntoView?.({ behavior: "smooth", block: "start" });
  };

  const isSearching = searchQuery.trim().length > 0;
  const openPageCategory = selectedPath ? CATEGORY_BY_ID[categorizePath(selectedPath)] : null;
  const openPageTitle = selectedPath ? parsedDoc?.displayTitle || friendlyPageTitle(selectedPath) : null;
  const isFilePreview = Boolean(selectedPath && isUploadedOrNonMarkdown(selectedPath));
  const showOutlineRail =
    Boolean(selectedPath) &&
    !editing &&
    !copilotOpen &&
    !isFilePreview &&
    Boolean(parsedDoc);

  const privateSpaces = useMemo(
    () => workspaces.filter((w) => w.kind === "personal" || w.kind === "extra"),
    [workspaces],
  );
  const teamSpaces = useMemo(
    () => workspaces.filter((w) => w.kind === "shared"),
    [workspaces],
  );
  const globalSpace = useMemo(
    () => workspaces.find((w) => w.kind === "global"),
    [workspaces],
  );
  const sharedOwnerCount = useMemo(
    () => spaceMembers.filter((m) => m.role === "owner").length,
    [spaceMembers],
  );
  const canOwnerLeaveShared = Boolean(
    activeWs?.kind === "shared" && activeWs.role === "owner" && sharedOwnerCount > 1,
  );
  const canDeleteActiveSpace = Boolean(
    activeWs &&
      ((activeWs.kind === "extra" && activeWs.slotSlug) ||
        (activeWs.kind === "shared" && activeWs.slug && activeWs.role === "owner")),
  );
  const canLeaveActiveSpace = Boolean(
    activeWs && activeWs.kind === "shared" && activeWs.slug && activeWs.role !== "owner",
  );
  const overview = activeTab === "documents" && !selectedPath;
  const overviewScrollRef = useRef<HTMLDivElement>(null);
  const { progress: overviewFadeProgress, syncScrollFade: syncOverviewScrollFade } = useScrollFade(
    overviewScrollRef,
    `${activeWs?.id ?? ""}:${overview}`,
  );
  const { progress: docFadeProgress, syncScrollFade: syncDocScrollFade } = useScrollFade(
    docScrollRef,
    `${activeWs?.id ?? ""}:${selectedPath ?? ""}:${editing}:${fullPageReader}`,
  );
  const libraryLoading = wsLoading || treeLoading || loadedTreeId !== activeWs?.id;
  const meetingTitles = useMemo(() => new Map(meetings?.map(({ id, title }) => [id, title])), [meetings]);
  const meetingMetaById = useMemo(() => {
    const map = new Map<string, OkfMeetingPlatformRef>();
    for (const m of meetings ?? []) {
      const idStr = String(m.id ?? "").trim();
      if (!idStr) continue;
      if (m.platform || m.meeting_url) {
        map.set(idStr, { id: idStr, platform: m.platform, meeting_url: m.meeting_url });
      }
    }
    return map;
  }, [meetings]);
  const [resolvedTitles, setResolvedTitles] = useState<Record<string, string>>({});
  const [resolvedMeetingIds, setResolvedMeetingIds] = useState<Record<string, string>>({});
  const [resolvedDates, setResolvedDates] = useState<Record<string, string>>({});
  const [titleHydrationEpoch, setTitleHydrationEpoch] = useState(0);
  const titleHydrateAttemptedRef = useRef<Set<string>>(new Set());
  const featuredWorkspace = activeWs?.id;
  const featuredSlug = activeWs?.slug;
  const featuredPath = overview && !libraryLoading
    ? userVisibleFiles.find((path) => meetingWikiReference(path).answer)
      ?? userVisibleFiles.find((path) => categorizePath(path) === "meetings" && !/\/brief-row-\d+\.md$/i.test(path))
      ?? userVisibleFiles.find((path) => categorizePath(path) === "meetings")
    : undefined;
  const [featuredDoc, setFeaturedDoc] = useState<{ path: string; workspace: string; slug?: string; content: string } | null>(null);
  useEffect(() => {
    if (libraryLoading || !featuredWorkspace || typeof readWorkspaceDocument !== "function") return;
    const candidates = sortHydrationCandidates(
      userVisibleFiles
        .filter((p) => needsNoteTitleHydration(p) && p !== selectedPath)
        .filter((p) => !titleHydrateAttemptedRef.current.has(titleCacheKey(featuredWorkspace, featuredSlug, p))),
    ).slice(0, 60);
    if (candidates.length === 0) return;

    let cancelled = false;
    let cursor = 0;
    const CONCURRENCY = 4;
    const runWorker = async () => {
      while (!cancelled) {
        const idx = cursor++;
        if (idx >= candidates.length) return;
        const path = candidates[idx];
        const key = titleCacheKey(featuredWorkspace, featuredSlug, path);
        titleHydrateAttemptedRef.current.add(key);
        try {
          const loaded = await readWorkspaceDocument(path, featuredSlug ? { slug: featuredSlug } : undefined);
          if (cancelled) {
            titleHydrateAttemptedRef.current.delete(key);
            return;
          }
          if (!loaded?.content) continue;
          const title = friendlyPageTitle(path, loaded.content);
          setResolvedTitles((prev) => (prev[key] === title ? prev : { ...prev, [key]: title }));
          const inferredMeetingId = inferSourceMeetingId(path, loaded.content);
          if (inferredMeetingId) {
            setResolvedMeetingIds((prev) =>
              prev[key] === inferredMeetingId ? prev : { ...prev, [key]: inferredMeetingId },
            );
          }
          const dateKey = extractDocumentDateKey(path, loaded.content);
          if (dateKey) {
            setResolvedDates((prev) => (prev[key] === dateKey ? prev : { ...prev, [key]: dateKey }));
          }
        } catch {
          if (cancelled) {
            titleHydrateAttemptedRef.current.delete(key);
            return;
          }
          /* keep slug fallback silently on transient fetch errors */
        }
      }
    };
    void Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, () => runWorker()));
    return () => {
      cancelled = true;
    };
  }, [featuredSlug, featuredWorkspace, libraryLoading, selectedPath, titleHydrationEpoch, userVisibleFiles]);
  useEffect(() => {
    if (!featuredPath || !featuredWorkspace) return;
    let live = true;
    void readWorkspaceDocument(featuredPath, featuredSlug ? { slug: featuredSlug } : undefined)
      .then(({ content }) => {
        if (live) setFeaturedDoc({ path: featuredPath, workspace: featuredWorkspace, slug: featuredSlug, content });
      }).catch(() => {
        if (live) setFeaturedDoc(null);
      });
    return () => { live = false; };
  }, [featuredPath, featuredWorkspace, featuredSlug]);
  const featuredContent = featuredDoc && featuredDoc.path === featuredPath && featuredDoc.workspace === featuredWorkspace
    && featuredDoc.slug === featuredSlug
    ? featuredDoc.content : undefined;
  const featuredSource = featuredPath ? meetingWikiReference(featuredPath, featuredContent) : null;
  const source = overview ? featuredSource : selectedSource;
  const checkedSource = useMeetingWikiSource(
    activeTab === "documents" ? source?.meeting : undefined,
    source?.answer,
    activeWs?.slug,
  );
  const libraryPageTitle = useCallback((path: string) => {
    if (path === selectedPath && parsedDoc) return parsedDoc.displayTitle;
    if (path === featuredPath && featuredContent) return friendlyPageTitle(path, featuredContent);
    const cached = resolvedTitles[titleCacheKey(activeWs?.id, activeWs?.slug, path)];
    if (cached) return cached;
    const { meeting, answer } = meetingWikiReference(path);
    if (meeting && answer) return meetingTitles.get(meeting) || "Meeting note";
    return friendlyPageTitle(path);
  }, [selectedPath, parsedDoc, featuredPath, featuredContent, resolvedTitles, activeWs?.id, activeWs?.slug, meetingTitles]);

  const deprecatedPathsSet = useMemo(() => {
    const set = new Set<string>();
    for (const item of okfStatus?.items ?? []) {
      if (item.lifecycle_status === "deprecated") set.add(item.path);
    }
    return set;
  }, [okfStatus]);

  const okfItemByPath = useMemo(() => {
    const map = new Map<string, NonNullable<WorkspaceOkfStatus["items"]>[number]>();
    for (const item of okfStatus?.items ?? []) {
      map.set(item.path, item);
    }
    return map;
  }, [okfStatus]);

  const supersedeCandidates = useMemo(() => {
    if (!selectedPath) return [];
    const inKg = selectedPath.startsWith("kg/");
    const q = supersedeQuery.trim().toLowerCase();
    return files
      .filter((f) => {
        if (f === selectedPath) return false;
        if (!isOkfConceptPath(f)) return false;
        if (inKg && !f.startsWith("kg/")) return false;
        return true;
      })
      .map((f) => ({
        path: f,
        label: libraryPageTitle(f),
        category: CATEGORY_BY_ID[categorizePath(f)].singular,
        deprecated: deprecatedPathsSet.has(f),
      }))
      .filter((c) => !q || c.label.toLowerCase().includes(q) || c.path.toLowerCase().includes(q) || c.category.toLowerCase().includes(q))
      .sort((a, b) => Number(a.deprecated) - Number(b.deprecated) || a.label.localeCompare(b.label));
  }, [selectedPath, files, supersedeQuery, libraryPageTitle, deprecatedPathsSet]);

  const openSupersedeDialog = useCallback(() => {
    setPageMenuOpen(false);
    if (editingRef.current) return;
    const existing = parsedDoc?.okf.supersededByPath ?? "";
    setSupersedeTarget(existing && files.includes(existing) ? existing : "");
    setSupersedeQuery("");
    setSupersedeError(null);
    setSupersedeOpen(true);
  }, [parsedDoc, files]);

  // Open Supersede dialog automatically after a Kanban drag-to-Deprecated loads the target record
  useEffect(() => {
    const targetPath = pendingSupersedePathRef.current;
    if (!targetPath || docLoading || selectedPath !== targetPath || !doc?.sha256) return;
    pendingSupersedePathRef.current = null;
    if (!doc.writable || editingRef.current) return;
    const parsedTarget = parseDocumentClean(doc.content, targetPath);
    if (parsedTarget.okf.lifecycleStatus === "deprecated") return;
    const existing = parsedTarget.okf.supersededByPath ?? "";
    setSupersedeTarget(existing && files.includes(existing) ? existing : "");
    setSupersedeQuery("");
    setSupersedeError(null);
    setSupersedeOpen(true);
  }, [doc, docLoading, files, selectedPath]);

  const handleConfirmSupersede = useCallback(async () => {
    if (!selectedPath || !doc?.writable || !doc.sha256 || !activeWs || !parsedDoc || editingRef.current) return;
    const targetWs = activeWs;
    const targetPath = selectedPath;
    const startDocKey = `${targetWs.slug ?? ""}/${targetPath}`;
    if (supersedingDocKey === startDocKey) return;
    const startDocReq = docRequest.current;
    const chosenReplacement = supersedeTarget.trim() || null;
    setSupersedingDocKey(startDocKey);
    setSupersedeError(null);
    setError(null);
    setNotice(null);
    try {
      const previousContent = doc.content;
      const titleLabel = friendlyPageTitle(targetPath, previousContent);
      const replacementLabel = chosenReplacement ? libraryPageTitle(chosenReplacement) : null;
      const res = await supersedeWorkspaceDocument({
        path: targetPath,
        expected_sha256: doc.sha256,
        superseded_by: chosenReplacement,
        slug: targetWs.slug,
        commit: true,
        commit_message: replacementLabel
          ? `Supersede ${titleLabel} with ${replacementLabel} (OKF v0.3)`
          : `Deprecate ${titleLabel} (OKF v0.3)`,
      });
      invalidateDocLinkCaches();
      setGraphRefreshKey((k) => k + 1);
      const curWs = activeTreeWorkspace.current;
      const sameWs =
        curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug;
      if (sameWs && activeDocKeyRef.current === startDocKey && docRequest.current === startDocReq) {
        setDoc({ content: res.content, sha256: res.sha256, writable: doc.writable });
        if (!editingRef.current) setDraft(res.content);
        setSupersedeOpen(false);
      }
      if (sameWs) {
        if (res.log_updated) {
          setFiles((prev) => (prev.includes("kg/log.md") ? prev : [...prev, "kg/log.md"].sort()));
        }
        const okfReq = ++okfRequestRef.current;
        void readWorkspaceOkfStatus(targetWs.slug ? { slug: targetWs.slug } : undefined)
          .then((next) => {
            const nowWs = activeTreeWorkspace.current;
            const stillSameWs =
              nowWs.id === targetWs.id && nowWs.slug === targetWs.slug && nowWs.slotSlug === targetWs.slotSlug;
            if (stillSameWs && okfReq === okfRequestRef.current) setOkfStatus(next);
          })
          .catch(() => {});
        if (res.commit_error) {
          notifyInline(res.commit_error, "warn");
        } else {
          pushUndoSnapshots([
            {
              path: targetPath,
              title: titleLabel,
              previousContent,
              kind: "deprecate",
              slug: targetWs.slug,
              wsId: targetWs.id,
            },
          ]);
        }
      }
    } catch (err) {
      const curWs = activeTreeWorkspace.current;
      const sameWs =
        curWs.id === targetWs.id && curWs.slug === targetWs.slug && curWs.slotSlug === targetWs.slotSlug;
      if (sameWs && activeDocKeyRef.current === startDocKey && docRequest.current === startDocReq) {
        setSupersedeError(presentError(err).headline);
      }
    } finally {
      setSupersedingDocKey((prev) => (prev === startDocKey ? null : prev));
    }
  }, [selectedPath, doc, activeWs, parsedDoc, supersedingDocKey, supersedeTarget, libraryPageTitle, notifyInline, notifySuccess]);

  const categoryTreeNodes = useMemo<UiTreeNode[]>(
    () =>
      groupedLibrary.map(({ meta, items }) => {
        const labelCounts = new Map<string, number>();
        for (const path of items) {
          const label = libraryPageTitle(path);
          labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
        }
        return {
          id: `cat:${meta.id}`,
          label: meta.label,
          badge: items.length,
          icon: <KnowledgeIcon name={meta.icon} size={13} />,
          children: items.map((path) => {
            const label = libraryPageTitle(path);
            const isDup = (labelCounts.get(label) ?? 0) > 1;
            const dateKey =
              resolvedDates[titleCacheKey(activeWs?.id, activeWs?.slug, path)] ?? extractDocumentDateKey(path);
            const dupHint = isDup
              ? dateKey
                ? formatShortIsoDate(dateKey)
                : (path.split("/").pop()?.replace(/\.md$/i, "").slice(-4) ?? undefined)
              : undefined;
            return {
              id: path,
              label,
              title: dateKey ? `${label} · ${dateKey}` : label,
              badge: dupHint ? <span className={styles.treeDupBadge}>{dupHint}</span> : undefined,
              icon: <KnowledgeIcon name={meta.icon} size={13} />,
            };
          }),
        };
      }),
    [groupedLibrary, libraryPageTitle, resolvedDates, activeWs?.id, activeWs?.slug],
  );

  const expandedCategoryIds = useMemo(
    () => groupedLibrary.filter(({ meta }) => !collapsedCats.has(meta.id)).map(({ meta }) => `cat:${meta.id}`),
    [groupedLibrary, collapsedCats],
  );

  const handleExpandedCategoriesChange = useCallback(
    (nextExpanded: string[]) => {
      const openSet = new Set(nextExpanded);
      setCollapsedCats((prev) => {
        const next = new Set(prev);
        for (const { meta } of groupedLibrary) {
          if (openSet.has(`cat:${meta.id}`)) next.delete(meta.id);
          else next.add(meta.id);
        }
        return next;
      });
    },
    [groupedLibrary],
  );

  const handleTreeSelect = useCallback(
    (node: UiTreeNode) => {
      if (node.children) return;
      openPage(node.id);
    },
    [openPage],
  );
  const query = searchQuery.trim().toLocaleLowerCase();
  const matchingPaths = useMemo(() => query ? userVisibleFiles.filter((path) =>
    (path + " " + libraryPageTitle(path)).toLocaleLowerCase().includes(query),
  ) : userVisibleFiles, [libraryPageTitle, query, userVisibleFiles]);
  const titleMatches = query ? matchingPaths.slice(0, 12) : [];
  const libraryMatches = new Map(matchingPaths.map((path) => [
    `${activeWs.id}:${path}`, { path, wsId: activeWs.id, wsName: activeWs.name },
  ]));
  if (query) {
    for (const hit of contentHits) {
      if (!devView && categorizePath(hit.path) === "system") continue;
      libraryMatches.set(`${hit.wsId}:${hit.path}`, hit);
    }
  }
  const libraryRows = [...libraryMatches.values()].filter(
    ({ path }) => !meetingNotesOnly || categorizePath(path) === "meetings",
  );
  const featuredTitle = featuredPath ? libraryPageTitle(featuredPath) : null;
  const mappablePageCount = useMemo(
    () => userVisibleFiles.filter((f) => f.toLowerCase().endsWith(".md")).length,
    [userVisibleFiles],
  );

  const spaceSwitcherSections = useMemo<SpaceSwitcherSection[]>(() => {
    const selectSpace = (wsId: string) => {
      if (!confirmDiscardDraft()) return;
      setSelectedWsId(wsId);
      setActiveTab("documents");
      setSelectedPath(null);
      setWsMenuOpen(false);
      setMobileRailOpen(false);
    };

    const renderSpaceIcon = (ws: WorkspaceEntry, isCurrent: boolean) => {
      if (ws.kind === "global") return <KnowledgeIcon name="books" size={14} active={isCurrent} />;
      if (ws.kind === "personal" || ws.kind === "extra") {
        return <KnowledgeIcon name="layers" size={14} active={isCurrent} />;
      }
      return <KnowledgeIcon name={resolveKnowledgeSpaceIconName(ws.name)} size={14} active={isCurrent} />;
    };

    const sections: SpaceSwitcherSection[] = [
      {
        id: "private",
        title: "Private",
        filterable: true,
        items: privateSpaces.map((ws) => ({
          id: ws.id,
          label: ws.name,
          title: ws.mounted ? ws.name : `${ws.name} (Paused)`,
          active: ws.id === activeWs?.id,
          iconNode: renderSpaceIcon(ws, ws.id === activeWs?.id),
          tag: ws.mounted ? undefined : "Paused",
          onSelect: () => selectSpace(ws.id),
        })),
      },
    ];

    if (teamSpaces.length > 0) {
      sections.push({
        id: "team",
        title: "Team spaces",
        filterable: true,
        items: teamSpaces.map((ws) => ({
          id: ws.id,
          label: ws.name,
          title: ws.mounted ? `${ws.name} · ${ws.roleLabel}` : `${ws.name} · ${ws.roleLabel} (Paused)`,
          active: ws.id === activeWs?.id,
          iconNode: renderSpaceIcon(ws, ws.id === activeWs?.id),
          tag: ws.mounted ? ws.roleLabel : "Paused",
          tagTone: ws.mounted ? "shared" : "default",
          onSelect: () => selectSpace(ws.id),
        })),
      });
    }

    if (globalSpace) {
      sections.push({
        id: "library",
        title: "Library",
        filterable: true,
        items: [
          {
            id: globalSpace.id,
            label: globalSpace.name,
            title: `${globalSpace.name} · View only`,
            active: globalSpace.id === activeWs?.id,
            iconNode: renderSpaceIcon(globalSpace, globalSpace.id === activeWs?.id),
            tag: "View only",
            tagTone: "global",
            onSelect: () => selectSpace(globalSpace.id),
          },
        ],
      });
    }

    const mutableManageItems: Array<SpaceSwitcherSection["items"][number]> = [];
    if (activeWs && activeWs.kind !== "global") {
      mutableManageItems.push({
        id: "action:settings",
        label: "Space settings",
        iconNode: <KnowledgeIcon name="sliders" size={14} />,
        tone: "muted",
        onSelect: () => {
          if (!confirmDiscardDraft()) return;
          setWsMenuOpen(false);
          setActiveTab("sync");
          setMobileRailOpen(false);
        },
      });
    }
    if (archivedSpaces.length > 0) {
      mutableManageItems.push({
        id: "action:archived",
        label: "Archived spaces",
        iconNode: <KnowledgeIcon name="rotateCcw" size={14} />,
        tag: String(archivedSpaces.length),
        tone: "muted",
        onSelect: () => {
          if (!confirmDiscardDraft()) return;
          setWsMenuOpen(false);
          setActiveTab("sync");
          setMobileRailOpen(false);
          window.setTimeout(() => {
            archivedSectionRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
          }, 40);
        },
      });
    }
    if (canDeleteActiveSpace && activeWs) {
      mutableManageItems.push({
        id: "action:delete",
        label: "Delete this space",
        iconNode: <KnowledgeIcon name="trash" size={14} />,
        tone: "danger",
        onSelect: () => {
          if (!confirmDiscardDraft()) return;
          setWsMenuOpen(false);
          setMobileRailOpen(false);
          openLifecycleModal({
            action: "delete",
            kind: activeWs.kind === "shared" ? "shared" : "extra",
            slug: activeWs.kind === "shared" ? activeWs.slug! : activeWs.slotSlug!,
            name: activeWs.name,
            rawName: activeWs.rawName,
          });
        },
      });
    }
    if (canLeaveActiveSpace && activeWs) {
      mutableManageItems.push({
        id: "action:leave",
        label: "Leave this space",
        iconNode: <KnowledgeIcon name="logout" size={14} />,
        tone: "danger",
        onSelect: () => {
          if (!confirmDiscardDraft()) return;
          setWsMenuOpen(false);
          setMobileRailOpen(false);
          openLifecycleModal({
            action: "leave",
            workspaceId: activeWs.slug!,
            name: activeWs.name,
          });
        },
      });
    }
    if (mutableManageItems.length > 0) {
      sections.push({
        id: "manage",
        dividerBefore: true,
        items: mutableManageItems,
      });
    }

    sections.push({
      id: "create",
      dividerBefore: true,
      items: [
        {
          id: "action:create",
          label: "Create new space",
          iconNode: <KnowledgeIcon name="plus" size={14} />,
          tone: "accent",
          onSelect: () => {
            setWsMenuOpen(false);
            setCreateWsOpen(true);
          },
        },
      ],
    });

    return sections;
  }, [
    activeWs,
    archivedSpaces.length,
    canDeleteActiveSpace,
    canLeaveActiveSpace,
    confirmDiscardDraft,
    globalSpace,
    openLifecycleModal,
    privateSpaces,
    teamSpaces,
  ]);

  const openPageEntityType = useMemo(() => {
    if (!selectedPath || isUploadedOrNonMarkdown(selectedPath)) return null;
    const fmType = parsedDoc?.fieldMap.type?.trim().toLowerCase();
    if (fmType) return fmType === "organization" ? "company" : fmType;
    if (isOkfConceptPath(selectedPath)) return inferEntityTypeFromPath(selectedPath);
    return null;
  }, [parsedDoc?.fieldMap.type, selectedPath]);

  const openPageObjectMeta = useMemo(
    () => (openPageEntityType ? getObjectDisplayMeta(openPageEntityType) : null),
    [openPageEntityType],
  );

  const docProperties = useMemo<FullPagePropertyRow[]>(() => {
    if (!parsedDoc) return [];
    const rows: FullPagePropertyRow[] = [];
    const seenLabels = new Set<string>();
    const editableDefs = getDrawerEditableFields(openPageEntityType ?? "note");

    for (const field of editableDefs) {
      const raw = parsedDoc.fieldMap[field.key]?.trim() ?? "";
      if (!raw) continue;
      seenLabels.add(field.label.toLowerCase());
      const href =
        field.kind === "url"
          ? normalizeFullPageDomainHref(raw) ?? undefined
          : field.kind === "email" && FULL_PAGE_EMAIL_RE.test(raw)
            ? `mailto:${raw}`
            : undefined;
      rows.push({
        key: field.key,
        label: field.label,
        value: field.kind === "select" ? humanizeSlug(raw) : raw,
        href,
        external: field.kind === "url" && Boolean(href),
      });
    }

    if (parsedDoc.okf.staleAfter && !parsedDoc.okf.staleMalformed) {
      seenLabels.add("review by");
      rows.push({
        key: "stale_after",
        label: "Review by",
        value: formatOkfDateInput(parsedDoc.okf.staleAfter) || parsedDoc.okf.staleAfter,
        warn: parsedDoc.okf.isStale,
      });
    }

    const lifecycleStatuses = new Set(["draft", "stable", "deprecated", "contested"]);
    for (const meta of humanMeta) {
      const labelLower = meta.label.toLowerCase();
      if (seenLabels.has(labelLower)) continue;
      if (labelLower === "status" && lifecycleStatuses.has(meta.value.trim().toLowerCase())) {
        continue;
      }
      seenLabels.add(labelLower);
      rows.push({
        key: `meta:${labelLower}`,
        label: meta.label,
        value: meta.value,
      });
    }

    return rows;
  }, [humanMeta, openPageEntityType, parsedDoc]);

  const companyVisualByPath = useMemo(() => {
    const map = new Map<string, { domain: string | null; logo?: string }>();
    for (const item of okfStatus?.items ?? []) {
      const clean = (item.path || "").replace(/^\/+/, "");
      if (!clean) continue;
      const props = item.properties ?? {};
      const domain = resolveCompanyDomain(props);
      const logo = props.logo;
      if (domain || logo) map.set(clean, { domain, logo });
    }
    return map;
  }, [okfStatus]);

  const cleanBacklinks = useMemo(() => {
    if (!selectedPath) return [];
    const selfClean = selectedPath.replace(/^\/+/, "");
    const seen = new Set<string>();
    const rows: Array<{
      path: string;
      title: string;
      entityType: string;
      singular: string;
      icon: KnowledgeIconName;
    }> = [];
    for (const bl of backlinks) {
      const clean = (bl.path || "").replace(/^\/+/, "");
      if (!clean || clean === selfClean || seen.has(clean)) continue;
      if (categorizePath(clean) === "system") continue;
      const base = clean.split("/").pop()?.toLowerCase() ?? "";
      if (base === "index.md" || base === "log.md") continue;
      seen.add(clean);
      const entityType = inferEntityTypeFromPath(clean);
      const meta = getObjectDisplayMeta(entityType);
      rows.push({
        path: clean,
        title: libraryPageTitle(clean) || friendlyPageTitle(clean),
        entityType,
        singular: meta.singular,
        icon: meta.icon,
      });
    }
    return rows;
  }, [backlinks, libraryPageTitle, selectedPath]);

  const exitFullPageReader = useCallback((): boolean => {
    const proceed = () => {
      setEditing(false);
      setFullPageReader(false);
      setActiveTab("documents");
      setSelectedPath(null);
    };
    if (!confirmDiscardDraft(proceed)) return false;
    proceed();
    return true;
  }, [confirmDiscardDraft]);

  const breadcrumbSteps = useMemo<BreadcrumbStep[]>(() => {
    const goHome = () => {
      const proceed = () => {
        setActiveTab("documents");
        setSelectedPath(null);
        setEditing(false);
      };
      if (!confirmDiscardDraft(proceed)) return;
      proceed();
    };
    const steps: BreadcrumbStep[] = [
      {
        id: `ws:${activeWs?.id ?? "personal"}`,
        label: activeWs?.name || "My Space",
        onClick: activeTab !== "documents" || Boolean(selectedPath) ? goHome : undefined,
      },
    ];
    if (activeTab === "graph") {
      steps.push({ id: "tab:graph", label: "Graph" });
    } else if (activeTab === "sync") {
      steps.push({ id: "tab:sync", label: "Activity & Settings" });
    } else if (activeTab === "documents" && selectedPath) {
      if (devView) {
        const segs = selectedPath.split("/").filter(Boolean);
        segs.forEach((seg, idx) => {
          const isLast = idx === segs.length - 1;
          const dirPath = segs.slice(0, idx + 1).join("/");
          steps.push({
            id: `path:${dirPath}`,
            label: seg,
            title: isLast ? selectedPath : dirPath,
            onClick: isLast
              ? undefined
              : () => {
                  setExpandedDirs((prev) => {
                    const next = new Set(prev);
                    for (let k = 0; k <= idx; k++) {
                      next.add(segs.slice(0, k + 1).join("/"));
                    }
                    return next;
                  });
                  setMobileRailOpen(true);
                },
          });
        });
      } else {
        if (openPageCategory) {
          steps.push({
            id: `cat:${openPageCategory.id}`,
            label: openPageCategory.label,
          });
        }
        steps.push({
          id: `doc:${selectedPath}`,
          label: openPageTitle || friendlyPageTitle(selectedPath),
          title: openPageTitle || selectedPath,
        });
      }
    }
    return steps;
  }, [
    activeTab,
    activeWs?.id,
    activeWs?.name,
    confirmDiscardDraft,
    devView,
    openPageCategory,
    openPageTitle,
    selectedPath,
  ]);

  const morphingNewActions = useMemo<MorphingMenuAction[]>(
    () => [
      {
        id: "wiki",
        label: "Wiki note",
        hint: "Page",
        doneLabel: "Wiki ready",
        icon: "fileText",
        tone: "blue",
        onSelect: () => {
          setNewDocKind("wiki");
          setNewDocOpen(true);
        },
      },
      {
        id: "project",
        label: "Project",
        hint: "Brief",
        doneLabel: "Project ready",
        icon: "folder",
        tone: "amber",
        onSelect: () => {
          setNewDocKind("project");
          setNewDocOpen(true);
        },
      },
      {
        id: "person",
        label: "Person",
        hint: "Profile",
        doneLabel: "Person ready",
        icon: "user",
        tone: "violet",
        onSelect: () => {
          setNewDocKind("person");
          setNewDocOpen(true);
        },
      },
      {
        id: "task",
        label: "Task",
        hint: "Checklist",
        doneLabel: "Task ready",
        icon: "checkSquare",
        tone: "mint",
        onSelect: () => {
          setNewDocKind("task");
          setNewDocOpen(true);
        },
      },
      {
        id: "upload",
        label: "Upload file",
        hint: "PDF, MD",
        doneLabel: "Choose file",
        icon: "upload",
        tone: "accent",
        onSelect: () => {
          fileInputRef.current?.click();
        },
      },
    ],
    [],
  );

  const workspaceTitleOverrides = useMemo(
    () => Object.fromEntries(files.map((fp) => [fp, libraryPageTitle(fp)])),
    [files, libraryPageTitle],
  );

  const graphPanel = activeTab === "graph" && activeWs && (
          <KnowledgeGraphCanvas
            activeSpaceId={activeWs.id}
            slug={activeWs.slug}
            workspaceName={activeWs.name}
            availableSpaces={workspaces.map((w) => ({ id: w.id, slug: w.slug, name: w.name }))}
            okfStatus={okfStatus}
            meetingLookup={meetingMetaById}
            isReadOnly={activeWs.readOnly}
            devView={devView}
            copilotOpen={copilotOpen}
            externalRefreshKey={graphRefreshKey}
            onOpenDocument={(path, wsId) => openPage(path, wsId)}
            onAskTina={(prompt) => {
              setCopilotSeedPrompt(prompt);
              setCopilotOpen(true);
            }}
            onCreateEntity={() => {
              setNewDocKind("project");
              setNewDocOpen(true);
            }}
          />
        );

  const syncPanel = activeTab === "sync" && activeWs && (
          <ScrollArea
            orientation="vertical"
            className={styles.syncScroll}
            viewportClassName={styles.syncScrollViewport}
          >
            <div className={styles.syncGrid}>
              {activeWs.kind !== "global" ? (
                <>
                  {/* Card 1: Space Info & AI Access */}
                  <section className={styles.card}>
                    <div className={styles.cardHead}>
                      <div>
                        <h3 className={styles.cardTitle}>
                          <KnowledgeIcon name="sliders" size={15} />
                          <span>Space Settings</span>
                        </h3>
                        <p className={styles.cardSub}>
                          Describe what belongs in this space so Tina organizes notes and answers accurately.
                        </p>
                      </div>
                    </div>

                    <div className={styles.settingToggleRow}>
                      <div>
                        <div className={styles.settingLabel}>Let Tina read this space</div>
                        <div className={styles.cardSub}>
                          When on, Tina automatically searches pages here during meetings and chat.
                        </div>
                      </div>
                      <LucianSwitch
                        checked={activeWs.mounted}
                        disabled={busy}
                        ariaLabel="Let Tina read this space"
                        onChange={() => void handleToggleMount(activeWs)}
                      />
                    </div>

                    <div className={styles.settingsFieldList}>
                      {activeWs.kind !== "shared" && activeWs.slotSlug && (
                        <form
                          className={styles.settingsFieldGroup}
                          onSubmit={(e) => {
                            e.preventDefault();
                            void runAction(async () => {
                              await renameWorkspace(activeWs.slotSlug!, renameDraft.trim());
                              await loadWorkspaces();
                            }, "Space renamed.");
                          }}
                        >
                          <label htmlFor="okf-space-name" className={styles.settingsFieldLabel}>
                            Name
                          </label>
                          <div className={styles.settingsFieldRow}>
                            <input
                              id="okf-space-name"
                              type="text"
                              className={styles.input}
                              aria-label="Space name"
                              value={renameDraft}
                              onChange={(e) => setRenameDraft(e.target.value)}
                            />
                            <button type="submit" className={`${styles.btn} ${styles.settingsFieldBtn}`} disabled={busy}>
                              Rename
                            </button>
                          </div>
                        </form>
                      )}

                      <form
                        className={styles.settingsFieldGroup}
                        onSubmit={(e) => {
                          e.preventDefault();
                          void runAction(async () => {
                            const saved = await writeWorkspacePurpose(
                              purposeDraft,
                              activeWs.slug ? { slug: activeWs.slug } : undefined,
                            );
                            setPurpose(saved);
                          }, "Saved space description.");
                        }}
                      >
                        <label htmlFor="okf-space-description" className={styles.settingsFieldLabel}>
                          Description
                        </label>
                        <div className={styles.settingsFieldRow}>
                          <input
                            id="okf-space-description"
                            type="text"
                            className={styles.input}
                            aria-label="Space description"
                            placeholder="e.g., Product roadmap, team notes, and weekly decisions"
                            value={purposeDraft}
                            onChange={(e) => setPurposeDraft(e.target.value)}
                          />
                          <button type="submit" className={`${styles.btn} ${styles.settingsFieldBtn}`} disabled={busy}>
                            Save
                          </button>
                        </div>
                      </form>
                    </div>
                  </section>

                  {/* Section 2: Share with Team */}
                  <section className={styles.card}>
                    <div className={styles.cardHead}>
                      <div>
                        <h3 className={styles.cardTitle}>
                          <KnowledgeIcon name="users" size={15} />
                          <span>Share with Team</span>
                        </h3>
                        <p className={styles.cardSub}>
                          {activeWs.kind === "personal"
                            ? "My Space is your personal private library. Create a Team Space or an additional Private Space to invite teammates."
                            : "Invite teammates to read, edit, and collaborate on pages in this space."}
                        </p>
                      </div>
                      {activeWs.kind === "shared" && spaceMembers.length > 0 && (
                        <span className={`${styles.wsTag} ${styles.wsTagShared}`}>
                          {spaceMembers.length} {spaceMembers.length === 1 ? "member" : "members"}
                        </span>
                      )}
                    </div>

                    {activeWs.kind === "personal" ? (
                      <div className={styles.inlineForm}>
                        <button
                          type="button"
                          className={styles.btn}
                          disabled={busy}
                          onClick={() => {
                            setNewWsShared(true);
                            setCreateWsOpen(true);
                          }}
                        >
                          <KnowledgeIcon name="plus" size={13} />
                          <span>Create team space</span>
                        </button>
                      </div>
                    ) : (
                      <>
                        <div className={styles.inlineForm}>
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnPrimary}`}
                            disabled={busy}
                            onClick={() =>
                              void runAction(async () => {
                                let wsId = activeWs.kind === "shared" ? activeWs.slug! : null;
                                if (!wsId && activeWs.slotSlug) {
                                  const promoted = await shareEnableWorkspace(activeWs.slotSlug);
                                  wsId = promoted.workspace_id;
                                  await loadWorkspaces();
                                  setSelectedWsId(`shared:${wsId}`);
                                }
                                if (!wsId) return;
                                const minted = await mintInvite({
                                  workspace_id: wsId,
                                  role: "contributor",
                                  mode: "open",
                                  expires_in_sec: 7 * 86400,
                                  max_uses: 25,
                                });
                                const origin = typeof window !== "undefined" ? window.location.origin : "";
                                setInviteLink(`${origin}/?invite=${encodeURIComponent(minted.token)}`);
                              }, "Share invite link created (valid 7 days).")
                            }
                          >
                            <KnowledgeIcon name="share" size={13} />
                            <span>Create share link</span>
                          </button>
                        </div>

                        {inviteLink && (
                          <LucianCopyInvite
                            value={inviteLink}
                            copied={inviteCopied}
                            ariaLabel="Share invite link"
                            onClick={() => {
                              void copyTextToClipboard(inviteLink).then((ok) => {
                                if (!ok) {
                                  setInviteCopied(false);
                                  setError(
                                    "Could not copy automatically. Select the invite link field and copy it manually.",
                                  );
                                  return;
                                }
                                setError(null);
                                setInviteCopied(true);
                                notifySuccess("Copied invite link to clipboard");
                                if (inviteCopyTimerRef.current) window.clearTimeout(inviteCopyTimerRef.current);
                                inviteCopyTimerRef.current = window.setTimeout(() => {
                                  inviteCopyTimerRef.current = 0;
                                  setInviteCopied(false);
                                }, 2000);
                              });
                            }}
                          />
                        )}
                      </>
                    )}
                  </section>
                </>
              ) : (
                <section className={styles.card}>
                  <h3 className={styles.cardTitle}>
                    <KnowledgeIcon name="bookOpen" size={15} />
                    <span>Templates &amp; Guides (View only)</span>
                  </h3>
                  <p className={styles.cardSub}>
                    This built-in library contains shared handbooks and templates managed by your organization. Tina
                    reads these guides automatically across every space.
                  </p>
                </section>
              )}

              {/* Section 3: Recent Activity (4 states: loading, error, empty, full) */}
              <section className={styles.card} aria-label="Recent Activity">
                <div className={styles.cardHead}>
                  <div>
                    <h3 className={styles.cardTitle}>
                      <KnowledgeIcon name="clock" size={15} />
                      <span>Recent Activity</span>
                    </h3>
                    <div className={styles.cardSub}>
                      {gitLoading && !gitState ? (
                        "Checking recent updates…"
                      ) : gitError && !gitState ? (
                        "Could not load recent updates"
                      ) : gitState ? (
                        devView ? (
                          <span className={styles.syncMetaRow}>
                            <span className={styles.sha}>{gitState.branch}</span>
                            <span>
                              {gitState.commits.length} recent {gitState.commits.length === 1 ? "commit" : "commits"}
                            </span>
                          </span>
                        ) : (
                          `${gitState.commits.length} recent ${gitState.commits.length === 1 ? "update" : "updates"} saved in this space`
                        )
                      ) : (
                        "Checking recent updates…"
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={styles.btn}
                    disabled={gitLoading}
                    onClick={() => void loadGitAndSync(activeWs)}
                  >
                    <KnowledgeIcon name="refresh" size={13} />
                    <span>{gitLoading ? "Refreshing…" : "Refresh"}</span>
                  </button>
                </div>

                {!gitState && !gitError ? (
                  <LucianSkeletonList count={3} variant="row" label="Loading recent updates" />
                ) : gitError && !gitState ? (
                  <div className={styles.activityErrorBox} role="alert" data-testid="activity-error-state">
                    <div className={styles.activityErrorCopy}>
                      <div className={styles.dangerRowTitle}>Unable to load activity history</div>
                      <p className={styles.cardSub}>{gitError}</p>
                    </div>
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() => void loadGitAndSync(activeWs)}
                    >
                      <KnowledgeIcon name="refresh" size={13} />
                      <span>Retry</span>
                    </button>
                  </div>
                ) : (
                  <>
                    {gitError && (
                      <div className={styles.activityErrorBox} role="alert" data-testid="activity-refresh-error">
                        <div className={styles.activityErrorCopy}>
                          <div className={styles.dangerRowTitle}>Could not refresh latest updates</div>
                          <p className={styles.cardSub}>{gitError}</p>
                        </div>
                        <button
                          type="button"
                          className={styles.btn}
                          disabled={gitLoading}
                          onClick={() => void loadGitAndSync(activeWs)}
                        >
                          <KnowledgeIcon name="refresh" size={13} />
                          <span>Retry</span>
                        </button>
                      </div>
                    )}
                    <LucianActivityChangelog
                      key={activeWs.id}
                      commits={gitState?.commits ?? []}
                      expandedSha={expandedSha}
                      devView={devView}
                      onToggleCommit={(sha) => void handleToggleCommitRow(sha)}
                      emptySlot={
                        <div className={styles.activityEmptyWrap}>
                          <LucianEmptyState
                            testId="activity-empty-state"
                            title="No saved updates yet"
                            description="Pages you create, edit, or upload in this space will appear on this timeline."
                            actionLabel={activeWs.readOnly ? "Browse documents" : "Create a page"}
                            onAction={() => {
                              if (activeWs.readOnly) {
                                setActiveTab("documents");
                              } else {
                                setNewDocKind("wiki");
                                setNewDocOpen(true);
                              }
                            }}
                          />
                        </div>
                      }
                      renderExpandedBody={(commit) => {
                        const diffVisible = devView || showDiffSha === commit.sha;
                        const diffErr = diffErrorsBySha[commit.sha];
                        return (
                          <>
                            {commit.files && commit.files.length > 0 && (
                              <div className={styles.chipRow} style={{ padding: "8px 12px", marginTop: 0 }}>
                                {commit.files.map((fp) => (
                                  <button
                                    key={fp}
                                    type="button"
                                    className={styles.chip}
                                    onClick={() => openPage(fp)}
                                  >
                                    {devView ? fp : friendlyPageTitle(fp)}
                                  </button>
                                ))}
                              </div>
                            )}
                            {!diffVisible ? (
                              <div style={{ padding: "8px 12px 10px" }}>
                                <button
                                  type="button"
                                  className={styles.tinyBtn}
                                  onClick={() => {
                                    setShowDiffSha(commit.sha);
                                    void loadDiffIfNeeded(commit.sha);
                                  }}
                                >
                                  Show technical diff
                                </button>
                              </div>
                            ) : diffErr ? (
                              <div className={styles.diffErrorRow} role="alert" data-testid="activity-diff-error">
                                <span>Could not load diff: {diffErr}</span>
                                <button
                                  type="button"
                                  className={styles.tinyBtn}
                                  onClick={() => void loadDiffIfNeeded(commit.sha, true)}
                                >
                                  Retry diff
                                </button>
                              </div>
                            ) : (
                              <ScrollArea orientation="horizontal" className={styles.diffPre}>
                                <pre className={styles.diffPreCode}>
                                  {diffsBySha[commit.sha]
                                    ? renderDiffLines(diffsBySha[commit.sha])
                                    : "Loading diff…"}
                                </pre>
                              </ScrollArea>
                            )}
                          </>
                        );
                      }}
                    />
                  </>
                )}
              </section>

              {/* Section 3B: Knowledge Health & Portable Backup */}
              <section className={styles.card} aria-label="Knowledge Health">
                <div className={styles.cardHead}>
                  <div>
                    <h3 className={styles.cardTitle}>
                      <KnowledgeIcon name="shield" size={15} />
                      <span>Knowledge Health</span>
                    </h3>
                    <div className={styles.cardSub}>
                      {okfValidationLoading && !okfValidation
                        ? "Checking knowledge pages…"
                        : okfValidationError && !okfValidation
                          ? "Could not check knowledge health"
                          : okfValidation
                            ? `${okfValidation.bundle_version ? `OKF v${okfValidation.bundle_version}` : "Legacy bundle"} · ${okfValidation.files_checked} page(s) checked · ${okfValidation.summary.errors} error(s) · ${okfValidation.summary.warnings} warning(s)`
                            : "Check page formatting, links, review dates, and sources."}
                    </div>
                  </div>
                  <div className={styles.inlineForm} style={{ gap: 6 }}>
                    {files.includes("kg/log.md") && (
                      <button
                        type="button"
                        className={styles.btn}
                        onClick={() => openPage("kg/log.md")}
                      >
                        <KnowledgeIcon name="fileText" size={13} />
                        <span>Knowledge Log</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className={styles.btn}
                      disabled={okfValidationLoading}
                      onClick={() => void loadOkfValidation(activeWs)}
                    >
                      <KnowledgeIcon name="refresh" size={13} />
                      <span>{okfValidationLoading ? "Checking…" : "Re-check"}</span>
                    </button>
                  </div>
                </div>

                {okfValidationError && (
                  <div className={styles.activityErrorBox} role="alert">
                    <div className={styles.activityErrorCopy}>
                      <div className={styles.dangerRowTitle}>Health check failed</div>
                      <p className={styles.cardSub}>{okfValidationError}</p>
                    </div>
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() => void loadOkfValidation(activeWs)}
                    >
                      Retry
                    </button>
                  </div>
                )}

                {okfValidation && (() => {
                  const issueGroups = groupHealthIssues(okfValidation.issues);
                  const presentSeverities = new Set(issueGroups.map((g) => g.severity));
                  const canFilterBySeverity = presentSeverities.size > 1;
                  const effectiveSevFilter =
                    healthSeverityFilter !== "all" && presentSeverities.has(healthSeverityFilter)
                      ? healthSeverityFilter
                      : "all";
                  const visibleGroups =
                    effectiveSevFilter === "all"
                      ? issueGroups
                      : issueGroups.filter((g) => g.severity === effectiveSevFilter);
                  const isClean =
                    okfValidation.ok &&
                    !okfValidation.truncated &&
                    okfValidation.summary.errors === 0 &&
                    okfValidation.summary.warnings === 0;

                  const toggleSevFilter = (sev: "error" | "warning" | "info") => {
                    setHealthSeverityFilter((prev) => (prev === sev ? "all" : sev));
                  };

                  return (
                    <>
                      <div className={styles.okfHealthSummary} data-testid="okf-health-summary">
                        {isClean && <span className={styles.okfPillHuman}>OKF v0.3 Valid</span>}
                        {okfValidation.truncated && (
                          <span className={styles.okfSevWarn}>Partial check (scan limit reached)</span>
                        )}
                        {okfValidation.summary.errors > 0 &&
                          (canFilterBySeverity ? (
                            <button
                              type="button"
                              className={`${styles.okfSevFilterBtn} ${styles.okfSevFilterError} ${effectiveSevFilter === "error" ? styles.okfSevFilterActive : ""}`}
                              aria-pressed={effectiveSevFilter === "error"}
                              onClick={() => toggleSevFilter("error")}
                              data-testid="okf-health-filter-error"
                            >
                              <span className={`${styles.healthDot} ${styles.healthDotError}`} aria-hidden="true" />
                              <span>
                                {okfValidation.summary.errors} error{okfValidation.summary.errors === 1 ? "" : "s"}
                              </span>
                            </button>
                          ) : (
                            <span className={styles.okfSevError}>
                              {okfValidation.summary.errors} error{okfValidation.summary.errors === 1 ? "" : "s"}
                            </span>
                          ))}
                        {okfValidation.summary.warnings > 0 &&
                          (canFilterBySeverity ? (
                            <button
                              type="button"
                              className={`${styles.okfSevFilterBtn} ${styles.okfSevFilterWarn} ${effectiveSevFilter === "warning" ? styles.okfSevFilterActive : ""}`}
                              aria-pressed={effectiveSevFilter === "warning"}
                              onClick={() => toggleSevFilter("warning")}
                              data-testid="okf-health-filter-warning"
                            >
                              <span className={`${styles.healthDot} ${styles.healthDotWarn}`} aria-hidden="true" />
                              <span>
                                {okfValidation.summary.warnings} warning{okfValidation.summary.warnings === 1 ? "" : "s"}
                              </span>
                            </button>
                          ) : (
                            <span className={styles.okfSevWarn}>
                              {okfValidation.summary.warnings} warning{okfValidation.summary.warnings === 1 ? "" : "s"}
                            </span>
                          ))}
                        {okfValidation.summary.info > 0 &&
                          (canFilterBySeverity ? (
                            <button
                              type="button"
                              className={`${styles.okfSevFilterBtn} ${styles.okfSevFilterInfo} ${effectiveSevFilter === "info" ? styles.okfSevFilterActive : ""}`}
                              aria-pressed={effectiveSevFilter === "info"}
                              onClick={() => toggleSevFilter("info")}
                              data-testid="okf-health-filter-info"
                            >
                              <span className={`${styles.healthDot} ${styles.healthDotInfo}`} aria-hidden="true" />
                              <span>{okfValidation.summary.info} info</span>
                            </button>
                          ) : (
                            <span className={styles.okfSevInfo}>{okfValidation.summary.info} info</span>
                          ))}
                        {effectiveSevFilter !== "all" && (
                          <button
                            type="button"
                            className={styles.healthClearFilterBtn}
                            onClick={() => setHealthSeverityFilter("all")}
                            data-testid="okf-health-filter-reset"
                          >
                            Show all
                          </button>
                        )}
                        {okfValidation.needs_bundle_upgrade && okfValidation.writable && !activeWs.readOnly && (
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnPrimary}`}
                            disabled={upgradingCurrentBundle}
                            onClick={() => void handleUpgradeOkfBundle()}
                          >
                            {upgradingCurrentBundle ? "Upgrading…" : "Upgrade to OKF v0.3"}
                          </button>
                        )}
                      </div>

                      {okfValidation.issues.length === 0 ? (
                        <p className={styles.cardSub}>
                          {okfValidation.truncated
                            ? `Checked the first ${okfValidation.files_checked} knowledge page(s) with no issues found; remaining files were skipped due to scan limits.`
                            : `All ${okfValidation.files_checked} checked knowledge page(s) look healthy and ready to share.`}
                        </p>
                      ) : (
                        <>
                          <div
                            className={styles.okfIssueListContent}
                            aria-label="Knowledge health issues"
                          >
                            {visibleGroups.map((group) => {
                              const isOpen = healthGroupOverrides[group.key] ?? group.defaultOpen;
                              const showAllRows = Boolean(healthGroupShowAll[group.key]);
                              const displayedItems =
                                !showAllRows && group.items.length > HEALTH_GROUP_INITIAL_LIMIT
                                  ? group.items.slice(0, HEALTH_GROUP_INITIAL_LIMIT)
                                  : group.items;
                              const hiddenCount = group.items.length - displayedItems.length;
                              const showRowMsg = devView || !group.allSameMessage;
                              const sevLabel =
                                group.severity === "error"
                                  ? "Error"
                                  : group.severity === "warning"
                                    ? "Warning"
                                    : "Advisory";
                              const dotClass =
                                group.severity === "error"
                                  ? styles.healthDotError
                                  : group.severity === "warning"
                                    ? styles.healthDotWarn
                                    : styles.healthDotInfo;
                              return (
                                <div
                                  key={group.key}
                                  className={styles.healthGroup}
                                  data-severity={group.severity}
                                  data-testid={`okf-health-group-${group.code}`}
                                >
                                  <button
                                    type="button"
                                    className={styles.healthGroupHead}
                                    aria-expanded={isOpen}
                                    onClick={() =>
                                      setHealthGroupOverrides((prev) => ({
                                        ...prev,
                                        [group.key]: !isOpen,
                                      }))
                                    }
                                  >
                                    <span className={styles.healthGroupLead}>
                                      <span
                                        className={`${styles.healthDot} ${dotClass}`}
                                        title={sevLabel}
                                        aria-hidden="true"
                                      />
                                      <span className={styles.healthGroupTitles}>
                                        <span className={styles.healthGroupTitle}>{group.title}</span>
                                        {group.summary && (
                                          <span className={styles.healthGroupDesc}>{group.summary}</span>
                                        )}
                                      </span>
                                    </span>
                                    <span className={styles.healthGroupMeta}>
                                      <span className={styles.healthGroupCount}>
                                        {group.items.length} {group.items.length === 1 ? "page" : "pages"}
                                      </span>
                                      <KnowledgeIcon
                                        name={isOpen ? "chevronUp" : "chevronDown"}
                                        size={13}
                                      />
                                    </span>
                                  </button>

                                  {isOpen && (
                                    <div className={styles.healthGroupRows} role="list" aria-label={group.title}>
                                      {displayedItems.map((issue, idx) => {
                                        const canOpenIssue = Boolean(issue.path && files.includes(issue.path));
                                        const issueLabel = issue.path
                                          ? devView
                                            ? issue.path
                                            : libraryPageTitle(issue.path)
                                          : "Workspace";
                                        const issueEntityType = issue.path
                                          ? inferEntityTypeFromPath(issue.path)
                                          : "note";
                                        const issueMeta = getObjectDisplayMeta(issueEntityType);
                                        return (
                                          <div
                                            key={`${issue.path}-${issue.code}-${idx}`}
                                            className={`${styles.healthItemRow} ${!showRowMsg ? styles.healthItemRowCompact : ""}`}
                                            role="listitem"
                                          >
                                            <div className={styles.healthItemLead}>
                                              {issue.path && issueEntityType === "person" ? (
                                                <span
                                                  className={`${styles.inspectorOrb} ${styles.inspectorOrbRow}`}
                                                  aria-hidden="true"
                                                  data-lead-shape="circle"
                                                  data-avatar-style="orb"
                                                  data-person-tone={getPersonAvatarTone(issueLabel)}
                                                >
                                                  <span className={styles.inspectorOrbSr}>
                                                    {getRecordMonogram(issueLabel)}
                                                  </span>
                                                </span>
                                              ) : issue.path && issueEntityType === "company" ? (
                                                <CompanyLogo
                                                  name={issueLabel}
                                                  domain={companyVisualByPath.get(issue.path.replace(/^\/+/, ""))?.domain}
                                                  logo={companyVisualByPath.get(issue.path.replace(/^\/+/, ""))?.logo}
                                                  size="sm"
                                                  className={styles.inspectorAvatarCompanyRow}
                                                />
                                              ) : (
                                                <span className={styles.inspectorRowIcon} aria-hidden="true">
                                                  <KnowledgeIcon
                                                    name={issue.path ? issueMeta.icon : "sliders"}
                                                    size={13}
                                                  />
                                                </span>
                                              )}
                                              <div className={styles.healthItemCopy}>
                                                <div className={styles.healthItemTitleLine}>
                                                  {canOpenIssue ? (
                                                    <button
                                                      type="button"
                                                      className={styles.okfSourceLink}
                                                      title={issue.path}
                                                      onClick={() => openPage(issue.path)}
                                                    >
                                                      {issueLabel}
                                                    </button>
                                                  ) : (
                                                    <span
                                                      className={styles.okfSourcePlain}
                                                      title={issue.path || undefined}
                                                    >
                                                      {issueLabel}
                                                    </span>
                                                  )}
                                                  {issue.path && !devView && (
                                                    <span className={styles.healthItemObject}>
                                                      {issueMeta.singular}
                                                    </span>
                                                  )}
                                                </div>
                                                {showRowMsg && (
                                                  <span className={styles.okfIssueMsg}>{issue.message}</span>
                                                )}
                                              </div>
                                            </div>
                                            {issue.fix_action === "upgrade_bundle" &&
                                            okfValidation.writable &&
                                            !activeWs.readOnly ? (
                                              <button
                                                type="button"
                                                className={styles.tinyBtn}
                                                disabled={upgradingCurrentBundle}
                                                onClick={() => void handleUpgradeOkfBundle()}
                                              >
                                                Fix
                                              </button>
                                            ) : canOpenIssue ? (
                                              <button
                                                type="button"
                                                className={styles.tinyBtn}
                                                onClick={() => openPage(issue.path)}
                                              >
                                                {issue.fix_action === "verify_page" ? "Review" : "Open"}
                                              </button>
                                            ) : null}
                                          </div>
                                        );
                                      })}
                                      {group.items.length > HEALTH_GROUP_INITIAL_LIMIT && (
                                        <button
                                          type="button"
                                          className={styles.healthGroupMoreBtn}
                                          onClick={() =>
                                            setHealthGroupShowAll((prev) => ({
                                              ...prev,
                                              [group.key]: !showAllRows,
                                            }))
                                          }
                                          data-testid={`okf-health-more-${group.code}`}
                                        >
                                          {showAllRows
                                            ? "Show fewer"
                                            : `Show ${hiddenCount} more ${hiddenCount === 1 ? "page" : "pages"}`}
                                        </button>
                                      )}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                          {okfValidation.issues_truncated && (
                            <p className={styles.cardSub}>
                              Showing the first {okfValidation.issues.length} issues. Resolve top issues and click
                              Re-check to inspect the rest.
                            </p>
                          )}
                        </>
                      )}
                    </>
                  );
                })()}

                {activeWs.kind !== "global" && (
                  <div className={styles.okfBundleBox} data-testid="okf-portability-section">
                    <div className={styles.okfPortabilityHead}>
                      <h4 className={styles.okfBundleTitle}>Backup &amp; Portability</h4>
                      <p className={styles.cardSub}>
                        Download a portable .zip backup of this space, or bring in Markdown notes from Obsidian and
                        other tools.
                      </p>
                    </div>
                    <div
                      className={`${styles.okfPortabilityGrid} ${!canImportOkfBundle ? styles.okfPortabilityGridSingle : ""}`}
                    >
                      <div className={styles.okfPortabilityPane}>
                        <div className={styles.okfPortabilityPaneHead}>
                          <span className={styles.okfPortabilityPaneTitle}>Export backup</span>
                          <span className={styles.okfPortabilityPaneCopy}>
                            Save your structured knowledge pages as standard Markdown files.
                          </span>
                        </div>
                        <div className={styles.okfPortabilityControls}>
                          <LucianCheckbox
                            checked={okfExportAll}
                            disabled={exportingCurrentBundle || importingCurrentBundle}
                            onChange={(e) => setOkfExportAll(e.target.checked)}
                          >
                            Include all space pages
                          </LucianCheckbox>
                          <button
                            type="button"
                            className={styles.btn}
                            disabled={exportingCurrentBundle || importingCurrentBundle}
                            aria-busy={exportingCurrentBundle}
                            onClick={() => void handleExportOkfBundle()}
                          >
                            <KnowledgeIcon name="download" size={13} />
                            <span>{exportingCurrentBundle ? "Exporting…" : "Export OKF (.zip)"}</span>
                          </button>
                        </div>
                      </div>

                      {canImportOkfBundle && (
                        <div className={styles.okfPortabilityPane}>
                          <div className={styles.okfPortabilityPaneHead}>
                            <span className={styles.okfPortabilityPaneTitle}>Import archive</span>
                            <span className={styles.okfPortabilityPaneCopy}>
                              Add pages from a .zip archive. Existing pages stay safe unless overwrite is enabled.
                            </span>
                          </div>
                          <div className={styles.okfPortabilityControls}>
                            <LucianCheckbox
                              checked={okfImportOverwrite}
                              disabled={importingCurrentBundle}
                              onChange={(e) => setOkfImportOverwrite(e.target.checked)}
                            >
                              Overwrite existing pages on import
                            </LucianCheckbox>
                            <input
                              ref={okfImportInputRef}
                              type="file"
                              accept=".zip,application/zip,application/x-zip-compressed"
                              aria-label="Import OKF zip bundle"
                              hidden
                              tabIndex={-1}
                              onChange={(e) => void handleImportOkfZipChange(e)}
                            />
                            <button
                              type="button"
                              className={styles.btn}
                              disabled={importingCurrentBundle}
                              aria-busy={importingCurrentBundle}
                              onClick={() => okfImportInputRef.current?.click()}
                            >
                              <KnowledgeIcon name="upload" size={13} />
                              <span>{importingCurrentBundle ? "Importing…" : "Import OKF (.zip)"}</span>
                            </button>
                          </div>
                          {pendingOverwriteImport && pendingOverwriteImport.ws.id === activeWs.id && (
                            <div className={styles.okfPortabilityConfirm} role="region" aria-label="Confirm overwrite import">
                              <ConfirmMorph
                                label="Overwrite & import"
                                prompt={`Overwrite matching pages from "${pendingOverwriteImport.file.name}"?`}
                                confirmLabel="Overwrite & import"
                                cancelLabel="Cancel"
                                pendingLabel="Importing…"
                                doneLabel="Imported"
                                tone="danger"
                                state={importingCurrentBundle ? "pending" : "confirming"}
                                confirmTimeout={0}
                                cancelOnOutsidePress={false}
                                disabled={importingCurrentBundle}
                                onConfirm={() =>
                                  runImportOkfZip(
                                    pendingOverwriteImport.file,
                                    pendingOverwriteImport.ws,
                                    "overwrite",
                                  )
                                }
                                onCancel={() => setPendingOverwriteImport(null)}
                                onStateChange={(next) => {
                                  if (next === "idle") setPendingOverwriteImport(null);
                                }}
                                confirmTestId="okf-overwrite-import-confirm"
                              />
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </section>

              {/* Section 4: Collapsible GitHub Sync (Advanced) */}
              {activeWs.kind !== "global" && (
                <section className={styles.card} aria-label="GitHub Sync">
                  <div className={styles.accordionHead}>
                    <h3 className={styles.accordionHeading}>
                      <button
                        type="button"
                        className={styles.accordionBtn}
                        aria-expanded={advancedSyncOpen}
                        aria-controls="github-sync-panel"
                        aria-describedby="github-sync-desc"
                        onClick={() => setAdvancedSyncOpen((v) => !v)}
                      >
                        <span className={styles.cardTitle}>
                          <KnowledgeIcon name="github" size={15} />
                          <span>GitHub Sync</span>
                          <span className={styles.syncCardTag}>Advanced</span>
                        </span>
                        <KnowledgeIcon name={advancedSyncOpen ? "chevronUp" : "chevronDown"} size={15} />
                      </button>
                    </h3>
                    <p id="github-sync-desc" className={styles.cardSub}>
                      {remoteStatus?.has_home
                        ? `Connected to ${remoteStatus.url} (${remoteStatus.ahead} ahead / ${remoteStatus.behind} behind)`
                        : "Optional: back up or sync this space with a GitHub repository."}
                    </p>
                  </div>

                  {advancedSyncOpen && (
                    <div id="github-sync-panel" className={styles.accordionBody}>
                      <div className={styles.inlineForm}>
                        <span className={styles.wsTag}>
                          {gitToken.set ? `GitHub connected (${gitToken.masked})` : "No GitHub token"}
                        </span>
                        {onOpenGitHubSettings && (
                          <button type="button" className={styles.btn} onClick={onOpenGitHubSettings}>
                            <span>Manage GitHub token</span>
                          </button>
                        )}
                      </div>

                      {remoteStatus?.has_home ? (
                        <div className={styles.inlineForm}>
                          <button
                            type="button"
                            className={styles.btn}
                            disabled={busy}
                            onClick={() =>
                              void runAction(async () => {
                                const r = await pullWorkspace({ slug: activeWs.slug });
                                await loadGitAndSync(activeWs);
                                await loadTreeAndMeta(activeWs, true);
                                notifySuccess(
                                  r.updated
                                    ? `Pulled latest updates from GitHub (${r.head_sha.slice(0, 7)})`
                                    : "Already up to date with GitHub",
                                  r.updated ? "success" : "info",
                                );
                              })
                            }
                          >
                            <KnowledgeIcon name="download" size={13} />
                            <span>Pull from GitHub</span>
                          </button>
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnPrimary}`}
                            disabled={busy}
                            onClick={() =>
                              void runAction(async () => {
                                const r = await pushWorkspace({ slug: activeWs.slug });
                                await loadGitAndSync(activeWs);
                                notifySuccess(`Pushed updates to GitHub (${r.head_sha.slice(0, 7)})`);
                              })
                            }
                          >
                            <KnowledgeIcon name="upload" size={13} />
                            <span>Push to GitHub</span>
                          </button>
                          {(() => {
                            const repoHref = remoteStatus.url
                              ? safeExternalHttpUrl(remoteStatus.url.replace(/\.git$/, ""))
                              : null;
                            return repoHref ? (
                              <a
                                href={repoHref}
                                target="_blank"
                                rel="noopener noreferrer"
                                className={styles.btn}
                              >
                                <KnowledgeIcon name="externalLink" size={13} />
                                <span>Open repository</span>
                              </a>
                            ) : null;
                          })()}
                        </div>
                      ) : (
                        <form
                          className={styles.inlineForm}
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (!publishRepoName.trim()) return;
                            void runAction(async () => {
                              const r = await publishWorkspace(
                                publishRepoName.trim(),
                                publishPrivate,
                                undefined,
                                undefined,
                                activeWs.slug,
                              );
                              await loadGitAndSync(activeWs);
                              notifySuccess(`Published to ${r.repo_url}`);
                            });
                          }}
                        >
                          <input
                            type="text"
                            className={styles.input}
                            style={{ maxWidth: 260 }}
                            aria-label="GitHub repository name"
                            placeholder="tina-knowledge"
                            value={publishRepoName}
                            onChange={(e) => setPublishRepoName(e.target.value)}
                          />
                          <LucianCheckbox
                            checked={publishPrivate}
                            disabled={busy}
                            onChange={(e) => setPublishPrivate(e.target.checked)}
                          >
                            Private repository
                          </LucianCheckbox>
                          <button
                            type="submit"
                            className={`${styles.btn} ${styles.btnPrimary}`}
                            disabled={busy || !publishRepoName.trim()}
                          >
                            <KnowledgeIcon name="github" size={13} />
                            <span>Publish to GitHub</span>
                          </button>
                        </form>
                      )}
                    </div>
                  )}
                </section>
              )}

              {/* Section 5 (Conditional): Archived Spaces */}
              {archivedSpaces.length > 0 && (
                <section
                  ref={archivedSectionRef}
                  className={styles.card}
                  aria-label="Archived spaces"
                >
                  <div className={styles.cardHead}>
                    <div>
                      <h3 className={styles.cardTitle}>
                        <KnowledgeIcon name="rotateCcw" size={15} />
                        <span>Archived Spaces</span>
                      </h3>
                      <p className={styles.cardSub}>
                        Archived private spaces are hidden from your sidebar and paused from Tina access. Restore a space
                        to continue using it, or delete it permanently.
                      </p>
                    </div>
                    <span className={styles.wsTag}>{archivedSpaces.length}</span>
                  </div>

                  <div className={styles.archivedList}>
                    {archivedSpaces.map((entry) => (
                      <div key={entry.slotSlug} className={styles.archivedRow}>
                        <div className={styles.archivedMeta}>
                          <span className={styles.dangerRowTitle}>{entry.name}</span>
                          {devView && <span className={styles.sha}>{entry.slotSlug}</span>}
                        </div>
                        <div className={styles.archivedActions}>
                          <button
                            type="button"
                            className={styles.btn}
                            disabled={busy}
                            onClick={() => handleRestoreArchivedSpace(entry)}
                          >
                            <KnowledgeIcon name="rotateCcw" size={13} />
                            <span>Restore</span>
                          </button>
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnDanger}`}
                            disabled={busy}
                            onClick={() =>
                              openLifecycleModal({
                                action: "delete",
                                kind: "archived",
                                slug: entry.slotSlug,
                                name: entry.name,
                                rawName: entry.rawName,
                              })
                            }
                          >
                            <KnowledgeIcon name="trash" size={13} />
                            <span>Delete</span>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Section 6 (Bottom anchor): Space Lifecycle & Danger Zone */}
              {activeWs.kind !== "global" && (
                <section
                  className={`${styles.card} ${activeWs.kind !== "personal" ? styles.cardDanger : ""}`}
                  aria-label={activeWs.kind === "personal" ? "Space lifecycle" : "Danger Zone"}
                >
                  <div className={styles.cardHead}>
                    <div>
                      <h3 className={styles.cardTitle}>
                        <KnowledgeIcon
                          name={activeWs.kind === "personal" ? "shield" : "alertTriangle"}
                          size={15}
                        />
                        <span>{activeWs.kind === "personal" ? "Space Lifecycle" : "Danger Zone"}</span>
                      </h3>
                      <p className={styles.cardSub}>
                        {activeWs.kind === "personal"
                          ? "Manage archiving and permanent deletion rules for this space."
                          : activeWs.kind === "shared"
                            ? "Manage team access, leave this space, or permanently delete it."
                            : "Archive this space to hide it without losing data, or permanently delete it."}
                      </p>
                    </div>
                  </div>

                  {activeWs.kind === "personal" && (
                    <div className={styles.protectedNotice}>
                      <KnowledgeIcon name="info" size={15} />
                      <div>
                        <div className={styles.dangerRowTitle}>Default personal space cannot be deleted</div>
                        <p className={styles.cardSub}>
                          My Space is your baseline personal library and is protected from archiving or deletion.
                          Additional private spaces and team spaces can be archived, unshared, left, or deleted anytime.
                        </p>
                      </div>
                    </div>
                  )}

                  {activeWs.kind === "extra" && activeWs.slotSlug && (
                    <div className={styles.dangerList}>
                      <div className={styles.dangerRow}>
                        <div className={styles.dangerRowMeta}>
                          <div className={styles.dangerRowTitle}>Archive space</div>
                          <p className={styles.cardSub}>
                            Hide this space from your library and pause Tina access while keeping all pages and
                            history. Restore or delete it anytime under Archived Spaces.
                          </p>
                        </div>
                        <button
                          type="button"
                          className={styles.btn}
                          disabled={busy}
                          onClick={() => handleArchiveSpace(activeWs)}
                        >
                          <KnowledgeIcon name="pause" size={13} />
                          <span>Archive space</span>
                        </button>
                      </div>

                      <div className={styles.dangerRow}>
                        <div className={styles.dangerRowMeta}>
                          <div className={styles.dangerRowTitle}>Delete space</div>
                          <p className={styles.cardSub}>
                            Permanently remove &ldquo;{activeWs.name}&rdquo; along with all pages, uploaded files, and
                            version history. This cannot be undone.
                          </p>
                        </div>
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnDanger}`}
                          disabled={busy}
                          onClick={() =>
                            openLifecycleModal({
                              action: "delete",
                              kind: "extra",
                              slug: activeWs.slotSlug!,
                              name: activeWs.name,
                              rawName: activeWs.rawName,
                            })
                          }
                        >
                          <KnowledgeIcon name="trash" size={13} />
                          <span>Delete space</span>
                        </button>
                      </div>
                    </div>
                  )}

                  {activeWs.kind === "shared" && activeWs.slug && (
                    <div className={styles.dangerList}>
                      {activeWs.role === "owner" ? (
                        <>
                          <div className={styles.dangerRow}>
                            <div className={styles.dangerRowMeta}>
                              <div className={styles.dangerRowTitle}>Stop sharing (Convert to Private)</div>
                              <p className={styles.cardSub}>
                                Revoke access for all teammates and move this space back into your private spaces. All
                                pages and history stay intact.
                              </p>
                            </div>
                            <button
                              type="button"
                              className={styles.btn}
                              disabled={busy}
                              onClick={() =>
                                openLifecycleModal({
                                  action: "unshare",
                                  workspaceId: activeWs.slug!,
                                  name: activeWs.name,
                                  rawName: activeWs.rawName,
                                })
                              }
                            >
                              <KnowledgeIcon name="user" size={13} />
                              <span>Stop sharing</span>
                            </button>
                          </div>

                          <div className={styles.dangerRow}>
                            <div className={styles.dangerRowMeta}>
                              <div className={styles.dangerRowTitle}>Leave space</div>
                              <p className={styles.cardSub}>
                                {canOwnerLeaveShared
                                  ? "Remove yourself from this team space. Other owners and members keep access."
                                  : "You are the sole owner of this space. Add another owner in Settings → Team before leaving, or stop sharing / delete it instead."}
                              </p>
                            </div>
                            <button
                              type="button"
                              className={styles.btn}
                              disabled={busy || !canOwnerLeaveShared}
                              title={
                                canOwnerLeaveShared
                                  ? "Remove yourself from this team space"
                                  : "Assign another owner before leaving, or stop sharing / delete this space"
                              }
                              onClick={() =>
                                openLifecycleModal({
                                  action: "leave",
                                  workspaceId: activeWs.slug!,
                                  name: activeWs.name,
                                })
                              }
                            >
                              <KnowledgeIcon name="logout" size={13} />
                              <span>Leave space</span>
                            </button>
                          </div>

                          <div className={styles.dangerRow}>
                            <div className={styles.dangerRowMeta}>
                              <div className={styles.dangerRowTitle}>Delete team space</div>
                              <p className={styles.cardSub}>
                                Immediately revoke access for all teammates and permanently delete &ldquo;
                                {activeWs.name}&rdquo; including all pages, uploaded files, and version history.
                              </p>
                            </div>
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnDanger}`}
                              disabled={busy}
                              onClick={() =>
                                openLifecycleModal({
                                  action: "delete",
                                  kind: "shared",
                                  slug: activeWs.slug!,
                                  name: activeWs.name,
                                  rawName: activeWs.rawName,
                                })
                              }
                            >
                              <KnowledgeIcon name="trash" size={13} />
                              <span>Delete space</span>
                            </button>
                          </div>
                        </>
                      ) : (
                        <>
                          <div className={styles.dangerRow}>
                            <div className={styles.dangerRowMeta}>
                              <div className={styles.dangerRowTitle}>Leave space</div>
                              <p className={styles.cardSub}>
                                Remove yourself from &ldquo;{activeWs.name}&rdquo;. Other teammates keep access and no
                                pages are deleted.
                              </p>
                            </div>
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnDanger}`}
                              disabled={busy}
                              onClick={() =>
                                openLifecycleModal({
                                  action: "leave",
                                  workspaceId: activeWs.slug!,
                                  name: activeWs.name,
                                })
                              }
                            >
                              <KnowledgeIcon name="logout" size={13} />
                              <span>Leave space</span>
                            </button>
                          </div>

                          <div className={styles.protectedNotice}>
                            <KnowledgeIcon name="info" size={15} />
                            <p className={styles.cardSub}>
                              Only a space owner can stop sharing or permanently delete a team space.
                            </p>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </section>
              )}
            </div>
          </ScrollArea>
        );

  const renderPageActionButtons = () => (
    <>
      {activeTab === "documents" &&
        selectedPath &&
        doc?.writable &&
        Boolean(doc.sha256) &&
        !editing &&
        !isFilePreview &&
        parsedDoc &&
        isOkfConceptPath(selectedPath) &&
        parsedDoc.okf.lifecycleStatus !== "deprecated" &&
        (parsedDoc.okf.trustTier !== "human-reviewed" ||
          parsedDoc.okf.isStale ||
          parsedDoc.okf.isContested) && (
          <button
            type="button"
            className={styles.btn}
            disabled={busy || verifyingCurrentDoc || supersedingCurrentDoc}
            data-u437-tip={
              parsedDoc.okf.isContested
                ? "Verify and resolve contested decision back to stable"
                : parsedDoc.okf.isStale
                  ? "Re-verify and clear expired review date"
                  : "Mark as human-reviewed"
            }
            onClick={() => void handleVerifyDoc()}
          >
            <KnowledgeIcon name="check" size={13} />
            <span>
              {verifyingCurrentDoc
                ? "Verifying…"
                : parsedDoc.okf.verifiedBeforeLastChange ||
                    (parsedDoc.okf.isStale && parsedDoc.okf.verifiedEvents.length > 0)
                  ? "Re-verify"
                  : "Verify"}
            </span>
          </button>
        )}

      {activeTab === "documents" && selectedPath && doc?.writable && !editing && !isFilePreview && (
        <button
          type="button"
          className={`${styles.btn} ${styles.btnPrimary}`}
          disabled={verifyingCurrentDoc || supersedingCurrentDoc}
          data-u437-tip="Edit page"
          onClick={() => {
            setDraft(doc.content);
            setEditing(true);
          }}
        >
          <KnowledgeIcon name="edit" size={13} />
          <span>Edit</span>
        </button>
      )}

      {activeTab === "documents" && selectedPath && (
        <div style={{ position: "relative" }} onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className={styles.iconGhostBtn}
            aria-label="Page actions"
            aria-haspopup="menu"
            aria-expanded={pageMenuOpen}
            data-u437-tip={pageMenuOpen ? undefined : "Page options"}
            onClick={() => setPageMenuOpen((v) => !v)}
          >
            <KnowledgeIcon name="moreHorizontal" size={16} />
          </button>
          {pageMenuOpen && (
            <div className={styles.pageMenu} role="menu" aria-label="Page options">
              {doc?.writable && !isFilePreview && (
                <button type="button" role="menuitem" className={styles.pageMenuItem} onClick={openMoveDialog}>
                  <KnowledgeIcon name="folder" size={13} />
                  <span>Rename or move</span>
                </button>
              )}
              {doc?.writable &&
                Boolean(doc.sha256) &&
                !editing &&
                !isFilePreview &&
                parsedDoc &&
                isOkfConceptPath(selectedPath) && (
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.pageMenuItem}
                    disabled={busy || verifyingCurrentDoc || supersedingCurrentDoc}
                    onClick={openSupersedeDialog}
                  >
                    <KnowledgeIcon name="alertTriangle" size={13} />
                    <span>
                      {parsedDoc.okf.lifecycleStatus === "deprecated"
                        ? "Update replacement page"
                        : "Deprecate or supersede"}
                    </span>
                  </button>
                )}
              <button
                type="button"
                role="menuitem"
                className={styles.pageMenuItem}
                onClick={() => {
                  setPageMenuOpen(false);
                  if (typeof window !== "undefined") {
                    void copyTextToClipboard(window.location.href).then((ok) => {
                      if (ok) {
                        notifySuccess("Copied page link to clipboard");
                      } else {
                        notifyInline("Could not copy link automatically — copy the URL from your browser bar.", "warn");
                      }
                    });
                  }
                }}
              >
                <KnowledgeIcon name="copy" size={13} />
                <span>Copy link</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={styles.pageMenuItem}
                onClick={() => {
                  setPageMenuOpen(false);
                  setFullPageReader(false);
                  setActiveTab("sync");
                }}
              >
                <KnowledgeIcon name="clock" size={13} />
                <span>View version history</span>
              </button>
              {doc?.writable && (
                <>
                  <div className={styles.wsDropdownDivider} />
                  <button
                    type="button"
                    role="menuitem"
                    className={`${styles.pageMenuItem} ${styles.pageMenuDanger}`}
                    onClick={() => void handleDeleteDoc()}
                  >
                    <KnowledgeIcon name="trash" size={13} />
                    <span>Delete page</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );

  const classicPreviewRecords = useMemo(
    () =>
      layoutMode === "classic" || editing
        ? buildOkfWorkspaceRecords(okfStatus, files, workspaceTitleOverrides, meetingMetaById)
        : [],
    [layoutMode, editing, okfStatus, files, workspaceTitleOverrides, meetingMetaById],
  );

  const docScrollContent = selectedPath ? (
    <ScrollArea
      orientation="vertical"
      className={styles.docScrollWrap}
      viewportRef={docScrollRef}
      viewportClassName={styles.docScroll}
      overlaySlot={<ScrollFade progress={docFadeProgress} />}
      onScroll={syncDocScrollFade}
    >
        <div className={styles.docInner} style={editing ? { maxWidth: 960 } : undefined}>
          {docLoading || loadedDocKey !== `${activeWs?.slug ?? ""}/${selectedPath}` ? (
            <LucianSkeletonList count={4} variant="chat" label="Opening page…" />
          ) : isFilePreview ? (
            <div className={styles.fileCard}>
              <div className={styles.fileCardHead}>
                <div className={styles.fileExtBadge}>{fileExtensionBadge(selectedPath)}</div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <h1 className={styles.pageTitle} style={{ fontSize: 24, margin: 0 }}>
                    {friendlyPageTitle(selectedPath)}
                  </h1>
                  <p className={styles.cardSub} style={{ marginTop: 4 }}>
                    Uploaded to {activeWs?.name}. Tina can read this file to answer questions or write
                    summaries for you.
                  </p>
                  {devView && <div className={styles.devPathLine}>{selectedPath}</div>}
                </div>
              </div>
              <div className={styles.inlineForm}>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  onClick={() => {
                    setCopilotSeedPrompt(
                      `Summarize the uploaded file "${friendlyPageTitle(selectedPath)}" (${selectedPath}) and list its key takeaways.`,
                    );
                    setCopilotOpen(true);
                  }}
                >
                  <TinaPetAvatar size={16} state="idle" animated={false} interactive={false} />
                  <span>Ask Tina to summarize this file</span>
                </button>
              </div>
              {doc?.content && (
                <div className={styles.filePreviewBox}>
                  <div className={styles.outlineHead}>File preview</div>
                  <ScrollArea maxHeight={420} className={styles.filePreviewPre}>
                    <pre className={styles.filePreviewPreCode}>{doc.content.slice(0, 8000)}</pre>
                  </ScrollArea>
                </div>
              )}
            </div>
          ) : editing && doc ? (
            <KnowledgeDocEditor
              path={selectedPath}
              slug={activeWs?.slug}
              initialContent={doc.content}
              draft={draft}
              onDraftChange={setDraft}
              files={files}
              busy={busy}
              devView={devView}
              commitOnSave={commitOnSave}
              onCommitOnSaveChange={setCommitOnSave}
              commitMsg={commitMsg}
              onCommitMsgChange={setCommitMsg}
              onSave={() => void handleSaveDoc()}
              onCancel={() => {
                const proceed = () => {
                  setEditing(false);
                  setDraft(doc.content);
                };
                if (!confirmDiscardDraft(proceed)) return;
                proceed();
              }}
              onNavigateDoc={handleDocNavigate}
              resolveTitle={libraryPageTitle}
              mentionRecords={classicPreviewRecords}
            />
          ) : doc && parsedDoc ? (
            <>
              {/* Calm Entity Hero Header + Hairline Properties Strip */}
              <div className={styles.pageHeader} data-testid="knowledge-page-header">
                <div className={styles.pageHeroRow}>
                  {openPageEntityType === "person" ? (
                    <span
                      className={`${styles.inspectorOrb} ${styles.pageHeroOrb}`}
                      aria-hidden="true"
                      data-lead-shape="circle"
                      data-avatar-style="orb"
                      data-person-tone={getPersonAvatarTone(parsedDoc.displayTitle)}
                    >
                      <span className={styles.inspectorOrbSr}>{getRecordMonogram(parsedDoc.displayTitle)}</span>
                    </span>
                  ) : openPageEntityType === "company" ? (
                    <CompanyLogo
                      name={parsedDoc.displayTitle}
                      domain={resolveCompanyDomain(parsedDoc.fieldMap)}
                      logo={parsedDoc.fieldMap.logo}
                      size="lg"
                      className={styles.pageHeroCompany}
                    />
                  ) : (
                    <span className={styles.pageHeroTile} aria-hidden="true" data-lead-shape="tile">
                      {openPageEntityType === "meeting" ? (
                        <SourceBrandMark
                          brand={resolveMeetingBrand({
                            path: selectedPath,
                            properties: parsedDoc.fieldMap,
                            title: parsedDoc.displayTitle,
                            meetingLookup: meetingMetaById,
                          })}
                          size={18}
                          fallbackIcon={openPageObjectMeta?.icon ?? openPageCategory?.icon ?? "video"}
                        />
                      ) : (
                        <KnowledgeIcon
                          name={openPageObjectMeta?.icon ?? openPageCategory?.icon ?? "fileText"}
                          size={18}
                          weight="duotone"
                        />
                      )}
                    </span>
                  )}

                  <div className={styles.pageHeroText}>
                    {doc.writable && !activeWs?.readOnly && activeWs?.kind !== "global" ? (
                      <InlineEdit
                        key={`${activeWs?.id ?? ""}:${selectedPath ?? ""}`}
                        as="h1"
                        variant="title"
                        label="Page title"
                        value={parsedDoc.displayTitle}
                        placeholder="Untitled page"
                        validate={(next) => (!next ? "Title cannot be empty" : null)}
                        onSave={handleRenameCurrentDocTitle}
                        className={styles.pageTitleInline}
                        testId="knowledge-page-title-edit"
                      />
                    ) : (
                      <h1 className={styles.pageTitle}>{parsedDoc.displayTitle}</h1>
                    )}
                    <div className={styles.pageSubtitleRow}>
                      <span className={styles.pageEntityLabel} data-testid="knowledge-page-entity-label">
                        {openPageObjectMeta?.singular ?? openPageCategory?.singular ?? "Page"}
                      </span>
                      {parsedDoc.okf.hasOkfFields &&
                        (parsedDoc.okf.generatedBy || parsedDoc.okf.verifiedEvents.length > 0) && (
                          <>
                            <span className={styles.pageMetaDot} aria-hidden="true">·</span>
                            <span
                              className={
                                parsedDoc.okf.trustTier === "human-reviewed"
                                  ? styles.pageStatusVerified
                                  : parsedDoc.okf.trustTier === "machine-confirmed"
                                    ? styles.pageStatusNeutral
                                    : parsedDoc.okf.verifiedBeforeLastChange
                                      ? styles.pageStatusWarn
                                      : styles.pageStatusMuted
                              }
                              title={
                                parsedDoc.okf.trustTier === "human-reviewed" &&
                                parsedDoc.okf.latestHumanVerification
                                  ? `Verified by ${parsedDoc.okf.latestHumanVerification.by} at ${parsedDoc.okf.latestHumanVerification.at}`
                                  : parsedDoc.okf.latestVerification
                                    ? `Verified by ${parsedDoc.okf.latestVerification.by} at ${parsedDoc.okf.latestVerification.at}`
                                    : parsedDoc.okf.verifiedBeforeLastChange
                                      ? parsedDoc.okf.hadHumanVerification
                                        ? "Edited after last human review — needs re-verification"
                                        : "Edited after last verification — needs re-verification"
                                      : parsedDoc.okf.generatedBy
                                        ? `Generated by ${parsedDoc.okf.generatedBy}${parsedDoc.okf.generatedAt ? ` at ${parsedDoc.okf.generatedAt}` : ""}`
                                        : undefined
                              }
                            >
                              {parsedDoc.okf.trustTier === "human-reviewed"
                                ? "Human-reviewed"
                                : parsedDoc.okf.trustTier === "machine-confirmed"
                                  ? "Machine-confirmed"
                                  : parsedDoc.okf.verifiedBeforeLastChange
                                    ? "Needs re-review"
                                    : "Unverified"}
                            </span>
                          </>
                        )}
                      {parsedDoc.okf.isStale && (
                        <>
                          <span className={styles.pageMetaDot} aria-hidden="true">·</span>
                          <span
                            className={styles.pageStatusWarn}
                            title={
                              parsedDoc.okf.staleMalformed
                                ? parsedDoc.okf.staleAfter
                                  ? `Malformed review date: ${parsedDoc.okf.staleAfter}`
                                  : "Malformed review date"
                                : `Review due since ${parsedDoc.okf.staleAfter ?? ""}`
                            }
                          >
                            {parsedDoc.okf.staleMalformed ? "Invalid review date" : "Stale"}
                          </span>
                        </>
                      )}
                      {parsedDoc.okf.lifecycleStatus === "deprecated" && (
                        <>
                          <span className={styles.pageMetaDot} aria-hidden="true">·</span>
                          <span className={styles.pageStatusWarn}>Deprecated</span>
                        </>
                      )}
                      {parsedDoc.okf.isContested && (
                        <>
                          <span className={styles.pageMetaDot} aria-hidden="true">·</span>
                          <span
                            className={styles.pageStatusWarn}
                            title="Conflicting statements detected across meetings — review sources to resolve"
                          >
                            Contested
                          </span>
                        </>
                      )}
                      {parsedDoc.okf.lifecycleStatus === "draft" && (
                        <>
                          <span className={styles.pageMetaDot} aria-hidden="true">·</span>
                          <span className={styles.pageStatusMuted}>Draft</span>
                        </>
                      )}
                      {!doc.writable && (
                        <>
                          <span className={styles.pageMetaDot} aria-hidden="true">·</span>
                          <span className={styles.pageStatusMuted}>View only</span>
                        </>
                      )}
                      {parsedDoc.okf.sources.length > 0 && (
                        <>
                          <span className={styles.pageMetaDot} aria-hidden="true">·</span>
                          <button
                            type="button"
                            className={styles.pageSourceLink}
                            onClick={() => {
                              setContextView("sources");
                              setCopilotOpen(false);
                              requestAnimationFrame(() => {
                                contextRef.current?.focus({ preventScroll: true });
                                contextRef.current?.scrollIntoView?.({ block: "nearest" });
                              });
                            }}
                          >
                            <KnowledgeIcon name="link" size={11} />
                            <span>
                              {parsedDoc.okf.sources.length}{" "}
                              {parsedDoc.okf.sources.length === 1 ? "source" : "sources"}
                            </span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                {(docProperties.length > 0 || parsedDoc.tags.length > 0) && (
                  <dl className={styles.pagePropsStrip} data-testid="knowledge-page-properties">
                    {docProperties.map((prop) => {
                      const isEntityRefProp =
                        prop.key === "company" || prop.key === "owner" || prop.key === "assignee";
                      return (
                        <div key={prop.key} className={styles.pagePropRow}>
                          <dt className={styles.pagePropLabel}>{prop.label}</dt>
                          <dd className={`${styles.pagePropValue} ${prop.warn ? styles.pagePropValueWarn : ""}`}>
                            {prop.href ? (
                              <a
                                href={prop.href}
                                target={prop.external ? "_blank" : undefined}
                                rel={prop.external ? "noopener noreferrer" : undefined}
                                className={styles.pagePropLink}
                              >
                                <span>{prop.value}</span>
                                <KnowledgeIcon name="externalLink" size={11} />
                              </a>
                            ) : isEntityRefProp ? (
                              <OkfHoverCard name={prop.value} placement="bottom" openDelay={240}>
                                <span>{prop.value}</span>
                              </OkfHoverCard>
                            ) : (
                              <span>{prop.value}</span>
                            )}
                          </dd>
                        </div>
                      );
                    })}
                    {parsedDoc.tags.length > 0 && (
                      <div className={`${styles.pagePropRow} ${styles.pagePropRowFull}`}>
                        <dt className={styles.pagePropLabel}>Tags</dt>
                        <dd className={styles.pagePropTags}>
                          {parsedDoc.tags.map((tag) => (
                            <span key={tag} className={styles.inspectorTagPill}>#{tag}</span>
                          ))}
                        </dd>
                      </div>
                    )}
                  </dl>
                )}

                {devView && (
                  <div className={styles.devMetaBar} aria-label="Developer metadata">
                    <span className={styles.devPathLine}>{selectedPath}</span>
                    {parsedDoc.fields.map(([k, v], i) => (
                      <span key={`${k}-${i}`} className={styles.fmItem}>
                        <span className={styles.fmKey}>{k}</span>
                        <span className={styles.fmVal}>{v}</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {parsedDoc.okf.lifecycleStatus === "deprecated" && (() => {
                const replacementPath = parsedDoc.okf.supersededByPath;
                const replacementExists = Boolean(replacementPath && files.includes(replacementPath));
                const replacementLabel = replacementPath
                  ? devView
                    ? replacementPath
                    : friendlyPageTitle(replacementPath)
                  : null;
                return (
                  <div className={styles.okfNoticeBanner} role="status">
                    <div>
                      <strong>Deprecated concept</strong>
                      <span title={replacementPath ?? undefined}>
                        {replacementLabel
                          ? replacementExists
                            ? `Replaced by ${replacementLabel}`
                            : `Replaced by ${replacementLabel} (not found in this space)`
                          : "Kept for history and links — not current."}
                      </span>
                    </div>
                    {replacementPath && replacementExists && (
                      <button
                        type="button"
                        className={styles.knowledgeLink}
                        onClick={() => handleDocNavigate({ path: replacementPath })}
                      >
                        Open replacement
                      </button>
                    )}
                  </div>
                );
              })()}

              {parsedDoc.okf.isContested && (
                <div className={styles.okfNoticeBanner} role="status">
                  <div>
                    <strong>Contested decision</strong>
                    <span>
                      Conflicting statements were detected across meetings — review provenance sources, then Verify or Deprecate &amp; supersede.
                    </span>
                  </div>
                  <div className={styles.libraryActions}>
                    {parsedDoc.okf.sources.length > 0 && (
                      <button
                        type="button"
                        className={styles.knowledgeLink}
                        onClick={() => {
                          setContextView("sources");
                          setCopilotOpen(false);
                          requestAnimationFrame(() => {
                            contextRef.current?.focus({ preventScroll: true });
                            contextRef.current?.scrollIntoView?.({ block: "nearest" });
                          });
                        }}
                      >
                        View sources
                      </button>
                    )}
                    {doc?.writable &&
                      Boolean(doc.sha256) &&
                      !editing &&
                      !isFilePreview &&
                      selectedPath &&
                      isOkfConceptPath(selectedPath) && (
                        <button
                          type="button"
                          className={styles.knowledgeLink}
                          disabled={busy || verifyingCurrentDoc || supersedingCurrentDoc}
                          onClick={openSupersedeDialog}
                        >
                          Deprecate &amp; supersede
                        </button>
                      )}
                  </div>
                </div>
              )}

              {selectedSource?.meeting && (
                <div className={styles.meetingProvenance}>
                  <div>
                    <span>Source meeting</span>
                    <strong>{meetingTitles.get(selectedSource.meeting) || "Linked meeting"}</strong>
                  </div>
                  <div className={styles.libraryActions}>
                    {!(parsedDoc.okf.isContested && parsedDoc.okf.sources.length > 0) && (
                      <button
                        type="button"
                        className={styles.knowledgeLink}
                        onClick={() => {
                          setContextView("sources");
                          setCopilotOpen(false);
                          requestAnimationFrame(() => {
                            contextRef.current?.focus({ preventScroll: true });
                            contextRef.current?.scrollIntoView?.({ block: "nearest" });
                          });
                        }}
                      >
                        View sources
                      </button>
                    )}
                    {selectedSource.answer ? (
                      <a
                        className={styles.knowledgeLink}
                        href={"/meetings/" + selectedSource.meeting + "?answer=" + selectedSource.answer}
                      >
                        Open source meeting
                      </a>
                    ) : onOpenMeeting && (
                      <button
                        type="button"
                        className={styles.knowledgeLink}
                        onClick={() => onOpenMeeting(selectedSource.meeting!)}
                      >
                        Open source meeting
                      </button>
                    )}
                  </div>
                  {selectedSource.answer && checkedSource?.state !== "verified" && (
                    <p role="status" className={styles.sourceHint}>
                      {checkedSource?.state === "stale" ? "Meeting sources have changed. Check before using this note."
                        : checkedSource?.state === "unavailable" ? "Could not verify the meeting sources."
                        : "Checking meeting sources…"}
                    </p>
                  )}
                </div>
              )}
              <div
                ref={docProseRef}
                className={styles.docProse}
                data-ai-applied={aiAppliedFlash ? "true" : undefined}
              >
                <DocNavContext.Provider value={handleDocNavigate}>
                  <DocMetaContext.Provider value={{ path: selectedPath, slug: activeWs?.slug }}>
                    <OkfDocLinkPreviewBridge placement="auto">
                      <MdxDoc>{parsedDoc.bodyWithoutLeadingH1}</MdxDoc>
                    </OkfDocLinkPreviewBridge>
                  </DocMetaContext.Provider>
                </DocNavContext.Provider>
              </div>
              <LucianSelectionTooltip
                containerRef={docProseRef}
                onEditWithAi={
                  doc.writable && !activeWs?.readOnly && activeWs?.kind !== "global"
                    ? (quote, anchor) => {
                        setReaderAiEdit({ text: quote, anchor });
                      }
                    : undefined
                }
                onAskQuote={(quote) => {
                  if (selectedPath) {
                    setCopilotSelection({ text: quote, docPath: selectedPath });
                  }
                  setCopilotSeedPrompt(
                    `About "${parsedDoc.displayTitle}":\n> ${quote}\n\nExplain or summarize the context around this excerpt.`,
                  );
                  setCopilotOpen(true);
                }}
              />
              {readerAiEdit && doc.writable && !activeWs?.readOnly && (
                <OkfAiInlineEdit
                  open={true}
                  selectedText={readerAiEdit.text}
                  docPath={selectedPath}
                  docTitle={parsedDoc.displayTitle}
                  slug={activeWs?.slug}
                  anchor={readerAiEdit.anchor}
                  onApply={async (replacement, original) => {
                    const res = await handleApplyAiDocumentSlice({
                      before: original,
                      after: replacement,
                      label: "Selection",
                      pushToastUndo: true,
                    });
                    if (!res) {
                      throw new Error("Could not match that exact passage in Markdown — switch to Edit mode to rewrite inline.");
                    }
                    setReaderAiEdit(null);
                  }}
                  onClose={() => setReaderAiEdit(null)}
                  testId="reader-ai-inline-edit"
                />
              )}
            </>
          ) : (
            <p className={styles.cardSub}>This page could not be opened.</p>
          )}
        </div>
      </ScrollArea>
  ) : null;

  const outlineRailContent = selectedPath && showOutlineRail ? (() => {
    const okfSources = parsedDoc?.okf.sources ?? [];
    const hasContextSources = Boolean(selectedSource?.meeting || okfSources.length > 0);
    const effectiveContextView =
      contextView === "sources" && !hasContextSources ? "outline" : contextView;
    return (
      <ScrollArea
        orientation="vertical"
        ref={contextRef}
        className={styles.outlineRail}
        viewportClassName={styles.outlineRailViewport}
        contentClassName={styles.outlineRailContent}
        viewportProps={{ role: "complementary", tabIndex: -1, "aria-label": "Page context" }}
      >
            <div className={styles.contextActions}>
              {hasContextSources ? (
                <div className={styles.contextTabs}>
                  <LucianSlidingTabs<"outline" | "sources">
                    ariaLabel="Page context view"
                    value={effectiveContextView === "sources" ? "sources" : "outline"}
                    onChange={(next) => setContextView(next)}
                    tabs={CONTEXT_RAIL_TABS}
                  />
                </div>
              ) : (
                <button
                  type="button"
                  className={styles.contextButton}
                  aria-pressed={effectiveContextView === "outline"}
                  onClick={() => setContextView(effectiveContextView === "outline" ? null : "outline")}
                >
                  Outline
                </button>
              )}
              <button
                type="button"
                className={styles.contextButton}
                aria-label="Ask Tina about this page"
                onClick={() => setCopilotOpen(true)}
              >
                Ask Tina
              </button>
            </div>
            {effectiveContextView === "sources" && hasContextSources && (
              <div className={styles.contextContent}>
                {selectedSource?.meeting && (
                  <section className={styles.outlineSection} aria-label="Transcript sources">
                    {selectedSource.answer
                      ? <MeetingSourceList meeting={selectedSource.meeting} check={checkedSource} />
                      : <p className={styles.sourceHint}>Open the source meeting to browse its transcript.</p>}
                  </section>
                )}
                {okfSources.length > 0 && (
                  <section className={styles.outlineSection} aria-label="Document sources">
                    <div className={styles.outlineHead}>Document sources ({okfSources.length})</div>
                    <div className={styles.okfSourceList}>
                      {okfSources.map((src, idx) => {
                        const bundleExists = Boolean(src.bundlePath && files.includes(src.bundlePath));
                        const sourceBrand = detectSourceBrand({
                          url: src.externalHref,
                          resource: src.resource,
                          label: src.label,
                          title: src.title,
                          description: src.description,
                          meetingId: src.meetingId,
                          meetingLookup: meetingMetaById,
                        });
                        const metaBits = [
                          src.author,
                          src.lastModified
                            ? formatOkfDateInput(src.lastModified) || src.lastModified
                            : null,
                        ].filter(Boolean);
                        const showRawUri =
                          !src.externalHref &&
                          !src.audioUrl &&
                          !src.meetingId &&
                          (!src.bundlePath || !bundleExists) &&
                          (Boolean(src.bundlePath) || src.resource !== src.label);
                        return (
                          <div key={`${src.id ?? src.resource}-${idx}`} className={styles.okfSourceCard}>
                            <div className={styles.okfSourceHead}>
                              {src.id && <span className={styles.okfSourceId}>{src.id}</span>}
                              {src.externalHref ? (
                                <a
                                  href={src.externalHref}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className={styles.okfSourceLink}
                                  title={src.externalHref}
                                >
                                  <SourceBrandMark brand={sourceBrand} size={13} />
                                  <span>{src.label}</span>
                                  <KnowledgeIcon name="externalLink" size={11} />
                                </a>
                              ) : src.bundlePath && bundleExists ? (
                                <button
                                  type="button"
                                  className={styles.okfSourceLink}
                                  title={src.bundlePath}
                                  onClick={() => handleDocNavigate({ path: src.bundlePath! })}
                                >
                                  <SourceBrandMark brand={sourceBrand} size={12} fallbackIcon="link" />
                                  <span>{src.title || libraryPageTitle(src.bundlePath)}</span>
                                </button>
                              ) : src.meetingId ? (
                                onOpenMeeting ? (
                                  <button
                                    type="button"
                                    className={styles.okfSourceLink}
                                    title={`Open Meeting #${src.meetingId}`}
                                    onClick={() => onOpenMeeting(src.meetingId!)}
                                  >
                                    <SourceBrandMark brand={sourceBrand} size={12} fallbackIcon="video" />
                                    <span>{src.label}</span>
                                  </button>
                                ) : (
                                  <a
                                    href={`/meetings/${src.meetingId}`}
                                    className={styles.okfSourceLink}
                                    title={`Open Meeting #${src.meetingId}`}
                                  >
                                    <SourceBrandMark brand={sourceBrand} size={12} fallbackIcon="video" />
                                    <span>{src.label}</span>
                                  </a>
                                )
                              ) : (
                                <span
                                  className={styles.okfSourcePlain}
                                  style={sourceBrand ? { display: "inline-flex", alignItems: "center", gap: 6 } : undefined}
                                >
                                  <SourceBrandMark brand={sourceBrand} size={13} />
                                  <span>{src.label}</span>
                                </span>
                              )}
                            </div>
                            {metaBits.length > 0 && (
                              <div className={styles.okfSourceMeta}>
                                {metaBits.map((bit, bIdx) => (
                                  <span key={bIdx}>{bit}</span>
                                ))}
                              </div>
                            )}
                            {src.description && <p className={styles.okfSourceDesc}>{src.description}</p>}
                            {src.audioUrl && (
                              <audio
                                controls
                                preload="none"
                                aria-label={`Play source audio: ${src.label}`}
                                src={src.audioUrl}
                                style={{ width: "100%", marginTop: 4 }}
                              />
                            )}
                            {showRawUri && (
                              <span className={styles.okfSourceUri}>
                                {src.resource}
                                {src.bundlePath && !bundleExists ? " (not found)" : ""}
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}
              </div>
            )}
            {(effectiveContextView === "outline" || (hasContextSources && effectiveContextView !== "sources")) && (
              <div className={styles.contextContent}>
                {outlineHeadings.length > 0 && (
                  <div className={styles.outlineSection}>
                    <LucianScrollToc
                      headings={outlineHeadings}
                      scrollContainerRef={docScrollRef}
                      contentRef={docProseRef}
                      docKey={!docLoading && loadedDocKey === `${activeWs?.slug ?? ""}/${selectedPath}` ? loadedDocKey : null}
                      onSelectHeading={scrollToHeading}
                    />
                  </div>
                )}

                <div className={styles.outlineSection} data-testid="knowledge-backlinks-section">
                  <div className={styles.inspectorGroupTitle}>
                    <span>Mentioned in</span>
                    <span className={styles.inspectorGroupCount}>{cleanBacklinks.length}</span>
                  </div>
                  {backlinksLoading ? (
                    <span className={styles.cardSub}>Checking links…</span>
                  ) : cleanBacklinks.length === 0 ? (
                    <span className={styles.cardSub}>No other pages link here yet.</span>
                  ) : (
                    <div className={styles.inspectorLinkList}>
                      {cleanBacklinks.map((bl) => (
                        <OkfHoverCard key={bl.path} path={bl.path} placement="left" asBlock>
                          <button
                            type="button"
                            className={styles.inspectorLinkRow}
                            onClick={() => openPage(bl.path)}
                            data-testid={`knowledge-backlink-${bl.path}`}
                          >
                            {bl.entityType === "person" ? (
                              <span
                                className={`${styles.inspectorOrb} ${styles.inspectorOrbRow}`}
                                aria-hidden="true"
                                data-lead-shape="circle"
                                data-avatar-style="orb"
                                data-person-tone={getPersonAvatarTone(bl.title)}
                              >
                                <span className={styles.inspectorOrbSr}>{getRecordMonogram(bl.title)}</span>
                              </span>
                            ) : bl.entityType === "company" ? (
                              <CompanyLogo
                                name={bl.title}
                                domain={companyVisualByPath.get(bl.path.replace(/^\/+/, ""))?.domain}
                                logo={companyVisualByPath.get(bl.path.replace(/^\/+/, ""))?.logo}
                                size="sm"
                                className={styles.inspectorAvatarCompanyRow}
                              />
                            ) : (
                              <span className={styles.inspectorRowIcon} aria-hidden="true">
                                <KnowledgeIcon name={bl.icon} size={13} />
                              </span>
                            )}
                            <span className={styles.treeLabel}>{bl.title}</span>
                            <span className={styles.inspectorLinkMeta}>{bl.singular}</span>
                          </button>
                        </OkfHoverCard>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </ScrollArea>
    );
  })() : null;

  const docReaderPane = selectedPath ? (
    <div className={styles.docBodySplit}>
      {outlineRailContent && isDesktopDocSplit ? (
        <ResizablePanels
          label="Document layout"
          handleTestIds={["okf-resize-outline"]}
          className={styles.arcDocSplit}
          onLayoutChange={(sizes) => {
            if (typeof sizes[1] === "number" && sizes[1] > 0) {
              writeOkfSplitShare("outline", sizes[1]);
            }
          }}
        >
          <ResizablePanel
            id="doc-body"
            label="Document content"
            defaultSize={100 - initialOutlineShare}
            minSize={380}
            className={styles.arcDocPane}
          >
            {docScrollContent}
          </ResizablePanel>
          <ResizablePanel
            id="outline"
            label="Page outline"
            defaultSize={initialOutlineShare}
            minSize={196}
            maxSize={360}
            collapsible
            className={styles.arcOutlinePane}
          >
            {outlineRailContent}
          </ResizablePanel>
        </ResizablePanels>
      ) : (
        <>
          {docScrollContent}
          {outlineRailContent}
        </>
      )}
    </div>
  ) : null;

  return (
    <div
      className={`${styles.shell} ${dragActive ? styles.dropActive : ""}`}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        aria-label="Upload files"
        onChange={handleUploadChange}
      />

      {dragActive && activeWs && !activeWs.readOnly && (
        <LucianUploadDropOverlay workspaceName={activeWs.name} />
      )}

      {layoutMode === "objects" && activeWs ? (
        <OkfObjectWorkspace
          workspaceKey={`${activeWs.id}:${activeWs.slug ?? ""}`}
          slug={activeWs.slug}
          cacheVersion={graphRefreshKey}
          okfStatus={okfStatus}
          workspaceFiles={files}
          titleOverrides={workspaceTitleOverrides}
          meetingLookup={meetingMetaById}
          writable={!activeWs.readOnly && activeWs.kind !== "global"}
          activeRecordPath={selectedPath}
          activeMode={
            activeTab === "graph"
              ? "graph"
              : activeTab === "sync"
                ? "sync"
                : fullPageReader && selectedPath
                  ? "document"
                  : "objects"
          }
          initialObjectId={activeObjectId}
          memoryTopicCount={memoryData?.total_topics ?? 0}
          healthIssueCount={okfValidation?.summary.errors ?? 0}
          devView={devView}
          compactDrawer={copilotOpen}
          drawerEditing={editing}
          bulkBusy={bulkOkfBusy}
          bulkStatusMessage={bulkOkfStatus}
          verifyingPath={quickVerifyingPath}
          isLoading={libraryLoading}
          onObjectChange={setActiveObjectId}
          onReturnToObjects={() => {
            const proceed = () => {
              setEditing(false);
              if (fullPageReader) {
                setFullPageReader(false);
                setSelectedPath(null);
              } else {
                setSelectedPath((prev) => (prev && isUploadedOrNonMarkdown(prev) ? null : prev));
              }
              setActiveTab("documents");
            };
            if (!confirmDiscardDraft(proceed)) return false;
            proceed();
            return true;
          }}
          sidebarHeaderSlot={
            <LucianSpaceSwitcher
              open={wsMenuOpen}
              onOpenChange={(next) => {
                setWsMenuOpen(next);
                if (next) setPageMenuOpen(false);
              }}
              activeName={activeWs.name || "My Space"}
              activeMeta={activeWs.roleLabel || "Private"}
              activeKind={activeWs.kind || "personal"}
              activeId={activeWs.id || "personal"}
              triggerIcon={
                activeWs.kind === "global" ? (
                  <KnowledgeIcon name="books" size={14} weight="duotone" />
                ) : activeWs.kind === "shared" ? (
                  <KnowledgeIcon name={resolveKnowledgeSpaceIconName(activeWs.name)} size={14} weight="duotone" />
                ) : (
                  <KnowledgeIcon name="layers" size={14} weight="duotone" />
                )
              }
              sections={spaceSwitcherSections}
            />
          }
          alertBannerSlot={
            error || notice || pendingDiscardAction ? (
              <div className={styles.bannerRow} data-testid="okf-workspace-banners">
                {pendingDiscardAction && (
                  <div role="alertdialog" aria-label="Confirm discarding unsaved draft" className={styles.discardConfirmBar}>
                    <ConfirmMorph
                      label="Discard changes"
                      prompt="You have unsaved changes. Discard them?"
                      confirmLabel="Discard"
                      cancelLabel="Keep editing"
                      tone="danger"
                      state="confirming"
                      confirmTimeout={0}
                      cancelOnOutsidePress={false}
                      onConfirm={handleConfirmDiscardDraft}
                      onCancel={() => setPendingDiscardAction(null)}
                      onStateChange={(next) => {
                        if (next === "idle") setPendingDiscardAction(null);
                      }}
                      confirmTestId="knowledge-discard-confirm"
                    />
                  </div>
                )}
                {error && (
                  <div role="alert" data-tone="danger" className={`${styles.alert} ${styles.alertDanger}`}>
                    <span className={styles.alertLeadIcon} aria-hidden="true">
                      <KnowledgeIcon name="alertTriangle" size={14} />
                    </span>
                    <span className={styles.alertText}>{error}</span>
                    <button
                      type="button"
                      className={styles.alertDismiss}
                      onClick={() => setError(null)}
                      aria-label="Dismiss error"
                    >
                      <KnowledgeIcon name="close" size={13} />
                    </button>
                  </div>
                )}
                {notice && (
                  <div
                    role="status"
                    data-tone={notice.tone}
                    className={`${styles.alert} ${
                      notice.tone === "warn"
                        ? styles.alertWarn
                        : notice.tone === "info"
                          ? styles.alertInfo
                          : styles.alertSuccess
                    }`}
                  >
                    <span className={styles.alertLeadIcon} aria-hidden="true">
                      <KnowledgeIcon
                        name={notice.tone === "warn" ? "alertTriangle" : notice.tone === "info" ? "info" : "check"}
                        size={14}
                      />
                    </span>
                    <span className={styles.alertText}>{notice.message}</span>
                    <button
                      type="button"
                      className={styles.alertDismiss}
                      onClick={() => setNotice(null)}
                      aria-label="Dismiss notice"
                    >
                      <KnowledgeIcon name="close" size={13} />
                    </button>
                  </div>
                )}
              </div>
            ) : undefined
          }
          upgradeBannerSlot={
            okfStatus?.needs_bundle_upgrade && okfStatus.writable && !activeWs.readOnly ? (
              <div className={okfWsStyles.upgradeStrip} role="region" aria-label="Upgrade knowledge graph">
                <span>
                  Upgrade Knowledge Graph to <strong>OKF v0.3</strong> so external OKF tools and verification
                  workflows recognize this space.
                </span>
                <button
                  type="button"
                  className={okfWsStyles.primaryBtn}
                  disabled={upgradingCurrentBundle}
                  onClick={() => void handleUpgradeOkfBundle()}
                >
                  {upgradingCurrentBundle ? "Upgrading…" : "Upgrade to OKF v0.3"}
                </button>
              </div>
            ) : undefined
          }
          toolbarExtraActionsSlot={
            <button
              type="button"
              className={`${okfWsStyles.ghostBtn} ${copilotOpen ? okfWsStyles.ghostBtnActive : ""}`}
              aria-pressed={copilotOpen}
              onClick={() => setCopilotOpen((v) => !v)}
              data-testid="okf-toolbar-ask-tina"
            >
              <TinaPetAvatar size={16} state="idle" animated={false} interactive={false} />
              <span>Ask Tina</span>
            </button>
          }
          onOpenRecord={(path) => {
            setBulkOkfStatus(null);
            openPage(path);
          }}
          onOpenFullPage={(path) => {
            setBulkOkfStatus(null);
            openPage(path);
            setFullPageReader(true);
          }}
          onAskTinaRecord={(path, title) => {
            setBulkOkfStatus(null);
            openPage(path);
            setCopilotSeedPrompt(`Summarize key facts, open questions, and related pages for "${title}".`);
            setCopilotOpen(true);
          }}
          onCloseRecord={() => {
            const proceed = () => {
              setEditing(false);
              setSelectedPath(null);
            };
            if (!confirmDiscardDraft(proceed)) return;
            proceed();
          }}
          onCreateNew={(obj: OkfObjectDef) => {
            const kindMap: Record<string, NewPageKind> = {
              company: "company",
              person: "person",
              project: "project",
              decision: "decision",
              task: "task",
              meeting: "meeting",
              concept: "concept",
              research: "research",
              note: "notes",
            };
            const mappedKind = kindMap[obj.id];
            if (mappedKind) {
              setNewDocCustomEntityType(null);
              setNewDocKind(mappedKind);
            } else if (obj.isCustom) {
              setNewDocCustomEntityType(obj.id);
              setNewDocKind("wiki");
            } else {
              setNewDocCustomEntityType(null);
              setNewDocKind("wiki");
            }
            setNewDocFields({});
            setNewDocOpen(true);
          }}
          onBulkVerify={async (paths) => {
              if (!activeWs || activeWs.readOnly || paths.length === 0) return;
              const targetWs = activeWs;
              setBulkOkfBusy(true);
              setBulkOkfStatus(null);
              let okCount = 0;
              let failCount = 0;
              let anyLogUpdated = false;
              const isSameWs = () => {
                const cur = activeTreeWorkspace.current;
                return cur.id === targetWs.id && cur.slug === targetWs.slug && cur.slotSlug === targetWs.slotSlug;
              };
              try {
                for (const p of paths) {
                  if (!isSameWs()) break;
                  try {
                    const loaded = await readWorkspaceDocument(p, targetWs.slug ? { slug: targetWs.slug } : undefined);
                    if (!loaded.writable || !loaded.sha256) {
                      failCount += 1;
                      continue;
                    }
                    const parsed = parseDocumentClean(loaded.content, p);
                    const res = await verifyWorkspaceDocument({
                      path: p,
                      expected_sha256: loaded.sha256,
                      slug: targetWs.slug,
                      commit: true,
                      commit_message: `Verify ${friendlyPageTitle(p, loaded.content)} (OKF v0.3)`,
                      clear_stale_after: parsed.okf.isStale,
                    });
                    okCount += 1;
                    if (res.log_updated) anyLogUpdated = true;
                    const docKey = `${targetWs.slug ?? ""}/${p}`;
                    if (isSameWs() && activeDocKeyRef.current === docKey) {
                      setDoc({ content: res.content, sha256: res.sha256, writable: true });
                      if (!editingRef.current) setDraft(res.content);
                    }
                  } catch {
                    failCount += 1;
                  }
                }
                invalidateDocLinkCaches();
                setGraphRefreshKey((k) => k + 1);
                if (isSameWs()) {
                  if (anyLogUpdated) {
                    setFiles((prev) => (prev.includes("kg/log.md") ? prev : [...prev, "kg/log.md"].sort()));
                  }
                  const okfReq = ++okfRequestRef.current;
                  const nextOkf = await readWorkspaceOkfStatus(targetWs.slug ? { slug: targetWs.slug } : undefined).catch(() => null);
                  if (isSameWs() && nextOkf && okfReq === okfRequestRef.current) setOkfStatus(nextOkf);
                  if (isSameWs()) {
                    setBulkOkfStatus(
                      okCount === 0
                        ? `Could not verify any of ${paths.length} records.`
                        : failCount > 0
                          ? `Verified ${okCount} of ${paths.length} records (${failCount} skipped).`
                          : `Verified ${okCount} record${okCount === 1 ? "" : "s"}.`,
                    );
                  }
                }
              } finally {
                setBulkOkfBusy(false);
              }
          }}
          onBulkDeprecate={async (paths) => {
              if (!activeWs || activeWs.readOnly || paths.length === 0) return;
              const targetWs = activeWs;
              setBulkOkfBusy(true);
              setBulkOkfStatus(null);
              let okCount = 0;
              let failCount = 0;
              let anyLogUpdated = false;
              const undoSnapshots: OkfUndoSnapshot[] = [];
              const isSameWs = () => {
                const cur = activeTreeWorkspace.current;
                return cur.id === targetWs.id && cur.slug === targetWs.slug && cur.slotSlug === targetWs.slotSlug;
              };
              try {
                for (const p of paths) {
                  if (!isSameWs()) break;
                  try {
                    const loaded = await readWorkspaceDocument(p, targetWs.slug ? { slug: targetWs.slug } : undefined);
                    if (!loaded.writable || !loaded.sha256) {
                      failCount += 1;
                      continue;
                    }
                    const pageTitle = friendlyPageTitle(p, loaded.content);
                    const res = await supersedeWorkspaceDocument({
                      path: p,
                      expected_sha256: loaded.sha256,
                      superseded_by: null,
                      slug: targetWs.slug,
                      commit: true,
                      commit_message: `Deprecate ${pageTitle} (OKF v0.3)`,
                    });
                    okCount += 1;
                    undoSnapshots.push({
                      path: p,
                      title: pageTitle,
                      previousContent: loaded.content,
                      kind: "deprecate",
                      slug: targetWs.slug,
                      wsId: targetWs.id,
                    });
                    if (res.log_updated) anyLogUpdated = true;
                    const docKey = `${targetWs.slug ?? ""}/${p}`;
                    if (isSameWs() && activeDocKeyRef.current === docKey) {
                      setDoc({ content: res.content, sha256: res.sha256, writable: true });
                      if (!editingRef.current) setDraft(res.content);
                    }
                  } catch {
                    failCount += 1;
                  }
                }
                invalidateDocLinkCaches();
                setGraphRefreshKey((k) => k + 1);
                if (isSameWs()) {
                  if (anyLogUpdated) {
                    setFiles((prev) => (prev.includes("kg/log.md") ? prev : [...prev, "kg/log.md"].sort()));
                  }
                  const okfReq = ++okfRequestRef.current;
                  const nextOkf = await readWorkspaceOkfStatus(targetWs.slug ? { slug: targetWs.slug } : undefined).catch(() => null);
                  if (isSameWs() && nextOkf && okfReq === okfRequestRef.current) setOkfStatus(nextOkf);
                  if (isSameWs()) {
                    if (undoSnapshots.length > 0) {
                      pushUndoSnapshots(undoSnapshots);
                    }
                    if (failCount > 0 || undoSnapshots.length === 0) {
                      setBulkOkfStatus(
                        okCount === 0
                          ? `Could not deprecate any of ${paths.length} records.`
                          : failCount > 0
                            ? `Deprecated ${okCount} of ${paths.length} records (${failCount} skipped).`
                            : `Deprecated ${okCount} record${okCount === 1 ? "" : "s"}.`,
                      );
                    }
                  }
                }
              } finally {
                setBulkOkfBusy(false);
              }
          }}
          onQuickVerify={(path) => {
            void (async () => {
              if (!activeWs || activeWs.readOnly || quickVerifyingPath) return;
              const targetWs = activeWs;
              const isSameWs = () => {
                const cur = activeTreeWorkspace.current;
                return cur.id === targetWs.id && cur.slug === targetWs.slug && cur.slotSlug === targetWs.slotSlug;
              };
              setQuickVerifyingPath(path);
              try {
                const loaded = await readWorkspaceDocument(path, targetWs.slug ? { slug: targetWs.slug } : undefined);
                if (!loaded.writable || !loaded.sha256) return;
                const parsed = parseDocumentClean(loaded.content, path);
                const res = await verifyWorkspaceDocument({
                  path,
                  expected_sha256: loaded.sha256,
                  slug: targetWs.slug,
                  commit: true,
                  commit_message: `Verify ${friendlyPageTitle(path, loaded.content)} (OKF v0.3)`,
                  clear_stale_after: parsed.okf.isStale,
                });
                invalidateDocLinkCaches();
                setGraphRefreshKey((k) => k + 1);
                const docKey = `${targetWs.slug ?? ""}/${path}`;
                if (isSameWs() && activeDocKeyRef.current === docKey) {
                  setDoc({ content: res.content, sha256: res.sha256, writable: true });
                  if (!editingRef.current) setDraft(res.content);
                }
                if (isSameWs()) {
                  if (res.log_updated) {
                    setFiles((prev) => (prev.includes("kg/log.md") ? prev : [...prev, "kg/log.md"].sort()));
                  }
                  const okfReq = ++okfRequestRef.current;
                  const nextOkf = await readWorkspaceOkfStatus(targetWs.slug ? { slug: targetWs.slug } : undefined).catch(() => null);
                  if (isSameWs() && nextOkf && okfReq === okfRequestRef.current) setOkfStatus(nextOkf);
                }
              } catch (err) {
                if (isSameWs()) setError(presentError(err).headline);
              } finally {
                setQuickVerifyingPath((prev) => (prev === path ? null : prev));
              }
            })();
          }}
          onRequestDeprecate={(path) => {
            if (!activeWs || activeWs.readOnly) return;
            if (selectedPath === path && doc?.sha256 && doc.writable) {
              openSupersedeDialog();
              return;
            }
            if (!confirmDiscardDraft()) return;
            pendingSupersedePathRef.current = path;
            setEditing(false);
            setSelectedPath(path);
            setActiveTab("documents");
          }}
          onSetDraftStatus={(path) => {
            void (async () => {
              if (!activeWs || activeWs.readOnly || quickVerifyingPath) return;
              const targetWs = activeWs;
              const isSameWs = () => {
                const cur = activeTreeWorkspace.current;
                return cur.id === targetWs.id && cur.slug === targetWs.slug && cur.slotSlug === targetWs.slotSlug;
              };
              setQuickVerifyingPath(path);
              try {
                const loaded = await readWorkspaceDocument(path, targetWs.slug ? { slug: targetWs.slug } : undefined);
                if (!loaded.writable || !loaded.sha256) return;
                const parsed = parseDocumentClean(loaded.content, path);
                if (parsed.okf.lifecycleStatus === "deprecated" || parsed.okf.trustTier === "human-reviewed" || parsed.okf.isContested) {
                  return;
                }
                let nextContent = upsertFrontmatterField(loaded.content, path, "status", "draft");
                if (parsed.fieldMap.updated !== undefined) {
                  nextContent = patchFrontmatterField(nextContent, "updated", new Date().toISOString());
                }
                if (nextContent === loaded.content) return;
                const res = await saveWorkspaceDocument({
                  path,
                  content: nextContent,
                  expected_sha256: loaded.sha256,
                  slug: targetWs.slug,
                  commit: true,
                  commit_message: `Mark ${friendlyPageTitle(path, nextContent)} as draft`,
                });
                invalidateDocLinkCaches();
                setGraphRefreshKey((k) => k + 1);
                const docKey = `${targetWs.slug ?? ""}/${path}`;
                if (isSameWs() && activeDocKeyRef.current === docKey) {
                  setDoc({ content: nextContent, sha256: res.sha256, writable: true });
                  if (!editingRef.current) setDraft(nextContent);
                }
                if (isSameWs()) {
                  const okfReq = ++okfRequestRef.current;
                  const nextOkf = await readWorkspaceOkfStatus(targetWs.slug ? { slug: targetWs.slug } : undefined).catch(() => null);
                  if (isSameWs() && nextOkf && okfReq === okfRequestRef.current) setOkfStatus(nextOkf);
                }
              } catch (err) {
                if (isSameWs()) setError(presentError(err).headline);
              } finally {
                setQuickVerifyingPath((prev) => (prev === path ? null : prev));
              }
            })();
          }}
          onQuickPatchCell={handleQuickPatchTableCell}
          onEnrichRow={handleEnrichTableRow}
          onOpenGraph={() => {
            const proceed = () => {
              setEditing(false);
              setFullPageReader(false);
              setSelectedPath(null);
              setActiveTab("graph");
            };
            if (!confirmDiscardDraft(proceed)) return;
            proceed();
          }}
          onOpenSync={() => {
            const proceed = () => {
              setEditing(false);
              setFullPageReader(false);
              setSelectedPath(null);
              setActiveTab("sync");
            };
            if (!confirmDiscardDraft(proceed)) return;
            proceed();
          }}
          onToggleDevView={() => switchLayoutMode("classic")}
          renderDocument={({ onOpenMobileSidebar, onSelectObject, activeObject }) => {
            const docCrumbs: BreadcrumbStep[] = [];
            if (selectedPath) {
              if (devView) {
                const segs = selectedPath.split("/").filter(Boolean);
                segs.forEach((seg, idx) => {
                  const isLast = idx === segs.length - 1;
                  const dirPath = segs.slice(0, idx + 1).join("/");
                  docCrumbs.push({
                    id: `path:${dirPath}`,
                    label: seg,
                    title: isLast ? selectedPath : dirPath,
                  });
                });
              } else {
                const groupLabel = openPageObjectMeta?.label ?? openPageCategory?.label;
                if (groupLabel) {
                  docCrumbs.push({
                    id: openPageEntityType ? `obj:${openPageEntityType}` : `cat:${openPageCategory?.id ?? "page"}`,
                    label: groupLabel,
                    onClick: openPageEntityType
                      ? () => onSelectObject(openPageEntityType as OkfObjectId)
                      : () => {
                          void exitFullPageReader();
                        },
                  });
                }
                docCrumbs.push({
                  id: `doc:${selectedPath}`,
                  label: openPageTitle || friendlyPageTitle(selectedPath),
                  title: openPageTitle || selectedPath,
                });
              }
            }
            return (
              <div
                className={`${okfWsStyles.surfaceWrap} ${styles.docEmbeddedSurface}`}
                data-testid="okf-document-view"
              >
                <header className={`${styles.topBar} ${styles.docEmbeddedTopBar}`}>
                  <div className={styles.topBarLeft}>
                    <button
                      type="button"
                      className={`${okfWsStyles.ghostBtn} ${okfWsStyles.mobileMenuBtn}`}
                      onClick={onOpenMobileSidebar}
                      aria-label="Open objects navigation"
                    >
                      <KnowledgeIcon name="sidebar" size={14} />
                    </button>

                    <button
                      type="button"
                      className={styles.backToObjectBtn}
                      aria-label={`Back to ${activeObject.label}`}
                      title={`Back to ${activeObject.label}`}
                      onClick={() => void exitFullPageReader()}
                      data-testid="knowledge-back-to-objects"
                    >
                      <KnowledgeIcon name="arrowLeft" size={13} />
                      <span>Back</span>
                    </button>

                    <span className={okfWsStyles.headDivider} aria-hidden="true" />

                    {(canGoBack || canGoForward) && (
                      <LucianGlidingTooltipGroup
                        className={styles.historyBtns}
                        placement="bottom"
                        testId="knowledge-history-tooltips"
                      >
                        <button
                          type="button"
                          className={styles.iconGhostBtn}
                          aria-label="Back in reading history"
                          data-u437-tip="Back"
                          data-u437-keys="Alt|←"
                          disabled={!canGoBack}
                          onClick={() => goHistory(-1)}
                        >
                          <KnowledgeIcon name="arrowLeft" size={13} />
                        </button>
                        <button
                          type="button"
                          className={styles.iconGhostBtn}
                          aria-label="Forward in reading history"
                          data-u437-tip="Forward"
                          data-u437-keys="Alt|→"
                          disabled={!canGoForward}
                          onClick={() => goHistory(1)}
                        >
                          <KnowledgeIcon name="chevronRight" size={13} />
                        </button>
                      </LucianGlidingTooltipGroup>
                    )}

                    <LucianBreadcrumb ariaLabel="Location" items={docCrumbs} />
                  </div>

                  <LucianGlidingTooltipGroup
                    className={styles.topBarActions}
                    placement="bottom"
                    testId="knowledge-action-tooltips"
                  >
                    <button
                      type="button"
                      className={`${styles.btn} ${copilotOpen ? styles.btnPrimary : ""}`}
                      aria-pressed={copilotOpen}
                      data-u437-tip={copilotOpen ? "Hide Ask Tina" : "Ask Tina about this page"}
                      onClick={() => setCopilotOpen((v) => !v)}
                    >
                      <TinaPetAvatar size={16} state="idle" animated={false} interactive={false} />
                      <span>Ask Tina</span>
                    </button>
                    {renderPageActionButtons()}
                  </LucianGlidingTooltipGroup>
                </header>
                <div className={styles.docPane}>{docReaderPane}</div>
              </div>
            );
          }}
          renderGraph={({ onOpenMobileSidebar }) => (
            <div className={okfWsStyles.surfaceWrap} data-testid="okf-graph-view">
              <div className={okfWsStyles.toolbar}>
                <div className={okfWsStyles.toolbarHead}>
                  <div className={okfWsStyles.toolbarTitleGroup}>
                    <button
                      type="button"
                      className={`${okfWsStyles.ghostBtn} ${okfWsStyles.mobileMenuBtn}`}
                      onClick={onOpenMobileSidebar}
                      aria-label="Open objects navigation"
                    >
                      <KnowledgeIcon name="sidebar" size={14} />
                    </button>
                    <span className={okfWsStyles.objectGlyph}>
                      <KnowledgeIcon name="graph" size={14} weight="duotone" />
                    </span>
                    <h2 className={okfWsStyles.objectTitle}>Graph</h2>
                  </div>
                  <div className={okfWsStyles.toolbarActions}>
                    <button
                      type="button"
                      className={`${okfWsStyles.ghostBtn} ${copilotOpen ? okfWsStyles.ghostBtnActive : ""}`}
                      aria-pressed={copilotOpen}
                      onClick={() => setCopilotOpen((v) => !v)}
                    >
                      <TinaPetAvatar size={16} state="idle" animated={false} interactive={false} />
                      <span>Ask Tina</span>
                    </button>
                    {!activeWs.readOnly && activeWs.kind !== "global" && (
                      <button
                        type="button"
                        className={okfWsStyles.primaryBtn}
                        onClick={() => {
                          setNewDocCustomEntityType(null);
                          setNewDocKind("project");
                          setNewDocOpen(true);
                        }}
                      >
                        <KnowledgeIcon name="plus" size={14} />
                        <span>New Page</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
              <div className={okfWsStyles.embeddedPane}>{graphPanel}</div>
            </div>
          )}
          renderSync={({ onOpenMobileSidebar }) => (
            <div className={okfWsStyles.surfaceWrap} data-testid="okf-sync-view">
              <div className={okfWsStyles.toolbar}>
                <div className={okfWsStyles.toolbarHead}>
                  <div className={okfWsStyles.toolbarTitleGroup}>
                    <button
                      type="button"
                      className={`${okfWsStyles.ghostBtn} ${okfWsStyles.mobileMenuBtn}`}
                      onClick={onOpenMobileSidebar}
                      aria-label="Open objects navigation"
                    >
                      <KnowledgeIcon name="sidebar" size={14} />
                    </button>
                    <span className={okfWsStyles.objectGlyph}>
                      <KnowledgeIcon name="settings" size={14} weight="duotone" />
                    </span>
                    <h2 className={okfWsStyles.objectTitle}>Activity &amp; Settings</h2>
                    <span className={okfWsStyles.headDivider} aria-hidden="true" />
                    <span className={okfWsStyles.sourceMeta}>{activeWs.name}</span>
                  </div>
                  <div className={okfWsStyles.toolbarActions}>
                    <button
                      type="button"
                      className={`${okfWsStyles.ghostBtn} ${copilotOpen ? okfWsStyles.ghostBtnActive : ""}`}
                      aria-pressed={copilotOpen}
                      onClick={() => setCopilotOpen((v) => !v)}
                    >
                      <TinaPetAvatar size={16} state="idle" animated={false} interactive={false} />
                      <span>Ask Tina</span>
                    </button>
                  </div>
                </div>
              </div>
              <div className={`${okfWsStyles.embeddedPane} ${okfWsStyles.embeddedPaneSync}`}>{syncPanel}</div>
            </div>
          )}
          renderMemoryInbox={({ onOpenMobileSidebar, onSelectObject }) => (
            <OkfMemoryInbox
              memoryData={memoryData}
              loading={memoryLoading}
              targetWorkspaceSlug={activeWs.slug}
              targetWorkspaceName={activeWs.name}
              targetWorkspaceIsShared={activeWs.kind === "shared"}
              targetWorkspaceWritable={!activeWs.readOnly && activeWs.kind !== "global"}
              onOpenMobileSidebar={onOpenMobileSidebar}
              onRefresh={refreshMemoryInbox}
              onPromoted={async (res) => {
                const startWs = activeTreeWorkspace.current;
                invalidateDocLinkCaches();
                setGraphRefreshKey((k) => k + 1);
                await refreshMemoryInbox();
                const targetSlug = res.workspace === "personal" ? undefined : startWs.slug;
                const [nextTree, nextOkf] = await Promise.all([
                  listWorkspaceTree(targetSlug ? { slug: targetSlug } : undefined).catch(() => null),
                  readWorkspaceOkfStatus(targetSlug ? { slug: targetSlug } : undefined).catch(() => null),
                ]);
                const curWs = activeTreeWorkspace.current;
                const stillSameWs =
                  curWs.id === startWs.id && curWs.slug === startWs.slug && curWs.slotSlug === startWs.slotSlug;
                const matchesActiveSpace =
                  stillSameWs && (res.workspace === "personal" ? curWs.kind === "personal" : curWs.slug === targetSlug);
                if (nextTree && matchesActiveSpace) {
                  setFiles(nextTree);
                }
                if (nextOkf && matchesActiveSpace) {
                  setOkfStatus(nextOkf);
                }
              }}
              onOpenPromotedDoc={(path, promotedToPersonalFallback) => {
                onSelectObject(inferEntityTypeFromPath(path));
                openPage(path, promotedToPersonalFallback ? "personal" : undefined);
              }}
            />
          )}
          renderDrawer={({ prevPath, nextPath, index, total, availableTags, records }) =>
            selectedPath && !isUploadedOrNonMarkdown(selectedPath) ? (
              <OkfRecordDrawer
                path={selectedPath}
                slug={activeWs.slug}
                content={doc?.content ?? null}
                loading={docLoading}
                writable={Boolean(doc?.writable) && !activeWs.readOnly && activeWs.kind !== "global"}
                editing={editing}
                draft={draft}
                saveBusy={busy}
                verifyBusy={verifyingCurrentDoc}
                propertyBusy={patchingCurrentProperty}
                devView={devView}
                commitOnSave={commitOnSave}
                commitMsg={commitMsg}
                files={files}
                availableTags={availableTags}
                mentionRecords={records}
                backlinks={backlinks}
                backlinksLoading={backlinksLoading}
                meetingLookup={meetingMetaById}
                prevPath={prevPath}
                nextPath={nextPath}
                recordIndex={index}
                recordTotal={total}
                resolveTitle={libraryPageTitle}
                onDraftChange={setDraft}
                onCommitOnSaveChange={setCommitOnSave}
                onCommitMsgChange={setCommitMsg}
                onStartEdit={() => {
                  if (doc) {
                    setDraft(doc.content);
                    setEditing(true);
                  }
                }}
                onSaveEdit={() => void handleSaveDoc()}
                onCancelEdit={() => {
                  setEditing(false);
                  if (doc) setDraft(doc.content);
                }}
                onVerify={() => void handleVerifyDoc()}
                onRenameTitle={handleRenameCurrentDocTitle}
                onPatchProperty={handlePatchDrawerProperty}
                onOpenSupersede={openSupersedeDialog}
                onExpandFullPage={() => setFullPageReader(true)}
                onClose={() => {
                  const proceed = () => {
                    setEditing(false);
                    setSelectedPath(null);
                  };
                  if (!confirmDiscardDraft(proceed)) return;
                  proceed();
                }}
                onNavigateDoc={handleDocNavigate}
                onStepRecord={(next) => openPage(next)}
                onAskTina={(prompt) => {
                  setCopilotSeedPrompt(prompt);
                  setCopilotOpen(true);
                }}
              />
            ) : undefined
          }
        />
      ) : (
        <>
      {/* ── Left Notion-Style Library Sidebar ── */}
      <aside className={`${styles.rail} ${mobileRailOpen ? styles.railOpen : ""}`} aria-label="Knowledge library">
        {/* #037 Spring Space Switcher Menu */}
        <div className={styles.railTop}>
          <LucianSpaceSwitcher
            open={wsMenuOpen}
            onOpenChange={(next) => {
              setWsMenuOpen(next);
              if (next) setPageMenuOpen(false);
            }}
            activeName={activeWs?.name || "My Space"}
            activeMeta={activeWs?.roleLabel || "Private"}
            activeKind={activeWs?.kind || "personal"}
            activeId={activeWs?.id || "personal"}
            triggerIcon={
              activeWs?.kind === "global" ? (
                <KnowledgeIcon name="books" size={14} weight="duotone" />
              ) : activeWs?.kind === "shared" ? (
                <KnowledgeIcon name={resolveKnowledgeSpaceIconName(activeWs.name)} size={14} weight="duotone" />
              ) : (
                <KnowledgeIcon name="layers" size={14} weight="duotone" />
              )
            }
            sections={spaceSwitcherSections}
          />

          {/* Single Unified Smart Search */}
          <form
            className={styles.searchForm}
            onSubmit={(e) => {
              e.preventDefault();
              void executeContentSearch();
            }}
          >
            <div className={styles.searchBox}>
              <KnowledgeIcon name="search" size={13} />
              <input
                type="search"
                aria-label="Search knowledge"
                placeholder="Search pages & content…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setSearchQuery("")}
                >
                  <KnowledgeIcon name="close" size={12} />
                </button>
              )}
            </div>
            {isSearching && (
              <label className={styles.searchScopeToggle}>
                <input
                  type="checkbox"
                  checked={searchAllSpaces}
                  onChange={(e) => setSearchAllSpaces(e.target.checked)}
                />
                <span>Search all spaces</span>
              </label>
            )}
          </form>

          {/* Primary Actions Row */}
          {!overview && !activeWs.readOnly && (
            <div className={styles.railPrimaryActions}>
              <LucianMorphingNewMenu
                label="New page"
                align="left"
                compact
                items={morphingNewActions}
                onBeforeOpen={() => {
                  setWsMenuOpen(false);
                  setPageMenuOpen(false);
                }}
                testId="knowledge-rail-new-menu"
              />
              <button
                type="button"
                className={styles.btn}
                title="Upload files (or drag and drop anywhere)"
                aria-label="Upload file"
                onClick={() => fileInputRef.current?.click()}
              >
                <KnowledgeIcon name="upload" size={13} />
              </button>
            </div>
          )}
        </div>

        {/* Navigation & Library Tree */}
        <ScrollArea
          orientation="vertical"
          className={styles.treeWrap}
          viewportClassName={styles.treeWrapViewport}
        >
          {isSearching ? (
            <div className={styles.searchResultsWrap}>
              {titleMatches.length > 0 && (
                <>
                  <div className={styles.railGroupTitle}>Matching pages</div>
                  {titleMatches.map((path) => {
                    const cat = CATEGORY_BY_ID[categorizePath(path)];
                    return (
                      <button
                        key={`title:${path}`}
                        type="button"
                        className={styles.treeRow}
                        onClick={() => openPage(path)}
                      >
                        <KnowledgeIcon name={cat.icon} size={13} />
                        <span className={styles.treeLabel}>{libraryPageTitle(path)}</span>
                        <span className={styles.treeCount}>{cat.singular}</span>
                      </button>
                    );
                  })}
                </>
              )}

              <div className={styles.railGroupTitle} style={{ marginTop: titleMatches.length ? 10 : 0 }}>
                {searchingContent ? "Searching inside pages…" : `Inside pages (${contentHits.length})`}
              </div>
              {contentHits.map((hit) => (
                <button
                  key={`${hit.wsId}:${hit.path}:${hit.line}`}
                  type="button"
                  className={styles.searchHit}
                  onClick={() => openPage(hit.path, hit.wsId)}
                >
                  <span className={styles.searchHitMeta}>
                    <span className={styles.treeLabel}>
                      {searchAllSpaces ? `${hit.wsName} · ${friendlyPageTitle(hit.path)}` : libraryPageTitle(hit.path)}
                    </span>
                    {devView && <span>L{hit.line}</span>}
                  </span>
                  <span className={styles.searchHitText}>{hit.text}</span>
                </button>
              ))}
              {!searchingContent && titleMatches.length === 0 && contentHits.length === 0 && (
                <p className={styles.cardSub} style={{ padding: "8px 6px" }}>
                  No pages or text matched “{searchQuery.trim()}”.
                </p>
              )}
            </div>
          ) : (
            <>
              {/* Top Space Views */}
              <div className={styles.railQuickNav}>
                <button
                  type="button"
                  className={`${styles.treeRow} ${activeTab === "documents" && !selectedPath ? styles.treeRowActive : ""}`}
                  onClick={() => {
                    if (!confirmDiscardDraft()) return;
                    setActiveTab("documents");
                    setSelectedPath(null);
                    setEditing(false);
                    setMobileRailOpen(false);
                  }}
                >
                  <KnowledgeIcon name="home" size={14} active={activeTab === "documents" && !selectedPath} />
                  <span className={styles.treeLabel}>Overview</span>
                </button>
                <button
                  type="button"
                  className={`${styles.treeRow} ${activeTab === "graph" ? styles.treeRowActive : ""}`}
                  onClick={() => {
                    if (!confirmDiscardDraft()) return;
                    setActiveTab("graph");
                    setMobileRailOpen(false);
                  }}
                >
                  <KnowledgeIcon name="graph" size={14} active={activeTab === "graph"} />
                  <span className={styles.treeLabel}>Graph</span>
                  {mappablePageCount > 0 && <span className={styles.treeCount}>{mappablePageCount}</span>}
                </button>
              </div>

              <div className={styles.railDivider} />

              {okfStatus &&
                (okfStatus.counts.needs_review > 0 ||
                  okfStatus.counts.stale > 0 ||
                  okfStatus.counts.deprecated > 0 ||
                  okfFilter !== "all") && (
                  <div className={styles.okfFilterRow} role="group" aria-label="Knowledge review filters">
                    <button
                      type="button"
                      className={`${styles.chip} ${okfFilter === "all" ? styles.chipActive : ""}`}
                      aria-pressed={okfFilter === "all"}
                      onClick={() => setOkfFilter("all")}
                    >
                      All
                    </button>
                    {(okfStatus.counts.needs_review > 0 || okfFilter === "needs_review") && (
                      <button
                        type="button"
                        className={`${styles.chip} ${okfFilter === "needs_review" ? styles.chipActive : ""}`}
                        aria-pressed={okfFilter === "needs_review"}
                        onClick={() => setOkfFilter(okfFilter === "needs_review" ? "all" : "needs_review")}
                      >
                        Needs review ({okfStatus.counts.needs_review})
                      </button>
                    )}
                    {(okfStatus.counts.stale > 0 || okfFilter === "stale") && (
                      <button
                        type="button"
                        className={`${styles.chip} ${okfFilter === "stale" ? styles.chipActive : ""}`}
                        aria-pressed={okfFilter === "stale"}
                        onClick={() => setOkfFilter(okfFilter === "stale" ? "all" : "stale")}
                      >
                        Stale ({okfStatus.counts.stale})
                      </button>
                    )}
                    {(okfStatus.counts.deprecated > 0 || okfFilter === "deprecated") && (
                      <button
                        type="button"
                        className={`${styles.chip} ${okfFilter === "deprecated" ? styles.chipActive : ""}`}
                        aria-pressed={okfFilter === "deprecated"}
                        onClick={() => setOkfFilter(okfFilter === "deprecated" ? "all" : "deprecated")}
                      >
                        Deprecated ({okfStatus.counts.deprecated})
                      </button>
                    )}
                  </div>
                )}

              {treeLoading || wsLoading ? (
                <div style={{ padding: "6px 4px" }}>
                  <LucianSkeletonList count={4} variant="session" label="Loading navigation…" />
                </div>
              ) : devView ? (
                <>
                  <div className={styles.railGroupTitle}>
                    <span>
                      {okfFilter !== "all"
                        ? `Raw files (${devFilteredFiles.length} / ${files.length})`
                        : `Raw files (${files.length})`}
                    </span>
                    <span className={styles.devPill}>Dev</span>
                  </div>
                  {rawUiTreeNodes.length ? (
                    <TreeView
                      key="dev-file-tree"
                      nodes={rawUiTreeNodes}
                      expandedIds={expandedDirIds}
                      onExpandedChange={handleExpandedDirsChange}
                      selectedId={activeTab === "documents" ? selectedPath : null}
                      onSelect={handleTreeSelect}
                      embedded
                      compact
                      aria-label="Raw workspace files"
                    />
                  ) : okfFilter !== "all" ? (
                    <div style={{ padding: "8px 6px" }}>
                      <p className={styles.cardSub} style={{ marginBottom: 6 }}>
                        No pages match this review filter.
                      </p>
                      <button type="button" className={styles.tinyBtn} onClick={() => setOkfFilter("all")}>
                        Show all pages
                      </button>
                    </div>
                  ) : (
                    <p className={styles.cardSub} style={{ padding: "8px 6px" }}>
                      No files in this space.
                    </p>
                  )}
                </>
              ) : categoryTreeNodes.length > 0 ? (
                <TreeView
                  key="library-category-tree"
                  nodes={categoryTreeNodes}
                  expandedIds={expandedCategoryIds}
                  onExpandedChange={handleExpandedCategoriesChange}
                  selectedId={activeTab === "documents" ? selectedPath : null}
                  onSelect={handleTreeSelect}
                  embedded
                  compact
                  aria-label="Knowledge library"
                />
              ) : okfFilter !== "all" ? (
                <div style={{ padding: "10px 8px" }}>
                  <p className={styles.cardSub} style={{ marginBottom: 6 }}>
                    No pages match this review filter.
                  </p>
                  <button type="button" className={styles.tinyBtn} onClick={() => setOkfFilter("all")}>
                    Show all pages
                  </button>
                </div>
              ) : (
                <p className={styles.cardSub} style={{ padding: "10px 8px" }}>
                  No pages yet. Click “New page” to get started.
                </p>
              )}
            </>
          )}
        </ScrollArea>

        {/* Pinned Sidebar Footer: Activity & Settings + Subtle Developer View Switch */}
        <div className={styles.railFooter}>
          <button
            type="button"
            className={`${styles.treeRow} ${activeTab === "sync" ? styles.treeRowActive : ""}`}
            onClick={() => {
              if (!confirmDiscardDraft()) return;
              setActiveTab("sync");
              setMobileRailOpen(false);
            }}
          >
            <KnowledgeIcon name="settings" size={14} active={activeTab === "sync"} />
            <span className={styles.treeLabel}>Activity &amp; Settings</span>
          </button>

          <LucianSwitch
            checked={devView}
            onChange={toggleDevView}
            className={styles.devSwitchRow}
            title="Show raw file paths, Markdown/YAML, and Git details"
            label={
              <span className={styles.devSwitchLabel}>
                <KnowledgeIcon name="fileTree" size={12} active={devView} />
                <span>Developer view</span>
              </span>
            }
          />
        </div>
      </aside>

      {/* ── Main Content Stage (Single Clean Top Bar!) ── */}
      <section className={styles.main}>
        <header className={styles.topBar}>
          <div className={styles.topBarLeft}>
            <button
              type="button"
              className={styles.mobileRailBtn}
              aria-label="Toggle library sidebar"
              onClick={() => setMobileRailOpen((v) => !v)}
            >
              <KnowledgeIcon name="sidebar" size={15} />
            </button>

            <LucianGlidingTooltipGroup
              className={styles.historyBtns}
              placement="bottom"
              testId="knowledge-history-tooltips"
            >
              <button
                type="button"
                className={styles.iconGhostBtn}
                aria-label="Back in reading history"
                data-u437-tip="Back"
                data-u437-keys="Alt|←"
                disabled={!canGoBack}
                onClick={() => goHistory(-1)}
              >
                <KnowledgeIcon name="arrowLeft" size={13} />
              </button>
              <button
                type="button"
                className={styles.iconGhostBtn}
                aria-label="Forward in reading history"
                data-u437-tip="Forward"
                data-u437-keys="Alt|→"
                disabled={!canGoForward}
                onClick={() => goHistory(1)}
              >
                <KnowledgeIcon name="chevronRight" size={13} />
              </button>
            </LucianGlidingTooltipGroup>

            <LucianBreadcrumb ariaLabel="Location" items={breadcrumbSteps} />
          </div>

          <LucianGlidingTooltipGroup
            className={styles.topBarActions}
            placement="bottom"
            testId="knowledge-action-tooltips"
          >
            <button
              type="button"
              className={styles.btn}
              data-u437-tip="Switch to Twenty-style Object Workspace"
              onClick={() => switchLayoutMode("objects")}
              data-testid="knowledge-back-to-objects"
            >
              <KnowledgeIcon name="layers" size={14} />
              <span>Objects</span>
            </button>

            <button
              type="button"
              className={`${styles.btn} ${copilotOpen ? styles.btnPrimary : ""}`}
              aria-pressed={copilotOpen}
              data-u437-tip={copilotOpen ? "Hide Ask Tina" : "Ask Tina about this space"}
              onClick={() => setCopilotOpen((v) => !v)}
            >
              <TinaPetAvatar size={16} state="idle" animated={false} interactive={false} />
              <span>Ask Tina</span>
            </button>

            {renderPageActionButtons()}
          </LucianGlidingTooltipGroup>
        </header>

        {(error || notice || pendingDiscardAction) && (
          <div className={styles.bannerRow} data-testid="classic-workspace-banners">
            {pendingDiscardAction && (
              <div role="alertdialog" aria-label="Confirm discarding unsaved draft" className={styles.discardConfirmBar}>
                <ConfirmMorph
                  label="Discard changes"
                  prompt="You have unsaved changes. Discard them?"
                  confirmLabel="Discard"
                  cancelLabel="Keep editing"
                  tone="danger"
                  state="confirming"
                  confirmTimeout={0}
                  cancelOnOutsidePress={false}
                  onConfirm={handleConfirmDiscardDraft}
                  onCancel={() => setPendingDiscardAction(null)}
                  onStateChange={(next) => {
                    if (next === "idle") setPendingDiscardAction(null);
                  }}
                  confirmTestId="knowledge-discard-confirm"
                />
              </div>
            )}
            {error && (
              <div role="alert" data-tone="danger" className={`${styles.alert} ${styles.alertDanger}`}>
                <span className={styles.alertLeadIcon} aria-hidden="true">
                  <KnowledgeIcon name="alertTriangle" size={14} />
                </span>
                <span className={styles.alertText}>{error}</span>
                <button
                  type="button"
                  className={styles.alertDismiss}
                  onClick={() => setError(null)}
                  aria-label="Dismiss error"
                >
                  <KnowledgeIcon name="close" size={13} />
                </button>
              </div>
            )}
            {notice && (
              <div
                role="status"
                data-tone={notice.tone}
                className={`${styles.alert} ${
                  notice.tone === "warn"
                    ? styles.alertWarn
                    : notice.tone === "info"
                      ? styles.alertInfo
                      : styles.alertSuccess
                }`}
              >
                <span className={styles.alertLeadIcon} aria-hidden="true">
                  <KnowledgeIcon
                    name={notice.tone === "warn" ? "alertTriangle" : notice.tone === "info" ? "info" : "check"}
                    size={14}
                  />
                </span>
                <span className={styles.alertText}>{notice.message}</span>
                <button
                  type="button"
                  className={styles.alertDismiss}
                  onClick={() => setNotice(null)}
                  aria-label="Dismiss notice"
                >
                  <KnowledgeIcon name="close" size={13} />
                </button>
              </div>
            )}
          </div>
        )}

        {/* ── VIEW 1: LIBRARY OVERVIEW OR PAGE READER / EDITOR ── */}
        {activeTab === "documents" && (
          <div className={styles.docPane}>
            {!selectedPath ? (
              <ScrollArea
                orientation="vertical"
                className={styles.docScrollWrap}
                viewportRef={overviewScrollRef}
                viewportClassName={styles.docScroll}
                overlaySlot={<ScrollFade progress={overviewFadeProgress} />}
                onScroll={syncOverviewScrollFade}
              >
                <div className={styles.overviewWrap}>
                  <header className={styles.overviewHero}>
                    <div>
                      <h1 className={styles.overviewTitle}>{activeWs.name}</h1>
                      <p className={styles.overviewSub}>{(!libraryLoading && purpose) || "Documents and notes from your meetings."}</p>
                    </div>
                    {!activeWs.readOnly && (
                      <div className={styles.libraryActions}>
                        <button type="button" className={styles.btn} onClick={() => fileInputRef.current?.click()}>
                          <KnowledgeIcon name="upload" size={14} /> Upload file
                        </button>
                        <LucianMorphingNewMenu
                          label="New page"
                          align="right"
                          items={morphingNewActions}
                          onBeforeOpen={() => {
                            setWsMenuOpen(false);
                            setPageMenuOpen(false);
                          }}
                          testId="knowledge-hero-new-menu"
                        />
                      </div>
                    )}
                  </header>

                  {okfStatus?.needs_bundle_upgrade && okfStatus.writable && !activeWs.readOnly && (
                    <div className={styles.okfUpgradeBanner} role="region" aria-label="Upgrade knowledge graph">
                      <div>
                        <strong>Upgrade Knowledge Graph to OKF v0.3</strong>
                        <span>
                          Add <code>okf_version: &quot;0.3&quot;</code> metadata to <code>kg/index.md</code> so
                          external OKF tools and verification workflows recognize this space.
                        </span>
                      </div>
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnPrimary}`}
                        disabled={upgradingCurrentBundle}
                        onClick={() => void handleUpgradeOkfBundle()}
                      >
                        {upgradingCurrentBundle ? "Upgrading…" : "Upgrade to OKF v0.3"}
                      </button>
                    </div>
                  )}

                  {featuredPath && (() => {
                    const hasVerifiedSources = Boolean(featuredSource?.meeting && featuredSource.answer);
                    return (
                    <section
                      className={`${styles.featuredMeeting} ${!hasVerifiedSources ? styles.featuredMeetingCompact : ""}`}
                      aria-labelledby="knowledge-featured-title"
                    >
                      <div className={styles.featuredCopy}>
                        <h2 id="knowledge-featured-title">{featuredTitle}</h2>
                        <p>
                          <KnowledgeIcon name="video" size={15} />
                          {meetingTitles.get(featuredSource?.meeting ?? "") || "Meeting note"}
                        </p>
                        <button type="button" className={styles.knowledgeLink} onClick={() => openPage(featuredPath)}>
                          Open meeting note
                        </button>
                      </div>
                      {hasVerifiedSources && (
                        <div className={styles.featuredSources}>
                          <h3>Transcript sources</h3>
                          <MeetingSourceList key={featuredPath} meeting={featuredSource!.meeting!} check={checkedSource} limit={3} />
                        </div>
                      )}
                    </section>
                    );
                  })()}

                  <section className={styles.overviewSection} aria-labelledby="knowledge-library-title">
                    <div className={styles.overviewSectionHead}>
                      <h2 id="knowledge-library-title">Documents</h2>
                      <button type="button" className={styles.btn} aria-pressed={meetingNotesOnly}
                        onClick={() => { setMeetingNotesOnly(!meetingNotesOnly); setLibraryLimit(24); }}>Meeting notes</button>
                    </div>
                    {libraryLoading ? (
                      <LucianSkeletonList count={4} variant="row" label="Loading library…" />
                    ) : error && !userVisibleFiles.length ? (
                      <button type="button" className={styles.btn} onClick={() => void loadTreeAndMeta(activeWs)}>
                        Retry loading documents
                      </button>
                    ) : libraryRows.length ? (
                      <>
                        <table className={styles.libraryTable}>
                          <thead><tr><th scope="col">Name</th><th scope="col">Type</th><th scope="col">Source meeting</th></tr></thead>
                          <tbody>
                            {libraryRows.slice(0, libraryLimit).map(({ path, wsId, wsName }) => {
                              const local = wsId === activeWs.id;
                              const category = CATEGORY_BY_ID[categorizePath(path)];
                              const docContent = local && path === featuredPath ? featuredContent : undefined;
                              const reference = meetingWikiReference(path, docContent);
                              const cachedMeetingId = local
                                ? resolvedMeetingIds[titleCacheKey(activeWs.id, activeWs.slug, path)]
                                : undefined;
                              const sourceMeetingId =
                                reference.meeting ?? cachedMeetingId ?? inferSourceMeetingId(path, docContent);
                              const sourceTitle = sourceMeetingId
                                ? meetingTitles.get(sourceMeetingId) || `Meeting #${sourceMeetingId}`
                                : null;
                              const okfItem = local ? okfItemByPath.get(path) : undefined;
                              const statusChip = okfItem?.lifecycle_status === "deprecated"
                                ? { label: "Deprecated", cls: styles.okfPillMuted }
                                : okfItem?.stale
                                  ? { label: "Stale", cls: styles.okfPillWarn }
                                  : okfItem?.needs_review
                                    ? { label: "Needs review", cls: styles.okfPillWarn }
                                    : null;
                              return (
                                <tr key={`${wsId}:${path}`}>
                                  <td>
                                    <button type="button" className={styles.libraryDocument} onClick={() => openPage(path, wsId)}>
                                      <KnowledgeIcon name={category.icon} size={15} />
                                      <span>{local ? libraryPageTitle(path) : `${friendlyPageTitle(path)} in ${wsName}`}</span>
                                    </button>
                                    {devView && <span className={styles.devPathLine}>{path}</span>}
                                  </td>
                                  <td>
                                    <span className={styles.libraryTypeCell}>
                                      <span>{category.singular}</span>
                                      {statusChip && <span className={statusChip.cls}>{statusChip.label}</span>}
                                    </span>
                                  </td>
                                  <td>{sourceTitle || "—"}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                        {libraryRows.length > libraryLimit && (
                          <button type="button" className={styles.btn}
                            onClick={() => setLibraryLimit(libraryLimit + 24)}>Show more documents</button>
                        )}
                      </>
                    ) : !searchingContent && !query && !meetingNotesOnly && !activeWs.readOnly ? (
                      <div className={styles.emptyLibraryWrap}>
                        <LucianEmptyState
                          title="This space is empty"
                          doneTitle="Opening new page…"
                          description="Start with a page or upload files so Tina can organize notes and cite them."
                          actionLabel="Create first page"
                          onAction={() => {
                            setNewDocKind("wiki");
                            setNewDocOpen(true);
                          }}
                          secondaryLabel="Upload a file"
                          onSecondaryAction={() => fileInputRef.current?.click()}
                          testId="knowledge-empty-state"
                        />
                      </div>
                    ) : (
                      <p className={styles.sourceHint} role="status">
                        {searchingContent ? "Searching inside pages…"
                          : query ? "No documents match your search."
                          : meetingNotesOnly ? "No meeting notes in this space."
                          : "There are no documents in this space yet."}
                      </p>
                    )}
                  </section>

                  <div className={styles.libraryFooter}>
                    {activeWs.kind !== "global" && (
                      <>
                        <button type="button" className={styles.btn} onClick={() => setActiveTab("sync")}>
                          <KnowledgeIcon name="sliders" size={13} /> Space settings
                        </button>
                        <button type="button" className={styles.btn} disabled={busy}
                          onClick={() => handleToggleMount(activeWs)}
                          title="Choose whether Tina can read and cite pages from this space">
                          {activeWs.mounted ? "Tina can read this space" : "Tina access paused"}
                        </button>
                      </>
                    )}
                    {hasGlobal && activeWs.kind !== "global" && (
                      <button type="button" className={styles.btn}
                        onClick={() => { setSelectedWsId("global"); setSelectedPath(null); }}>
                        Templates &amp; Guides
                      </button>
                    )}
                  </div>
                </div>
              </ScrollArea>
            ) : activeWs ? (
              <OkfEntityPreviewProvider
                workspaceKey={`${activeWs.id}:${activeWs.slug ?? ""}`}
                slug={activeWs.slug}
                records={classicPreviewRecords}
                activeRecordPath={selectedPath}
                cacheVersion={graphRefreshKey}
                onOpenRecord={(p) => openPage(p)}
              >
                {docReaderPane}
              </OkfEntityPreviewProvider>
            ) : (
              docReaderPane
            )}
          </div>
        )}

        {/* ── VIEW 2: CONNECTIONS MAP ── */}
        {graphPanel}

        {/* ── VIEW 3: ACTIVITY & SETTINGS ── */}
        {syncPanel}
      </section>
        </>
      )}

      {/* ── Reversible Action Undo Toast (Cmd/Ctrl+Z) ── */}
      <OkfUndoToast
        batch={undoBatch}
        onUndo={handleUndoBatch}
        onDismiss={() => setUndoBatch(null)}
      />

      {/* ── #075 Floating Per-File Upload Progress Panel ── */}
      <LucianUploadProgressPanel
        items={uploadTasks}
        onRetry={(id) => void handleRetryUpload(id)}
        onDismiss={() => {
          setUploadPanelHovered(false);
          setUploadTasks([]);
        }}
        onHoverChange={setUploadPanelHovered}
      />

      {/* ── Right Docked Inline Ask Tina AI Side Panel ── */}
      {activeWs && (
        <KnowledgeCopilotDrawer
          open={copilotOpen}
          workspaceName={activeWs.name}
          slug={activeWs.slug}
          docPath={selectedPath}
          docTitle={openPageTitle}
          docContent={doc?.content ?? null}
          selectionContext={copilotSelection}
          onClearSelectionContext={() => setCopilotSelection(null)}
          onApplyProposedEdit={
            doc?.writable && !activeWs.readOnly && activeWs.kind !== "global" && !editing
              ? handleApplyAiDocumentSlice
              : undefined
          }
          onUndoProposedEdit={
            doc?.writable && !activeWs.readOnly && activeWs.kind !== "global"
              ? handleUndoAiDocumentContent
              : undefined
          }
          isReadOnly={activeWs.readOnly}
          devView={devView}
          initialPrompt={copilotSeedPrompt}
          onConsumeInitialPrompt={() => setCopilotSeedPrompt(null)}
          onClose={() => setCopilotOpen(false)}
          onWorkspaceMutated={handleWorkspaceMutated}
          onOpenFullAsk={(prompt) => onAskTina(prompt, "draft")}
        />
      )}

      {/* ── Modal 1: Create New Page ── */}
      {newDocOpen && (() => {
        const activeCard = NEW_PAGE_CARDS.find((c) => c.kind === newDocKind) ?? NEW_PAGE_CARDS[NEW_PAGE_CARDS.length - 1];
        const quickFields = newDocCustomEntityType
          ? CUSTOM_OBJECT_QUICK_FIELDS
          : NEW_DOC_QUICK_FIELDS[newDocKind] ?? [];
        const customLabel = newDocCustomEntityType ? humanizeSlug(newDocCustomEntityType) : null;
        return (
          <div
            className={styles.modalBackdrop}
            role="dialog"
            aria-modal="true"
            aria-label="Create new page"
            onClick={() => setNewDocOpen(false)}
          >
            <form
              className={`${styles.modalCard} ${styles.modalCardNewPage}`}
              onClick={(e) => e.stopPropagation()}
              onSubmit={handleCreateDoc}
            >
              <ScrollArea className={styles.modalCardScroll} contentClassName={styles.modalCardContent}>
                <div className={styles.modalHeaderRow}>
                  <div className={styles.modalHeaderLead}>
                    <span className={styles.modalHeaderIcon} aria-hidden="true">
                      <KnowledgeIcon
                        name={newDocCustomEntityType ? "folder" : activeCard.icon}
                        size={15}
                        weight="duotone"
                      />
                    </span>
                    <div className={styles.modalHeaderText}>
                      <h3 className={styles.modalTitle}>
                        {customLabel ? `New ${customLabel}` : `New ${activeCard.title}`}
                      </h3>
                      <p className={styles.modalSubtitle}>
                        {customLabel
                          ? `Add a ${customLabel.toLowerCase()} record to ${activeWs?.name || "this space"}.`
                          : activeCard.desc}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    className={styles.modalCloseBtn}
                    aria-label="Close dialog"
                    onClick={() => setNewDocOpen(false)}
                  >
                    <KnowledgeIcon name="close" size={14} />
                  </button>
                </div>

                {!newDocCustomEntityType && (
                  <div
                    className={styles.templateChipGrid}
                    role="group"
                    aria-label="Page type"
                    data-testid="knowledge-new-page-types"
                  >
                    {NEW_PAGE_CARDS.map((card) => {
                      const isActive = newDocKind === card.kind;
                      return (
                        <button
                          key={card.kind}
                          type="button"
                          aria-pressed={isActive}
                          className={`${styles.templateCard} ${isActive ? styles.templateCardActive : ""}`}
                          data-testid={`knowledge-new-kind-${card.kind}`}
                          onClick={() => {
                            setNewDocKind(card.kind);
                            setNewDocFields({});
                            setNewDocError(null);
                          }}
                        >
                          <KnowledgeIcon name={card.icon} size={13} active={isActive} />
                          <span className={styles.templateCardTitle}>{card.title}</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className={styles.newDocTitleField}>
                  <input
                    type="text"
                    className={`${styles.input} ${styles.newDocTitleInput}`}
                    placeholder={
                      customLabel
                        ? `${customLabel} name`
                        : activeCard.placeholder
                    }
                    aria-label="Page title"
                    value={newDocTitle}
                    onChange={(e) => {
                      setNewDocTitle(e.target.value);
                      setNewDocError(null);
                    }}
                    autoFocus
                  />
                </div>

                {quickFields.length > 0 && (
                  <div className={styles.newDocQuickSection} data-testid="knowledge-new-quick-fields">
                    <div className={styles.newDocQuickHeading}>Optional details</div>
                    <div className={styles.newDocQuickGrid}>
                      {quickFields.map((field) => {
                        const fieldId = `new-doc-field-${field.key}`;
                        const val = newDocFields[field.key] ?? "";
                        return (
                          <label key={field.key} htmlFor={fieldId} className={styles.newDocField}>
                            <span className={styles.newDocFieldLabel}>{field.label}</span>
                            {field.kind === "select" ? (
                              <select
                                id={fieldId}
                                className={`${styles.input} ${styles.newDocFieldInput}`}
                                value={val}
                                onChange={(e) =>
                                  setNewDocFields((prev) => ({ ...prev, [field.key]: e.target.value }))
                                }
                                data-testid={`knowledge-new-field-${field.key}`}
                              >
                                <option value="">None</option>
                                {(field.options ?? []).map((opt) => (
                                  <option key={opt} value={opt}>
                                    {humanizeSlug(opt)}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <input
                                id={fieldId}
                                type={field.kind}
                                className={`${styles.input} ${styles.newDocFieldInput}`}
                                placeholder={field.placeholder}
                                value={val}
                                onChange={(e) =>
                                  setNewDocFields((prev) => ({ ...prev, [field.key]: e.target.value }))
                                }
                                data-testid={`knowledge-new-field-${field.key}`}
                              />
                            )}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                {devView && (
                  <input
                    type="text"
                    className={styles.input}
                    placeholder={buildNewPageTemplate(newDocKind, newDocTitle || "untitled", newDocCustomEntityType).path}
                    aria-label="Custom file path"
                    value={newDocCustomPath}
                    onChange={(e) => {
                      setNewDocCustomPath(e.target.value);
                      setNewDocError(null);
                    }}
                  />
                )}

                {newDocError && (
                  <div className={`${styles.alert} ${styles.alertDanger}`} role="alert">
                    <span>{newDocError}</span>
                  </div>
                )}

                <div className={styles.newDocFooter}>
                  <span className={styles.newDocFooterHint}>
                    Saved to {activeWs?.name || "My Space"}
                  </span>
                  <div className={styles.inlineForm}>
                    <button type="button" className={styles.btn} onClick={() => setNewDocOpen(false)}>
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className={`${styles.btn} ${styles.btnPrimary}`}
                      disabled={busy || !newDocTitle.trim()}
                    >
                      {busy ? "Creating…" : "Create page"}
                    </button>
                  </div>
                </div>
              </ScrollArea>
            </form>
          </div>
        );
      })()}

      {/* ── Modal 2: Rename or Move Page ── */}
      {moveOpen && selectedPath && (
        <div
          className={styles.modalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label="Rename or move page"
          onClick={() => setMoveOpen(false)}
        >
          <div className={styles.modalCard} onClick={(e) => e.stopPropagation()}>
            <ScrollArea className={styles.modalCardScroll} contentClassName={styles.modalCardContent}>
            <h3 className={styles.modalTitle}>Rename or move page</h3>
            {devView ? (
              <>
                <p className={styles.cardSub}>Current path: {selectedPath}</p>
                <input
                  type="text"
                  className={styles.input}
                  aria-label="Destination path"
                  value={moveDest}
                  onChange={(e) => {
                    setMoveDest(e.target.value);
                    setMovePreview(null);
                  }}
                />
              </>
            ) : (
              <>
                <label className={styles.fieldLabel}>
                  <span>Page name</span>
                  <input
                    type="text"
                    className={styles.input}
                    aria-label="New page name"
                    value={moveName}
                    onChange={(e) => {
                      setMoveName(e.target.value);
                      setMovePreview(null);
                    }}
                    autoFocus
                  />
                </label>
                <label className={styles.fieldLabel}>
                  <span>Section</span>
                  <select
                    className={styles.input}
                    aria-label="Destination section"
                    value={moveSection}
                    onChange={(e) => {
                      setMoveSection(e.target.value as "wiki" | "notes" | "project" | "person" | "task");
                      setMovePreview(null);
                    }}
                  >
                    <option value="wiki">Pages &amp; Notes</option>
                    <option value="notes">Quick Notes</option>
                    <option value="project">Projects</option>
                    <option value="person">People</option>
                    <option value="task">Tasks</option>
                  </select>
                </label>
              </>
            )}

            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={moveUpdateLinks}
                onChange={(e) => {
                  setMoveUpdateLinks(e.target.checked);
                  setMovePreview(null);
                }}
              />
              <span>Automatically update links from other pages</span>
            </label>

            {devView && movePreview && (
              <div className={styles.card} style={{ padding: "10px 12px" }}>
                <span className={styles.cardSub}>
                  Preview ready: {movePreview.changes.length} file(s) will have links updated.
                </span>
                {movePreview.warnings.map((w, i) => (
                  <span key={i} style={{ fontSize: 12, color: "var(--tw-danger)" }}>
                    {w}
                  </span>
                ))}
              </div>
            )}

            {moveError && (
              <div className={`${styles.alert} ${styles.alertDanger}`} role="alert">
                <span>{moveError}</span>
              </div>
            )}

            <div className={styles.inlineForm} style={{ justifyContent: "flex-end" }}>
              <button type="button" className={styles.btn} onClick={() => setMoveOpen(false)}>
                Cancel
              </button>
              {devView && moveUpdateLinks && !movePreview ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={busy || !effectiveMoveDest || effectiveMoveDest === selectedPath}
                  onClick={() => void handlePreviewMove()}
                >
                  Preview link updates
                </button>
              ) : (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={busy || !effectiveMoveDest || effectiveMoveDest === selectedPath}
                  onClick={() => void handleConfirmMove()}
                >
                  {busy ? "Moving…" : "Save changes"}
                </button>
              )}
            </div>
            </ScrollArea>
          </div>
        </div>
      )}

      {/* ── Modal 2B: Deprecate or Supersede Page (OKF v0.3 §5.4) ── */}
      {supersedeOpen && selectedPath && (
        <div
          className={styles.modalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label="Deprecate or supersede page"
          onClick={() => {
            if (!supersedingCurrentDoc) setSupersedeOpen(false);
          }}
        >
          <div className={styles.modalCard} onClick={(e) => e.stopPropagation()}>
            <ScrollArea className={styles.modalCardScroll} contentClassName={styles.modalCardContent}>
            <h3 className={styles.modalTitle}>
              {parsedDoc?.okf.lifecycleStatus === "deprecated"
                ? "Update replacement page"
                : "Deprecate or supersede page"}
            </h3>
            <p className={styles.cardSub}>
              Marks <strong>{openPageTitle}</strong> as deprecated (OKF v0.3) so Tina prioritizes newer pages while
              keeping history and links intact.
              {selectedPath.startsWith("kg/") && " Choose another page inside kg/ as its replacement, or deprecate without one."}
            </p>

            <input
              type="search"
              className={styles.input}
              aria-label="Search replacement pages"
              placeholder="Search replacement pages…"
              value={supersedeQuery}
              onChange={(e) => setSupersedeQuery(e.target.value)}
              autoFocus
            />

            {(() => {
              const pinnedSelected =
                supersedeTarget &&
                files.includes(supersedeTarget) &&
                !supersedeCandidates.some((c) => c.path === supersedeTarget)
                  ? [
                      {
                        path: supersedeTarget,
                        label: libraryPageTitle(supersedeTarget),
                        category: CATEGORY_BY_ID[categorizePath(supersedeTarget)].singular,
                        deprecated: deprecatedPathsSet.has(supersedeTarget),
                      },
                    ]
                  : [];
              const visibleOptions = [
                { path: "", label: "No replacement (deprecate only)", category: "None", deprecated: false },
                ...pinnedSelected,
                ...supersedeCandidates,
              ];
              const handleRadioKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, idx: number) => {
                let nextIdx: number | null = null;
                if (e.key === "ArrowDown" || e.key === "ArrowRight") {
                  nextIdx = (idx + 1) % visibleOptions.length;
                } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
                  nextIdx = (idx - 1 + visibleOptions.length) % visibleOptions.length;
                } else if (e.key === "Home") {
                  nextIdx = 0;
                } else if (e.key === "End") {
                  nextIdx = visibleOptions.length - 1;
                }
                if (nextIdx !== null) {
                  e.preventDefault();
                  setSupersedeTarget(visibleOptions[nextIdx].path);
                  supersedeRadioRefs.current[nextIdx]?.focus();
                }
              };
              const hasActiveInList = visibleOptions.some((o) => o.path === supersedeTarget);
              return (
                <ScrollArea
                  maxHeight={240}
                  className={styles.supersedeList}
                  contentClassName={styles.supersedeListContent}
                  viewportProps={{ role: "radiogroup", "aria-label": "Replacement page" }}
                >
                  {visibleOptions.map((opt, idx) => {
                    const active = supersedeTarget === opt.path;
                    const tabIdx = active || (!hasActiveInList && idx === 0) ? 0 : -1;
                    return (
                      <button
                        key={opt.path || "__none__"}
                        ref={(el) => {
                          supersedeRadioRefs.current[idx] = el;
                        }}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        tabIndex={tabIdx}
                        className={`${styles.supersedeOption} ${active ? styles.supersedeOptionActive : ""}`}
                        onClick={() => setSupersedeTarget(opt.path)}
                        onKeyDown={(e) => handleRadioKeyDown(e, idx)}
                      >
                        <span className={styles.supersedeOptionTitle}>
                          <strong>{opt.label}</strong>
                          {devView && opt.path && <span>{opt.path}</span>}
                        </span>
                        <span className={opt.deprecated ? styles.okfPillWarn : styles.wsTag}>
                          {opt.deprecated ? "Deprecated" : opt.category}
                        </span>
                      </button>
                    );
                  })}

                  {supersedeCandidates.length === 0 && (
                    <p className={styles.cardSub} style={{ padding: "8px 10px" }}>
                      No matching replacement pages in this scope.
                    </p>
                  )}
                </ScrollArea>
              );
            })()}

            {supersedeError && (
              <div className={`${styles.alert} ${styles.alertDanger}`} role="alert">
                <span>{supersedeError}</span>
              </div>
            )}

            <div className={styles.inlineForm} style={{ justifyContent: "flex-end" }}>
              <button
                type="button"
                className={styles.btn}
                disabled={supersedingCurrentDoc}
                onClick={() => setSupersedeOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={busy || supersedingCurrentDoc}
                onClick={() => void handleConfirmSupersede()}
              >
                {supersedingCurrentDoc
                  ? "Saving…"
                  : supersedeTarget
                    ? "Deprecate & link replacement"
                    : "Mark as deprecated"}
              </button>
            </div>
            </ScrollArea>
          </div>
        </div>
      )}

      {/* ── Modal 3: Create New Space ── */}
      {createWsOpen && (
        <div
          className={styles.modalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label="Create new space"
          onClick={() => setCreateWsOpen(false)}
        >
          <form className={styles.modalCard} onClick={(e) => e.stopPropagation()} onSubmit={handleCreateWorkspace}>
            <ScrollArea className={styles.modalCardScroll} contentClassName={styles.modalCardContent}>
            <h3 className={styles.modalTitle}>Create a new space</h3>
            <p className={styles.cardSub}>Keep a private library for yourself or start a shared space with your team.</p>
            <div className={styles.spaceTypeGrid}>
              <button
                type="button"
                className={`${styles.spaceTypeCard} ${!newWsShared ? styles.spaceTypeCardActive : ""}`}
                onClick={() => setNewWsShared(false)}
              >
                <KnowledgeIcon name="user" size={16} />
                <span className={styles.templateCardTitle}>Private Space</span>
                <span className={styles.templateCardDesc}>Only visible to you</span>
              </button>
              <button
                type="button"
                className={`${styles.spaceTypeCard} ${newWsShared ? styles.spaceTypeCardActive : ""}`}
                onClick={() => setNewWsShared(true)}
              >
                <KnowledgeIcon name="users" size={16} />
                <span className={styles.templateCardTitle}>Team Space</span>
                <span className={styles.templateCardDesc}>Invite teammates to edit</span>
              </button>
            </div>
            <input
              type="text"
              className={styles.input}
              placeholder="Space name (e.g., Product Team)"
              aria-label="New space name"
              value={newWsName}
              onChange={(e) => {
                setNewWsName(e.target.value);
                setCreateWsError(null);
              }}
              autoFocus
            />
            {createWsError && (
              <div className={`${styles.alert} ${styles.alertDanger}`} role="alert">
                <span>{createWsError}</span>
              </div>
            )}
            <div className={styles.inlineForm} style={{ justifyContent: "flex-end" }}>
              <button type="button" className={styles.btn} onClick={() => setCreateWsOpen(false)}>
                Cancel
              </button>
              <button type="submit" className={`${styles.btn} ${styles.btnPrimary}`} disabled={busy || !newWsName.trim()}>
                {busy ? "Creating…" : "Create space"}
              </button>
            </div>
            </ScrollArea>
          </form>
        </div>
      )}

      {/* ── Modal 4: Space Lifecycle Confirmation (Delete / Stop Sharing / Leave) ── */}
      {lifecycleModal && (
        <div
          className={styles.modalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label={
            lifecycleModal.action === "delete"
              ? `Delete ${lifecycleModal.name}`
              : lifecycleModal.action === "unshare"
                ? `Stop sharing ${lifecycleModal.name}`
                : `Leave ${lifecycleModal.name}`
          }
          onClick={closeLifecycleModal}
        >
          <form
            className={styles.modalCard}
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleConfirmLifecycleModal}
          >
            <ScrollArea className={styles.modalCardScroll} contentClassName={styles.modalCardContent}>
            <h3 className={styles.modalTitle}>
              {lifecycleModal.action === "delete" ? (
                <span className="u269-head">
                  <i className="u269-badge" aria-hidden="true">
                    !
                  </i>
                  <span>
                    {lifecycleModal.kind === "shared"
                      ? `Delete team space "${lifecycleModal.name}"?`
                      : `Delete "${lifecycleModal.name}"?`}
                  </span>
                </span>
              ) : lifecycleModal.action === "unshare" ? (
                `Stop sharing "${lifecycleModal.name}"?`
              ) : (
                `Leave "${lifecycleModal.name}"?`
              )}
            </h3>

            {lifecycleModal.action === "delete" && (
              <>
                <div className={`${styles.alert} ${styles.alertDanger}`}>
                  <span>
                    {lifecycleModal.kind === "shared"
                      ? "All teammates will immediately lose access, and every page, uploaded file, and version history in this team space will be permanently deleted. This action cannot be undone."
                      : "Every page, uploaded file, and version history in this space will be permanently deleted. This action cannot be undone."}
                  </span>
                </div>
                <LucianTypeNameConfirm
                  expectedName={lifecycleModal.name}
                  value={deleteConfirmInput}
                  disabled={busy}
                  inputAriaLabel="Confirm space name"
                  onChange={(next) => {
                    setDeleteConfirmInput(next);
                    setLifecycleError(null);
                  }}
                />
              </>
            )}

            {lifecycleModal.action === "unshare" && (
              <p className={styles.cardSub}>
                All teammates will immediately lose access and active share links will stop working. The space will be
                moved back into your Private spaces with all pages and history intact.
              </p>
            )}

            {lifecycleModal.action === "leave" && (
              <p className={styles.cardSub}>
                You will be removed from &ldquo;{lifecycleModal.name}&rdquo; and it will no longer appear in your
                Knowledge library or Tina context. Other teammates keep access and no pages are deleted.
              </p>
            )}

            {lifecycleError && (
              <div className={`${styles.alert} ${styles.alertDanger}`} role="alert">
                <span>{lifecycleError}</span>
              </div>
            )}

            <div className={styles.inlineForm} style={{ justifyContent: "flex-end" }}>
              <button type="button" className={styles.btn} disabled={busy} onClick={closeLifecycleModal}>
                Cancel
              </button>
              {lifecycleModal.action === "delete" && (
                <button
                  type="submit"
                  className={`${styles.btn} ${styles.btnDangerSolid}`}
                  disabled={busy || !isDeleteConfirmMatch}
                >
                  <KnowledgeIcon name="trash" size={13} />
                  <span>{busy ? "Deleting…" : "Permanently delete"}</span>
                </button>
              )}
              {lifecycleModal.action === "unshare" && (
                <button type="submit" className={`${styles.btn} ${styles.btnDanger}`} disabled={busy}>
                  <KnowledgeIcon name="user" size={13} />
                  <span>{busy ? "Converting…" : "Stop sharing"}</span>
                </button>
              )}
              {lifecycleModal.action === "leave" && (
                <button type="submit" className={`${styles.btn} ${styles.btnDanger}`} disabled={busy}>
                  <KnowledgeIcon name="logout" size={13} />
                  <span>{busy ? "Leaving…" : "Leave space"}</span>
                </button>
              )}
            </div>
            </ScrollArea>
          </form>
        </div>
      )}
    </div>
  );
}
