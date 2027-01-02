/** knowledgeFriendly — Human-first presentation, categorization, Vietnamese-safe slugging,
 *  and lossless YAML frontmatter helpers for the Notion-style Knowledge Hub. */
import type { KnowledgeIconName } from "./okf-workspace/KnowledgeIcon";
import { formatWorkspaceDisplay } from "./workspaceIcons";
import {
  formatYamlScalar,
  isYamlMap,
  parseFrontmatterDocument,
  parseYamlFrontmatter,
  patchYamlFrontmatterField,
  patchYamlFrontmatterList,
  splitFrontmatter,
  yamlAsLowerMap,
  yamlAsLowerMapList,
  yamlAsString,
  yamlAsStringList,
} from "../ui-kit/frontmatter";

export { formatYamlScalar };

export type LibraryCategory =
  | "pages"
  | "meetings"
  | "people"
  | "projects"
  | "tasks"
  | "topics"
  | "files"
  | "system";

export interface CategoryMeta {
  id: LibraryCategory;
  label: string;
  singular: string;
  icon: KnowledgeIconName;
  description: string;
}

export const LIBRARY_CATEGORIES: readonly CategoryMeta[] = [
  {
    id: "pages",
    label: "Pages & Notes",
    singular: "Page",
    icon: "fileText",
    description: "Guides, wiki pages, and general notes",
  },
  {
    id: "meetings",
    label: "Meeting Notes",
    singular: "Meeting Note",
    icon: "video",
    description: "Summaries and decisions from meetings",
  },
  {
    id: "projects",
    label: "Projects",
    singular: "Project",
    icon: "project",
    description: "Initiatives, plans, and deliverables",
  },
  {
    id: "people",
    label: "People",
    singular: "Person",
    icon: "user",
    description: "Teammates, partners, and contacts",
  },
  {
    id: "tasks",
    label: "Tasks",
    singular: "Task",
    icon: "checkSquare",
    description: "Tracked follow-ups and action items",
  },
  {
    id: "topics",
    label: "Topics & Orgs",
    singular: "Topic",
    icon: "concept",
    description: "Companies, concepts, and topics",
  },
  {
    id: "files",
    label: "Uploaded Files",
    singular: "File",
    icon: "folder",
    description: "PDFs, docs, images, and reference files",
  },
] as const;

export const CATEGORY_BY_ID: Record<LibraryCategory, CategoryMeta> = {
  pages: LIBRARY_CATEGORIES[0],
  meetings: LIBRARY_CATEGORIES[1],
  projects: LIBRARY_CATEGORIES[2],
  people: LIBRARY_CATEGORIES[3],
  tasks: LIBRARY_CATEGORIES[4],
  topics: LIBRARY_CATEGORIES[5],
  files: LIBRARY_CATEGORIES[6],
  system: {
    id: "system",
    label: "System",
    singular: "System",
    icon: "sliders",
    description: "Workspace configuration and AI instructions",
  },
};

const UPPER_ACRONYMS = new Set([
  "AI",
  "API",
  "AWS",
  "CEO",
  "CTO",
  "FAQ",
  "HR",
  "IT",
  "KPI",
  "OKR",
  "PDF",
  "PM",
  "PR",
  "Q1",
  "Q2",
  "Q3",
  "Q4",
  "QA",
  "SOP",
  "TINA",
  "UI",
  "UX",
]);

/** Convert Vietnamese + Unicode titles into clean ASCII file slugs. */
export function slugifyTitle(title: string): string {
  const normalized = title
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || "untitled";
}

/** Strip the 16-hex backend upload hash prefix (`a1b2c3d4e5f60708-Report.pdf` -> `Report.pdf`). */
export function stripUploadHash(filename: string): string {
  return filename.replace(/^[0-9a-f]{16}-/i, "");
}

