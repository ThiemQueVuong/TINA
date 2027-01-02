"use client";
/** OkfHoverCard — OKF Entity Preview wrapper built directly on the official @uiarc/hover-card
 *  component (`ui-kit/arc/hover-card.tsx`, powered by @radix-ui/react-popover + motion/react).
 *  Supplies instant O(1) OKF entity lookup (3D pearl orb / monogram / icon, Object type, Trust tier,
 *  key properties) and lazily fetches & caches a clean plain-text Markdown excerpt on open. */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { KnowledgeIcon } from "./KnowledgeIcon";
import { CompanyLogo, SourceBrandMark, resolveCompanyDomain } from "./OkfBrandMarks";
import { readWorkspaceFile } from "../../surfaces/workspaceApi";
import { DocLinkPreviewContext, entitySlug, type DocLinkPreviewRenderer } from "../../ui-kit/docLinks";
import { HoverCard, resetArcHoverCardState } from "../../ui-kit/arc/hover-card";
import {
  getObjectDisplayMeta,
  getPersonAvatarTone,
  getRecordMonogram,
  type OkfRecord,
} from "./okfWorkspaceModel";
import styles from "./okfObjectWorkspace.module.css";

// ── Shared excerpt cache (bounded LRU) ───────────────────────────────────────────
const MAX_EXCERPT_CACHE = 64;
const excerptCache = new Map<string, string | null>();
const inflightExcerpts = new Map<string, Promise<string | null>>();

/** Reset cached excerpts and singleton hover card state (useful in tests or after workspace reset). */
export function clearOkfHoverExcerptCache(): void {
  excerptCache.clear();
  inflightExcerpts.clear();
  resetArcHoverCardState();
}

/** Strip YAML frontmatter, headings, code fences, and inline markdown syntax into a concise plain-text excerpt. */
export function extractOkfMarkdownExcerpt(raw: string, maxChars = 190): string | null {
  if (!raw || !raw.trim()) return null;
  let body = raw.replace(/\r\n/g, "\n");
  if (body.startsWith("---\n")) {
    const endIdx = body.indexOf("\n---", 4);
    if (endIdx !== -1) {
      body = body.slice(endIdx + 4);
    }
  }
  body = body.replace(/```[\s\S]*?```/g, " ");
  body = body.replace(/<!--[\s\S]*?-->/g, " ");

  const paragraphs: string[] = [];
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#{1,6}\s/.test(line) || /^[-*_]{3,}$/.test(line) || /^\|?[\s:-]+\|/.test(line)) {
      continue;
    }
    const clean = line
      .replace(/^>\s?/, "")
      .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
      .replace(/\[\[([^\]]+)\]\]/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (clean.length < 4) continue;
    paragraphs.push(clean);
    if (paragraphs.join(" ").length >= maxChars + 24) break;
  }

  if (paragraphs.length === 0) return null;
  const joined = paragraphs.join(" ").trim();
  if (joined.length <= maxChars) return joined;
  const slice = joined.slice(0, maxChars).replace(/\s+\S*$/, "").trim();
  return `${slice || joined.slice(0, maxChars)}…`;
}

// ── Entity Preview Context ───────────────────────────────────────────────────────
export interface OkfEntityPreviewContextValue {
  workspaceKey: string;
  slug?: string;
  activeRecordPath?: string | null;
  resolveRecord: (target: { path?: string; name?: string; wikilink?: string }) => OkfRecord | null;
  getCachedExcerpt: (path: string) => string | null | undefined;
  loadExcerpt: (path: string) => Promise<string | null>;
  onOpenRecord?: (path: string) => void;
}

const OkfEntityPreviewContext = createContext<OkfEntityPreviewContextValue | null>(null);

export function useOkfEntityPreview(): OkfEntityPreviewContextValue | null {
  return useContext(OkfEntityPreviewContext);
}

