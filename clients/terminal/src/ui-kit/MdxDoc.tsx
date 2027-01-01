/** MdxDoc — runtime MDX renderer for workspace (kg/) markdown.
 *
 *  Mintlify-style model: markdown + a CLOSED registry of declarative components
 *  (<Note>, <Warning>, <Card>, <CardGroup>, <Steps>/<Step>, <Tabs>/<Tab>) rendered
 *  with the terminal's design tokens. Compilation happens in the browser from the
 *  file's string content via @mdx-js/mdx (MIT) — no build step, so agent-written
 *  files render immediately after every edit.
 *
 *  Failure containment: agent-authored MDX can be malformed (stray `<`, unbalanced
 *  braces). If compile/run throws, we fall back to the legacy <Markdown> renderer
 *  so the doc always displays — worst case it loses interactivity, never the page.
 */
"use client";
import {
  isValidElement,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Check, Copy, Table2 } from "lucide-react";
import * as runtime from "react/jsx-runtime";
import { evaluate } from "@mdx-js/mdx";
import remarkGfm from "remark-gfm";
import { CodeBlock, ENTITY_PATH, Markdown, WIKILINK_CODE } from "./Markdown";
import { ScrollArea } from "./ScrollArea";
import { Icon } from "./index";
import {
  Card, CardGroup, DocMetaContext, DocNavContext, ENTITY_CHIP, DEFAULT_ENTITY_CHIP, EntityPathChip,
  InternalLink, Wikilink, isInternalHref, type DocNavigate,
} from "./docLinks";
import richStyles from "./markdownRich.module.css";
import styles from "./mdxDoc.module.css";

// Link/wikilink resolution + the entity chips live in ./docLinks (ONE resolver shared with
// the plain-Markdown fallback and the workbench event handler). Re-exported for existing
// importers (surfaces/workspace.tsx, mdx-demo).
export { DocMetaContext, DocNavContext, ENTITY_CHIP, DEFAULT_ENTITY_CHIP, type DocNavigate };

// ── component registry (closed vocabulary — mirrors Mintlify tag names) ─────────

function Callout({ tone, icon, children }: { tone: "blue" | "accent"; icon: string; children?: ReactNode }) {
  const isBlue = tone === "blue";
  return (
    <div className={`${styles.callout} ${isBlue ? styles.calloutBlue : styles.calloutAccent}`}>
      <span className={`${styles.calloutIcon} ${isBlue ? styles.calloutIconBlue : styles.calloutIconAccent}`}>
        <Icon name={icon} size={14} />
      </span>
      <div className={styles.calloutBody}>{children}</div>
    </div>
  );
}
const Note = ({ children }: { children?: ReactNode }) => <Callout tone="blue" icon="info">{children}</Callout>;
const Warning = ({ children }: { children?: ReactNode }) => <Callout tone="accent" icon="alert">{children}</Callout>;

// Card + CardGroup live in ./docLinks — shared with the plain-Markdown fallback so the
// same link-card UI renders whether or not the doc compiles as MDX.

function Steps({ children }: { children?: ReactNode }) {
  const items = (Array.isArray(children) ? children : [children]).filter(Boolean);
  return (
    <div className={styles.steps}>
      {items.map((child, i) => (
        <div key={i} className={styles.stepRow}>
          <div className={styles.stepTrack}>
            <div className={styles.stepNum}>{i + 1}</div>
            {i < items.length - 1 && <div className={styles.stepLine} />}
          </div>
          <div className={styles.stepContent}>{child}</div>
        </div>
      ))}
    </div>
  );
}

function Step({ title, children }: { title?: string; children?: ReactNode }) {
  return (
    <div>
      {title && <div className={styles.stepTitle}>{title}</div>}
      <div className={styles.stepDesc}>{children}</div>
    </div>
  );
}

