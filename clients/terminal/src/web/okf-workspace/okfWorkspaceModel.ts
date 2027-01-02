/** okfWorkspaceModel — Pure data model for the Twenty-style OKF v0.3 Object Workspace.
 *  Maps `/kg/entities/<type>/*.md`, `kg/concepts/*.md`, and workspace Markdown notes into
 *  dynamic Objects (built-in + custom entity folders), Object-tailored columns, Saved Views,
 *  deterministic filtering/sorting with reconciled totals, and Kanban lifecycle grouping. */
import type { KnowledgeIconName } from "./KnowledgeIcon";
import { friendlyPageTitle, humanizeSlug } from "../knowledgeFriendly";
import type { WorkspaceOkfStatus, WorkspaceOkfStatusItem } from "../../surfaces/workspaceApi";

export type OkfTrustTier = "human-reviewed" | "machine-confirmed" | "unverified";
export type OkfLifecycleStatus = "draft" | "stable" | "deprecated" | "unknown";
export type OkfViewLayout = "table" | "board";
export type OkfBoardColumnId = "draft" | "unverified" | "human-reviewed" | "contested" | "deprecated";
export type OkfBoardGroupBy = "trust" | "object" | "priority";

export type OkfObjectId =
  | "all"
  | "needs_review"
  | "memory"
  | "company"
  | "person"
  | "meeting"
  | "decision"
  | "task"
  | "project"
  | "concept"
  | "note"
  | (string & {});

export type OkfColumnId =
  | "name"
  | "entity_type"
  | "trust"
  | "lifecycle"
  | "stale_after"
  | "sources"
  | "updated"
  | "tags"
  | "folder"
  | "domain"
  | "industry"
  | "owner"
  | "role"
  | "company"
  | "email"
  | "date"
  | "participants"
  | "decision_status"
  | "superseded_by"
  | "task_status"
  | "assignee"
  | "due"
  | "priority"
  | "phase"
  | "summary";

export type OkfSortField = "updated" | "name" | "stale_after" | "trust" | "sources" | "lifecycle";
export type OkfSortDir = "asc" | "desc";

export interface OkfSortSpec {
  field: OkfSortField;
  dir: OkfSortDir;
}

export interface OkfFilterState {
  trust: "all" | OkfTrustTier;
  lifecycle: "all" | "stable" | "draft" | "contested" | "deprecated";
  review: "all" | "needs_review" | "stale" | "contested";
  tag: string;
}

export const EMPTY_OKF_FILTERS: OkfFilterState = {
  trust: "all",
  lifecycle: "all",
  review: "all",
  tag: "",
};

export interface OkfColumnDef {
  id: OkfColumnId;
  label: string;
  width: number;
  sortable?: OkfSortField;
  align?: "left" | "right";
  sticky?: boolean;
}

export interface OkfObjectDef {
  id: OkfObjectId;
  label: string;
  singular: string;
  icon: KnowledgeIconName;
  folderPrefix: string | null;
  section: "workspace" | "objects" | "memory";
  isCustom?: boolean;
  defaultColumns: readonly OkfColumnId[];
  availableColumns: readonly OkfColumnId[];
}

export interface OkfSavedView {
  id: string;
  label: string;
  layout?: OkfViewLayout;
  filters: OkfFilterState;
  query?: string;
  sort: OkfSortSpec;
  visibleColumns?: readonly OkfColumnId[];
  isCustom?: boolean;
}

export interface OkfMeetingPlatformRef {
  id: string;
  platform?: string | null;
  meeting_url?: string | null;
}

const BRIEF_ROW_MEETING_ID_RE = /(?:^|\/)brief-row-(\d+)\.md$/i;
const ENTITY_MEETING_ID_RE = /(?:^|\/)meeting-(\d+)(?:-[^/]+)?\.md$/i;

/** Extract a meeting ID from OKF properties (`meeting_id`) or canonical brief/entity filenames. */
export function extractMeetingIdFromRecord(
  path?: string | null,
  properties?: Readonly<Record<string, string>> | null,
): string | null {
  const propId = (properties?.meeting_id ?? "").trim();
  if (propId) return propId;
  if (!path) return null;
  const clean = path.replace(/^\/+/, "");
  const briefMatch = BRIEF_ROW_MEETING_ID_RE.exec(clean);
  if (briefMatch?.[1]) return briefMatch[1];
  const entityMatch = ENTITY_MEETING_ID_RE.exec(clean);
  if (entityMatch?.[1]) return entityMatch[1];
  return null;
}

export interface OkfRecord {
  path: string;
  title: string;
  entityType: string;
  folder: string;
  trustTier: OkfTrustTier;
  lifecycleStatus: OkfLifecycleStatus;
  contested: boolean;
  needsReview: boolean;
  stale: boolean;
  staleMalformed: boolean;
  verifiedBeforeLastChange: boolean;
  staleAfter: string | null;
  updatedAt: string | null;
  sourcesCount: number;
  sourceResources: readonly string[];
  verifiedBy: string | null;
  generatedBy: string | null;
  supersededBy: string | null;
  tags: readonly string[];
  properties: Readonly<Record<string, string>>;
  isOkfConcept: boolean;
}

export interface OkfBoardColumn {
  id: OkfBoardColumnId;
  label: string;
  rows: OkfRecord[];
}

export interface OkfBoardLane {
  id: string;
  label: string;
  icon?: KnowledgeIconName;
  tone?: "draft" | "unverified" | "human-reviewed" | "contested" | "deprecated" | "high" | "medium" | "low" | "neutral";
  rows: OkfRecord[];
}

export interface OkfFilterResult {
  rows: OkfRecord[];
  totalInObject: number;
  matchedCount: number;
  activeFilterCount: number;
}

export const OKF_COLUMNS: Record<OkfColumnId, OkfColumnDef> = {
  name: { id: "name", label: "Name", width: 216, sortable: "name", sticky: true },
  entity_type: { id: "entity_type", label: "Object", width: 106 },
  trust: { id: "trust", label: "Trust", width: 148, sortable: "trust" },
  lifecycle: { id: "lifecycle", label: "Lifecycle", width: 100, sortable: "lifecycle" },
  stale_after: { id: "stale_after", label: "Review by", width: 118, sortable: "stale_after" },
  sources: { id: "sources", label: "Sources", width: 98, sortable: "sources", align: "right" },
  updated: { id: "updated", label: "Updated", width: 120, sortable: "updated" },
  tags: { id: "tags", label: "Tags", width: 152 },
  folder: { id: "folder", label: "Location", width: 138 },
  domain: { id: "domain", label: "Domain", width: 128 },
  industry: { id: "industry", label: "Industry", width: 108 },
  owner: { id: "owner", label: "Owner", width: 148 },
  role: { id: "role", label: "Role", width: 134 },
  company: { id: "company", label: "Company", width: 134 },
  email: { id: "email", label: "Email", width: 168 },
  date: { id: "date", label: "Date", width: 118 },
  participants: { id: "participants", label: "Participants", width: 140 },
  decision_status: { id: "decision_status", label: "Decision", width: 108 },
  superseded_by: { id: "superseded_by", label: "Superseded by", width: 138 },
  task_status: { id: "task_status", label: "Status", width: 124 },
  assignee: { id: "assignee", label: "Assignee", width: 162 },
  due: { id: "due", label: "Due", width: 118 },
  priority: { id: "priority", label: "Priority", width: 106 },
  phase: { id: "phase", label: "Phase", width: 114 },
  summary: { id: "summary", label: "Summary", width: 210 },
};

