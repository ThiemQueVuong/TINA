"use client";
/** OkfEditorMenus — Caret-anchored `[[` / `@` Object Mention Menu (inspired by official @uiarc/mention-input)
 *  and `/` Slash Command Menu with live visual block preview (Pro pattern inspired by uiarc.dev/components/slash-menu).
 *  Zero Lucide SVGs — uses @phosphor-icons/react/ssr, CompanyLogo, and 3D pearl Person orbs. */
import { useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { AnimatePresence, animate, motion, useMotionValue, useReducedMotion, type Transition } from "motion/react";
import {
  CodeIcon,
  LightbulbFilamentIcon,
  LinkSimpleIcon,
  ListBulletsIcon,
  ListChecksIcon,
  ListNumbersIcon,
  MinusIcon,
  QuotesIcon,
  SparkleIcon,
  TableIcon,
  TextHThreeIcon,
  TextHTwoIcon,
} from "@phosphor-icons/react/ssr";
import { motionTokensV2 as motionTokens } from "../../ui-kit/arc/motion-tokens";
import { KnowledgeIcon, type KnowledgeIconName } from "./KnowledgeIcon";
import { CompanyLogo } from "./OkfBrandMarks";
import { getPersonAvatarTone, inferEntityTypeFromPath, type OkfRecord } from "./okfWorkspaceModel";
import { CATEGORY_BY_ID, categorizePath, friendlyPageTitle } from "../knowledgeFriendly";
import styles from "./okfEditorMenus.module.css";

/* ── Trigger detection (pure, deterministic) ───────────────────────────────────────────── */

export type EditorTrigger =
  | { kind: "mention"; trigger: "[[" | "@"; start: number; query: string }
  | { kind: "slash"; trigger: "/"; start: number; query: string };

/** Detects an active `[[`, `@`, or `/` trigger immediately preceding `caret` in `text`.
 *  Guards against URLs (`https://`), file paths (`kg/entities/`), and email addresses (`a@b.io`). */
export function detectEditorTrigger(text: string, caret: number): EditorTrigger | null {
  if (caret <= 0 || caret > text.length) return null;
  const lineStart = text.lastIndexOf("\n", caret - 1) + 1;
  const beforeLine = text.slice(lineStart, caret);

  let best: EditorTrigger | null = null;

  // 1. Wikilink `[[query` (cannot contain `[`, `]`, or newline) — return immediately so `@` or `/`
  //    typed inside an open wikilink (e.g. `[[Alice @ Acme` or `[[Q1 / Q2`) never hijacks it.
  const wikiMatch = beforeLine.match(/\[\[([^\[\]\n]{0,60})$/);
  if (wikiMatch) {
    const start = caret - wikiMatch[1]!.length - 2;
    return { kind: "mention", trigger: "[[", start, query: wikiMatch[1]! };
  }

  // 2. `@query` mention (preceded by start of line or whitespace / opening punctuation; max 1 space in query)
  const atMatch = beforeLine.match(/(?:^|[\s([{"'])@([^\s@\[\]\n]{0,40}(?: [^\s@\[\]\n]{0,24})?)$/);
  if (atMatch) {
    const query = atMatch[1]!;
    const start = caret - query.length - 1;
    best = { kind: "mention", trigger: "@", start, query };
  }

  // 3. `/command` slash trigger (only at start of line or right after whitespace; never inside URLs/paths)
  const slashMatch = beforeLine.match(/(?:^|\s)\/([a-z0-9 -]{0,24})$/i);
  if (slashMatch) {
    const query = slashMatch[1]!;
    const start = caret - query.length - 1;
    if (!best || start > best.start) {
      best = { kind: "slash", trigger: "/", start, query };
    }
  }

  return best;
}

/* ── Caret coordinate measurement ──────────────────────────────────────────────────────── */

export interface CaretAnchorRect {
  x: number;
  y: number;
  lineHeight: number;
  above: boolean;
  containerWidth: number;
}

const MIRROR_STYLE_PROPS = [
  "boxSizing",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "letterSpacing",
  "lineHeight",
  "textTransform",
  "wordSpacing",
  "textIndent",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "tabSize",
] as const;

/** Measures the `(x, y)` coordinates of `triggerIndex` inside a `<textarea>` relative to `container`,
 *  clamping horizontally and flipping above when viewport room below is tight. */
export function measureTextareaCaretAnchor(
  textarea: HTMLTextAreaElement | null,
  container: HTMLElement | null,
  triggerIndex: number,
  popoverWidth: number,
): CaretAnchorRect {
  const fallbackWidth = container?.clientWidth || 640;
  if (!textarea || !container || typeof window === "undefined") {
    return { x: 8, y: 44, lineHeight: 22, above: false, containerWidth: fallbackWidth };
  }

  const cs = window.getComputedStyle(textarea);
  const taWidth = textarea.clientWidth;
  if (!taWidth) {
    // JSDOM / detached layout fallback
    return { x: 8, y: 44, lineHeight: 22, above: false, containerWidth: fallbackWidth };
  }

  const mirror = document.createElement("div");
  mirror.setAttribute("aria-hidden", "true");
  mirror.style.position = "fixed";
  mirror.style.top = "-9999px";
  mirror.style.left = "-9999px";
  mirror.style.visibility = "hidden";
  mirror.style.pointerEvents = "none";
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.wordWrap = "break-word";
  mirror.style.overflowWrap = "break-word";
  mirror.style.width = `${taWidth}px`;
  for (const prop of MIRROR_STYLE_PROPS) {
    mirror.style[prop] = cs[prop];
  }

  const clampedIdx = Math.max(0, Math.min(textarea.value.length, triggerIndex));
  mirror.textContent = textarea.value.slice(0, clampedIdx);
  const marker = document.createElement("span");
  marker.textContent = textarea.value.slice(clampedIdx, clampedIdx + 1) || "\u200b";
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  let markerLeft = 0;
  let markerTop = 0;
  try {
    markerLeft = marker.offsetLeft;
    markerTop = marker.offsetTop;
  } finally {
    if (mirror.parentNode) mirror.parentNode.removeChild(mirror);
  }
  const lineHeight = parseFloat(cs.lineHeight) || Math.round((parseFloat(cs.fontSize) || 14) * 1.55);

  const containerRect = container.getBoundingClientRect();
  const taRect = textarea.getBoundingClientRect();
  const relLeft = taRect.left - containerRect.left + markerLeft - textarea.scrollLeft;
  const relTop = taRect.top - containerRect.top + markerTop - textarea.scrollTop;

  const containerWidth = container.clientWidth || taRect.width || 640;
  const effectiveWidth = Math.min(popoverWidth, Math.max(240, containerWidth - 8));
  const x = Math.max(4, Math.min(relLeft - 8, Math.max(4, containerWidth - effectiveWidth - 4)));

  const viewportTop = containerRect.top + relTop;
  const roomBelow = window.innerHeight - (viewportTop + lineHeight);
  const roomAbove = viewportTop;
  const above = roomBelow < 280 && roomAbove > roomBelow;
  const y = above ? Math.max(4, relTop - 6) : relTop + lineHeight + 6;

  return { x, y, lineHeight, above, containerWidth };
}

/* ── Shared highlight & motion helpers ─────────────────────────────────────────────────── */

const { spring, duration, ease } = motionTokens;
const enterEase = [...ease.enter] as [number, number, number, number];
const standardEase = [...ease.standard] as [number, number, number, number];
const INSTANT: Transition = { duration: 0 };
const GLIDE: Transition = { type: "spring", stiffness: 680, damping: 48, mass: 1 };

function HighlightMatch({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const at = text.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className={styles.match}>{text.slice(at, at + q.length)}</mark>
      {text.slice(at + q.length)}
    </>
  );
}

/* ── Mention candidates builder & ranker ───────────────────────────────────────────────── */

export interface OkfEditorMentionCandidate {
  path: string;
  label: string;
  entityType: string;
  categoryLabel: string;
  icon: KnowledgeIconName;
  domain?: string | null;
  logo?: string | null;
  subtitle?: string | null;
}

export function buildEditorMentionCandidates(opts: {
  files: readonly string[];
  currentPath: string;
  records?: readonly OkfRecord[];
  resolveTitle?: (path: string) => string;
}): OkfEditorMentionCandidate[] {
  const { files, currentPath, records = [], resolveTitle } = opts;
  const byPath = new Map<string, OkfRecord>();
  for (const rec of records) {
    byPath.set(rec.path, rec);
  }

  const seen = new Set<string>();
  const out: OkfEditorMentionCandidate[] = [];

  // Include rich OKF records first so companies, people, meetings, decisions carry domain/logo/subtitle
  for (const rec of records) {
    if (!rec.path.endsWith(".md") || rec.path === currentPath || seen.has(rec.path)) continue;
    if (categorizePath(rec.path) === "system") continue;
    seen.add(rec.path);
    const catMeta = CATEGORY_BY_ID[categorizePath(rec.path)];
    const roleOrCompany = [rec.properties.role, rec.properties.company].filter(Boolean).join(" · ");
    const subtitle =
      rec.entityType === "company"
        ? rec.properties.domain || rec.properties.industry || null
        : rec.entityType === "person"
          ? roleOrCompany || null
          : rec.properties.summary || rec.properties.owner || null;
    out.push({
      path: rec.path,
      label: rec.title || (resolveTitle ? resolveTitle(rec.path) : friendlyPageTitle(rec.path)),
      entityType: rec.entityType,
      categoryLabel: catMeta.singular,
      icon: catMeta.icon,
      domain: rec.properties.domain || rec.properties.website || null,
      logo: rec.properties.logo || null,
      subtitle,
    });
  }

  // Fallback for any workspace markdown files not present in okfStatus records
  for (const f of files) {
    if (!f.endsWith(".md") || f === currentPath || seen.has(f)) continue;
    const cat = categorizePath(f);
    if (cat === "system") continue;
    seen.add(f);
    const catMeta = CATEGORY_BY_ID[cat];
    const rec = byPath.get(f);
    out.push({
      path: f,
      label: rec?.title || (resolveTitle ? resolveTitle(f) : friendlyPageTitle(f)),
      entityType: rec?.entityType || inferEntityTypeFromPath(f),
      categoryLabel: catMeta.singular,
      icon: catMeta.icon,
      domain: rec?.properties.domain || null,
      logo: rec?.properties.logo || null,
      subtitle: null,
    });
  }

  return out;
}

export function rankMentionCandidates(
  candidates: readonly OkfEditorMentionCandidate[],
  rawQuery: string,
  limit = 7,
): OkfEditorMentionCandidate[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return candidates.slice(0, limit);
  const scored: Array<{ item: OkfEditorMentionCandidate; score: number }> = [];
  for (const item of candidates) {
    const name = item.label.toLowerCase();
    let score = 0;
    if (name.startsWith(q)) score = 5;
    else if (name.split(/[\s\-_.]+/).some((w) => w.startsWith(q))) score = 4;
    else if (name.includes(q)) score = 3;
    else if (item.categoryLabel.toLowerCase().includes(q)) score = 2;
    else if ((item.subtitle ?? "").toLowerCase().includes(q) || item.path.toLowerCase().includes(q)) score = 1;
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label));
  return scored.slice(0, limit).map((s) => s.item);
}

/* ── OkfEditorMentionMenu ──────────────────────────────────────────────────────────────── */

export interface OkfEditorMentionMenuProps {
  open: boolean;
  trigger: "[[" | "@";
  query: string;
  candidates: readonly OkfEditorMentionCandidate[];
  activeIndex: number;
  anchor: CaretAnchorRect;
  devView?: boolean;
  onHoverIndex: (index: number) => void;
  onSelect: (candidate: OkfEditorMentionCandidate) => void;
}

export function OkfEditorMentionMenu({
  open,
  trigger,
  query,
  candidates,
  activeIndex,
  anchor,
  devView = false,
  onHoverIndex,
  onSelect,
}: OkfEditorMentionMenuProps) {
  const reduced = useReducedMotion() ?? false;
  const listRef = useRef<HTMLUListElement>(null);
  const hy = useMotionValue(0);
  const hh = useMotionValue(0);
  const placedRef = useRef(false);
  const pointerMoveRef = useRef(false);

  const clampedIdx = candidates.length > 0 ? Math.min(activeIndex, candidates.length - 1) : 0;

  useLayoutEffect(() => {
    if (!open) {
      placedRef.current = false;
      return;
    }
    const row = listRef.current?.querySelector<HTMLElement>(`[data-mention-idx="${clampedIdx}"]`);
    if (!row) return;
    if (reduced || !placedRef.current || !pointerMoveRef.current) {
      animate(hy, row.offsetTop, INSTANT);
      animate(hh, row.offsetHeight, INSTANT);
      placedRef.current = true;
      return;
    }
    animate(hy, row.offsetTop, GLIDE);
    animate(hh, row.offsetHeight, GLIDE);
  }, [clampedIdx, hh, hy, open, reduced, candidates]);

  useEffect(() => {
    pointerMoveRef.current = false;
  }, [clampedIdx]);

  const popIn = reduced ? { opacity: 0 } : { opacity: 0, scale: 0.97, y: anchor.above ? 4 : -4 };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="mention-popover"
          className={styles.mentionPopover}
          data-above={anchor.above || undefined}
          data-testid="okf-editor-mention-menu"
          style={{
            left: anchor.x,
            top: anchor.y,
            transformOrigin: anchor.above ? "14px 100%" : "14px 0",
          }}
          initial={popIn}
          animate={{
            opacity: 1,
            scale: 1,
            y: 0,
            transition: reduced
              ? { duration: duration.fast }
              : { ...spring.snappy, opacity: { duration: duration.fast, ease: enterEase } },
          }}
          exit={{ ...popIn, transition: { duration: duration.exit * 0.75, ease: standardEase } }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <div className={styles.popoverHeader}>
            <span className={styles.popoverHeaderTitle}>
              {trigger === "@" ? "Mention object" : "Link a page"}
            </span>
            <span className={styles.popoverHeaderHint}>↵ inserts [[link]]</span>
          </div>

          {candidates.length > 0 ? (
            <ul
              ref={listRef}
              role="listbox"
              aria-label="Page link suggestions"
              className={styles.mentionList}
            >
              <motion.li
                aria-hidden="true"
                className={styles.glideHighlight}
                style={{ y: hy, height: hh }}
              />
              {candidates.map((item, idx) => {
                const isActive = idx === clampedIdx;
                return (
                  <li
                    key={item.path}
                    role="option"
                    aria-selected={isActive}
                    data-mention-idx={idx}
                    data-testid={`okf-mention-opt-${item.path}`}
                    className={styles.mentionOption}
                    onPointerMove={() => {
                      pointerMoveRef.current = true;
                      if (idx !== clampedIdx) onHoverIndex(idx);
                    }}
                    onClick={() => onSelect(item)}
                  >
                    {item.entityType === "person" ? (
                      <span
                        className={styles.personOrb}
                        data-avatar-style="orb"
                        data-person-tone={getPersonAvatarTone(item.label)}
                        aria-hidden="true"
                      />
                    ) : item.entityType === "company" ? (
                      <CompanyLogo
                        name={item.label}
                        domain={item.domain}
                        logo={item.logo}
                        size="xs"
                        className={styles.companyLead}
                      />
                    ) : (
                      <span
                        className={styles.objectGlyph}
                        data-active={isActive ? "true" : undefined}
                        aria-hidden="true"
                      >
                        <KnowledgeIcon name={item.icon} size={14} active={isActive} />
                      </span>
                    )}
                    <span className={styles.mentionText}>
                      <span className={styles.mentionLabel}>
                        <HighlightMatch text={item.label} query={query} />
                      </span>
                      {item.subtitle && <span className={styles.mentionSub}>{item.subtitle}</span>}
                    </span>
                    <span className={styles.mentionKind}>{devView ? item.path : item.categoryLabel}</span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className={styles.emptyState}>No pages match “{query}”</div>
          )}

          <div className={styles.popoverFooter}>
            <span><kbd>↑↓</kbd> Navigate</span>
            <span><kbd>↵</kbd> Insert</span>
            <span><kbd>Esc</kbd> Dismiss</span>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/* ── Slash Command definitions & Recent persistence ────────────────────────────────────── */

export type EditorSlashCommandId =
  | "ai-write"
  | "ai-summarize"
  | "h2"
  | "h3"
  | "callout"
  | "quote"
  | "checklist"
  | "bullet"
  | "numbered"
  | "table"
  | "code"
  | "divider"
  | "wikilink";

export interface EditorSlashCommand {
  id: EditorSlashCommandId;
  group: "Tina AI" | "Text" | "Lists" | "Blocks";
  label: string;
  description: string;
  keywords: readonly string[];
  shortcutHint?: string;
  icon: (active: boolean) => ReactNode;
  /** Markdown template to insert when the command is a block insertion (`cursorOffset` from insertion start). */
  insertText?: string;
  cursorOffset?: number;
  /** Special action kind for AI / Link handoff. */
  action?: "ai-write" | "ai-summarize" | "open-wikilink";
}

const SLASH_RECENT_KEY = "tina.okfEditor.slashRecent.v1";

export function readRecentSlashIds(): EditorSlashCommandId[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(SLASH_RECENT_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is EditorSlashCommandId => typeof x === "string").slice(0, 2) : [];
  } catch {
    return [];
  }
}

export function recordRecentSlashId(id: EditorSlashCommandId): EditorSlashCommandId[] {
  const prev = readRecentSlashIds().filter((x) => x !== id);
  const next = [id, ...prev].slice(0, 2);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(SLASH_RECENT_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota errors
    }
  }
  return next;
}

export const EDITOR_SLASH_COMMANDS: readonly EditorSlashCommand[] = [
  {
    id: "ai-write",
    group: "Tina AI",
    label: "Ask Tina to write",
    description: "Draft or expand prose right at the cursor",
    keywords: ["ai", "tina", "write", "draft", "continue", "generate"],
    shortcutHint: "⌘K",
    action: "ai-write",
    icon: (active) => (
      <SparkleIcon size={15} weight={active ? "duotone" : "regular"} aria-hidden="true" data-icon-family="phosphor" />
    ),
  },
  {
    id: "ai-summarize",
    group: "Tina AI",
    label: "Summarize this page",
    description: "Generate a concise 3-bullet TL;DR block",
    keywords: ["ai", "tina", "summarize", "summary", "tldr", "recap"],
    action: "ai-summarize",
    icon: (active) => (
      <SparkleIcon size={15} weight={active ? "fill" : "regular"} aria-hidden="true" data-icon-family="phosphor" />
    ),
  },
  {
    id: "h2",
    group: "Text",
    label: "Heading 2",
    description: "Major section heading",
    keywords: ["h2", "heading", "title", "section", "##"],
    shortcutHint: "##",
    insertText: "## ",
    cursorOffset: 3,
    icon: (active) => (
      <TextHTwoIcon size={15} weight={active ? "bold" : "regular"} aria-hidden="true" data-icon-family="phosphor" />
    ),
  },
  {
    id: "h3",
    group: "Text",
    label: "Heading 3",
    description: "Compact subsection heading",
    keywords: ["h3", "subheading", "heading", "###"],
    shortcutHint: "###",
    insertText: "### ",
    cursorOffset: 4,
    icon: (active) => (
      <TextHThreeIcon size={15} weight={active ? "bold" : "regular"} aria-hidden="true" data-icon-family="phosphor" />
    ),
  },
  {
    id: "callout",
    group: "Text",
    label: "Callout",
    description: "Highlight an important note or decision",
    keywords: ["callout", "note", "info", "tip", "highlight", "banner"],
    insertText: "> **Note:** ",
    cursorOffset: 12,
    icon: (active) => (
      <LightbulbFilamentIcon size={15} weight={active ? "duotone" : "regular"} aria-hidden="true" data-icon-family="phosphor" />
    ),
  },
  {
    id: "quote",
    group: "Text",
    label: "Quote",
    description: "Capture a citation or verbatim remark",
    keywords: ["quote", "blockquote", "cite", ">"],
    shortcutHint: ">",
    insertText: "> ",
    cursorOffset: 2,
    icon: (active) => (
      <QuotesIcon size={15} weight={active ? "duotone" : "regular"} aria-hidden="true" data-icon-family="phosphor" />
    ),
  },
  {
    id: "checklist",
    group: "Lists",
    label: "Checklist",
    description: "Track follow-ups and action items",
    keywords: ["todo", "checklist", "task", "checkbox", "action"],
    shortcutHint: "[]",
    insertText: "- [ ] ",
    cursorOffset: 6,
    icon: (active) => (
      <ListChecksIcon size={15} weight={active ? "duotone" : "regular"} aria-hidden="true" data-icon-family="phosphor" />
    ),
  },
  {
    id: "bullet",
    group: "Lists",
    label: "Bullet list",
    description: "Unordered list of key points",
    keywords: ["bullet", "list", "ul", "-"],
    shortcutHint: "-",
    insertText: "- ",
    cursorOffset: 2,
    icon: (active) => (
      <ListBulletsIcon size={15} weight={active ? "bold" : "regular"} aria-hidden="true" data-icon-family="phosphor" />
    ),
  },
  {
    id: "numbered",
    group: "Lists",
    label: "Numbered list",
    description: "Ordered steps or ranked items",
    keywords: ["number", "numbered", "ordered", "steps", "1."],
    shortcutHint: "1.",
    insertText: "1. ",
    cursorOffset: 3,
    icon: (active) => (
      <ListNumbersIcon size={15} weight={active ? "bold" : "regular"} aria-hidden="true" data-icon-family="phosphor" />
    ),
  },
  {
    id: "table",
    group: "Blocks",
    label: "Table",
    description: "Structured 3-column comparison grid",
    keywords: ["table", "grid", "columns", "matrix"],
    insertText: "| Column 1 | Column 2 | Column 3 |\n| --- | --- | --- |\n|  |  |  |\n",
    cursorOffset: 2,
    icon: (active) => (
      <TableIcon size={15} weight={active ? "duotone" : "regular"} aria-hidden="true" data-icon-family="phosphor" />
    ),
  },
  {
    id: "code",
    group: "Blocks",
    label: "Code block",
    description: "Fenced snippet or command output",
    keywords: ["code", "snippet", "pre", "fence", "```"],
    shortcutHint: "```",
    insertText: "```\n\n```",
    cursorOffset: 4,
    icon: (active) => (
      <CodeIcon size={15} weight={active ? "bold" : "regular"} aria-hidden="true" data-icon-family="phosphor" />
    ),
  },
  {
    id: "divider",
    group: "Blocks",
    label: "Divider",
    description: "Subtle visual break between sections",
    keywords: ["divider", "hr", "line", "separator", "---"],
    shortcutHint: "---",
    insertText: "\n---\n\n",
    cursorOffset: 6,
    icon: () => (
      <MinusIcon size={15} weight="bold" aria-hidden="true" data-icon-family="phosphor" />
    ),
  },
  {
    id: "wikilink",
    group: "Blocks",
    label: "Link a page",
    description: "Reference any company, person, or note",
    keywords: ["link", "wikilink", "mention", "page", "reference", "[["],
    shortcutHint: "[[",
    action: "open-wikilink",
    icon: (active) => (
      <LinkSimpleIcon size={15} weight={active ? "bold" : "regular"} aria-hidden="true" data-icon-family="phosphor" />
    ),
  },
];

export function filterSlashCommands(
  query: string,
  recentIds: readonly EditorSlashCommandId[],
  allowAi: boolean,
): { flat: EditorSlashCommand[]; sections: Array<{ title: string; items: Array<{ cmd: EditorSlashCommand; flatIndex: number }> }> } {
  const pool = allowAi
    ? EDITOR_SLASH_COMMANDS
    : EDITOR_SLASH_COMMANDS.filter((c) => c.group !== "Tina AI");
  const q = query.trim().toLowerCase();

  if (q) {
    const scored = pool
      .map((cmd) => {
        const label = cmd.label.toLowerCase();
        let score = 0;
        if (label.startsWith(q)) score = 5;
        else if (cmd.keywords.some((k) => k.startsWith(q))) score = 4;
        else if (label.includes(q)) score = 3;
        else if (cmd.keywords.some((k) => k.includes(q))) score = 2;
        else if (cmd.description.toLowerCase().includes(q)) score = 1;
        return { cmd, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);

    const flat = scored.map((s) => s.cmd);
    return {
      flat,
      sections: flat.length
        ? [{ title: "Matching commands", items: flat.map((cmd, flatIndex) => ({ cmd, flatIndex })) }]
        : [],
    };
  }

  const recentCmds = recentIds
    .map((id) => pool.find((c) => c.id === id))
    .filter((c): c is EditorSlashCommand => Boolean(c));
  const recentSet = new Set(recentCmds.map((c) => c.id));

  const flat: EditorSlashCommand[] = [];
  const sections: Array<{ title: string; items: Array<{ cmd: EditorSlashCommand; flatIndex: number }> }> = [];

  if (recentCmds.length > 0) {
    sections.push({
      title: "Recent",
      items: recentCmds.map((cmd) => {
        const flatIndex = flat.length;
        flat.push(cmd);
        return { cmd, flatIndex };
      }),
    });
  }

  const groupOrder: Array<EditorSlashCommand["group"]> = ["Tina AI", "Text", "Lists", "Blocks"];
  for (const group of groupOrder) {
    const items = pool.filter((c) => c.group === group && !recentSet.has(c.id));
    if (items.length === 0) continue;
    sections.push({
      title: group,
      items: items.map((cmd) => {
        const flatIndex = flat.length;
        flat.push(cmd);
        return { cmd, flatIndex };
      }),
    });
  }

  return { flat, sections };
}

/* ── Live Visual Block Mini-Preview (right pane of Slash Menu) ─────────────────────────── */

function SlashBlockPreview({ command }: { command: EditorSlashCommand }) {
  return (
    <div className={styles.previewPane} aria-hidden="true" data-testid="okf-slash-preview">
      <div className={styles.previewGhostBars}>
        <span className={styles.ghostBar} style={{ width: "68%" }} />
        <span className={styles.ghostBar} style={{ width: "92%" }} />
      </div>

      <div className={styles.previewStage}>
        {command.id === "ai-write" && (
          <div className={styles.previewAiCard}>
            <div className={styles.previewAiHead}>
              <SparkleIcon size={13} weight="duotone" />
              <span>Ask Tina</span>
            </div>
            <div className={styles.previewAiBody}>
              Draft key risks and rollout timeline based on this page…
            </div>
          </div>
        )}

        {command.id === "ai-summarize" && (
          <div className={styles.previewAiCard}>
            <div className={styles.previewAiHead}>
              <SparkleIcon size={13} weight="fill" />
              <span>TL;DR Summary</span>
            </div>
            <ul className={styles.previewMiniList}>
              <li>Core decision agreed for Q3 rollout</li>
              <li>Owner assigned with review due date</li>
            </ul>
          </div>
        )}

        {command.id === "h2" && (
          <div className={styles.previewTextBlock}>
            <div className={styles.previewH2}>Key decisions</div>
            <div className={styles.previewSubCopy}>Capture context before rollout.</div>
          </div>
        )}

        {command.id === "h3" && (
          <div className={styles.previewTextBlock}>
            <div className={styles.previewH3}>Open questions</div>
            <div className={styles.previewSubCopy}>Confirm owner by Friday.</div>
          </div>
        )}

        {command.id === "callout" && (
          <div className={styles.previewCallout}>
            <LightbulbFilamentIcon size={13} weight="duotone" />
            <span><strong>Note:</strong> Pilot starts on Tuesday with Acme.</span>
          </div>
        )}

        {command.id === "quote" && (
          <div className={styles.previewQuote}>
            “Ship the smallest verified workflow first.”
          </div>
        )}

        {command.id === "checklist" && (
          <div className={styles.previewChecklist}>
            <div className={styles.previewCheckRow} data-done="true">
              <span className={styles.previewCheckBox}>✓</span>
              <span>Confirm scope with Jane</span>
            </div>
            <div className={styles.previewCheckRow}>
              <span className={styles.previewCheckBox} />
              <span>Publish review notes</span>
            </div>
          </div>
        )}

        {command.id === "bullet" && (
          <ul className={styles.previewMiniList}>
            <li>Shared workspace synced</li>
            <li>Verified against source call</li>
          </ul>
        )}

        {command.id === "numbered" && (
          <ol className={styles.previewMiniOrdered}>
            <li>Draft structured summary</li>
            <li>Verify owner and due date</li>
          </ol>
        )}

        {command.id === "table" && (
          <div className={styles.previewTable}>
            <div className={styles.previewTableHead}>
              <span>Item</span>
              <span>Owner</span>
              <span>Status</span>
            </div>
            <div className={styles.previewTableRow}>
              <span>Pilot</span>
              <span>Jane</span>
              <span>Active</span>
            </div>
            <div className={styles.previewTableRow}>
              <span>Rollout</span>
              <span>Alice</span>
              <span>Draft</span>
            </div>
          </div>
        )}

        {command.id === "code" && (
          <div className={styles.previewCode}>
            <code>okf verify kg/entities/acme.md</code>
          </div>
        )}

        {command.id === "divider" && (
          <div className={styles.previewDividerWrap}>
            <span className={styles.previewDividerLine} />
          </div>
        )}

        {command.id === "wikilink" && (
          <div className={styles.previewTextBlock}>
            <div className={styles.previewSubCopy}>
              Primary contact at <span className={styles.previewWikiPill}>[[Acme Corp]]</span>
            </div>
          </div>
        )}
      </div>

      <div className={styles.previewGhostBars}>
        <span className={styles.ghostBar} style={{ width: "84%" }} />
        <span className={styles.ghostBar} style={{ width: "52%" }} />
      </div>

      <div className={styles.previewCaption}>{command.description}</div>
    </div>
  );
}

/* ── OkfEditorSlashMenu ────────────────────────────────────────────────────────────────── */

export interface OkfEditorSlashMenuProps {
  open: boolean;
  query: string;
  commands: readonly EditorSlashCommand[];
  sections: ReadonlyArray<{ title: string; items: ReadonlyArray<{ cmd: EditorSlashCommand; flatIndex: number }> }>;
  activeIndex: number;
  anchor: CaretAnchorRect;
  onHoverIndex: (index: number) => void;
  onSelect: (command: EditorSlashCommand) => void;
}

export function OkfEditorSlashMenu({
  open,
  query,
  commands,
  sections,
  activeIndex,
  anchor,
  onHoverIndex,
  onSelect,
}: OkfEditorSlashMenuProps) {
  const reduced = useReducedMotion() ?? false;
  const listColRef = useRef<HTMLDivElement>(null);
  const hy = useMotionValue(0);
  const hh = useMotionValue(0);
  const placedRef = useRef(false);
  const pointerMoveRef = useRef(false);

  const clampedIdx = commands.length > 0 ? Math.min(activeIndex, commands.length - 1) : 0;
  const activeCommand = commands[clampedIdx] ?? null;
  const showPreview = anchor.containerWidth >= 520 && Boolean(activeCommand);

  useLayoutEffect(() => {
    if (!open) {
      placedRef.current = false;
      return;
    }
    const row = listColRef.current?.querySelector<HTMLElement>(`[data-slash-idx="${clampedIdx}"]`);
    if (!row) return;
    if (reduced || !placedRef.current || !pointerMoveRef.current) {
      animate(hy, row.offsetTop, INSTANT);
      animate(hh, row.offsetHeight, INSTANT);
      placedRef.current = true;
    } else {
      animate(hy, row.offsetTop, GLIDE);
      animate(hh, row.offsetHeight, GLIDE);
    }
    // Keep keyboard-selected row comfortably scrolled into view inside the list pane
    const scroller = listColRef.current;
    if (scroller && !pointerMoveRef.current) {
      const top = row.offsetTop;
      const bottom = top + row.offsetHeight;
      if (top < scroller.scrollTop + 28) scroller.scrollTop = Math.max(0, top - 28);
      else if (bottom > scroller.scrollTop + scroller.clientHeight - 8) {
        scroller.scrollTop = bottom - scroller.clientHeight + 8;
      }
    }
  }, [clampedIdx, hh, hy, open, reduced, commands]);

  useEffect(() => {
    pointerMoveRef.current = false;
  }, [clampedIdx]);

  const popIn = reduced ? { opacity: 0 } : { opacity: 0, scale: 0.97, y: anchor.above ? 4 : -4 };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="slash-popover"
          className={[styles.slashPopover, showPreview ? styles.slashPopoverWide : ""].filter(Boolean).join(" ")}
          data-above={anchor.above || undefined}
          data-testid="okf-editor-slash-menu"
          style={{
            left: anchor.x,
            top: anchor.y,
            transformOrigin: anchor.above ? "14px 100%" : "14px 0",
          }}
          initial={popIn}
          animate={{
            opacity: 1,
            scale: 1,
            y: 0,
            transition: reduced
              ? { duration: duration.fast }
              : { ...spring.snappy, opacity: { duration: duration.fast, ease: enterEase } },
          }}
          exit={{ ...popIn, transition: { duration: duration.exit * 0.75, ease: standardEase } }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <div className={styles.slashBody}>
            <div
              ref={listColRef}
              className={styles.slashListCol}
              role="listbox"
              aria-label="Insert block commands"
            >
              {commands.length > 0 ? (
                <>
                  <motion.div
                    aria-hidden="true"
                    className={styles.slashHighlight}
                    style={{ y: hy, height: hh }}
                  />
                  {sections.map((section) => (
                    <div key={section.title} className={styles.slashGroup}>
                      <div className={styles.slashGroupLabel}>{section.title}</div>
                      {section.items.map(({ cmd, flatIndex }) => {
                        const isActive = flatIndex === clampedIdx;
                        return (
                          <button
                            key={cmd.id}
                            type="button"
                            role="option"
                            aria-selected={isActive}
                            data-slash-idx={flatIndex}
                            data-testid={`okf-slash-opt-${cmd.id}`}
                            className={styles.slashOption}
                            onPointerMove={() => {
                              pointerMoveRef.current = true;
                              if (flatIndex !== clampedIdx) onHoverIndex(flatIndex);
                            }}
                            onClick={() => onSelect(cmd)}
                          >
                            <span
                              className={styles.slashIconTile}
                              data-active={isActive ? "true" : undefined}
                              data-ai={cmd.group === "Tina AI" ? "true" : undefined}
                              aria-hidden="true"
                            >
                              {cmd.icon(isActive)}
                            </span>
                            <span className={styles.slashOptionLabel}>
                              <HighlightMatch text={cmd.label} query={query} />
                            </span>
                            {cmd.shortcutHint && (
                              <span className={styles.slashShortcut}>{cmd.shortcutHint}</span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </>
              ) : (
                <div className={styles.emptyState}>No blocks match “/{query}”</div>
              )}
            </div>

            {showPreview && activeCommand && <SlashBlockPreview command={activeCommand} />}
          </div>

          <div className={styles.popoverFooter}>
            <span><kbd>↑↓</kbd> Move</span>
            <span><kbd>↵</kbd> Insert</span>
            <span><kbd>Esc</kbd> Close</span>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