export interface OkfEntityPreviewProviderProps {
  workspaceKey: string;
  slug?: string;
  records: readonly OkfRecord[];
  activeRecordPath?: string | null;
  cacheVersion?: number;
  onOpenRecord?: (path: string) => void;
  children: ReactNode;
}

function normalizeLookupKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

export function OkfEntityPreviewProvider({
  workspaceKey,
  slug,
  records,
  activeRecordPath,
  cacheVersion = 0,
  onOpenRecord,
  children,
}: OkfEntityPreviewProviderProps) {
  const index = useMemo(() => {
    const byPath = new Map<string, OkfRecord>();
    const byKey = new Map<string, OkfRecord>();
    for (const rec of records) {
      byPath.set(rec.path, rec);
      byPath.set(rec.path.toLowerCase(), rec);
      const titleKey = normalizeLookupKey(rec.title);
      if (titleKey && !byKey.has(titleKey)) byKey.set(titleKey, rec);
      const slugKey = entitySlug(rec.title);
      if (slugKey && !byKey.has(slugKey)) byKey.set(slugKey, rec);
      const stem = rec.path.split("/").pop()?.replace(/\.md$/i, "") ?? "";
      const stemSlug = entitySlug(stem);
      if (stemSlug && !byKey.has(stemSlug)) byKey.set(stemSlug, rec);
    }
    return { byPath, byKey };
  }, [records]);

  const resolveRecord = useCallback(
    (target: { path?: string; name?: string; wikilink?: string }): OkfRecord | null => {
      if (target.path) {
        const cleaned = target.path.replace(/^\/+/, "");
        const direct = index.byPath.get(cleaned) ?? index.byPath.get(cleaned.toLowerCase());
        if (direct) return direct;
      }
      const rawName = target.wikilink || target.name;
      if (rawName) {
        const norm = normalizeLookupKey(rawName);
        if (norm) {
          const byTitle = index.byKey.get(norm);
          if (byTitle) return byTitle;
          const bySlug = index.byKey.get(entitySlug(rawName));
          if (bySlug) return bySlug;
        }
      }
      return null;
    },
    [index],
  );

  const cachePrefix = `${workspaceKey}#${cacheVersion}:`;

  const getCachedExcerpt = useCallback(
    (path: string): string | null | undefined => excerptCache.get(`${cachePrefix}${path}`),
    [cachePrefix],
  );

  const loadExcerpt = useCallback(
    (path: string): Promise<string | null> => {
      const key = `${cachePrefix}${path}`;
      if (excerptCache.has(key)) {
        return Promise.resolve(excerptCache.get(key) ?? null);
      }
      const existing = inflightExcerpts.get(key);
      if (existing) return existing;

      const req = readWorkspaceFile(path, slug ? { slug } : undefined)
        .then((raw) => {
          const excerpt = typeof raw === "string" ? extractOkfMarkdownExcerpt(raw) : null;
          if (excerptCache.size >= MAX_EXCERPT_CACHE) {
            const oldestKey = excerptCache.keys().next().value;
            if (oldestKey !== undefined) excerptCache.delete(oldestKey);
          }
          excerptCache.set(key, excerpt);
          return excerpt;
        })
        .catch(() => null)
        .finally(() => {
          inflightExcerpts.delete(key);
        });
      inflightExcerpts.set(key, req);
      return req;
    },
    [cachePrefix, slug],
  );

  const value = useMemo<OkfEntityPreviewContextValue>(
    () => ({
      workspaceKey,
      slug,
      activeRecordPath,
      resolveRecord,
      getCachedExcerpt,
      loadExcerpt,
      onOpenRecord,
    }),
    [workspaceKey, slug, activeRecordPath, resolveRecord, getCachedExcerpt, loadExcerpt, onOpenRecord],
  );

  return <OkfEntityPreviewContext.Provider value={value}>{children}</OkfEntityPreviewContext.Provider>;
}