const CORE_ALL_COLUMNS: readonly OkfColumnId[] = [
  "name", "entity_type", "trust", "lifecycle", "stale_after", "sources", "tags", "updated",
];

export const BUILTIN_OBJECTS: readonly OkfObjectDef[] = [
  {
    id: "all",
    label: "All Knowledge",
    singular: "Page",
    icon: "books",
    folderPrefix: null,
    section: "workspace",
    defaultColumns: ["name", "entity_type", "trust", "lifecycle", "stale_after", "sources", "updated"],
    availableColumns: [...CORE_ALL_COLUMNS, "owner", "folder", "summary"],
  },
  {
    id: "needs_review",
    label: "Needs Review",
    singular: "Page",
    icon: "needsReview",
    folderPrefix: null,
    section: "workspace",
    defaultColumns: ["name", "entity_type", "trust", "lifecycle", "stale_after", "sources", "updated"],
    availableColumns: [...CORE_ALL_COLUMNS, "owner", "superseded_by"],
  },
  {
    id: "company",
    label: "Companies",
    singular: "Company",
    icon: "building",
    folderPrefix: "kg/entities/company",
    section: "objects",
    defaultColumns: ["name", "domain", "industry", "trust", "lifecycle", "owner", "stale_after", "updated"],
    availableColumns: ["name", "domain", "industry", "owner", "summary", "trust", "lifecycle", "stale_after", "sources", "tags", "updated"],
  },
  {
    id: "person",
    label: "People",
    singular: "Person",
    icon: "user",
    folderPrefix: "kg/entities/person",
    section: "objects",
    defaultColumns: ["name", "role", "company", "email", "trust", "lifecycle", "updated"],
    availableColumns: ["name", "role", "company", "email", "summary", "trust", "lifecycle", "stale_after", "sources", "tags", "updated"],
  },
  {
    id: "meeting",
    label: "Meetings",
    singular: "Meeting",
    icon: "video",
    folderPrefix: "kg/entities/meeting",
    section: "objects",
    defaultColumns: ["name", "date", "participants", "trust", "lifecycle", "sources", "updated"],
    availableColumns: ["name", "date", "participants", "trust", "lifecycle", "stale_after", "sources", "tags", "updated"],
  },
  {
    id: "decision",
    label: "Decisions",
    singular: "Decision",
    icon: "decision",
    folderPrefix: "kg/entities/decision",
    section: "objects",
    defaultColumns: ["name", "decision_status", "trust", "lifecycle", "owner", "stale_after", "superseded_by", "updated"],
    availableColumns: ["name", "decision_status", "trust", "lifecycle", "owner", "stale_after", "superseded_by", "sources", "tags", "updated"],
  },
  {
    id: "task",
    label: "Tasks",
    singular: "Task",
    icon: "checkSquare",
    folderPrefix: "kg/entities/task",
    section: "objects",
    defaultColumns: ["name", "task_status", "assignee", "due", "priority", "trust", "updated"],
    availableColumns: ["name", "task_status", "assignee", "due", "priority", "trust", "lifecycle", "sources", "tags", "updated"],
  },
  {
    id: "project",
    label: "Projects",
    singular: "Project",
    icon: "project",
    folderPrefix: "kg/entities/project",
    section: "objects",
    defaultColumns: ["name", "phase", "owner", "trust", "lifecycle", "stale_after", "updated"],
    availableColumns: ["name", "phase", "owner", "trust", "lifecycle", "stale_after", "sources", "tags", "updated"],
  },
  {
    id: "concept",
    label: "Concepts",
    singular: "Concept",
    icon: "concept",
    folderPrefix: "kg/concepts",
    section: "objects",
    defaultColumns: ["name", "trust", "lifecycle", "stale_after", "sources", "tags", "updated"],
    availableColumns: ["name", "trust", "lifecycle", "stale_after", "sources", "tags", "owner", "summary", "updated"],
  },
  {
    id: "note",
    label: "Notes & Docs",
    singular: "Note",
    icon: "fileText",
    folderPrefix: "notes",
    section: "objects",
    defaultColumns: ["name", "folder", "trust", "lifecycle", "stale_after", "updated"],
    availableColumns: ["name", "folder", "summary", "trust", "lifecycle", "stale_after", "sources", "tags", "updated"],
  },
  {
    id: "memory",
    label: "Memory Inbox",
    singular: "Memory",
    icon: "memory",
    folderPrefix: null,
    section: "memory",
    defaultColumns: ["name", "updated"],
    availableColumns: ["name", "updated"],
  },
];

const BUILTIN_OBJECT_IDS = new Set<string>(BUILTIN_OBJECTS.map((o) => o.id));

const NON_CONTENT_PREFIXES = ["agents/", "views/", "skills/", "routines/", "uploads/", ".claude/", ".git/"];
const NON_CONTENT_FILES = new Set(["CLAUDE.md", "README.md", "onboarding.md", "LICENSE", "NOTICE", "SOURCES.md"]);
const CONTENT_ROOTS = new Set(["kg", "wiki", "notes", "sources", "concepts", "docs"]);

const UNCOUNTABLE_CUSTOM_TYPES = new Set(["research", "feedback", "knowledge", "software", "hardware", "media", "data"]);

function pluralizeCustomType(slug: string): string {
  const clean = humanizeSlug(slug);
  if (!clean) return "Items";
  const lower = clean.toLowerCase();
  if (UNCOUNTABLE_CUSTOM_TYPES.has(lower)) return clean;
  if (lower.endsWith("s")) return clean;
  if (/(?:ch|sh|x|z)$/i.test(clean)) return `${clean}es`;
  if (clean.endsWith("y") && !/[aeiou]y$/i.test(clean)) return `${clean.slice(0, -1)}ies`;
  return `${clean}s`;
}