function Tabs({ children }: { children?: ReactNode }) {
  const items = (Array.isArray(children) ? children : [children]).filter(Boolean) as Array<{ props?: { title?: string; children?: ReactNode } }>;
  const [active, setActive] = useState(0);
  const baseId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const safeActive = active < items.length ? active : 0;

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (items.length <= 1) return;
    let next: number | null = null;
    if (e.key === "ArrowRight") next = (idx + 1) % items.length;
    else if (e.key === "ArrowLeft") next = (idx - 1 + items.length) % items.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    if (next !== null) {
      e.preventDefault();
      setActive(next);
      tabRefs.current[next]?.focus();
    }
  };

  return (
    <div className={styles.tabs}>
      <div className={styles.tabBar} role="tablist">
        {items.map((t, i) => {
          const tabId = `${baseId}-tab-${i}`;
          const panelId = `${baseId}-panel-${i}`;
          const isSelected = i === safeActive;
          return (
            <button
              key={i}
              ref={(el) => {
                tabRefs.current[i] = el;
              }}
              id={tabId}
              type="button"
              role="tab"
              tabIndex={isSelected ? 0 : -1}
              aria-selected={isSelected}
              aria-controls={panelId}
              onClick={() => setActive(i)}
              onKeyDown={(e) => handleKeyDown(e, i)}
              className={`${styles.tabBtn} ${isSelected ? styles.tabBtnActive : ""}`}
            >
              {t.props?.title ?? `Tab ${i + 1}`}
            </button>
          );
        })}
      </div>
      <div
        id={`${baseId}-panel-${safeActive}`}
        role="tabpanel"
        aria-labelledby={`${baseId}-tab-${safeActive}`}
        className={styles.tabPanel}
      >
        {items[safeActive]?.props?.children}
      </div>
    </div>
  );
}
const Tab = ({ children }: { title?: string; children?: ReactNode }) => <>{children}</>;

// ── Rich pre/code + GFM table toolbar + task checkboxes ───────────────────────