/** Provides DocLinkPreviewContext so every [[Wikilink]], InternalLink, and EntityPathChip
 *  inside MdxDoc automatically gets an official uiarc HoverCard preview. */
export function OkfDocLinkPreviewBridge({
  placement = "auto",
  children,
}: {
  placement?: OkfHoverPlacement;
  children: ReactNode;
}) {
  const renderer = useCallback<DocLinkPreviewRenderer>(
    ({ path, wikilink, children: linkChildren }) => (
      <OkfHoverCard path={path} wikilink={wikilink} placement={placement} openDelay={220}>
        {linkChildren}
      </OkfHoverCard>
    ),
    [placement],
  );

  return <DocLinkPreviewContext.Provider value={renderer}>{children}</DocLinkPreviewContext.Provider>;
}

// ── Formatting Helpers ───────────────────────────────────────────────────────────
export type OkfHoverPlacement = "auto" | "top" | "bottom" | "left" | "right";

function buildPreviewSubtitle(rec: OkfRecord, singularLabel: string): string {
  const p = rec.properties;
  const type = rec.entityType.toLowerCase();
  if (type === "person") {
    const role = (p.role || "").trim();
    const company = (p.company || p.organization || "").trim();
    if (role && company) return `${role} at ${company}`;
    return role || company || singularLabel;
  }
  if (type === "company") {
    const industry = (p.industry || "").trim();
    const domain = (p.domain || p.website || "").trim();
    if (industry && domain) return `${industry} · ${domain}`;
    return domain || industry || singularLabel;
  }
  if (type === "meeting") {
    const date = (p.date || "").trim();
    return date ? `${singularLabel} · ${date.slice(0, 10)}` : singularLabel;
  }
  if (type === "task") {
    const status = (p.task_status || p.status || "").trim();
    const prio = (p.priority || "").trim();
    if (status && prio) return `${status} · ${prio} priority`;
    return status || prio || singularLabel;
  }
  if (type === "project") {
    const phase = (p.phase || "").trim();
    return phase ? `${singularLabel} · ${phase}` : singularLabel;
  }
  return singularLabel;
}

function collectPreviewFacts(rec: OkfRecord): Array<{ label: string; value: string }> {
  const p = rec.properties;
  const facts: Array<{ label: string; value: string }> = [];
  const push = (label: string, raw?: string | null) => {
    const clean = (raw || "").trim();
    if (!clean || facts.length >= 3) return;
    facts.push({ label, value: clean });
  };
  const type = rec.entityType.toLowerCase();
  if (type === "person") {
    push("Email", p.email);
    push("Company", p.company || p.organization);
    push("Owner", p.owner);
  } else if (type === "company") {
    push("Domain", p.domain || p.website);
    push("Owner", p.owner);
    push("Industry", p.industry);
  } else if (type === "task") {
    push("Assignee", p.assignee || p.owner);
    push("Due", p.due);
    push("Priority", p.priority);
  } else if (type === "meeting") {
    push("Participants", p.participants);
    push("Owner", p.owner);
  } else {
    push("Owner", p.owner);
    push("Phase", p.phase);
    if (rec.verifiedBy) push("Verified by", rec.verifiedBy);
  }
  if (rec.staleAfter && facts.length < 3) {
    push("Review by", rec.stale ? `${rec.staleAfter} · overdue` : rec.staleAfter);
  }
  return facts;
}

function renderStatusBadge(rec: OkfRecord) {
  if (rec.contested) {
    return (
      <span className={`${styles.tablePill} ${styles.pillDanger}`} data-pill-tone="contested">
        Contested
      </span>
    );
  }
  if (rec.lifecycleStatus === "deprecated") {
    return <span className={styles.lifecycleQuiet}>Deprecated</span>;
  }
  if (rec.trustTier === "human-reviewed") {
    return (
      <span className={`${styles.tablePill} ${styles.pillPositive}`} data-pill-tone="human-reviewed">
        Verified
      </span>
    );
  }
  if (rec.trustTier === "machine-confirmed") {
    return (
      <span className={`${styles.tablePill} ${styles.pillNeutral}`} data-pill-tone="machine-confirmed">
        Machine
      </span>
    );
  }
  return (
    <span className={`${styles.tablePill} ${styles.pillInfo}`} data-pill-tone="unverified">
      Unverified
    </span>
  );
}