export function inferEntityTypeFromPath(path: string, explicitType?: string | null): string {
  const clean = path.replace(/^\/+/, "");
  const parts = clean.split("/");
  if (clean.startsWith("kg/entities/") && parts.length >= 4) {
    return parts[2].trim().toLowerCase() || "entity";
  }
  const normalizedExplicit = (explicitType || "").trim().toLowerCase();
  if (normalizedExplicit && /^[a-z][a-z0-9_-]{0,31}$/.test(normalizedExplicit)) {
    return normalizedExplicit;
  }
  if (clean.startsWith("kg/concepts/") || clean.startsWith("concepts/")) return "concept";
  if (clean.startsWith("wiki/meetings/")) return "meeting";
  return "note";
}

function isReservedOrSystemPath(path: string): boolean {
  const clean = path.replace(/^\/+/, "");
  if (!clean || !clean.toLowerCase().endsWith(".md")) return true;
  if (NON_CONTENT_FILES.has(clean)) return true;
  if (NON_CONTENT_PREFIXES.some((p) => clean.startsWith(p))) return true;
  const parts = clean.split("/");
  if (parts.some((seg) => seg.startsWith("."))) return true;
  const base = (parts[parts.length - 1] || "").toLowerCase();
  if (base === "index.md" || base === "log.md") return true;
  return !CONTENT_ROOTS.has(parts[0] || "");
}

function folderLabelFromPath(path: string): string {
  const clean = path.replace(/^\/+/, "");
  const parts = clean.split("/");
  if (parts.length <= 1) return "/";
  return parts.slice(0, -1).join("/");
}

/** Merge `/api/workspace/okf/status` items and `/api/workspace/tree` Markdown files into unified records. */
export function buildOkfWorkspaceRecords(
  okfStatus: WorkspaceOkfStatus | null | undefined,
  workspaceFiles: readonly string[],
  titleOverrides?: Readonly<Record<string, string>>,
  meetingLookup?: ReadonlyMap<string, OkfMeetingPlatformRef> | null,
): OkfRecord[] {
  const statusByPath = new Map<string, WorkspaceOkfStatusItem>();
  for (const item of okfStatus?.items ?? []) {
    if (item && typeof item.path === "string" && item.path.trim()) {
      statusByPath.set(item.path.replace(/^\/+/, ""), item);
    }
  }

  const allPaths = new Set<string>();
  for (const p of statusByPath.keys()) {
    if (!isReservedOrSystemPath(p)) allPaths.add(p);
  }
  for (const raw of workspaceFiles) {
    const clean = raw.replace(/^\/+/, "");
    if (!isReservedOrSystemPath(clean)) allPaths.add(clean);
  }

  const records: OkfRecord[] = [];
  for (const path of allPaths) {
    const item = statusByPath.get(path);
    const entityType = inferEntityTypeFromPath(path, item?.entity_type);
    const rawTitle = (item?.title && item.title.trim()) || titleOverrides?.[path] || "";
    const title = rawTitle || friendlyPageTitle(path);
    const trustTier: OkfTrustTier = item?.trust_tier ?? "unverified";
    const lifecycleStatus: OkfLifecycleStatus = item?.lifecycle_status ?? "stable";
    const baseProps: Record<string, string> =
      item?.properties && typeof item.properties === "object" ? { ...item.properties } : {};
    if (entityType === "meeting" && meetingLookup && meetingLookup.size > 0 && !baseProps.platform && !baseProps.meeting_url) {
      const mId = extractMeetingIdFromRecord(path, baseProps);
      const matched = mId ? meetingLookup.get(mId) : undefined;
      if (matched) {
        if (matched.platform) baseProps.platform = matched.platform;
        if (matched.meeting_url) baseProps.meeting_url = matched.meeting_url;
      }
    }
    const sourceResources = Array.isArray(item?.source_resources)
      ? item.source_resources.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : [];
    records.push({
      path,
      title,
      entityType,
      folder: folderLabelFromPath(path),
      trustTier,
      lifecycleStatus,
      contested: Boolean(item?.contested),
      needsReview: Boolean(item?.needs_review),
      stale: Boolean(item?.stale),
      staleMalformed: Boolean(item?.stale_malformed),
      verifiedBeforeLastChange: Boolean(item?.verified_before_last_change),
      staleAfter: item?.stale_after ?? null,
      updatedAt: item?.updated_at ?? null,
      sourcesCount: Number.isFinite(Number(item?.sources_count)) ? Math.max(0, Math.floor(Number(item?.sources_count))) : 0,
      sourceResources,
      verifiedBy: item?.verified_by ?? null,
      generatedBy: item?.generated_by ?? null,
      supersededBy: item?.superseded_by ?? null,
      tags: Array.isArray(item?.tags) ? item.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0) : [],
      properties: baseProps,
      isOkfConcept: Boolean(item),
    });
  }

  return records;
}

/** Build the ordered Object catalog: built-ins + dynamically discovered custom `/kg/entities/<type>/` Objects. */
export function buildOkfObjectCatalog(records: readonly OkfRecord[]): {
  objects: OkfObjectDef[];
  counts: Record<string, number>;
  needsReviewCount: number;
} {
  const counts: Record<string, number> = { all: records.length, needs_review: 0 };
  const customTypes = new Set<string>();

  for (const rec of records) {
    if (rec.needsReview) counts.needs_review += 1;
    counts[rec.entityType] = (counts[rec.entityType] ?? 0) + 1;
    if (!BUILTIN_OBJECT_IDS.has(rec.entityType) && rec.entityType !== "entity") {
      customTypes.add(rec.entityType);
    }
  }

  const customObjects: OkfObjectDef[] = Array.from(customTypes)
    .sort((a, b) => a.localeCompare(b))
    .map((slug) => ({
      id: slug,
      label: pluralizeCustomType(slug),
      singular: humanizeSlug(slug),
      icon: slug === "research" ? "bookOpen" : "folder",
      folderPrefix: `kg/entities/${slug}`,
      section: "objects",
      isCustom: true,
      defaultColumns: ["name", "trust", "lifecycle", "owner", "stale_after", "sources", "updated"],
      availableColumns: ["name", "summary", "trust", "lifecycle", "owner", "stale_after", "sources", "tags", "updated"],
    }));

  const workspaceObjs = BUILTIN_OBJECTS.filter((o) => o.section === "workspace");
  const coreObjs = BUILTIN_OBJECTS.filter((o) => o.section === "objects");
  const memoryObjs = BUILTIN_OBJECTS.filter((o) => o.section === "memory");

  return {
    objects: [...workspaceObjs, ...coreObjs, ...customObjects, ...memoryObjs],
    counts,
    needsReviewCount: counts.needs_review,
  };
}