function extractCodeProps(children: ReactNode): { lang: string; code: string } | null {
  if (!isValidElement(children)) return null;
  const props = children.props as { className?: unknown; children?: unknown };
  if (typeof props?.children !== "string") return null;
  const cls = typeof props.className === "string" ? props.className : "";
  const match = cls.match(/language-([\w#+.-]+)/);
  return { lang: match?.[1] ?? "", code: props.children.replace(/\n$/, "") };
}

function MdxPre({ children }: { children?: ReactNode }) {
  const extracted = extractCodeProps(children);
  if (extracted) {
    return (
      <div className={styles.codeBlockSlot}>
        <CodeBlock lang={extracted.lang} code={extracted.code} />
      </div>
    );
  }
  return (
    <ScrollArea orientation="horizontal" className={styles.pre}>
      <pre className={styles.preInner}>{children}</pre>
    </ScrollArea>
  );
}

function escapeCsvCell(value: string): string {
  const cleaned = value.replace(/\r?\n/g, " ").trim();
  return /[",\n]/.test(cleaned) ? `"${cleaned.replace(/"/g, '""')}"` : cleaned;
}

function countRowCols(row: HTMLTableRowElement | undefined): number {
  if (!row) return 0;
  return Array.from(row.cells).reduce((sum, cell) => sum + Math.max(1, cell.colSpan || 1), 0);
}

function extractDomTable(table: HTMLTableElement): { header: string[]; rows: string[][]; aligns: string[] } {
  const headerCells = table.tHead?.rows?.[0] ? Array.from(table.tHead.rows[0].cells) : [];
  let header = headerCells.map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim());
  let aligns = headerCells.map((cell) => {
    const a = cell.style.textAlign || cell.getAttribute("align") || "";
    return a === "center" ? ":---:" : a === "right" ? "---:" : "---";
  });
  const bodyRows = Array.from(table.tBodies).flatMap((tb) => Array.from(tb.rows));
  let rows = bodyRows.map((tr) =>
    Array.from(tr.cells).map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim()),
  );
  // Raw HTML <table> without <thead>: promote first row so copied Markdown stays valid GFM.
  if (header.length === 0 && rows.length > 0) {
    header = rows[0];
    aligns = header.map(() => "---");
    rows = rows.slice(1);
  }
  return { header, rows, aligns };
}

function MdxTable({ children }: { children?: ReactNode }) {
  const tableRef = useRef<HTMLTableElement>(null);
  const [shape, setShape] = useState<{ rows: number; cols: number } | null>(null);
  const [copiedMode, setCopiedMode] = useState<"md" | "csv" | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    const tbl = tableRef.current;
    if (!tbl) return;
    const cols = countRowCols(tbl.tHead?.rows?.[0] ?? tbl.rows?.[0]);
    const rows = Array.from(tbl.tBodies).reduce((sum, tb) => sum + tb.rows.length, 0);
    setShape(cols > 0 ? { rows, cols } : null);
  }, [children]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const copyTable = (mode: "md" | "csv") => {
    const tbl = tableRef.current;
    const cb = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!tbl || !cb?.writeText) return;
    const { header, rows, aligns } = extractDomTable(tbl);
    const payload =
      mode === "csv"
        ? [header, ...rows].filter((r) => r.length > 0).map((r) => r.map(escapeCsvCell).join(",")).join("\n")
        : [
            header.length > 0 ? `| ${header.map((c) => c.replace(/\|/g, "\\|")).join(" | ")} |` : "",
            header.length > 0 ? `| ${aligns.join(" | ")} |` : "",
            ...rows.map((r) => `| ${r.map((c) => c.replace(/\|/g, "\\|")).join(" | ")} |`),
          ]
            .filter(Boolean)
            .join("\n");
    if (!payload) return;
    void cb.writeText(payload).then(() => {
      setCopiedMode(mode);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopiedMode(null);
      }, 1800);
    }).catch(() => undefined);
  };

  const rowLabel = shape ? `${shape.rows} ${shape.rows === 1 ? "row" : "rows"} · ${shape.cols} cols` : "Table";

  return (
    <div className={richStyles.tableBlock} data-testid="markdown-table">
      <div className={richStyles.tableToolbar}>
        <span className={richStyles.tableMeta}>
          <Table2 size={12} strokeWidth={1.65} aria-hidden="true" />
          <span>{rowLabel}</span>
        </span>
        <span className={richStyles.tableActions}>
          <button
            type="button"
            className={`${richStyles.tableActionBtn} ${copiedMode === "csv" ? richStyles.tableActionBtnActive : ""}`}
            aria-label={copiedMode === "csv" ? "Copied table as CSV" : "Copy table as CSV"}
            onClick={() => copyTable("csv")}
          >
            {copiedMode === "csv" ? (
              <Check size={11} strokeWidth={1.9} aria-hidden="true" />
            ) : (
              <Copy size={11} strokeWidth={1.65} aria-hidden="true" />
            )}
            <span>{copiedMode === "csv" ? "Copied CSV" : "CSV"}</span>
          </button>
          <button
            type="button"
            className={`${richStyles.tableActionBtn} ${copiedMode === "md" ? richStyles.tableActionBtnActive : ""}`}
            aria-label={copiedMode === "md" ? "Copied table as Markdown" : "Copy table as Markdown"}
            onClick={() => copyTable("md")}
          >
            {copiedMode === "md" ? (
              <Check size={11} strokeWidth={1.9} aria-hidden="true" />
            ) : (
              <Copy size={11} strokeWidth={1.65} aria-hidden="true" />
            )}
            <span>{copiedMode === "md" ? "Copied" : "Copy"}</span>
          </button>
        </span>
      </div>
      <ScrollArea orientation="horizontal" className={richStyles.tableScroll}>
        <table ref={tableRef} className={styles.table}>
          {children}
        </table>
      </ScrollArea>
    </div>
  );
}

// ── standard element mapping (CSS module + semantic tokens) ──────────────────

const HEADING_CLASS: Record<1 | 2 | 3 | 4, string> = {
  1: styles.h1,
  2: styles.h2,
  3: styles.h3,
  4: styles.h4,
};

const README_HEADING_CLASS: Record<1 | 2 | 3 | 4, string> = {
  1: styles.readmeH1,
  2: styles.readmeH2,
  3: styles.readmeH3,
  4: styles.readmeH4,
};

const h = (lvl: 1 | 2 | 3 | 4, readme = false) => {
  const Tag = `h${lvl}` as "h1" | "h2" | "h3" | "h4";
  const cls = readme ? `${HEADING_CLASS[lvl]} ${README_HEADING_CLASS[lvl]}` : HEADING_CLASS[lvl];
  return ({ children }: { children?: ReactNode }) => (
    <Tag data-md-heading={lvl} className={cls}>
      {children}
    </Tag>
  );
};

const htmlComponents = {
  h1: h(1),
  h2: h(2),
  h3: h(3),
  h4: h(4),
  p: ({ children }: { children?: ReactNode }) => <p className={styles.p}>{children}</p>,
  strong: ({ children }: { children?: ReactNode }) => <strong className={styles.strong}>{children}</strong>,
  a: ({ href, children }: { href?: string; children?: ReactNode }) => {
    // Workspace-internal link (no scheme, not an anchor) → navigate the doc pane in place
    // (or open a tab outside a doc pane), same path the Wikilink chip uses. Relative hrefs
    // resolve against the linking doc's directory. External links open a browser tab.
    if (href && isInternalHref(href)) return <InternalLink href={href}>{children}</InternalLink>;
    // external: only http(s) and #anchors keep a live href — javascript:/data:/;
    // //host from untrusted docs render as inert text
    const safeHref = href && (/^https?:/i.test(href) || href.startsWith("#")) ? href : undefined;
    if (!safeHref) return <span className={styles.linkInert}>{children}</span>;
    return (
      <a href={safeHref} target="_blank" rel="noreferrer noopener" className={styles.link}>
        {children}
      </a>
    );
  },
  code: ({ children }: { children?: ReactNode }) => {
    if (typeof children === "string") {
      const trimmed = children.trim();
      const wikiMatch = WIKILINK_CODE.exec(trimmed);
      if (wikiMatch && wikiMatch[1].trim()) {
        return <Wikilink title={wikiMatch[1].trim()} />;
      }
      if (ENTITY_PATH.test(trimmed)) {
        return <EntityPathChip code={trimmed} />;
      }
    }
    return <code className={styles.inlineCode}>{children}</code>;
  },
  pre: MdxPre,
  ul: ({ className, children }: { className?: string; children?: ReactNode }) => (
    <ul className={className ? `${styles.ul} ${className}` : styles.ul}>{children}</ul>
  ),
  ol: ({ className, children }: { className?: string; children?: ReactNode }) => (
    <ol className={className ? `${styles.ol} ${className}` : styles.ol}>{children}</ol>
  ),
  li: ({ className, children }: { className?: string; children?: ReactNode }) => (
    <li className={className ? `${styles.li} ${className}` : styles.li}>{children}</li>
  ),
  input: ({ type, checked, ...rest }: InputHTMLAttributes<HTMLInputElement>) => {
    if (type === "checkbox") {
      return (
        <span className={styles.taskCheckWrap}>
          <span
            className={`${richStyles.taskBox} ${checked ? richStyles.taskBoxChecked : ""}`}
            role="checkbox"
            aria-label={checked ? "Completed task" : "Open task"}
            aria-checked={Boolean(checked)}
            aria-disabled="true"
          >
            {checked ? <Check size={10} strokeWidth={2.5} aria-hidden="true" /> : null}
          </span>
        </span>
      );
    }
    return <input type={type} checked={checked} {...rest} />;
  },
  blockquote: ({ children }: { children?: ReactNode }) => (
    <blockquote className={styles.blockquote}>{children}</blockquote>
  ),
  hr: () => <hr className={styles.hr} />,
  table: MdxTable,
  th: ({ children, style }: { children?: ReactNode; style?: CSSProperties }) => (
    <th style={style}>{children}</th>
  ),
  td: ({ children, style }: { children?: ReactNode; style?: CSSProperties }) => (
    <td style={style}>{children}</td>
  ),
};

export const MDX_COMPONENTS = { ...htmlComponents, Note, Warning, Card, CardGroup, Steps, Step, Tabs, Tab, Wikilink };

const README_COMPONENTS = {
  ...MDX_COMPONENTS,
  h1: h(1, true),
  h2: h(2, true),
  h3: h(3, true),
  h4: h(4, true),
  p: ({ children }: { children?: ReactNode }) => <p className={`${styles.p} ${styles.readmeP}`}>{children}</p>,
};

// ── security: forbid executable MDX ──────────────────────────────────────────
// kg/ markdown is agent-written from meeting transcripts and external content, so it
// is untrusted input. The component registry closes which TAGS resolve, but MDX
// expressions (`{...}`), ESM (`import`/`export`), and expression-valued attributes
// are arbitrary JS run in the viewer's session — reject them at the syntax tree and
// let the throw route into the plain-Markdown fallback below.
const FORBIDDEN_MDX_NODES = new Set(["mdxjsEsm", "mdxFlowExpression", "mdxTextExpression"]);
function assertNoExecutableMdx(node: { type?: string; attributes?: unknown[]; children?: unknown[] }): void {
  if (node.type && FORBIDDEN_MDX_NODES.has(node.type)) throw new Error(`executable MDX (${node.type}) is not allowed in workspace docs`);
  for (const attr of (node.attributes ?? []) as { type?: string; value?: { type?: string } }[]) {
    if (attr?.type === "mdxJsxExpressionAttribute" || attr?.value?.type === "mdxJsxAttributeValueExpression")
      throw new Error("expression-valued JSX attributes are not allowed in workspace docs");
  }
  for (const child of (node.children ?? []) as { type?: string }[]) assertNoExecutableMdx(child);
}
function remarkForbidExecutable() {
  return (tree: { type?: string; children?: unknown[] }) => assertNoExecutableMdx(tree);
}

// ── prose preprocessing (code spans/fences untouched) ────────────────────────────
// 1. escape `<` that doesn't start a known tag — agent-written docs routinely carry raw
//    angle-bracket text (`<meeting_id>`, `a<b`, `<url>`) that would otherwise abort the
//    whole MDX compile and downgrade the doc to the plain renderer;
// 2. rewrite [[Title]] → <Wikilink title="Title" /> (after escaping, so the injected tag
//    survives).
const KNOWN_TAGS = "Note|Warning|CardGroup|Card|Steps|Step|Tabs|Tab|Wikilink" +
  // no single-letter html tags (b, i): `a<b then` in prose is far likelier than a raw
  // <b> tag, and an unclosed <b would abort the compile this pass exists to save
  "|a\\b|br|blockquote|code|details|div|em|h[1-6]|hr|img|kbd|li|ol|p\\b|pre|span|strong|sub|summary|sup|table|tbody|td|th|thead|tr|ul";
const UNKNOWN_TAG_OPEN = new RegExp(`<(?!/?(?:${KNOWN_TAGS})(?:[\\s/>]|$))`, "g");
const CARD_GROUP_NUMERIC_COLS_RE = /<CardGroup\b([^>]*?)\bcols\s*=\s*\{\s*([1-6])\s*\}/g;

export function escapeUnknownTags(seg: string): string {
  return seg.replace(UNKNOWN_TAG_OPEN, "\\<");
}
function transformWikilinks(src: string): string {
  // split out fenced code blocks and inline code; only rewrite prose segments
  return src.split(/(```[\s\S]*?```|`[^`]*`)/g).map((seg, i) =>
    i % 2 === 1
      ? seg
      : escapeUnknownTags(seg)
          .replace(CARD_GROUP_NUMERIC_COLS_RE, '<CardGroup$1cols="$2"')
          .replace(/\[\[([^\]]+)\]\]/g, (_m, t: string) => `<Wikilink title=${JSON.stringify(t)} />`),
  ).join("");
}

type MdxContent = import("mdx/types").MDXContent;
type CompileState =
  | { status: "loading"; src: string }
  | { status: "ok"; src: string; Content: MdxContent }
  | { status: "fallback"; src: string; error: string };

const MAX_COMPILED_CACHE = 24;
const MAX_CACHEABLE_SRC_LEN = 100_000;
const compiledMdxCache = new Map<string, MdxContent>();

function cacheCompiledMdx(src: string, content: MdxContent): void {
  if (src.length > MAX_CACHEABLE_SRC_LEN) return;
  if (compiledMdxCache.has(src)) compiledMdxCache.delete(src);
  compiledMdxCache.set(src, content);
  if (compiledMdxCache.size > MAX_COMPILED_CACHE) {
    const oldest = compiledMdxCache.keys().next().value;
    if (oldest !== undefined) compiledMdxCache.delete(oldest);
  }
}

/** Renders workspace markdown as MDX with the registry above; shows synchronous
 *  <Markdown> immediately (plus bounded compile cache) to avoid "rendering…" flashes,
 *  and falls back loudly when MDX fails to compile. */
export function MdxDoc({ children, style, variant = "default" }: { children: string; style?: CSSProperties; variant?: "default" | "readme" }): ReactNode {
  const src = children ?? "";
  const cached = compiledMdxCache.get(src);
  const [state, setState] = useState<CompileState>(() =>
    cached ? { status: "ok", src, Content: cached } : { status: "loading", src },
  );
  const readme = variant === "readme";
  const rootClass = `${styles.root} ${readme ? styles.rootReadme : ""}`;
  const eyebrow = readme && <div className={styles.readmeEyebrow}>README</div>;

  useEffect(() => {
    const hit = compiledMdxCache.get(src);
    if (hit) {
      setState({ status: "ok", src, Content: hit });
      return;
    }
    let cancelled = false;
    setState({ status: "loading", src });
    evaluate(transformWikilinks(src), { ...runtime, remarkPlugins: [remarkGfm, remarkForbidExecutable] })
      .then((mod) => {
        cacheCompiledMdx(src, mod.default);
        if (!cancelled) setState({ status: "ok", src, Content: mod.default });
      })
      .catch((err: unknown) => {
        if (!cancelled) setState({ status: "fallback", src, error: String((err as Error)?.message ?? err) });
      });
    return () => { cancelled = true; };
  }, [src]);

  // If `src` matches the LRU cache on this very render frame, swap synchronously with zero flash.
  if (cached || (state.status === "ok" && state.src === src)) {
    const Content = cached ?? (state as { status: "ok"; Content: MdxContent }).Content;
    return (
      <div className={rootClass} style={style}>
        {eyebrow}
        <Content components={readme ? README_COMPONENTS : MDX_COMPONENTS} />
      </div>
    );
  }

  if (state.status === "fallback" && state.src === src) {
    return (
      <div className={rootClass} style={style}>
        {eyebrow}
        {/* fail-loud: name the downgrade AND the reason inline — a tooltip-only error is
            invisible in screenshots and to anyone who doesn't hover */}
        <div className={styles.fallbackNotice}>
          simplified rendering (MDX failed: {state.error})
        </div>
        <Markdown>{src}</Markdown>
      </div>
    );
  }

  // While MDX compiles asynchronously, render synchronous <Markdown> preview instead of blank "rendering…".
  return (
    <div className={rootClass} style={style} data-mdx-compiling="true">
      {eyebrow}
      <Markdown>{src}</Markdown>
    </div>
  );
}
