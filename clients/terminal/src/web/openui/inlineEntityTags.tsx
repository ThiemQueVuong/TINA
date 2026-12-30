"use client";
/** inlineEntityTags — Safe inline semantic chip tags (`<meeting .../>`, `<task .../>`, `<note .../>`)
 *  for TINA chat prose (opt-in strictly via `ChatMarkdown`). Reuses `chatMeta` path/slug guards,
 *  `dispatchOpenMeeting` / `OPEN_ENTITY_EVENT`, and `docLinks.module.css` chips across all themes. */
import type { InlineTagRenderResult } from "../../ui-kit/Markdown";
import { DocLinkArrow, DocLinkIcon } from "../../ui-kit/docLinks";
import chipStyles from "../../ui-kit/docLinks.module.css";
import { OPEN_ENTITY_EVENT, dispatchOpenMeeting } from "../../canvas/actions";
import { isSafeNavEntityPath, isValidNavSlug } from "../../surfaces/chatMeta";
import { friendlyPageTitle } from "../knowledgeFriendly";

const CTRL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const POS_INT_RE = /^[1-9]\d*$/;
const TS_RE = /^(?:(\d{1,2}):)?([0-5]?\d):([0-5]\d)$/;
const ATTR_PAIR_RE = /([a-z][a-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const MAX_LABEL_LEN = 80;
const MAX_SEEK_MS = 86_400_000;

export type ParsedInlineSemanticTag =
  | {
      kind: "meeting";
      meetingId: string;
      label: string;
      ts?: string;
      seekMs?: number;
      segmentId?: string;
    }
  | {
      kind: "task" | "note";
      path: string;
      workspace?: string;
      label: string;
    };

function cleanAttr(raw: string | undefined, maxLen: number): string {
  if (!raw) return "";
  return raw.replace(CTRL_CHARS_RE, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

/** Strict quoted attribute parser — ignores unquoted values, event handlers, and duplicate junk. */
export function parseInlineTagAttrs(rawAttrs: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawAttrs || rawAttrs.length > 360) return out;
  ATTR_PAIR_RE.lastIndex = 0;
  for (const m of rawAttrs.matchAll(ATTR_PAIR_RE)) {
    const key = m[1].toLowerCase();
    if (key.startsWith("on") || key === "style" || key === "href" || key === "src") continue;
    const val = m[2] ?? m[3] ?? "";
    out[key] = val;
  }
  return out;
}

/** Parse strict `MM:SS` or `H:MM:SS` timestamp into milliseconds capped at 24h. */
export function parseTimestampToSeekMs(raw: string): number | undefined {
  const s = raw.trim();
  const m = TS_RE.exec(s);
  if (!m) return undefined;
  const h = m[1] ? Number(m[1]) : 0;
  const min = Number(m[2]);
  const sec = Number(m[3]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || !Number.isFinite(sec)) return undefined;
  if (h > 23) return undefined;
  const ms = (h * 3600 + min * 60 + sec) * 1000;
  return ms >= 0 && ms <= MAX_SEEK_MS ? ms : undefined;
}

function normalizeWorkspaceSlug(raw: string | undefined): string | undefined {
  const trimmed = cleanAttr(raw, 120);
  if (!trimmed || trimmed === "*" || trimmed.toLowerCase() === "personal") return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === "_global") return "_global";
  if (lower === "seed") return "seed";
  return isValidNavSlug(trimmed) ? trimmed : undefined;
}

/** Validate and normalize `<meeting .../>`, `<task .../>`, or `<note .../>` into a safe typed payload. */
export function parseSemanticInlineTag(
  tagName: string,
  rawAttrs: string,
): ParsedInlineSemanticTag | null {
  if (!rawAttrs || (!/^\s/.test(rawAttrs) && rawAttrs.trim().length > 0)) return null;
  const attrs = parseInlineTagAttrs(rawAttrs);
  const tag = tagName.toLowerCase();

  if (tag === "meeting") {
    const id = cleanAttr(attrs.id, 20);
    if (!POS_INT_RE.test(id)) return null;
    const rawTs = cleanAttr(attrs.ts ?? attrs.time, 12);
    const seekMs = rawTs ? parseTimestampToSeekMs(rawTs) : undefined;
    const segmentId = cleanAttr(attrs.seg ?? attrs.segment, 120) || undefined;
    const label = cleanAttr(attrs.label ?? attrs.title, MAX_LABEL_LEN) || `Meeting #${id}`;
    return {
      kind: "meeting",
      meetingId: id,
      label,
      ...(seekMs !== undefined ? { ts: rawTs, seekMs } : {}),
      ...(segmentId ? { segmentId } : {}),
    };
  }

  if (tag === "task" || tag === "note") {
    const path = cleanAttr(attrs.path, 240);
    if (!isSafeNavEntityPath(path)) return null;
    const rawWs = attrs.ws ?? attrs.workspace;
    const wsTrim = rawWs?.trim() ?? "";
    const wsLower = wsTrim.toLowerCase();
    // Reject explicitly malformed workspace tokens rather than silently redirecting to personal.
    // Match `resolveTaskWorkspaceTarget` by allowing `"seed"` alongside `"_global"` and `"personal"`.
    if (
      rawWs !== undefined &&
      wsTrim !== "" &&
      wsTrim !== "*" &&
      wsLower !== "personal" &&
      wsLower !== "_global" &&
      wsLower !== "seed" &&
      !isValidNavSlug(wsTrim)
    ) {
      return null;
    }
    const workspace = normalizeWorkspaceSlug(rawWs);
    const fallbackLabel = friendlyPageTitle(path) || path.split("/").pop()?.replace(/\.md$/i, "") || path;
    const label = cleanAttr(attrs.label ?? attrs.title, MAX_LABEL_LEN) || fallbackLabel;
    return {
      kind: tag,
      path,
      ...(workspace ? { workspace } : {}),
      label,
    };
  }

  return null;
}

function formatTagPlainText(parsed: ParsedInlineSemanticTag): string {
  if (parsed.kind === "meeting") {
    return parsed.ts ? `${parsed.label} (${parsed.ts})` : parsed.label;
  }
  return parsed.workspace ? `${parsed.label} (${parsed.workspace})` : parsed.label;
}

function openSemanticEntity(path: string, workspace?: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(OPEN_ENTITY_EVENT, {
      detail: { path, ...(workspace ? { slug: workspace } : {}) },
    }),
  );
}

export function renderSemanticInlineTag(
  tagName: string,
  rawAttrs: string,
  key: string,
  opts: { allowEntityNavigation: boolean; interactive: boolean },
): InlineTagRenderResult | null {
  const parsed = parseSemanticInlineTag(tagName, rawAttrs);
  if (!parsed) return null;

  const text = formatTagPlainText(parsed);
  const canClick = opts.interactive && opts.allowEntityNavigation;
  const dataKind = parsed.kind === "meeting" ? "meeting" : parsed.kind === "task" ? "task" : "doc";
  const tooltip =
    parsed.kind === "meeting"
      ? `Meeting #${parsed.meetingId}${parsed.ts ? ` · ${parsed.ts}` : ""}`
      : parsed.workspace
        ? `${parsed.workspace}/${parsed.path}`
        : parsed.path;

  const handleClick = () => {
    if (!canClick) return;
    if (parsed.kind === "meeting") {
      dispatchOpenMeeting(
        {
          meetingId: parsed.meetingId,
          segmentId: parsed.segmentId,
          seekMs: parsed.seekMs,
          autoPlay: parsed.seekMs !== undefined,
        },
        { userInitiated: true },
      );
      return;
    }
    openSemanticEntity(parsed.path, parsed.workspace);
  };

  if (!canClick) {
    return {
      text,
      node: (
        <span
          key={key}
          className={`${chipStyles.chip} ${chipStyles.chipInert}`}
          data-kind={dataKind}
          data-inline-tag={parsed.kind}
          title={tooltip}
        >
          <DocLinkIcon kind={dataKind} />
          <span className={chipStyles.label}>{parsed.label}</span>
          {parsed.kind === "meeting" && parsed.ts && (
            <span className={chipStyles.chipMeta}>{parsed.ts}</span>
          )}
          {parsed.kind !== "meeting" && parsed.workspace && (
            <span className={chipStyles.chipMeta}>{parsed.workspace}</span>
          )}
        </span>
      ),
    };
  }

  return {
    text,
    node: (
      <button
        key={key}
        type="button"
        className={`${chipStyles.chip} ${chipStyles.chipBtn}`}
        data-kind={dataKind}
        data-inline-tag={parsed.kind}
        title={tooltip}
        aria-label={parsed.kind === "meeting" ? `Open ${text}` : `Open ${parsed.kind} ${text}`}
        onClick={handleClick}
      >
        <DocLinkIcon kind={dataKind} />
        <span className={chipStyles.label}>{parsed.label}</span>
        {parsed.kind === "meeting" && parsed.ts && (
          <span className={chipStyles.chipMeta}>{parsed.ts}</span>
        )}
        {parsed.kind !== "meeting" && parsed.workspace && (
          <span className={chipStyles.chipMeta}>{parsed.workspace}</span>
        )}
        <DocLinkArrow />
      </button>
    ),
  };
}