export function getSavedViewsForObject(obj: OkfObjectDef): OkfSavedView[] {
  if (obj.id === "needs_review") {
    return [
      {
        id: "needs-review-all",
        label: "All",
        filters: { ...EMPTY_OKF_FILTERS },
        sort: { field: "stale_after", dir: "asc" },
      },
      {
        id: "needs-review-stale",
        label: "Stale / overdue",
        filters: { ...EMPTY_OKF_FILTERS, review: "stale" },
        sort: { field: "stale_after", dir: "asc" },
      },
      {
        id: "needs-review-contested",
        label: "Contested",
        filters: { ...EMPTY_OKF_FILTERS, review: "contested" },
        sort: { field: "updated", dir: "desc" },
      },
    ];
  }

  const views: OkfSavedView[] = [
    {
      id: "all-table",
      label: "All",
      filters: { ...EMPTY_OKF_FILTERS },
      sort: { field: "updated", dir: "desc" },
    },
    {
      id: "needs-review",
      label: "Needs review",
      filters: { ...EMPTY_OKF_FILTERS, review: "needs_review" },
      sort: { field: "stale_after", dir: "asc" },
    },
  ];

  if (obj.id === "decision") {
    views.push({
      id: "contested",
      label: "Contested",
      filters: { ...EMPTY_OKF_FILTERS, review: "contested" },
      sort: { field: "updated", dir: "desc" },
    });
  }

  views.push(
    {
      id: "verified",
      label: "Verified",
      filters: { ...EMPTY_OKF_FILTERS, trust: "human-reviewed" },
      sort: { field: "updated", dir: "desc" },
    },
    {
      id: "stale",
      label: "Stale / overdue",
      filters: { ...EMPTY_OKF_FILTERS, review: "stale" },
      sort: { field: "stale_after", dir: "asc" },
    },
  );

  return views;
}

const TRUST_RANK: Record<OkfTrustTier, number> = {
  "human-reviewed": 3,
  "machine-confirmed": 2,
  unverified: 1,
};

const LIFECYCLE_RANK: Record<OkfLifecycleStatus, number> = {
  stable: 4,
  draft: 3,
  unknown: 2,
  deprecated: 1,
};

export function countActiveFilters(filters: OkfFilterState, query: string): number {
  let n = 0;
  if (filters.trust !== "all") n += 1;
  if (filters.lifecycle !== "all") n += 1;
  if (filters.review !== "all") n += 1;
  if (filters.tag.trim()) n += 1;
  if (query.trim()) n += 1;
  return n;
}

function matchesObjectScope(rec: OkfRecord, objectId: OkfObjectId): boolean {
  if (objectId === "all") return true;
  if (objectId === "needs_review") return rec.needsReview;
  if (objectId === "memory") return false;
  return rec.entityType === objectId;
}

function matchesRecordFilters(rec: OkfRecord, q: string, filters: OkfFilterState, tagFilter: string): boolean {
  if (filters.trust !== "all" && rec.trustTier !== filters.trust) return false;
  if (filters.lifecycle !== "all") {
    if (filters.lifecycle === "contested") {
      if (!rec.contested) return false;
    } else if (rec.lifecycleStatus !== filters.lifecycle) {
      return false;
    }
  }
  if (filters.review === "needs_review" && !rec.needsReview) return false;
  if (filters.review === "stale" && !rec.stale) return false;
  if (filters.review === "contested" && !rec.contested) return false;
  if (tagFilter && !rec.tags.some((t) => t.toLowerCase() === tagFilter)) return false;
  if (q) {
    const propValues = Object.values(rec.properties).join(" ").toLowerCase();
    const haystack = `${rec.title} ${rec.path} ${rec.entityType} ${rec.tags.join(" ")} ${propValues}`.toLowerCase();
    if (!haystack.includes(q)) return false;
  }
  return true;
}

/** Reconciled per-tab record counts matching `filterAndSortRecords` without sorting overhead. */
export function countRecordsBySavedView(
  records: readonly OkfRecord[],
  objectId: OkfObjectId,
  views: readonly OkfSavedView[],
): Record<string, number> {
  const scoped = records.filter((rec) => matchesObjectScope(rec, objectId));
  const counts: Record<string, number> = {};
  for (const view of views) {
    const tagFilter = view.filters.tag.trim().toLowerCase();
    const viewQuery = (view.query ?? "").trim().toLowerCase();
    let n = 0;
    for (const rec of scoped) {
      if (matchesRecordFilters(rec, viewQuery, view.filters, tagFilter)) n += 1;
    }
    counts[view.id] = n;
  }
  return counts;
}

/** Deterministic filter & sort with reconciled `totalInObject` and `matchedCount`. */
export function filterAndSortRecords(
  records: readonly OkfRecord[],
  opts: {
    objectId: OkfObjectId;
    query: string;
    filters: OkfFilterState;
    sort: OkfSortSpec;
  },
): OkfFilterResult {
  const { objectId, query, filters, sort } = opts;

  const scoped = records.filter((rec) => matchesObjectScope(rec, objectId));

  const q = query.trim().toLowerCase();
  const tagFilter = filters.tag.trim().toLowerCase();

  const matched = scoped.filter((rec) => matchesRecordFilters(rec, q, filters, tagFilter));

  const dir = sort.dir === "asc" ? 1 : -1;
  matched.sort((a, b) => {
    let cmp = 0;
    switch (sort.field) {
      case "name":
        cmp = a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
        break;
      case "trust":
        cmp = TRUST_RANK[a.trustTier] - TRUST_RANK[b.trustTier];
        break;
      case "lifecycle": {
        const aRank = a.contested ? 2.5 : LIFECYCLE_RANK[a.lifecycleStatus];
        const bRank = b.contested ? 2.5 : LIFECYCLE_RANK[b.lifecycleStatus];
        cmp = aRank - bRank;
        break;
      }
      case "sources":
        cmp = a.sourcesCount - b.sourcesCount;
        break;
      case "stale_after": {
        // Put missing review-by dates at the bottom regardless of sort direction
        if (!a.staleAfter && !b.staleAfter) cmp = 0;
        else if (!a.staleAfter) return 1;
        else if (!b.staleAfter) return -1;
        else cmp = a.staleAfter.localeCompare(b.staleAfter);
        break;
      }
      case "updated":
      default: {
        const aVal = a.updatedAt || "";
        const bVal = b.updatedAt || "";
        if (!aVal && !bVal) cmp = 0;
        else if (!aVal) return 1;
        else if (!bVal) return -1;
        else cmp = aVal.localeCompare(bVal);
        break;
      }
    }
    if (cmp !== 0) return cmp * dir;
    return a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
  });

  return {
    rows: matched,
    totalInObject: scoped.length,
    matchedCount: matched.length,
    activeFilterCount: countActiveFilters(filters, query),
  };
}