/** Humanize a filename or workspace slug into Title Case. */
export function humanizeSlug(raw: string): string {
  const words = raw
    .replace(/[-_]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return "Untitled";
  return words
    .map((word) => {
      const upper = word.toUpperCase();
      if (UPPER_ACRONYMS.has(upper)) return upper;
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(" ");
}

/** Classify a workspace path into a friendly non-tech library section. */
export function categorizePath(path: string): LibraryCategory {
  const clean = path.replace(/^\/+/, "");
  if (clean.startsWith("uploads/")) return "files";
  if (clean.startsWith("kg/entities/")) {
    const base = clean.split("/").pop()?.toLowerCase() ?? "";
    if (base === "index.md" || base === "log.md") return "system";
    if (clean.startsWith("kg/entities/meeting/")) return "meetings";
    if (clean.startsWith("kg/entities/person/")) return "people";
    if (clean.startsWith("kg/entities/project/")) return "projects";
    if (clean.startsWith("kg/entities/task/")) return "tasks";
    return "topics";
  }
  if (clean.startsWith("wiki/meetings/")) return "meetings";
  if (
    clean === "CLAUDE.md" ||
    clean === "kg/index.md" ||
    clean === "kg/log.md" ||
    clean.startsWith("agents/") ||
    clean.startsWith("views/") ||
    clean.startsWith("routines/") ||
    clean.startsWith("policy/") ||
    clean.startsWith("skills/") ||
    clean.startsWith(".")
  ) {
    return "system";
  }
  if (
    clean === "README.md" ||
    clean.startsWith("wiki/") ||
    clean.startsWith("notes/") ||
    clean.startsWith("docs/") ||
    clean.startsWith("mail/") ||
    clean.startsWith("sources/") ||
    clean.startsWith("concepts/") ||
    clean.toLowerCase().endsWith(".md")
  ) {
    return "pages";
  }
  return "files";
}

export function isUploadedOrNonMarkdown(path: string): boolean {
  return path.startsWith("uploads/") || !path.toLowerCase().endsWith(".md");
}

export function fileExtensionBadge(path: string): string {
  const base = stripUploadHash(path.split("/").pop() ?? path);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "FILE";
  return base.slice(dot + 1).toUpperCase().slice(0, 6);
}

const GENERIC_SECTION_HEADINGS = new Set([
  "executive summary",
  "summary",
  "overview",
  "notes",
  "result",
  "results",
  "tóm tắt",
  "tổng quan",
  "ghi chú",
  "kết quả",
]);

const HASH_NOTE_BASENAME_RE = /^(\d{4})-(\d{2})-(\d{2})-([0-9a-f]{8,16})\.md$/i;
const NOTES_HASH_SUFFIX_RE = /-[0-9a-z]{4}\.md$/i;
const TASK_HEX_SUFFIX_RE = /-[0-9a-f]{8}$/i;
const BRIEF_ROW_RE = /^brief-row-(\d+)\.md$/i;
const TASK_MEETING_RE = /^meeting-(\d+)-/i;

/** Whether a workspace markdown path is likely a generated note whose filename hides its real title. */
export function needsNoteTitleHydration(path: string): boolean {
  const clean = path.replace(/^\/+/, "");
  if (!clean.toLowerCase().endsWith(".md")) return false;
  if (
    clean.startsWith("notes/") ||
    clean.startsWith("kg/entities/meeting/") ||
    clean.startsWith("kg/entities/task/")
  ) {
    return true;
  }
  const base = clean.split("/").pop() ?? clean;
  return HASH_NOTE_BASENAME_RE.test(base) || NOTES_HASH_SUFFIX_RE.test(base);
}

/** Extract a meeting ID implied by a workspace file path or its frontmatter/reference metadata. */
export function inferSourceMeetingId(path: string, content?: string | null): string | undefined {
  const clean = path.replace(/^\/+/, "");
  const folder = /^wiki\/meetings\/(\d+)\//.exec(clean);
  if (folder?.[1]) return folder[1];
  const base = clean.split("/").pop() ?? clean;
  if (clean.startsWith("kg/entities/meeting/")) {
    const briefMatch = BRIEF_ROW_RE.exec(base);
    if (briefMatch?.[1]) return briefMatch[1];
  }
  if (clean.startsWith("kg/entities/task/")) {
    const taskMatch = TASK_MEETING_RE.exec(base);
    if (taskMatch?.[1]) return taskMatch[1];
  }
  if (content) {
    const parsed = parseFrontmatterDocument(content);
    const rawMeetingId = yamlAsString(parsed.dataLower.meeting_id)?.trim();
    if (rawMeetingId && /^\d+$/.test(rawMeetingId)) return rawMeetingId;
  }
  return undefined;
}

/** Extract a short YYYY-MM-DD date string from a file path or YAML frontmatter for duplicate disambiguation. */
export function extractDocumentDateKey(path: string, content?: string | null): string | undefined {
  if (content) {
    const parsed = parseFrontmatterDocument(content);
    for (const key of ["date", "meeting_date", "generated_at", "updated", "created"]) {
      const val = yamlAsString(parsed.dataLower[key])?.trim();
      const m = val?.match(/^(\d{4}-\d{2}-\d{2})/);
      if (m?.[1]) return m[1];
    }
  }
  const mPath = path.match(/(\d{4}-\d{2}-\d{2})/);
  return mPath?.[1];
}

function formatShortNoteDate(year: string, month: string, day: string): string {
  const d = new Date(Number(year), Number(month) - 1, Number(day));
  if (Number.isNaN(d.getTime())) return `${year}-${month}-${day}`;
  try {
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(d);
  } catch {
    return `${year}-${month}-${day}`;
  }
}

export function formatShortIsoDate(isoDate: string): string {
  const m = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return isoDate;
  return formatShortNoteDate(m[1], m[2], m[3]);
}

function fallbackNoteTitleFromBody(path: string, parsed: ParsedDocument): string | null {
  const clean = path.replace(/^\/+/, "");
  const base = clean.split("/").pop() ?? clean;
  const isResearch = clean.startsWith("notes/research/");
  const mH2 = parsed.body.match(/^##[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n|$)/m);
  if (mH2) {
    const candidate = mH2[1].replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[*_`[\]]/g, "").trim();
    if (candidate && !GENERIC_SECTION_HEADINGS.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  const hashMatch = base.match(HASH_NOTE_BASENAME_RE);
  if (hashMatch) {
    const [, y, m, d, hex] = hashMatch;
    const prefix = isResearch ? "Research" : "Note";
    return `${prefix} · ${formatShortNoteDate(y, m, d)} (${hex.slice(0, 4)})`;
  }
  return null;
}

/** Produce a clean, human-readable title for any workspace path (optionally using content). */
export function friendlyPageTitle(path: string, content?: string | null): string {
  if (content) {
    const parsed = parseDocumentClean(content, path);
    if (parsed.explicitTitle) return parsed.explicitTitle;
    const bodyFallback = fallbackNoteTitleFromBody(path, parsed);
    if (bodyFallback) return bodyFallback;
  }
  const clean = path.replace(/^\/+/, "");
  if (clean === "README.md") return "Space Home";
  if (clean === "CLAUDE.md") return "AI Instructions";
  const base = clean.split("/").pop() ?? clean;
  if (clean.startsWith("uploads/") || !clean.toLowerCase().endsWith(".md")) {
    return stripUploadHash(base);
  }
  if (clean.startsWith("kg/entities/meeting/")) {
    const briefMatch = BRIEF_ROW_RE.exec(base);
    if (briefMatch?.[1]) return `Meeting Brief #${briefMatch[1]}`;
  }
  let stem = base.replace(/\.md$/i, "");
  if (clean.startsWith("kg/entities/task/")) {
    stem = stem.replace(TASK_HEX_SUFFIX_RE, "");
  }
  return humanizeSlug(stem);
}

/** Friendly display name for a workspace in non-tech UI. */
export function friendlyWorkspaceLabel(
  name: string,
  kind: "personal" | "extra" | "shared" | "global",
): string {
  if (kind === "global") return "Templates & Guides";
  if (kind === "personal") {
    const lower = name.trim().toLowerCase();
    if (!lower || lower === "personal" || lower === "seed") return "My Space";
    return name;
  }
  if (kind === "shared" && /^[a-z0-9_-]+$/i.test(name)) {
    return formatWorkspaceDisplay(name);
  }
  return name || "Untitled Space";
}

/** Friendly permission label for non-tech users. */
export function friendlyRoleLabel(role?: string, kind?: "personal" | "extra" | "shared" | "global"): string {
  if (kind === "global") return "View only";
  const r = (role ?? "").toLowerCase();
  if (r === "owner") return "Owner";
  if (r === "contributor") return "Can edit";
  if (r === "viewer" || r === "read-only") return "View only";
  if (kind === "shared") return "Member";
  return "Private";
}

/** Friendly entity type label for Connections Map & badges. */
export function friendlyEntityType(type: string): string {
  const lower = type.trim().toLowerCase();
  const map: Record<string, string> = {
    person: "Person",
    meeting: "Meeting",
    project: "Project",
    task: "Task",
    topic: "Topic",
    company: "Company",
    organization: "Company",
    page: "Page",
    tag: "Tag",
  };
  return map[lower] ?? humanizeSlug(type);
}

/** Friendly plural lane label for Connections Map columns. */
export function friendlyEntityLaneLabel(type: string): string {
  const lower = type.trim().toLowerCase();
  const map: Record<string, string> = {
    person: "People",
    meeting: "Meetings",
    project: "Projects",
    task: "Tasks",
    topic: "Topics",
    company: "Companies",
    organization: "Companies",
    page: "Pages",
    tag: "Tags",
  };
  return map[lower] ?? humanizeSlug(type);
}

// ── Lossless Frontmatter & Clean Document Parsing ────────────────────────────

const LEADING_H1_RE = /^(\s*)#[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n|$)/;
const LEADING_DUP_HEADING_RE = /^(\s*)(#{2,3})[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n|$)/;

export type OkfTrustTier = "human-reviewed" | "machine-confirmed" | "unverified";
export type OkfLifecycleStatus = "draft" | "stable" | "deprecated" | "unknown";

export interface OkfActorEvent {
  by: string;
  at: string;
}

export interface OkfSourceEntry {
  id: string | null;
  resource: string;
  label: string;
  title: string | null;
  author: string | null;
  lastModified: string | null;
  description: string | null;
  /** Safe external http(s) URL, or null (never javascript:/data:/file:). */
  externalHref: string | null;
  /** Safe resolved in-bundle Markdown path, or null. */
  bundlePath: string | null;
  /** Canonical TINA transcript segment audio clip URL (`/api/transcripts/by-id/<id>/segments/<seg>/audio`), or null. */
  audioUrl: string | null;
  /** Numeric TINA meeting ID extracted from `/meetings/<id>` or canonical transcript audio URL, or null. */
  meetingId: string | null;
}

export interface OkfDocMetadata {
  hasOkfFields: boolean;
  okfVersion: string | null;
  generatedBy: string | null;
  generatedAt: string | null;
  verifiedEvents: OkfActorEvent[];
  currentVerifications: OkfActorEvent[];
  latestVerification: OkfActorEvent | null;
  latestHumanVerification: OkfActorEvent | null;
  hadHumanVerification: boolean;
  verifiedBeforeLastChange: boolean;
  trustTier: OkfTrustTier;
  lifecycleStatus: OkfLifecycleStatus;
  rawStatus: string | null;
  isContested: boolean;
  staleAfter: string | null;
  isStale: boolean;
  staleMalformed: boolean;
  rawSupersededBy: string | null;
  supersededByPath: string | null;
  sources: OkfSourceEntry[];
  sourcesCount: number;
}

const OKF_KNOWN_STATUSES = new Set<string>(["draft", "stable", "deprecated"]);
const OKF_RESERVED_FILES = new Set<string>(["index.md", "log.md"]);
const OKF_FULL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const OKF_RFC3339_DT_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/;
const OKF_URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const OKF_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const OKF_ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;
const OKF_CANONICAL_AUDIO_RE = /^\/api\/transcripts\/by-id\/([1-9]\d*)\/segments\/[^?#\s/]+\/audio$/;
const OKF_CANONICAL_MEETING_RE = /^\/meetings\/([1-9]\d*)(?:[/?#].*)?$/;

function isReservedOkfFile(docPath: string): boolean {
  const clean = docPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const base = clean.split("/").pop()?.toLowerCase() ?? "";
  return OKF_RESERVED_FILES.has(base);
}

/** Return true for editable OKF concept paths (knowledge roots, `.md`, no dotfiles/dot-dirs, non-reserved). */
export function isOkfConceptPath(docPath: string): boolean {
  const clean = docPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean) return false;
  const parts = clean.split("/");
  if (parts.some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("."))) return false;
  return (
    /^(?:kg|wiki|notes|sources|concepts|docs)\//i.test(clean) &&
    clean.toLowerCase().endsWith(".md") &&
    !isReservedOkfFile(clean)
  );
}

const OKF_UNSAFE_URL_CHAR_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\\]/;

/** Validate an external `http:` / `https:` URL safely (rejecting javascript:, data:, userinfo, triple-slash, control/bidi chars). */
export function safeExternalHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || OKF_UNSAFE_URL_CHAR_RE.test(trimmed)) return null;
  if (!/^https?:\/\/[^/]/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** Extract UTC `YYYY-MM-DD` (years 1000..9999) from a valid RFC 3339 timestamp for `<input type="date">`. */
export function formatOkfDateInput(staleAfter: string | null): string {
  if (!staleAfter) return "";
  const ms = parseOkfRfc3339Ms(staleAfter);
  if (ms === null) return "";
  const dt = new Date(ms);
  const year = dt.getUTCFullYear();
  if (year < 1000 || year > 9999) return "";
  return dt.toISOString().slice(0, 10);
}

/** Parse an OKF v0.3 RFC 3339 timestamp (`date-time` with offset or `full-date` as UTC midnight).
 *  Rejects naive date-times without an explicit timezone offset (§5) and supports leap seconds (`:60`)
 *  and lowercase `t` consistently across all JS engines. */
export function parseOkfRfc3339Ms(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  const dateOnly = OKF_FULL_DATE_RE.exec(s);
  if (dateOnly) {
    const y = Number(dateOnly[1]);
    const m = Number(dateOnly[2]);
    const d = Number(dateOnly[3]);
    const dt = new Date(Date.UTC(y, m - 1, d, 0, 0, 0));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
    return dt.getTime();
  }
  const dtMatch = OKF_RFC3339_DT_RE.exec(s);
  if (!dtMatch) return null;
  const y = Number(dtMatch[1]);
  const m = Number(dtMatch[2]);
  const d = Number(dtMatch[3]);
  const hh = Number(dtMatch[4]);
  const mm = Number(dtMatch[5]);
  const ss = Number(dtMatch[6]);
  if (hh > 23 || mm > 59 || ss > 60) return null;
  let offsetMs = 0;
  if (dtMatch[9]) {
    const sign = dtMatch[9] === "-" ? -1 : 1;
    const offH = Number(dtMatch[10]);
    const offM = Number(dtMatch[11]);
    if (offH > 23 || offM > 59) return null;
    offsetMs = sign * (offH * 60 + offM) * 60_000;
  }
  const checkDate = new Date(Date.UTC(y, m - 1, d));
  if (checkDate.getUTCFullYear() !== y || checkDate.getUTCMonth() !== m - 1 || checkDate.getUTCDate() !== d) {
    return null;
  }
  const fracRaw = dtMatch[7] ?? "";
  const fracMs = fracRaw ? Number(fracRaw.slice(0, 3).padEnd(3, "0")) : 0;
  const isLeap = ss === 60;
  const baseUtc = isLeap
    ? Date.UTC(y, m - 1, d, hh, mm, 59, 0) + 1000
    : Date.UTC(y, m - 1, d, hh, mm, ss, fracMs);
  const epochMs = baseUtc - offsetMs;
  return Number.isFinite(epochMs) ? epochMs : null;
}

/** Resolve an OKF v0.3 in-bundle path field (`superseded_by`) safely without escaping `kg/` or workspace root.
 *  Rejects external schemes (before and after percent-decoding), double-encoded traversal markers, dotfiles,
 *  and (when `markdownOnly` is set) trailing slashes or non-`.md` targets. */
export function resolveOkfBundlePath(
  target: string,
  sourceRelPath: string,
  options?: { markdownOnly?: boolean },
): string | null {
  const raw = target.trim();
  if (!raw || OKF_CONTROL_CHAR_RE.test(raw) || raw.includes("\\")) return null;
  if (OKF_URI_SCHEME_RE.test(raw) || raw.startsWith("//")) return null;
  const withoutFrag = raw.split("#", 1)[0].split("?", 1)[0].trim();
  if (!withoutFrag) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutFrag);
  } catch {
    return null;
  }
  if (
    !decoded ||
    OKF_CONTROL_CHAR_RE.test(decoded) ||
    decoded.includes("\\") ||
    OKF_URI_SCHEME_RE.test(decoded) ||
    decoded.startsWith("//") ||
    OKF_ENCODED_TRAVERSAL_RE.test(decoded)
  ) {
    return null;
  }
  if (options?.markdownOnly && (decoded.endsWith("/") || !decoded.toLowerCase().endsWith(".md"))) {
    return null;
  }

  const cleanSource = sourceRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const inKg = !cleanSource || cleanSource === "kg" || cleanSource.startsWith("kg/");
  const rootPrefix = inKg ? "kg" : "";

  const normalizeInsideRoot = (parts: string[]): string | null => {
    const stack: string[] = [];
    for (const part of parts) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (stack.length === 0) return null; // Escapes bundle root
        stack.pop();
      } else {
        stack.push(part);
      }
    }
    if (stack.length === 0) return null;
    // OKF v0.3 §3.2 rule 4: dotfiles and dot-directories are not part of the bundle.
    if (stack.some((seg) => seg.startsWith("."))) return null;
    const joined = stack.join("/");
    return rootPrefix ? `${rootPrefix}/${joined}` : joined;
  };

  if (decoded.startsWith("/")) {
    return normalizeInsideRoot(decoded.slice(1).split("/"));
  }
  const sourceInRoot = rootPrefix && cleanSource.startsWith(`${rootPrefix}/`)
    ? cleanSource.slice(rootPrefix.length + 1)
    : cleanSource;
  const sourceParts = sourceInRoot ? sourceInRoot.split("/") : [];
  sourceParts.pop(); // containing directory
  return normalizeInsideRoot([...sourceParts, ...decoded.split("/")]);
}

/** Parse OKF v0.3 provenance, dynamic trust tier, and lifecycle fields from raw YAML frontmatter. */
export function parseOkfMetadata(rawFrontmatter: string, docPath: string, nowMs: number = Date.now()): OkfDocMetadata {
  const emptyMeta = (okfVersion: string | null = null): OkfDocMetadata => ({
    hasOkfFields: false,
    okfVersion,
    generatedBy: null,
    generatedAt: null,
    verifiedEvents: [],
    currentVerifications: [],
    latestVerification: null,
    latestHumanVerification: null,
    hadHumanVerification: false,
    verifiedBeforeLastChange: false,
    trustTier: "unverified",
    lifecycleStatus: "stable",
    rawStatus: null,
    isContested: false,
    staleAfter: null,
    isStale: false,
    staleMalformed: false,
    rawSupersededBy: null,
    supersededByPath: null,
    sources: [],
    sourcesCount: 0,
  });

  if (!rawFrontmatter.trim()) return emptyMeta();
  const parsedYaml = parseYamlFrontmatter(rawFrontmatter);
  const data = parsedYaml.dataLower;
  const okfVersion = yamlAsString(data.okf_version)?.trim() || null;

  // OKF v0.3 §3.1: `index.md` and `log.md` are reserved bundle files, never concepts.
  if (isReservedOkfFile(docPath)) {
    return emptyMeta(okfVersion);
  }

  // 1. generated (fail closed if present with unparseable value or invalid `at`)
  const rawGen = data.generated;
  const genHasContent = rawGen !== undefined && rawGen !== null;
  const genObj = yamlAsLowerMap(rawGen);
  const generatedBy = yamlAsString(genObj?.by)?.trim() || null;
  const hasGenAtKey = Boolean(genObj && Object.prototype.hasOwnProperty.call(genObj, "at"));
  const rawGenAtVal = hasGenAtKey ? genObj!.at : undefined;
  const rawGenAt = yamlAsString(rawGenAtVal);
  const genAtNonScalar = Boolean(hasGenAtKey && rawGenAtVal !== null && rawGenAtVal !== undefined && rawGenAt === null);
  const genAtPresent = rawGenAt !== null && rawGenAt.trim().length > 0;
  const genAtMs = genAtPresent ? parseOkfRfc3339Ms(rawGenAt!) : null;
  const genAtMalformed = Boolean(
    (genHasContent && !isYamlMap(rawGen)) || genAtNonScalar || (genAtPresent && genAtMs === null),
  );
  const generatedAt = genAtPresent ? rawGenAt!.trim() : null;

  // 2. verified + dynamic trust tier (§5.2 & §5.3, sorted by `at` instant)
  const rawVerifiedItems = yamlAsLowerMapList(data.verified);
  const verifiedPairs: Array<{ ms: number; ev: OkfActorEvent }> = [];
  const currentPairs: Array<{ ms: number; ev: OkfActorEvent }> = [];
  for (const item of rawVerifiedItems) {
    const by = yamlAsString(item.by)?.trim() || "";
    const at = yamlAsString(item.at)?.trim() || "";
    if (!by || !at) continue;
    const evMs = parseOkfRfc3339Ms(at);
    if (evMs === null) continue;
    const ev: OkfActorEvent = { by, at };
    verifiedPairs.push({ ms: evMs, ev });
    if (!genAtMalformed && (genAtMs === null || evMs >= genAtMs)) {
      currentPairs.push({ ms: evMs, ev });
    }
  }
  verifiedPairs.sort((a, b) => a.ms - b.ms);
  currentPairs.sort((a, b) => a.ms - b.ms);
  const verifiedEvents = verifiedPairs.map((p) => p.ev);
  const currentVerifications = currentPairs.map((p) => p.ev);
  const isHumanActor = (actor: string) => actor.startsWith("human:") && actor.slice(6).trim().length > 0;
  const currentHumanEvents = currentVerifications.filter((ev) => isHumanActor(ev.by));
  const latestVerification = currentVerifications.length > 0 ? currentVerifications[currentVerifications.length - 1] : null;
  const latestHumanVerification = currentHumanEvents.length > 0 ? currentHumanEvents[currentHumanEvents.length - 1] : null;
  const hadHumanVerification = verifiedEvents.some((ev) => isHumanActor(ev.by));

  const trustTier: OkfTrustTier =
    currentHumanEvents.length > 0
      ? "human-reviewed"
      : currentVerifications.length > 0
        ? "machine-confirmed"
        : "unverified";
  const verifiedBeforeLastChange = verifiedEvents.length > 0 && currentVerifications.length === 0;

  // 3. status (§5.4)
  const statusVal = yamlAsString(data.status);
  let lifecycleStatus: OkfLifecycleStatus = "stable";
  let rawStatus: string | null = null;
  if (statusVal !== null) {
    const cleaned = statusVal.trim();
    if (OKF_KNOWN_STATUSES.has(cleaned)) {
      lifecycleStatus = cleaned as OkfLifecycleStatus;
      rawStatus = cleaned;
    } else if (cleaned) {
      lifecycleStatus = "unknown";
      rawStatus = cleaned;
    }
  }
  const rawDecisionStatus = yamlAsString(data["x-tina-decision-status"])?.trim().toLowerCase() || "";
  const isContested = Boolean(
    lifecycleStatus !== "deprecated" &&
      (rawStatus?.toLowerCase() === "contested" || rawDecisionStatus === "contested"),
  );

  // 4. stale_after (§5.5 — unparseable MUST NOT be treated as fresh)
  const rawStale = data.stale_after;
  const staleVal = yamlAsString(rawStale);
  let staleAfter: string | null = null;
  let isStale = false;
  let staleMalformed = false;
  if (rawStale !== undefined && rawStale !== null && staleVal === null) {
    isStale = true;
    staleMalformed = true;
  } else if (staleVal !== null) {
    const cleaned = staleVal.trim();
    if (cleaned) {
      staleAfter = cleaned;
      const staleMs = parseOkfRfc3339Ms(cleaned);
      if (staleMs === null) {
        isStale = true;
        staleMalformed = true;
      } else {
        isStale = nowMs >= staleMs;
      }
    }
  }

  // 5. superseded_by (§5.4 — only meaningful with status: deprecated; must target a distinct concept `.md`)
  const supVal = yamlAsString(data.superseded_by);
  const rawSupersededBy = supVal?.trim() || null;
  let supersededByPath: string | null = null;
  if (lifecycleStatus === "deprecated" && rawSupersededBy) {
    const resolved = resolveOkfBundlePath(rawSupersededBy, docPath, { markdownOnly: true });
    const cleanSelf = docPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (resolved && !isReservedOkfFile(resolved) && resolved !== cleanSelf) {
      supersededByPath = resolved;
    }
  }

  // 6. sources (§5.1)
  const sources: OkfSourceEntry[] = [];
  for (const s of yamlAsLowerMapList(data.sources)) {
    const resource = yamlAsString(s.resource)?.trim() || "";
    if (!resource) continue;
    const id = yamlAsString(s.id)?.trim() || null;
    const title = yamlAsString(s.title)?.trim() || null;
    const author = yamlAsString(s.author)?.trim() || null;
    const lastModified =
      yamlAsString(s.last_modified)?.trim() ||
      yamlAsString(s.retrieved_at)?.trim() ||
      yamlAsString(s.at)?.trim() ||
      null;
    const description = yamlAsString(s.description)?.trim() || yamlAsString(s.note)?.trim() || null;
    const audioMatch = !resource.includes("..") ? OKF_CANONICAL_AUDIO_RE.exec(resource) : null;
    const meetingMatch = !resource.includes("..") ? OKF_CANONICAL_MEETING_RE.exec(resource) : null;
    const audioUrl = audioMatch ? resource : null;
    const meetingId = audioMatch ? audioMatch[1] : meetingMatch ? meetingMatch[1] : null;
    const externalHref = audioUrl || meetingId ? null : safeExternalHttpUrl(resource);
    const bundlePath =
      audioUrl || meetingId || externalHref
        ? null
        : resolveOkfBundlePath(resource, docPath, { markdownOnly: true });
    let label = title || resource;
    if (!title) {
      if (meetingId) {
        label = audioUrl ? `Meeting #${meetingId} audio clip` : `Meeting #${meetingId}`;
      } else if (bundlePath) {
        label = friendlyPageTitle(bundlePath);
      } else if (externalHref) {
        try {
          const u = new URL(externalHref);
          const cleanPath = u.pathname && u.pathname !== "/" ? u.pathname.replace(/\/+$/, "") : "";
          label = cleanPath ? `${u.hostname}${cleanPath}` : u.hostname;
        } catch {
          label = resource;
        }
      }
    }
    sources.push({
      id,
      resource,
      label,
      title,
      author,
      lastModified,
      description,
      externalHref,
      bundlePath,
      audioUrl,
      meetingId,
    });
  }

  // §11.2 rule 1: empty lists/strings/nulls count as absent
  const hasOkfFields = Boolean(
    okfVersion ||
      generatedBy ||
      generatedAt ||
      genAtMalformed ||
      verifiedEvents.length > 0 ||
      staleAfter !== null ||
      staleMalformed ||
      isContested ||
      (lifecycleStatus === "deprecated" && rawSupersededBy !== null) ||
      sources.length > 0 ||
      (rawStatus !== null && OKF_KNOWN_STATUSES.has(rawStatus)),
  );

  return {
    hasOkfFields,
    okfVersion,
    generatedBy,
    generatedAt,
    verifiedEvents,
    currentVerifications,
    latestVerification,
    latestHumanVerification,
    hadHumanVerification,
    verifiedBeforeLastChange,
    trustTier,
    lifecycleStatus,
    rawStatus,
    isContested,
    staleAfter,
    isStale,
    staleMalformed,
    rawSupersededBy,
    supersededByPath,
    sources,
    sourcesCount: sources.length,
  };
}

export interface ParsedDocument {
  hasFrontmatter: boolean;
  rawFrontmatter: string;
  fields: Array<[string, string]>;
  fieldMap: Record<string, string>;
  /** Parsed tag list from frontmatter `tags:` (supports both YAML arrays and comma-separated scalars). */
  tags: string[];
  /** Parsed Open Knowledge Format (OKF) v0.3 trust, provenance, and lifecycle metadata. */
  okf: OkfDocMetadata;
  body: string;
  /** Non-null when an explicit YAML title or leading `# H1` exists in the content. */
  explicitTitle: string | null;
  /** Always-present display title (falls back to humanized filename). */
  displayTitle: string;
  /** True when the body's very first heading is an `# H1` duplicating `displayTitle`. */
  hasLeadingH1: boolean;
  /** True when a non-H1 leading `##` / `###` heading verbatim-matched YAML `title` and was stripped. */
  hasDuplicateLeadingHeading: boolean;
  /** Body with the leading `# H1` stripped so Title input / Page Header never duplicate it. */
  bodyWithoutLeadingH1: string;
}

export function parseDocumentClean(raw: string, path: string, nowMs?: number): ParsedDocument {
  const docFm = parseFrontmatterDocument(raw);
  const { hasFrontmatter, rawFrontmatter, body } = docFm;

  const fields: Array<[string, string]> = [];
  const fieldMap: Record<string, string> = {};
  const tags: string[] = [];
  if (hasFrontmatter) {
    for (const field of docFm.fields) {
      if (typeof field.value === "string") {
        const trimmed = field.value.trim();
        if (trimmed) {
          fields.push([field.key, trimmed]);
          fieldMap[field.keyLower] = trimmed;
        }
      } else if (field.keyLower === "participants" && Array.isArray(field.value)) {
        const joined = yamlAsStringList(field.value).join(", ");
        if (joined) {
          fields.push([field.key, joined]);
          fieldMap.participants = joined;
        }
      }
    }
    const rawTags = docFm.dataLower.tags;
    const seenTags = new Set<string>();
    const rawList = Array.isArray(rawTags)
      ? yamlAsStringList(rawTags)
      : typeof rawTags === "string"
        ? rawTags.split(",")
        : [];
    for (const item of rawList) {
      const cleaned = item.trim();
      if (!cleaned) continue;
      const norm = cleaned.toLowerCase();
      if (seenTags.has(norm)) continue;
      seenTags.add(norm);
      tags.push(cleaned);
    }
  }

  const h1Match = body.match(LEADING_H1_RE);
  const h1Text = h1Match ? h1Match[2].replace(/[*_`[\]]/g, "").trim() : null;
  const fmTitle = fieldMap.title?.trim() || null;
  const explicitTitle = fmTitle || h1Text || null;

  const fallbackTitle = (() => {
    const clean = path.replace(/^\/+/, "");
    if (clean === "README.md") return "Space Home";
    if (clean === "CLAUDE.md") return "AI Instructions";
    const base = clean.split("/").pop() ?? clean;
    if (clean.startsWith("uploads/") || !clean.toLowerCase().endsWith(".md")) {
      return stripUploadHash(base);
    }
    return humanizeSlug(base.replace(/\.md$/i, ""));
  })();

  const displayTitle = explicitTitle || fallbackTitle;
  const shouldStripH1 = Boolean(
    h1Match &&
      (!fmTitle ||
        h1Text?.toLowerCase() === fmTitle.toLowerCase() ||
        h1Text?.toLowerCase() === fallbackTitle.toLowerCase()),
  );
  // Also strip a duplicate leading `##` / `###` heading when it verbatim-matches frontmatter `title`
  // (common in agent-generated notes), leaving `hasLeadingH1` false so editor round-trips stay safe.
  const dupHeadingMatch = !h1Match && fmTitle ? body.match(LEADING_DUP_HEADING_RE) : null;
  const dupHeadingText = dupHeadingMatch
    ? dupHeadingMatch[3].replace(/[*_`[\]]/g, "").replace(/\s+/g, " ").trim()
    : null;
  const shouldStripDupHeading = Boolean(
    dupHeadingMatch &&
      fmTitle &&
      dupHeadingText?.toLowerCase() === fmTitle.replace(/\s+/g, " ").trim().toLowerCase(),
  );
  const bodyWithoutLeadingH1 = shouldStripH1 && h1Match
    ? body.slice(h1Match[0].length).replace(/^\r?\n/, "")
    : shouldStripDupHeading && dupHeadingMatch
      ? body.slice(dupHeadingMatch[0].length).replace(/^\r?\n/, "")
      : body.replace(/^\r?\n/, "");

  const okf = parseOkfMetadata(rawFrontmatter, path, nowMs);

  return {
    hasFrontmatter,
    rawFrontmatter,
    fields,
    fieldMap,
    tags,
    okf,
    body,
    explicitTitle,
    displayTitle,
    hasLeadingH1: shouldStripH1,
    hasDuplicateLeadingHeading: shouldStripDupHeading,
    bodyWithoutLeadingH1,
  };
}

/** Surgically update or insert a single scalar YAML field while keeping all other lines byte-intact. */
export function patchFrontmatterField(raw: string, key: string, value: string): string {
  return patchYamlFrontmatterField(raw, key, value);
}

/** Rename a page's human-facing title cleanly in place (updates YAML `title:` when present or OKF,
 *  and keeps a leading `# H1` heading in sync without disturbing frontmatter or body structure). */
export function renameDocumentTitle(raw: string, path: string, nextTitle: string): string {
  const cleanTitle = nextTitle.replace(/\s+/g, " ").trim();
  if (!cleanTitle) return raw;

  const env = splitFrontmatter(raw);
  const replaceLeadingH1 = (body: string, eol: string, insertIfMissing: boolean): string => {
    const match = body.match(/^([ \t]*(?:\r?\n)*)(#[ \t]+)([^\r\n]*)(\r?\n|$)/);
    if (match) {
      const leadWs = match[1] ?? "";
      const hashPrefix = match[2] ?? "# ";
      const trailingNl = match[4] ?? "";
      return `${leadWs}${hashPrefix}${cleanTitle}${trailingNl}${body.slice(match[0].length)}`;
    }
    if (!insertIfMissing) return body;
    const trimmedBody = body.replace(/^\r?\n+/, "");
    return trimmedBody ? `# ${cleanTitle}${eol}${eol}${trimmedBody}` : `# ${cleanTitle}${eol}`;
  };

  if (env.hasFrontmatter) {
    const patchedFm = patchYamlFrontmatterField(raw, "title", cleanTitle);
    const updatedEnv = splitFrontmatter(patchedFm);
    const headerPart = patchedFm.slice(0, patchedFm.length - updatedEnv.body.length);
    const nextBody = replaceLeadingH1(updatedEnv.body, updatedEnv.eol, false);
    return `${headerPart}${nextBody}`;
  }

  const cleanPath = path.replace(/\\/g, "/").replace(/^\/+/, "");
  if (/^kg\/.+\.md$/i.test(cleanPath) && isOkfConceptPath(cleanPath)) {
    const withFm = upsertFrontmatterField(raw, path, "title", cleanTitle);
    const updatedEnv = splitFrontmatter(withFm);
    const headerPart = withFm.slice(0, withFm.length - updatedEnv.body.length);
    const nextBody = replaceLeadingH1(updatedEnv.body, updatedEnv.eol, false);
    return `${headerPart}${nextBody}`;
  }

  const cleanRaw = raw.replace(/^\uFEFF/, "");
  return `${env.bom}${replaceLeadingH1(cleanRaw, env.eol, true)}`;
}

/** Patch a scalar YAML field, creating minimal frontmatter first if the Markdown document has none. */
export function upsertFrontmatterField(raw: string, path: string, key: string, value: string): string {
  const env = splitFrontmatter(raw);
  if (env.hasFrontmatter) {
    return patchYamlFrontmatterField(raw, key, value);
  }
  const trimmed = value.trim();
  if (!trimmed) return raw;
  const eol = env.eol;
  const bodyClean = raw.replace(/^\uFEFF/, "").replace(/^\r?\n/, "");
  const lines = [`${env.bom}---`];
  if (key.toLowerCase() !== "title") {
    const title = (friendlyPageTitle(path, raw) || "Untitled").trim();
    lines.push(`title: ${formatYamlScalar(title)}`);
  }
  lines.push(`${key}: ${formatYamlScalar(trimmed)}`);
  lines.push("---");
  return bodyClean ? `${lines.join(eol)}${eol}${eol}${bodyClean}` : `${lines.join(eol)}${eol}`;
}

/** Patch a YAML string-list field (such as `tags:`), creating minimal frontmatter first if none exists. */
export function upsertFrontmatterList(
  raw: string,
  path: string,
  key: string,
  items: readonly string[],
): string {
  const env = splitFrontmatter(raw);
  if (env.hasFrontmatter) {
    return patchYamlFrontmatterList(raw, key, items);
  }
  const cleaned = items.map((x) => x.trim()).filter(Boolean);
  if (cleaned.length === 0) return raw;
  const eol = env.eol;
  const bodyClean = raw.replace(/^\uFEFF/, "").replace(/^\r?\n/, "");
  const title = (friendlyPageTitle(path, raw) || "Untitled").trim();
  const lines = [
    `${env.bom}---`,
    `title: ${formatYamlScalar(title)}`,
    `${key}:`,
    ...cleaned.map((item) => `  - ${formatYamlScalar(item)}`),
    "---",
  ];
  return bodyClean ? `${lines.join(eol)}${eol}${eol}${bodyClean}` : `${lines.join(eol)}${eol}`;
}

/** Update the page title cleanly — patches YAML `title:` (preserving all entity fields) and/or leading `# H1`. */
export function updateCleanDocumentTitle(raw: string, path: string, nextTitle: string): string {
  const parsed = parseDocumentClean(raw, path);
  const cleanTitle = nextTitle.replace(/\r?\n/g, " ");
  let updated = raw;

  if (parsed.hasFrontmatter) {
    updated = patchFrontmatterField(updated, "title", cleanTitle || parsed.displayTitle);
    const nowIso = new Date().toISOString();
    if (parsed.fieldMap.updated !== undefined) {
      updated = patchFrontmatterField(updated, "updated", nowIso);
    }
    if (parsed.hasLeadingH1) {
      const env = splitFrontmatter(updated);
      if (env.hasFrontmatter) {
        const eol = env.eol;
        const close = env.closingMarker ?? "---";
        const bodyRest = env.body.replace(LEADING_H1_RE, "");
        const trimmedRest = bodyRest.replace(/^\r?\n/, "");
        const h1 = cleanTitle.trim() ? `# ${cleanTitle.trim()}${eol}${eol}` : "";
        const fmBlock = env.rawFrontmatter ? `${env.rawFrontmatter}${eol}` : "";
        return `${env.bom}---${eol}${fmBlock}${close}${eol}${eol}${h1}${trimmedRest}`;
      }
    } else if (parsed.hasDuplicateLeadingHeading) {
      const env = splitFrontmatter(updated);
      if (env.hasFrontmatter) {
        const eol = env.eol;
        const close = env.closingMarker ?? "---";
        const bodyRest = env.body.replace(LEADING_DUP_HEADING_RE, "").replace(/^\r?\n/, "");
        const fmBlock = env.rawFrontmatter ? `${env.rawFrontmatter}${eol}` : "";
        return `${env.bom}---${eol}${fmBlock}${close}${eol}${eol}${bodyRest}`;
      }
    }
    return updated;
  }

  // Plain Markdown without frontmatter
  if (parsed.hasLeadingH1) {
    const rest = raw.replace(LEADING_H1_RE, "").replace(/^\r?\n/, "");
    return cleanTitle.trim() ? `# ${cleanTitle.trim()}\n\n${rest}` : rest;
  }
  const rest = raw.replace(/^\r?\n/, "");
  return cleanTitle.trim() ? `# ${cleanTitle.trim()}\n\n${rest}` : rest;
}

/** Update the body cleanly without ever exposing or corrupting YAML frontmatter or the leading `# H1`. */
export function updateCleanDocumentBody(raw: string, path: string, nextBody: string): string {
  const parsed = parseDocumentClean(raw, path);
  if (parsed.hasFrontmatter) {
    const env = splitFrontmatter(raw);
    if (!env.hasFrontmatter) return nextBody;
    const eol = env.eol;
    const close = env.closingMarker ?? "---";
    const h1Prefix = parsed.hasLeadingH1 && parsed.explicitTitle
      ? `# ${parsed.explicitTitle}${eol}${eol}`
      : "";
    const fmBlock = env.rawFrontmatter ? `${env.rawFrontmatter}${eol}` : "";
    return `${env.bom}---${eol}${fmBlock}${close}${eol}${eol}${h1Prefix}${nextBody}`;
  }
  if (parsed.hasLeadingH1 && parsed.explicitTitle) {
    return `# ${parsed.explicitTitle}\n\n${nextBody}`;
  }
  return nextBody;
}

export type NewPageKind =
  | "wiki"
  | "notes"
  | "project"
  | "person"
  | "task"
  | "company"
  | "decision"
  | "concept"
  | "meeting"
  | "research";

const NEW_PAGE_RESERVED_KEYS = new Set(["id", "type", "title", "updated"]);

export function buildNewPageTemplate(
  kind: NewPageKind,
  title: string,
  customEntityType?: string | null,
  initialFields?: Readonly<Record<string, string>>,
): { path: string; content: string } {
  const cleanTitle = title.trim() || "Untitled";
  const slug = slugifyTitle(cleanTitle);
  const nowIso = formatYamlScalar(new Date().toISOString());

  let base: { path: string; content: string };
  const cleanCustom = (customEntityType || "").trim().toLowerCase();
  if (cleanCustom && /^[a-z][a-z0-9_-]{0,31}$/.test(cleanCustom)) {
    base = {
      path: `kg/entities/${cleanCustom}/${slug}.md`,
      content: `---\nid: ${formatYamlScalar(`${cleanCustom}/${slug}`)}\ntype: ${formatYamlScalar(cleanCustom)}\ntitle: ${formatYamlScalar(cleanTitle)}\nstatus: draft\nupdated: ${nowIso}\n---\n\n# ${cleanTitle}\n\n## Overview\n`,
    };
  } else if (kind === "company") {
    base = {
      path: `kg/entities/company/${slug}.md`,
      content: `---\nid: ${formatYamlScalar(`company/${slug}`)}\ntype: company\ntitle: ${formatYamlScalar(cleanTitle)}\nstatus: draft\nupdated: ${nowIso}\n---\n\n# ${cleanTitle}\n\n## Overview\n\n## Key Contacts\n`,
    };
  } else if (kind === "decision") {
    base = {
      path: `kg/entities/decision/${slug}.md`,
      content: `---\nid: ${formatYamlScalar(`decision/${slug}`)}\ntype: decision\ntitle: ${formatYamlScalar(cleanTitle)}\nstatus: draft\nupdated: ${nowIso}\n---\n\n# ${cleanTitle}\n\n## Decision\n\n## Context & Rationale\n`,
    };
  } else if (kind === "concept") {
    base = {
      path: `kg/concepts/${slug}.md`,
      content: `---\ntype: concept\ntitle: ${formatYamlScalar(cleanTitle)}\nstatus: draft\nupdated: ${nowIso}\n---\n\n# ${cleanTitle}\n\n## Summary\n`,
    };
  } else if (kind === "research") {
    base = {
      path: `kg/entities/research/${slug}.md`,
      content: `---\nid: ${formatYamlScalar(`research/${slug}`)}\ntype: research\ntitle: ${formatYamlScalar(cleanTitle)}\nstatus: draft\nupdated: ${nowIso}\n---\n\n# ${cleanTitle}\n\n## Key Findings\n\n## Sources & References\n`,
    };
  } else if (kind === "meeting") {
    base = {
      path: `kg/entities/meeting/${slug}.md`,
      content: `---\nid: ${formatYamlScalar(`meeting/${slug}`)}\ntype: meeting\ntitle: ${formatYamlScalar(cleanTitle)}\nstatus: draft\nupdated: ${nowIso}\n---\n\n# ${cleanTitle}\n\n## Summary\n\n## Action Items\n- [ ] \n`,
    };
  } else if (kind === "person") {
    base = {
      path: `kg/entities/person/${slug}.md`,
      content: `---\nid: ${formatYamlScalar(`person/${slug}`)}\ntype: person\ntitle: ${formatYamlScalar(cleanTitle)}\nupdated: ${nowIso}\n---\n\n# ${cleanTitle}\n\n## Role & Team\n\n## Notes & Context\n`,
    };
  } else if (kind === "project") {
    base = {
      path: `kg/entities/project/${slug}.md`,
      content: `---\nid: ${formatYamlScalar(`project/${slug}`)}\ntype: project\ntitle: ${formatYamlScalar(cleanTitle)}\nstatus: active\nupdated: ${nowIso}\n---\n\n# ${cleanTitle}\n\n## Goals\n\n## Key Decisions\n\n## Next Steps\n- [ ] \n`,
    };
  } else if (kind === "task") {
    base = {
      path: `kg/entities/task/${slug}.md`,
      content: `---\nid: ${formatYamlScalar(`task/${slug}`)}\ntype: task\ntitle: ${formatYamlScalar(cleanTitle)}\nstatus: open\nupdated: ${nowIso}\n---\n\n# ${cleanTitle}\n\n## Details\n\n## Checklist\n- [ ] \n`,
    };
  } else if (kind === "notes") {
    base = {
      path: `notes/${slug}.md`,
      content: `# ${cleanTitle}\n\n`,
    };
  } else {
    base = {
      path: `wiki/${slug}.md`,
      content: `# ${cleanTitle}\n\n`,
    };
  }

  if (!initialFields) return base;
  let content = base.content;
  for (const [rawKey, rawVal] of Object.entries(initialFields)) {
    const key = rawKey.trim().toLowerCase();
    const val = (rawVal ?? "").trim();
    if (!key || !val || NEW_PAGE_RESERVED_KEYS.has(key)) continue;
    if (key === "tags") {
      const seen = new Set<string>();
      const tagList: string[] = [];
      for (const piece of val.split(",")) {
        const cleanTag = piece.trim().replace(/^#+/, "").trim();
        if (!cleanTag) continue;
        const lower = cleanTag.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        tagList.push(cleanTag);
      }
      if (tagList.length > 0) {
        content = upsertFrontmatterList(content, base.path, "tags", tagList);
      }
    } else {
      content = upsertFrontmatterField(content, base.path, key, val);
    }
  }
  return { path: base.path, content };
}

/** Ensure any document moving into `kg/entities/<type>/<slug>.md` carries valid workspace.v1 frontmatter
 *  (`id`, `type`, `title`, quoted ISO `updated`) so moving plain Pages/Notes into People/Projects/Tasks succeeds. */
export function ensureEntityFrontmatterForPath(
  content: string,
  destinationPath: string,
  titleHint?: string,
): string {
  const cleanDest = destinationPath.replace(/^\/+/, "");
  const match = /^kg\/entities\/([^/]+)\/([^/]+)\.md$/i.exec(cleanDest);
  if (!match) return content;
  const entityType = match[1].toLowerCase();
  const slug = match[2];
  if (slug.toLowerCase() === "index" || slug.toLowerCase() === "log") return content;

  const parsed = parseDocumentClean(content, cleanDest);
  const title = (titleHint?.trim() || parsed.explicitTitle || humanizeSlug(slug)).trim();
  const nowIso = new Date().toISOString();

  if (parsed.hasFrontmatter) {
    let updated = content;
    if (!parsed.fieldMap.id) {
      updated = patchFrontmatterField(updated, "id", `${entityType}/${slug}`);
    }
    updated = patchFrontmatterField(updated, "type", entityType);
    if (!parsed.fieldMap.title) {
      updated = patchFrontmatterField(updated, "title", title);
    }
    if (parsed.fieldMap.updated !== undefined) {
      updated = patchFrontmatterField(updated, "updated", nowIso);
    }
    return updated;
  }

  const body = content.replace(/^\r?\n/, "");
  const headerLines = [
    "---",
    `id: ${formatYamlScalar(`${entityType}/${slug}`)}`,
    `type: ${formatYamlScalar(entityType)}`,
    `title: ${formatYamlScalar(title)}`,
    `updated: ${formatYamlScalar(nowIso)}`,
    "---",
  ];
  return `${headerLines.join("\n")}\n\n${body}`;
}

/** Build a friendly destination path when a non-tech user renames or moves a page by Section + Name. */
export function buildFriendlyMovePath(
  section: "wiki" | "notes" | "project" | "person" | "task",
  name: string,
): string {
  const slug = slugifyTitle(name);
  if (section === "project") return `kg/entities/project/${slug}.md`;
  if (section === "person") return `kg/entities/person/${slug}.md`;
  if (section === "task") return `kg/entities/task/${slug}.md`;
  if (section === "notes") return `notes/${slug}.md`;
  return `wiki/${slug}.md`;
}

export function sectionFromPath(path: string): "wiki" | "notes" | "project" | "person" | "task" {
  if (path.startsWith("kg/entities/project/")) return "project";
  if (path.startsWith("kg/entities/person/")) return "person";
  if (path.startsWith("kg/entities/task/")) return "task";
  if (path.startsWith("notes/")) return "notes";
  return "wiki";
}

/** Friendly human metadata chips to show under a page title (hiding internal `id`, `type`, `meeting_id`). */
export function visibleHumanMetadata(fieldMap: Record<string, string>): Array<{ label: string; value: string }> {
  const result: Array<{ label: string; value: string }> = [];
  if (fieldMap.status) result.push({ label: "Status", value: humanizeSlug(fieldMap.status) });
  if (fieldMap.role) result.push({ label: "Role", value: fieldMap.role });
  if (fieldMap.owner) result.push({ label: "Owner", value: fieldMap.owner });
  if (fieldMap.date) result.push({ label: "Date", value: fieldMap.date });
  if (fieldMap.updated) {
    const cleanUpdated = /^\d{4}-\d{2}-\d{2}T/.test(fieldMap.updated)
      ? fieldMap.updated.slice(0, 10)
      : fieldMap.updated;
    result.push({ label: "Updated", value: cleanUpdated });
  }
  return result;
}