// ── OkfHoverCard Component (backed by official @uiarc/hover-card) ────────────────
export interface OkfHoverCardProps {
  record?: OkfRecord | null;
  path?: string;
  name?: string;
  wikilink?: string;
  placement?: OkfHoverPlacement;
  openDelay?: number;
  closeDelay?: number;
  suppressIfActive?: boolean;
  asBlock?: boolean;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}

export function OkfHoverCard({
  record: explicitRecord,
  path,
  name,
  wikilink,
  placement = "auto",
  openDelay = 240,
  closeDelay = 140,
  suppressIfActive = false,
  asBlock = false,
  disabled = false,
  className,
  children,
}: OkfHoverCardProps) {
  const ctx = useOkfEntityPreview();
  const mountedRef = useRef(true);
  const activePreviewPathRef = useRef<string | null>(null);
  const [excerpt, setExcerpt] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const resolvedRecord = useMemo(() => {
    if (explicitRecord) return explicitRecord;
    if (!ctx) return null;
    return ctx.resolveRecord({ path, name, wikilink });
  }, [ctx, explicitRecord, name, path, wikilink]);

  const suppressed = Boolean(
    disabled ||
      !resolvedRecord ||
      (suppressIfActive && ctx?.activeRecordPath && ctx.activeRecordPath === resolvedRecord.path),
  );

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen || !resolvedRecord) {
        activePreviewPathRef.current = null;
        return;
      }
      const targetPath = resolvedRecord.path;
      activePreviewPathRef.current = targetPath;
      if (ctx) {
        const cached = ctx.getCachedExcerpt(targetPath);
        if (cached !== undefined) {
          setExcerpt(cached);
        } else {
          setExcerpt(undefined);
          void ctx.loadExcerpt(targetPath).then((next) => {
            if (mountedRef.current && activePreviewPathRef.current === targetPath) {
              setExcerpt(next);
            }
          });
        }
      } else {
        setExcerpt(null);
      }
    },
    [ctx, resolvedRecord],
  );

  if (!resolvedRecord) {
    return <>{children}</>;
  }

  const meta = getObjectDisplayMeta(resolvedRecord.entityType);
  const subtitle = buildPreviewSubtitle(resolvedRecord, meta.singular);
  const facts = collectPreviewFacts(resolvedRecord);
  const updatedShort = resolvedRecord.updatedAt ? resolvedRecord.updatedAt.slice(0, 10) : null;
  const visibleTags = resolvedRecord.tags.slice(0, 3);
  const side: "top" | "bottom" | "left" | "right" = placement === "auto" ? "bottom" : placement;

  const previewContent = (
    <div onClick={(e) => e.stopPropagation()}>
      <header className={styles.hoverCardHead}>
        {resolvedRecord.entityType === "person" ? (
          <span
            className={styles.hoverCardOrb}
            aria-hidden="true"
            data-lead-shape="circle"
            data-avatar-style="orb"
            data-person-tone={getPersonAvatarTone(resolvedRecord.title)}
          >
            <span className={styles.personOrbSr}>{getRecordMonogram(resolvedRecord.title)}</span>
          </span>
        ) : resolvedRecord.entityType === "company" ? (
          <CompanyLogo
            name={resolvedRecord.title}
            domain={resolveCompanyDomain(resolvedRecord.properties)}
            logo={resolvedRecord.properties.logo}
            size="md"
            className={styles.hoverCardMonogram}
          />
        ) : (
          <span className={styles.hoverCardIconTile} aria-hidden="true">
            {resolvedRecord.entityType === "meeting" ? (
              <SourceBrandMark
                hint={{
                  url:
                    resolvedRecord.properties.meeting_url ||
                    resolvedRecord.properties.url ||
                    resolvedRecord.properties.source_url,
                  platform: resolvedRecord.properties.platform,
                  title: resolvedRecord.title,
                }}
                size={15}
                fallbackIcon={meta.icon}
              />
            ) : (
              <KnowledgeIcon name={meta.icon} size={15} weight="duotone" />
            )}
          </span>
        )}

        <div className={styles.hoverCardTitleWrap}>
          <div className={styles.hoverCardTitle}>{resolvedRecord.title}</div>
          <div className={styles.hoverCardSubtitle}>{subtitle}</div>
        </div>

        <div className={styles.hoverCardStatus}>{renderStatusBadge(resolvedRecord)}</div>
      </header>

      {facts.length > 0 && (
        <dl className={styles.hoverCardFacts}>
          {facts.map((f) => (
            <div key={f.label} className={styles.hoverCardFactRow}>
              <dt className={styles.hoverCardFactLabel}>{f.label}</dt>
              <dd className={styles.hoverCardFactValue}>{f.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {excerpt === undefined ? (
        <div className={styles.hoverCardExcerptSkeleton} aria-hidden="true">
          <span className={styles.hoverCardSkeletonLine} style={{ width: "94%" }} />
          <span className={styles.hoverCardSkeletonLine} style={{ width: "70%" }} />
        </div>
      ) : excerpt ? (
        <p className={styles.hoverCardExcerpt} data-testid="okf-hover-card-excerpt">
          {excerpt}
        </p>
      ) : null}

      {visibleTags.length > 0 && (
        <div className={styles.hoverCardTags}>
          {visibleTags.map((tag) => (
            <span key={tag} className={styles.hoverCardTag}>
              #{tag}
            </span>
          ))}
          {resolvedRecord.tags.length > 3 && (
            <span className={styles.hoverCardTagMore}>+{resolvedRecord.tags.length - 3}</span>
          )}
        </div>
      )}

      <footer className={styles.hoverCardFoot}>
        <span className={styles.hoverCardMeta}>
          {updatedShort ? `Updated ${updatedShort}` : meta.singular}
          {resolvedRecord.sourcesCount > 0
            ? ` · ${resolvedRecord.sourcesCount} ${resolvedRecord.sourcesCount === 1 ? "source" : "sources"}`
            : ""}
        </span>
        {ctx?.onOpenRecord && (
          <button
            type="button"
            className={styles.hoverCardOpenBtn}
            onClick={() => {
              resetArcHoverCardState();
              ctx.onOpenRecord?.(resolvedRecord.path);
            }}
            data-testid="okf-hover-card-open"
          >
            <span>Open</span>
            <KnowledgeIcon name="chevronRight" size={12} />
          </button>
        )}
      </footer>
    </div>
  );

  return (
    <HoverCard
      content={previewContent}
      side={side}
      align="start"
      openDelay={openDelay}
      closeDelay={closeDelay}
      disabled={suppressed}
      openOnClick={false}
      onOpenChange={handleOpenChange}
      className={styles.hoverCardArcSurface}
      contentProps={{
        "data-testid": "okf-hover-card",
        "data-preview-path": resolvedRecord.path,
        "aria-label": `Preview of ${resolvedRecord.title}`,
      } as Record<string, string>}
    >
      <span
        className={[asBlock ? styles.hoverTriggerBlock : styles.hoverTrigger, className ?? ""]
          .filter(Boolean)
          .join(" ")}
        data-hover-card-trigger={suppressed ? undefined : resolvedRecord.path}
      >
        {children}
      </span>
    </HoverCard>
  );
}