export function classifyBoardColumn(rec: OkfRecord): OkfBoardColumnId {
  if (rec.lifecycleStatus === "deprecated") return "deprecated";
  if (rec.contested) return "contested";
  if (rec.trustTier === "human-reviewed") return "human-reviewed";
  if (rec.lifecycleStatus === "draft") return "draft";
  return "unverified";
}

export const OKF_BOARD_COLUMNS: ReadonlyArray<{ id: OkfBoardColumnId; label: string }> = [
  { id: "draft", label: "Draft" },
  { id: "unverified", label: "Unverified" },
  { id: "human-reviewed", label: "Human-reviewed" },
  { id: "contested", label: "Contested" },
  { id: "deprecated", label: "Deprecated" },
];

export function groupRecordsForBoard(rows: readonly OkfRecord[]): OkfBoardColumn[] {
  const buckets: Record<OkfBoardColumnId, OkfRecord[]> = {
    draft: [],
    unverified: [],
    "human-reviewed": [],
    contested: [],
    deprecated: [],
  };
  for (const rec of rows) {
    buckets[classifyBoardColumn(rec)].push(rec);
  }
  return OKF_BOARD_COLUMNS.map((col) => ({
    id: col.id,
    label: col.label,
    rows: buckets[col.id],
  }));
}

export function groupRecordsForBoardBy(
  rows: readonly OkfRecord[],
  groupBy: OkfBoardGroupBy,
): OkfBoardLane[] {
  if (groupBy === "trust") {
    return groupRecordsForBoard(rows).map((col) => ({
      id: col.id,
      label: col.label,
      tone: col.id,
      rows: col.rows,
    }));
  }

  if (groupBy === "priority") {
    const order = [
      { id: "high", label: "High", tone: "high" as const },
      { id: "medium", label: "Medium", tone: "medium" as const },
      { id: "low", label: "Low", tone: "low" as const },
      { id: "none", label: "No priority", tone: "neutral" as const },
    ];
    const buckets = new Map<string, OkfRecord[]>(order.map((o) => [o.id, []]));
    for (const rec of rows) {
      const raw = (rec.properties.priority || "").trim().toLowerCase();
      const key = raw === "high" || raw === "medium" || raw === "low" ? raw : "none";
      buckets.get(key)!.push(rec);
    }
    return order
      .map((o) => ({ id: o.id, label: o.label, tone: o.tone, rows: buckets.get(o.id) ?? [] }))
      .filter((lane) => lane.id !== "none" || lane.rows.length > 0);
  }

  const byType = new Map<string, OkfRecord[]>();
  for (const rec of rows) {
    const key = rec.entityType || "note";
    const list = byType.get(key);
    if (list) list.push(rec);
    else byType.set(key, [rec]);
  }
  return Array.from(byType.entries())
    .map(([type, items]) => {
      const meta = getObjectDisplayMeta(type);
      return { id: type, label: meta.label, icon: meta.icon, tone: "neutral" as const, rows: items };
    })
    .sort((a, b) => b.rows.length - a.rows.length || a.label.localeCompare(b.label));
}

export function canDropOnBoardColumn(
  rec: OkfRecord,
  targetCol: OkfBoardColumnId,
): { allowed: boolean; hint?: string } {
  const sourceCol = classifyBoardColumn(rec);
  if (sourceCol === targetCol) return { allowed: false };
  if (rec.lifecycleStatus === "deprecated") {
    return { allowed: false, hint: "Deprecated is locked" };
  }
  if (targetCol === "human-reviewed") {
    return { allowed: true, hint: "Drop to verify" };
  }
  if (targetCol === "deprecated") {
    return { allowed: true, hint: "Drop to deprecate" };
  }
  if (targetCol === "draft") {
    if (rec.trustTier === "human-reviewed" || rec.contested) {
      return { allowed: false, hint: "Use Edit for status" };
    }
    return { allowed: true, hint: "Drop to mark draft" };
  }
  if (targetCol === "contested") {
    return { allowed: false, hint: "Conflict-derived" };
  }
  return { allowed: false, hint: "Verification-derived" };
}

export function collectTagsForObject(records: readonly OkfRecord[], objectId: OkfObjectId): string[] {
  const seen = new Set<string>();
  for (const rec of records) {
    if (objectId !== "all" && objectId !== "needs_review" && rec.entityType !== objectId) continue;
    for (const t of rec.tags) seen.add(t);
  }
  return Array.from(seen).sort((a, b) => a.localeCompare(b));
}

export function formatRecordCellValue(rec: OkfRecord, colId: OkfColumnId): string {
  switch (colId) {
    case "name":
      return rec.title;
    case "entity_type":
      return humanizeSlug(rec.entityType);
    case "trust":
      if (rec.trustTier === "human-reviewed") return "Human-reviewed";
      if (rec.trustTier === "machine-confirmed") return "Machine-confirmed";
      return "Unverified";
    case "lifecycle":
      if (rec.contested) return "Contested";
      if (rec.lifecycleStatus === "deprecated") return "Deprecated";
      if (rec.lifecycleStatus === "draft") return "Draft";
      if (rec.lifecycleStatus === "stable") return "Stable";
      return "Unknown";
    case "stale_after":
      return rec.staleAfter || "—";
    case "sources":
      return String(rec.sourcesCount);
    case "updated":
      return rec.updatedAt ? rec.updatedAt.slice(0, 10) : "—";
    case "tags":
      return rec.tags.join(", ") || "—";
    case "folder":
      return rec.folder;
    case "domain":
      return rec.properties.domain || rec.properties.website || "—";
    case "industry":
      return rec.properties.industry || "—";
    case "owner":
      return rec.properties.owner || rec.verifiedBy || "—";
    case "role":
      return rec.properties.role || "—";
    case "company":
      return rec.properties.company || rec.properties.organization || "—";
    case "email":
      return rec.properties.email || "—";
    case "date":
      return rec.properties.date || (rec.updatedAt ? rec.updatedAt.slice(0, 10) : "—");
    case "participants":
      return rec.properties.participants || "—";
    case "decision_status":
      return rec.contested ? "Contested" : (rec.properties["x-tina-decision-status"] || rec.properties.status || rec.lifecycleStatus);
    case "superseded_by":
      return rec.supersededBy ? friendlyPageTitle(rec.supersededBy) : "—";
    case "task_status":
      return rec.properties.task_status || rec.properties.status || "—";
    case "assignee":
      return rec.properties.assignee || rec.properties.owner || "—";
    case "due":
      return rec.properties.due || rec.properties.due_date || rec.staleAfter || "—";
    case "priority":
      return rec.properties.priority || "—";
    case "phase":
      return rec.properties.phase || rec.properties.stage || rec.properties.status || "—";
    case "summary":
      return rec.properties.summary || "—";
    default:
      return "—";
  }
}

export const MIN_COLUMN_WIDTH = 72;
export const MAX_COLUMN_WIDTH = 640;

export function clampColumnWidth(width: number): number {
  if (!Number.isFinite(width)) return MIN_COLUMN_WIDTH;
  return Math.max(MIN_COLUMN_WIDTH, Math.min(MAX_COLUMN_WIDTH, Math.round(width)));
}

export interface OkfTableSummary {
  total: number;
  verified: number;
  machineConfirmed: number;
  needsReview: number;
  stale: number;
  contested: number;
  deprecated: number;
  sourcesTotal: number;
}

export function computeTableSummary(rows: readonly OkfRecord[]): OkfTableSummary {
  let verified = 0;
  let machineConfirmed = 0;
  let needsReview = 0;
  let stale = 0;
  let contested = 0;
  let deprecated = 0;
  let sourcesTotal = 0;
  for (const rec of rows) {
    if (rec.trustTier === "human-reviewed") verified += 1;
    else if (rec.trustTier === "machine-confirmed") machineConfirmed += 1;
    if (rec.needsReview) needsReview += 1;
    if (rec.stale) stale += 1;
    if (rec.contested) contested += 1;
    if (rec.lifecycleStatus === "deprecated") deprecated += 1;
    sourcesTotal += rec.sourcesCount;
  }
  return { total: rows.length, verified, machineConfirmed, needsReview, stale, contested, deprecated, sourcesTotal };
}

export function getRecordMonogram(title: string): string {
  const words = title
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+/u, ""))
    .filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return Array.from(words[0]).slice(0, 2).join("").toUpperCase();
  return `${Array.from(words[0])[0] ?? ""}${Array.from(words[1])[0] ?? ""}`.toUpperCase();
}

export const OKF_PERSON_AVATAR_TONES = [
  "sage",
  "terracotta",
  "cobalt",
  "amber",
  "plum",
  "teal",
  "rose",
  "indigo",
] as const;

export type OkfPersonAvatarTone = (typeof OKF_PERSON_AVATAR_TONES)[number];

/** Deterministic, harmonious avatar palette tone for a Person name (consistent across Table, Board, and Record Panel). */
export function getPersonAvatarTone(name: string): OkfPersonAvatarTone {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return OKF_PERSON_AVATAR_TONES[0];
  let hash = 2166136261;
  for (const ch of normalized) {
    hash ^= ch.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return OKF_PERSON_AVATAR_TONES[(hash >>> 0) % OKF_PERSON_AVATAR_TONES.length];
}

export interface OkfStoredObjectPrefs {
  viewId?: string;
  layout?: OkfViewLayout;
  visibleColumns?: OkfColumnId[];
  columnWidths?: Partial<Record<OkfColumnId, number>>;
  sort?: OkfSortSpec;
}

const PREFS_STORAGE_KEY = "tina.okfWorkspace.prefs.v1";
const MORE_OBJECTS_STORAGE_KEY = "tina.okfWorkspace.sidebarMoreObjects.v1";
const TABLE_DENSITY_STORAGE_KEY = "tina.okfWorkspace.density.v1";
const TABLE_PAGE_SIZE_STORAGE_KEY = "tina.okfWorkspace.pageSize.v1";
const BOARD_GROUP_BY_STORAGE_KEY = "tina.okfWorkspace.boardGroupBy.v1";
const CUSTOM_VIEWS_STORAGE_KEY = "tina.okfWorkspace.customViews.v1";

const VALID_TRUST_FILTERS = new Set<OkfFilterState["trust"]>([
  "all",
  "human-reviewed",
  "machine-confirmed",
  "unverified",
]);
const VALID_LIFECYCLE_FILTERS = new Set<OkfFilterState["lifecycle"]>([
  "all",
  "stable",
  "draft",
  "contested",
  "deprecated",
]);
const VALID_REVIEW_FILTERS = new Set<OkfFilterState["review"]>([
  "all",
  "needs_review",
  "stale",
  "contested",
]);
const VALID_SORT_FIELDS = new Set<OkfSortField>([
  "name",
  "updated",
  "stale_after",
  "trust",
  "lifecycle",
  "sources",
]);

function customViewsBucketKey(workspaceKey: string, objectId: OkfObjectId): string {
  return `${workspaceKey || "default"}::${objectId}`;
}

function sanitizeSavedView(raw: unknown): OkfSavedView | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" && obj.id.startsWith("custom:") ? obj.id : "";
  const label = typeof obj.label === "string" ? obj.label.trim().slice(0, 40) : "";
  if (!id || !label) return null;

  const rawFilters = (obj.filters && typeof obj.filters === "object"
    ? obj.filters
    : {}) as Record<string, unknown>;
  const filters: OkfFilterState = {
    trust: VALID_TRUST_FILTERS.has(rawFilters.trust as OkfFilterState["trust"])
      ? (rawFilters.trust as OkfFilterState["trust"])
      : "all",
    lifecycle: VALID_LIFECYCLE_FILTERS.has(rawFilters.lifecycle as OkfFilterState["lifecycle"])
      ? (rawFilters.lifecycle as OkfFilterState["lifecycle"])
      : "all",
    review: VALID_REVIEW_FILTERS.has(rawFilters.review as OkfFilterState["review"])
      ? (rawFilters.review as OkfFilterState["review"])
      : "all",
    tag: typeof rawFilters.tag === "string" ? rawFilters.tag : "",
  };

  const rawSort = (obj.sort && typeof obj.sort === "object"
    ? obj.sort
    : {}) as Record<string, unknown>;
  const sort: OkfSortSpec = {
    field: VALID_SORT_FIELDS.has(rawSort.field as OkfSortField)
      ? (rawSort.field as OkfSortField)
      : "updated",
    dir: rawSort.dir === "asc" ? "asc" : "desc",
  };

  const layout: OkfViewLayout | undefined =
    obj.layout === "table" || obj.layout === "board" ? obj.layout : undefined;
  const query = typeof obj.query === "string" ? obj.query.trim() : "";
  const visibleColumns = Array.isArray(obj.visibleColumns)
    ? Array.from(
        new Set(
          obj.visibleColumns.filter(
            (c): c is OkfColumnId =>
              typeof c === "string" && Object.prototype.hasOwnProperty.call(OKF_COLUMNS, c),
          ),
        ),
      )
    : undefined;

  return {
    id,
    label,
    ...(layout ? { layout } : {}),
    filters,
    ...(query ? { query } : {}),
    sort,
    ...(visibleColumns && visibleColumns.length > 0 ? { visibleColumns } : {}),
    isCustom: true,
  };
}

const MAX_CUSTOM_VIEWS_PER_BUCKET = 20;

export function readOkfCustomViews(workspaceKey: string, objectId: OkfObjectId): OkfSavedView[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(CUSTOM_VIEWS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const bucket = parsed && typeof parsed === "object" ? parsed[customViewsBucketKey(workspaceKey, objectId)] : null;
    if (!Array.isArray(bucket)) return [];
    const seen = new Set<string>();
    const out: OkfSavedView[] = [];
    for (const item of bucket) {
      const sanitized = sanitizeSavedView(item);
      if (!sanitized || seen.has(sanitized.id)) continue;
      seen.add(sanitized.id);
      out.push(sanitized);
      if (out.length >= MAX_CUSTOM_VIEWS_PER_BUCKET) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function writeOkfCustomViews(
  workspaceKey: string,
  objectId: OkfObjectId,
  views: readonly OkfSavedView[],
): void {
  if (typeof window === "undefined") return;
  let parsed: Record<string, unknown> = {};
  try {
    const raw = window.localStorage.getItem(CUSTOM_VIEWS_STORAGE_KEY);
    const candidate = raw ? (JSON.parse(raw) as unknown) : {};
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>;
    }
  } catch {
    parsed = {};
  }
  try {
    const next: Record<string, unknown> = { ...parsed };
    const key = customViewsBucketKey(workspaceKey, objectId);
    const bounded = views.slice(0, MAX_CUSTOM_VIEWS_PER_BUCKET);
    if (bounded.length === 0) {
      delete next[key];
    } else {
      next[key] = bounded;
    }
    window.localStorage.setItem(CUSTOM_VIEWS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or private-mode failures cleanly
  }
}

export function makeCustomSavedViewId(label: string, existingIds: ReadonlySet<string>): string {
  const baseSlug =
    label
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28) || "view";
  let candidate = `custom:${baseSlug}`;
  let idx = 2;
  while (existingIds.has(candidate)) {
    candidate = `custom:${baseSlug}-${idx}`;
    idx += 1;
  }
  return candidate;
}

export function doesCustomViewMatchState(
  view: OkfSavedView,
  state: {
    filters: OkfFilterState;
    query: string;
    sort: OkfSortSpec;
    layout: OkfViewLayout;
    visibleColumns: readonly OkfColumnId[];
  },
): boolean {
  if (view.filters.trust !== state.filters.trust) return false;
  if (view.filters.lifecycle !== state.filters.lifecycle) return false;
  if (view.filters.review !== state.filters.review) return false;
  if (view.filters.tag.trim() !== state.filters.tag.trim()) return false;
  if ((view.query ?? "").trim() !== state.query.trim()) return false;
  if (view.sort.field !== state.sort.field || view.sort.dir !== state.sort.dir) return false;
  if (view.layout && view.layout !== state.layout) return false;
  if (view.visibleColumns && view.visibleColumns.length > 0) {
    if (view.visibleColumns.length !== state.visibleColumns.length) return false;
    for (let i = 0; i < view.visibleColumns.length; i += 1) {
      if (view.visibleColumns[i] !== state.visibleColumns[i]) return false;
    }
  }
  return true;
}

export type OkfTableDensity = "normal" | "compact";
export type OkfTablePageSize = 25 | 50 | "all";

export function readOkfBoardGroupBy(): OkfBoardGroupBy {
  if (typeof window === "undefined") return "trust";
  try {
    const raw = window.localStorage.getItem(BOARD_GROUP_BY_STORAGE_KEY);
    if (raw === "object" || raw === "priority") return raw;
    return "trust";
  } catch {
    return "trust";
  }
}

export function writeOkfBoardGroupBy(groupBy: OkfBoardGroupBy): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(BOARD_GROUP_BY_STORAGE_KEY, groupBy);
  } catch {
    // Ignore storage quota or private-mode failures cleanly
  }
}

export function readOkfTableDensity(): OkfTableDensity {
  if (typeof window === "undefined") return "normal";
  try {
    return window.localStorage.getItem(TABLE_DENSITY_STORAGE_KEY) === "compact" ? "compact" : "normal";
  } catch {
    return "normal";
  }
}

export function writeOkfTableDensity(density: OkfTableDensity): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(TABLE_DENSITY_STORAGE_KEY, density);
  } catch {
    // Ignore storage quota or private-mode failures cleanly
  }
}

export function readOkfTablePageSize(): OkfTablePageSize {
  if (typeof window === "undefined") return 25;
  try {
    const raw = window.localStorage.getItem(TABLE_PAGE_SIZE_STORAGE_KEY);
    if (raw === "50") return 50;
    if (raw === "all") return "all";
    return 25;
  } catch {
    return 25;
  }
}

export function writeOkfTablePageSize(size: OkfTablePageSize): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(TABLE_PAGE_SIZE_STORAGE_KEY, String(size));
  } catch {
    // Ignore storage quota or private-mode failures cleanly
  }
}

export function readOkfMoreObjectsExpanded(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(MORE_OBJECTS_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeOkfMoreObjectsExpanded(expanded: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(MORE_OBJECTS_STORAGE_KEY, expanded ? "1" : "0");
  } catch {
    // Ignore storage quota or private-mode failures cleanly
  }
}

export function readOkfWorkspacePrefs(objectId: OkfObjectId): OkfStoredObjectPrefs {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, OkfStoredObjectPrefs>;
    const entry = parsed && typeof parsed === "object" ? parsed[objectId] : undefined;
    return entry && typeof entry === "object" ? entry : {};
  } catch {
    return {};
  }
}

export function writeOkfWorkspacePrefs(objectId: OkfObjectId, prefs: OkfStoredObjectPrefs): void {
  if (typeof window === "undefined") return;
  let parsed: Record<string, OkfStoredObjectPrefs> = {};
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    const candidate = raw ? (JSON.parse(raw) as unknown) : {};
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, OkfStoredObjectPrefs>;
    }
  } catch {
    parsed = {};
  }
  try {
    const next = { ...parsed, [objectId]: prefs };
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or private-mode failures cleanly
  }
}

// ── Record Drawer Show Page Helpers (Gói 1) ──────────────────────────────────

export interface OkfDrawerFieldDef {
  key: string;
  label: string;
  kind: "text" | "date" | "url" | "email" | "select";
  placeholder: string;
  options?: readonly string[];
}

export interface OkfDrawerRelation {
  path: string;
  title: string;
  entityType: string;
  icon: KnowledgeIconName;
  kind: "link" | "supersedes" | "source";
  badge: string;
}

const DRAWER_FIELDS_BY_TYPE: Readonly<Record<string, readonly OkfDrawerFieldDef[]>> = {
  company: [
    { key: "domain", label: "Domain", kind: "url", placeholder: "Add domain…" },
    { key: "industry", label: "Industry", kind: "text", placeholder: "Add industry…" },
    { key: "owner", label: "Owner", kind: "text", placeholder: "Assign owner…" },
  ],
  person: [
    { key: "role", label: "Role", kind: "text", placeholder: "Add role…" },
    { key: "company", label: "Company", kind: "text", placeholder: "Add company…" },
    { key: "email", label: "Email", kind: "email", placeholder: "Add email…" },
    { key: "owner", label: "Owner", kind: "text", placeholder: "Assign owner…" },
  ],
  meeting: [
    { key: "date", label: "Date", kind: "date", placeholder: "Set meeting date" },
    { key: "participants", label: "Participants", kind: "text", placeholder: "Add participants…" },
    { key: "owner", label: "Owner", kind: "text", placeholder: "Assign owner…" },
  ],
  decision: [
    { key: "owner", label: "Owner", kind: "text", placeholder: "Assign owner…" },
    { key: "phase", label: "Phase", kind: "text", placeholder: "Add phase…" },
  ],
  task: [
    {
      key: "task_status",
      label: "Task status",
      kind: "select",
      placeholder: "Set status",
      options: ["open", "in-progress", "blocked", "done"],
    },
    { key: "assignee", label: "Assignee", kind: "text", placeholder: "Assign person…" },
    { key: "due", label: "Due date", kind: "date", placeholder: "Set due date" },
    {
      key: "priority",
      label: "Priority",
      kind: "select",
      placeholder: "Set priority",
      options: ["high", "medium", "low"],
    },
  ],
  project: [
    { key: "phase", label: "Phase", kind: "text", placeholder: "Add phase…" },
    { key: "owner", label: "Owner", kind: "text", placeholder: "Assign owner…" },
  ],
};

const SUMMARY_DRAWER_FIELD: OkfDrawerFieldDef = {
  key: "summary",
  label: "Summary",
  kind: "text",
  placeholder: "Add 1-line summary…",
};

const DEFAULT_DRAWER_FIELDS: readonly OkfDrawerFieldDef[] = [
  { key: "owner", label: "Owner", kind: "text", placeholder: "Assign owner…" },
];

export function getDrawerEditableFields(entityType: string): readonly OkfDrawerFieldDef[] {
  const norm = (entityType || "").trim().toLowerCase();
  const base = DRAWER_FIELDS_BY_TYPE[norm] ?? DEFAULT_DRAWER_FIELDS;
  return base.some((f) => f.key === "summary") ? base : [...base, SUMMARY_DRAWER_FIELD];
}

export function getObjectDisplayMeta(entityType: string): {
  label: string;
  singular: string;
  icon: KnowledgeIconName;
} {
  const norm = (entityType || "").trim().toLowerCase();
  const builtin = BUILTIN_OBJECTS.find((o) => o.id === norm);
  if (builtin) {
    return { label: builtin.label, singular: builtin.singular, icon: builtin.icon };
  }
  return {
    label: pluralizeCustomType(norm || "item"),
    singular: humanizeSlug(norm || "item"),
    icon: norm === "research" ? "bookOpen" : "folder",
  };
}

const FENCED_CODE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const INLINE_CODE_RE = /`[^`\n]+`/g;
const WIKILINK_RE = /\[\[([^\[\]\n]+)\]\]/g;

function normalizeMatchKey(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/^\/+/, "")
    .replace(/\.md$/i, "")
    .replace(/[\s_]+/g, "-");
}

/** Extract resolved outgoing relations (wikilinks, superseded_by, bundle sources) for the Relations tab. */
export function extractOutgoingRelations(opts: {
  body: string;
  path: string;
  supersededByPath: string | null;
  sourceBundlePaths: readonly string[];
  files: readonly string[];
  resolveTitle: (p: string) => string;
}): OkfDrawerRelation[] {
  const { body, path, supersededByPath, sourceBundlePaths, files, resolveTitle } = opts;
  const selfClean = path.replace(/^\/+/, "");

  // Build fast lookup indices from workspace files
  const byExact = new Map<string, string>();
  const byNoExt = new Map<string, string>();
  const byStem = new Map<string, string>();
  const byTitle = new Map<string, string>();
  for (const rawFile of files) {
    const clean = rawFile.replace(/^\/+/, "");
    if (!clean || clean === selfClean) continue;
    byExact.set(clean.toLowerCase(), clean);
    byNoExt.set(clean.replace(/\.md$/i, "").toLowerCase(), clean);
    const stem = (clean.split("/").pop() ?? clean).replace(/\.md$/i, "").toLowerCase();
    if (!byStem.has(stem)) byStem.set(stem, clean);
    const titleKey = normalizeMatchKey(resolveTitle(clean));
    if (titleKey && !byTitle.has(titleKey)) byTitle.set(titleKey, clean);
  }

  const resolveWikiTarget = (rawTarget: string): string | null => {
    const cleaned = rawTarget.split("|", 1)[0].split("#", 1)[0].trim();
    if (!cleaned) return null;
    const lower = cleaned.replace(/^\/+/, "").toLowerCase();
    const noExt = lower.replace(/\.md$/i, "");
    const norm = normalizeMatchKey(cleaned);
    return (
      byExact.get(lower) ??
      byExact.get(`kg/${lower}`) ??
      byNoExt.get(noExt) ??
      byNoExt.get(`kg/${noExt}`) ??
      byNoExt.get(`kg/entities/${noExt}`) ??
      byStem.get(norm) ??
      byTitle.get(norm) ??
      null
    );
  };

  const results: OkfDrawerRelation[] = [];
  const seen = new Set<string>();

  const pushRel = (targetPath: string, kind: OkfDrawerRelation["kind"], badge: string) => {
    const clean = targetPath.replace(/^\/+/, "");
    if (!clean || clean === selfClean || seen.has(clean)) return;
    seen.add(clean);
    const etype = inferEntityTypeFromPath(clean);
    const meta = getObjectDisplayMeta(etype);
    results.push({
      path: clean,
      title: resolveTitle(clean) || friendlyPageTitle(clean),
      entityType: etype,
      icon: meta.icon,
      kind,
      badge,
    });
  };

  if (supersededByPath) {
    pushRel(supersededByPath, "supersedes", "Replacement");
  }
  for (const srcPath of sourceBundlePaths) {
    pushRel(srcPath, "source", "Source");
  }

  const strippedBody = body.replace(FENCED_CODE_RE, " ").replace(INLINE_CODE_RE, " ");
  let match: RegExpExecArray | null;
  WIKILINK_RE.lastIndex = 0;
  while ((match = WIKILINK_RE.exec(strippedBody)) !== null) {
    const resolved = resolveWikiTarget(match[1]);
    if (resolved) {
      const etype = inferEntityTypeFromPath(resolved);
      pushRel(resolved, "link", getObjectDisplayMeta(etype).singular);
    }
  }

  return results;
}
