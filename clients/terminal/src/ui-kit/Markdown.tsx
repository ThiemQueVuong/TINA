/** Markdown — a compact, self-contained CommonMark + GFM markdown renderer (no runtime parser dep).
 *  Renders Markdown into React nodes styled via `markdownRich.module.css` semantic UI-kit tokens
 *  (--t1/--t2/--t3, --accent, --blue, --warn, --danger, --mono, --line, --panel, --panel2). Supports:
 *  headings (#..######), bold/italic/bold+italic/strikethrough, backslash escapes, multi-backtick
 *  inline code, fenced ```/~~~ code blocks, nested/loose/ordered/task lists, safe images, links,
 *  autolinks, [[wikilinks]], recursive blockquotes + GitHub Alerts ([!NOTE]..[!CAUTION]), rules,
 *  GFM pipe tables (CSV/Markdown copy), opt-in KaTeX math, citations, and `<Card>` fallback parity. */
"use client";
import { Fragment, memo, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { AlertTriangle, Check, Copy, Info, Lightbulb, OctagonAlert, Sparkles, Table2 } from "lucide-react";
import { Card, CardGroup, EntityPathChip, InternalLink, Wikilink, isInternalHref } from "./docLinks";
import { InlineCitationBadge, type InlineCitationSource } from "./InlineCitationBadge";
import { MathExpr } from "./MathExpr";
import { ScrollArea } from "./ScrollArea";
import { WebSourcesLedger, matchWebSourcesBlock } from "./WebSourcesLedger";
import { highlightCodeLines, normalizeCodeLang, type HighlightKind } from "./codeHighlight";
import codeStyles from "./codeBlock.module.css";
import richStyles from "./markdownRich.module.css";
import streamStyles from "./streamingText.module.css";

function StreamingCaret() {
  return <span className={streamStyles.caret} aria-hidden="true" data-testid="streaming-caret" />;
}

/** Smoothly reveals each incoming SSE text delta out of soft blur without re-animating
 *  already-settled prefix text or splitting a single delta across multiple DOM nodes. */
function StreamingRevealText({ text }: { text: string }) {
  const stateRef = useRef<{
    prev: string;
    settled: string;
    deltas: Array<{ id: number; text: string }>;
    nextId: number;
  }>({ prev: "", settled: "", deltas: [], nextId: 1 });

  const s = stateRef.current;
  if (text !== s.prev) {
    if (s.prev.length > 0 && text.startsWith(s.prev)) {
      const added = text.slice(s.prev.length);
      if (added) {
        s.deltas = [...s.deltas, { id: s.nextId++, text: added }];
        while (s.deltas.length > 24) {
          const oldest = s.deltas.shift();
          if (oldest) s.settled += oldest.text;
        }
      }
    } else {
      s.settled = "";
      s.deltas = text ? [{ id: s.nextId++, text }] : [];
    }
    s.prev = text;
  }

  if (!s.settled && s.deltas.length === 1) {
    return (
      <span key={s.deltas[0].id} className={streamStyles.word}>
        {s.deltas[0].text}
      </span>
    );
  }
  return (
    <>
      {s.settled}
      {s.deltas.map((d) => (
        <span key={d.id} className={streamStyles.word}>
          {d.text}
        </span>
      ))}
    </>
  );
}

// A workspace-doc path in inline code → clickable to open the doc. Matches Knowledge docs by any
// spelling the agent uses (relative `kg/entities/x.md`, `notes/...md`, `wiki/...md`, or verbatim
// absolute mount path `<root>/<subject>/kg/...`) plus any doc inside an attached-workspace mount
// (`<root>/.attached/<subject>/<slug>/...md`) — resolveDocRef translates all of them.
export const ENTITY_PATH = /^(?:(?:[\w./-]*\/)?(?:kg|wiki|notes|sources|concepts|docs|mail)\/(?!.*\.\.)[^\n`]+\.md|\/[\w./-]*\.attached\/(?!.*\.\.)[^\n`]+\.md)$/;
// A [[wikilink]] wrapped in inline backticks (e.g. `[[brief row 48]]`) → render the same clickable Wikilink pill.
export const WIKILINK_CODE = /^\[\[([^\[\]\n]+)\]\]$/;
// Clickable `kg/entities/...` inline code — shared inline citation chip from docLinks.
function EntityCode({ code }: { code: string }) {
  return <EntityPathChip code={code} />;
}

const CODE_COLLAPSE_THRESHOLD = 28;
const CODE_COLLAPSED_PREVIEW = 18;

const TOKEN_CLASS: Record<HighlightKind, string | undefined> = {
  plain: undefined,
  comment: codeStyles.tokComment,
  string: codeStyles.tokString,
  keyword: codeStyles.tokKeyword,
  number: codeStyles.tokNumber,
  literal: codeStyles.tokLiteral,
  property: codeStyles.tokProperty,
  type: codeStyles.tokType,
  diffAdd: codeStyles.tokDiffAdd,
  diffDel: codeStyles.tokDiffDel,
  diffHunk: codeStyles.tokDiffHunk,
};

export function CodeBlock({ lang, code, isStreaming = false }: { lang: string; code: string; isStreaming?: boolean }) {
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const codeId = useId();
  const label = lang.trim().split(/\s+/)[0] || "code";
  const normalizedLang = normalizeCodeLang(lang);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const tokenizedLines = useMemo(() => highlightCodeLines(code, lang), [code, lang]);
  const totalLines = tokenizedLines.length;
  const collapsible = !isStreaming && totalLines > CODE_COLLAPSE_THRESHOLD;
  const visibleLines = collapsible && !expanded
    ? tokenizedLines.slice(0, CODE_COLLAPSED_PREVIEW)
    : tokenizedLines;
  const showLineNumbers = totalLines >= 2;
  const showWrapToggle = totalLines > 1 || code.length > 60;
  const gutterDigits = Math.max(2, String(totalLines).length);

  const copy = () => {
    const cb = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!cb?.writeText) return;
    void cb.writeText(code).then(() => {
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    }).catch(() => undefined);
  };

  return (
    <div
      className={codeStyles.block}
      data-testid="markdown-code-block"
      data-lang={normalizedLang || "plain"}
      data-streaming={isStreaming ? "true" : undefined}
      style={{ "--code-digits": gutterDigits } as CSSProperties}
    >
      <div className={codeStyles.header}>
        <span className={codeStyles.meta}>
          <span className={codeStyles.lang}>{label}</span>
          {totalLines > 1 && (
            <span className={codeStyles.lineCount}>{totalLines} lines</span>
          )}
          {isStreaming && (
            <span className={codeStyles.streamingBadge} data-testid="code-streaming-badge">
              <span className={codeStyles.streamingDot} aria-hidden="true" />
              <span>Writing…</span>
            </span>
          )}
        </span>
        <span className={codeStyles.actions}>
          {showWrapToggle && (
            <button
              type="button"
              className={`${codeStyles.actionBtn} ${wrapped ? codeStyles.actionBtnActive : ""}`}
              aria-pressed={wrapped}
              aria-label={wrapped ? "Disable line wrap" : "Wrap long lines"}
              onClick={() => setWrapped((v) => !v)}
            >
              <span>Wrap</span>
            </button>
          )}
          <button
            type="button"
            className={`${codeStyles.actionBtn} ${copied ? codeStyles.actionBtnActive : ""}`}
            aria-label={copied ? "Copied code" : "Copy code"}
            onClick={copy}
          >
            {copied ? (
              <Check size={12} strokeWidth={1.85} aria-hidden="true" />
            ) : (
              <Copy size={12} strokeWidth={1.65} aria-hidden="true" />
            )}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        </span>
      </div>
      <ScrollArea orientation="horizontal" className={codeStyles.preScroll}>
        <pre id={codeId} className={`${codeStyles.pre} ${wrapped ? codeStyles.preWrapped : ""}`}>
          <code className={codeStyles.code}>
          {visibleLines.map((tokens, lineIdx) => {
            const firstKind = tokens[0]?.kind;
            const lineTone =
              normalizedLang === "diff"
                ? firstKind === "diffAdd"
                  ? codeStyles.lineDiffAdd
                  : firstKind === "diffDel"
                    ? codeStyles.lineDiffDel
                    : ""
                : "";
            return (
              <span key={lineIdx} className={`${codeStyles.line} ${lineTone}`}>
                {showLineNumbers && (
                  <span className={codeStyles.gutter} aria-hidden="true">
                    {lineIdx + 1}
                  </span>
                )}
                <span className={codeStyles.lineBody}>
                  {tokens.map((tok, ti) => {
                    const cls = TOKEN_CLASS[tok.kind];
                    return cls ? (
                      <span key={ti} className={cls}>
                        {tok.text}
                      </span>
                    ) : (
                      <Fragment key={ti}>{tok.text}</Fragment>
                    );
                  })}
                </span>
              </span>
            );
          })}
        </code>
        </pre>
      </ScrollArea>
      {collapsible && (
        <button
          type="button"
          className={codeStyles.expandBar}
          aria-expanded={expanded}
          aria-controls={codeId}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? "Collapse code" : `Show all ${totalLines} lines (+${totalLines - CODE_COLLAPSED_PREVIEW} more)`}
        </button>
      )}
    </div>
  );
}

// ── inline span parsing: multi-backtick code, math, escapes, images, links, autolinks, emphasis ──
// Extract inline `code` spans (CommonMark §6.1 multi-backtick aware) into collision-free
// placeholders FIRST so emphasis/links wrapping inline code (e.g. `**Con người (`Person`):**`)
// pair cleanly while markers INSIDE code stay literal.
function renderCodeSpan(code: string, key: string): ReactNode {
  const wikiMatch = WIKILINK_CODE.exec(code.trim());
  if (wikiMatch && wikiMatch[1].trim()) {
    return <Wikilink key={key} title={wikiMatch[1].trim()} />;
  }
  if (ENTITY_PATH.test(code)) {
    return <EntityCode key={key} code={code} />;
  }
  return (
    <code key={key} className={richStyles.inlineCode}>
      {code}
    </code>
  );
}

export interface InlineTagRenderResult {
  node: ReactNode;
  text: string;
}

export type InlineTagRenderer = (
  tagName: string,
  rawAttrs: string,
  key: string,
) => InlineTagRenderResult | null;

interface ProtectedSpan {
  node: ReactNode;
  raw: string;
  isTag?: boolean;
}

interface InlineCtx {
  spans: ProtectedSpan[];
  placeholderRe: RegExp | null;
  marker: string;
  streamWords?: boolean;
}

function isBackslashEscaped(text: string, index: number): boolean {
  let count = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    count += 1;
  }
  return count % 2 === 1;
}

/** CommonMark §6.1 multi-backtick inline code span scanner (`code`, `` `code` ``, etc.). */
function protectInlineCodeSpans(
  text: string,
  open: string,
  close: string,
  spans: ProtectedSpan[],
): string {
  if (!text.includes("`")) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "`" && !isBackslashEscaped(text, i)) {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === "`") tickLen += 1;
      let j = i + tickLen;
      let found = -1;
      while (j < text.length) {
        if (text[j] === "`") {
          let closeLen = 1;
          while (j + closeLen < text.length && text[j + closeLen] === "`") closeLen += 1;
          if (closeLen === tickLen && !(tickLen === 1 && isBackslashEscaped(text, j))) {
            found = j;
            break;
          }
          j += closeLen;
          continue;
        }
        j += 1;
      }
      if (found !== -1) {
        let content = text.slice(i + tickLen, found);
        if (
          content.length >= 2 &&
          content.startsWith(" ") &&
          content.endsWith(" ") &&
          /[^ ]/.test(content)
        ) {
          content = content.slice(1, -1);
        }
        const idx = spans.length;
        spans.push({ node: renderCodeSpan(content, `c${idx}`), raw: content });
        out += `${open}${idx}${close}`;
        i = found + tickLen;
        continue;
      }
      out += text.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}

function unprotectRawString(value: string, ctx: InlineCtx): string {
  if (!ctx.placeholderRe) return value;
  const re = new RegExp(ctx.placeholderRe.source, "g");
  return value.replace(re, (_m, idxStr: string) => ctx.spans[Number(idxStr)]?.raw ?? "");
}

function pushStreamableText(slice: string, key: string, ctx: InlineCtx, out: ReactNode[]): void {
  if (!slice) return;
  if (!ctx.streamWords) {
    out.push(<Fragment key={key}>{slice}</Fragment>);
    return;
  }
  out.push(<StreamingRevealText key={key} text={slice} />);
}

function hydrateChunk(chunk: string, key: string, ctx: InlineCtx, out: ReactNode[], inLink = false): void {
  if (!chunk) return;
  if (!ctx.placeholderRe) {
    pushStreamableText(chunk, key, ctx, out);
    return;
  }
  const re = new RegExp(ctx.placeholderRe.source, "g");
  let last = 0;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = re.exec(chunk)) !== null) {
    if (m.index > last) pushStreamableText(chunk.slice(last, m.index), `${key}-s${idx}`, ctx, out);
    const spanIdx = Number(m[1]);
    const span = ctx.spans[spanIdx];
    out.push(
      <Fragment key={`${key}-p${idx}`}>
        {inLink && span?.isTag ? span.raw : span?.node}
      </Fragment>,
    );
    last = re.lastIndex;
    idx++;
  }
  if (last < chunk.length) pushStreamableText(chunk.slice(last), `${key}-s${idx}`, ctx, out);
}

const INLINE_MATH_RE =
  /\\\(((?:\\.|[^\\\n])+?)\\\)|(?<!\\)\$\$([^\n]+?)\$\$|(?<!\\|\$)\$(?!\s)((?:\\.|[^$\n])+?)(?<!\s|\\)\$(?![\d$])/g;
const COMMONMARK_ESCAPE_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;
const INLINE_BR_RE = /<br\s*\/?>/gi;
const INLINE_SEMANTIC_TAG_RE = /<(meeting|task|note)\b([^<>\n]{0,360})\/>/gi;

/** Trim GFM §6.9 trailing punctuation from bare autolinks without clipping balanced parentheses. */
function trimAutolinkTrailing(rawUrl: string): { url: string; trailing: string } {
  let url = rawUrl;
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?'"~*]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    if (last === "]") {
      const opens = (url.match(/\[/g) ?? []).length;
      const closes = (url.match(/\]/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return { url, trailing: rawUrl.slice(url.length) };
}

function inline(
  text: string,
  sources?: InlineCitationSource[],
  streamWords = false,
  enableMath = false,
  allowInlineBr = false,
  renderInlineTag?: InlineTagRenderer,
): ReactNode[] {
  const spans: ProtectedSpan[] = [];
  let marker = "\uE000";
  while (text.includes(marker)) marker += "\uE000";
  const openCode = `${marker}C`;
  const openEsc = `${marker}E`;
  const close = `\uE001`;
  let protectedText = protectInlineCodeSpans(text, openCode, close, spans);
  if (renderInlineTag && protectedText.includes("<")) {
    INLINE_SEMANTIC_TAG_RE.lastIndex = 0;
    protectedText = protectedText.replace(
      INLINE_SEMANTIC_TAG_RE,
      (full, tagName: string, rawAttrs: string, offset: number, src: string) => {
        if (isBackslashEscaped(src, offset)) return full;
        const idx = spans.length;
        const rendered = renderInlineTag(tagName.toLowerCase(), rawAttrs, `t${idx}`);
        if (!rendered) return full;
        spans.push({ node: rendered.node, raw: rendered.text, isTag: true });
        return `${openCode}${idx}${close}`;
      },
    );
  }
  if (enableMath && (protectedText.includes("$") || protectedText.includes("\\("))) {
    INLINE_MATH_RE.lastIndex = 0;
    protectedText = protectedText.replace(
      INLINE_MATH_RE,
      (full, parenTex?: string, doubleTex?: string, dollarTex?: string) => {
        const tex = (parenTex ?? doubleTex ?? dollarTex ?? "").trim();
        if (!tex) return full;
        const idx = spans.length;
        spans.push({ node: <MathExpr key={`m${idx}`} tex={tex} display={false} />, raw: full });
        return `${openCode}${idx}${close}`;
      },
    );
  }
  if (allowInlineBr && /<br/i.test(protectedText)) {
    INLINE_BR_RE.lastIndex = 0;
    protectedText = protectedText.replace(INLINE_BR_RE, () => {
      const idx = spans.length;
      spans.push({ node: <br key={`br${idx}`} />, raw: "\n" });
      return `${openCode}${idx}${close}`;
    });
  }
  if (protectedText.includes("\\")) {
    COMMONMARK_ESCAPE_RE.lastIndex = 0;
    protectedText = protectedText.replace(COMMONMARK_ESCAPE_RE, (_m, ch: string) => {
      const idx = spans.length;
      spans.push({ node: ch, raw: ch });
      return `${openEsc}${idx}${close}`;
    });
  }
  const ctx: InlineCtx = {
    spans,
    placeholderRe: spans.length > 0 ? new RegExp(`${marker}[CE](\\d+)${close}`, "g") : null,
    marker,
    streamWords,
  };
  const out: ReactNode[] = [];
  emphasis(protectedText, "r", ctx, out, sources, false);
  return out;
}

const DEFAULT_EMPHASIS_SOURCE =
  "(!\\[(?:\\\\.|[^\\]\\\\])*\\]\\((?:(?:\\([^()\\s]*\\)|\\\\.|[^)\\\\])+)\\))|(\\[\\[[^\\]]+\\]\\])|(\\[(?:\\\\.|[^\\]\\\\])*\\]\\((?:(?:\\([^()\\s]*\\)|\\\\.|[^)\\\\])+)\\))|(<(?:https?:\\/\\/[^\\s<>]+|mailto:[^\\s<>]+)>)|(\\*\\*\\*(?!\\s)(?:[^*]|\\*(?!\\*\\*))+?(?<!\\s)\\*\\*\\*|___(?!\\s)(?:[^_]|_(?!__))+?(?<!\\s)___)|(\\*\\*(?:[^*]|\\*(?!\\*))+\\*\\*|__(?:[^_]|_(?!_))+__)|(~~(?!\\s)(?:[^~]|~(?!~))+?(?<!\\s)~~)|(\\*[^*]+\\*|(?<!\\w)_[^_]+_(?!\\w))|((?<![\\w$])\\[([1-9]\\d?)\\](?!\\(|\\[(?![1-9]\\d?\\])))";

function buildEmphasisRe(marker: string): RegExp {
  const escMarker = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `${DEFAULT_EMPHASIS_SOURCE}|((?<![\\w/])https?:\\/\\/(?:[^\\s<>\\uE000\\uE001]|${escMarker}E\\d+\\uE001)+)`,
    "g",
  );
}

const DEFAULT_EMPHASIS_RE = buildEmphasisRe("\uE000");

// images / wikilinks / markdown links / angle autolinks / bold+italic / bold / strikethrough / italic / citations / bare URLs
function emphasis(
  text: string,
  key: string,
  ctx: InlineCtx,
  out: ReactNode[],
  sources?: InlineCitationSource[],
  inLink = false,
): void {
  const re = ctx.marker === "\uE000"
    ? new RegExp(DEFAULT_EMPHASIS_RE.source, "g")
    : buildEmphasisRe(ctx.marker);
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) hydrateChunk(text.slice(last, m.index), `${key}-t${i}`, ctx, out, inLink);
    const tok = m[0];
    if (m[1]) {
      // ![alt](src) — render safe https:// or root-relative images only; unsafe schemes degrade to alt text
      const im = tok.match(/^!\[((?:\\.|[^\]\\])*)\]\(((?:(?:\([^()\s]*\)|\\.|[^)\\])+))\)$/);
      if (!im) {
        hydrateChunk(tok, `${key}-im${i}`, ctx, out, inLink);
      } else {
        const alt = unprotectRawString(im[1], ctx).trim();
        const rawSrc = unprotectRawString(im[2], ctx).trim().split(/\s+/)[0] ?? "";
        const safeSrc = /^https?:\/\//i.test(rawSrc) || (rawSrc.startsWith("/") && !rawSrc.startsWith("//"))
          ? rawSrc
          : undefined;
        if (safeSrc) {
          out.push(
            <img
              key={`${key}-im${i}`}
              src={safeSrc}
              alt={alt}
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              className={richStyles.inlineImg}
            />,
          );
        } else if (alt) {
          out.push(<Fragment key={`${key}-im${i}`}>{alt}</Fragment>);
        }
      }
    } else if (m[2]) {
      // Inside a link label, keep [[wikilink]] text inert to avoid nested interactive elements.
      if (inLink) {
        hydrateChunk(tok, `${key}-w${i}`, ctx, out, inLink);
      } else {
        // [[wikilink]] — the same typed entity chip MdxDoc renders (shared resolver; a
        // title with no entity doc renders muted + tooltip instead of a dead click)
        out.push(<Wikilink key={`${key}-w${i}`} title={unprotectRawString(tok.slice(2, -2), ctx)} />);
      }
    } else if (m[3]) {
      if (inLink) {
        hydrateChunk(tok, `${key}-l${i}`, ctx, out, inLink);
      } else {
        // [text](url) — workspace-internal (schemeless) hrefs navigate in place, resolving
        // relative paths against the linking doc; external links open a browser tab
        const lm = tok.match(/^\[((?:\\.|[^\]\\])*)\]\(((?:(?:\([^()\s]*\)|\\.|[^)\\])+))\)$/);
        if (!lm) {
          hydrateChunk(tok, `${key}-l${i}`, ctx, out, inLink);
        } else {
          const rawHref = unprotectRawString(lm[2], ctx).trim();
          const rawTitleToken = lm[1];
          const plainTitle = unprotectRawString(rawTitleToken, ctx) || rawHref;
          const numericCite = /^[1-9]\d?$/.test(plainTitle.trim()) && /^https?:/i.test(rawHref);
          if (numericCite) {
            const idxNum = Number(plainTitle.trim());
            // Match metadata ONLY by exact URL (never fall back to sources[idx-1] when URLs differ,
            // preventing host/title spoofing on arbitrary numeric links like [1](https://evil.example)).
            const matched = sources?.find((s) => s.url === rawHref);
            out.push(
              <InlineCitationBadge
                key={`${key}-cl${i}`}
                index={idxNum}
                source={{
                  url: rawHref,
                  ...(matched?.title ? { title: matched.title } : {}),
                  ...(matched?.snippet ? { snippet: matched.snippet } : {}),
                }}
              />,
            );
          } else {
            const titleNodes: ReactNode[] = [];
            if (rawTitleToken) {
              emphasis(rawTitleToken, `${key}-lt${i}`, ctx, titleNodes, sources, true);
            } else {
              titleNodes.push(rawHref);
            }
            const titleNode: ReactNode = titleNodes.length === 1 ? titleNodes[0] : titleNodes;
            out.push(isInternalHref(rawHref)
              ? <InternalLink key={`${key}-l${i}`} href={rawHref}>{titleNode}</InternalLink>
              : <a key={`${key}-l${i}`} href={/^https?:/i.test(rawHref) || rawHref.startsWith("#") ? rawHref : undefined} target="_blank" rel="noreferrer noopener" className={richStyles.link}>
                  {titleNode}
                </a>,
            );
          }
        }
      }
    } else if (m[4]) {
      if (inLink) {
        hydrateChunk(tok, `${key}-al${i}`, ctx, out, inLink);
      } else {
        // <https://...> / <mailto:...> CommonMark autolink
        const href = unprotectRawString(tok.slice(1, -1), ctx);
        const label = href.startsWith("mailto:") ? href.slice(7) : href;
        out.push(
          <a
            key={`${key}-al${i}`}
            href={href}
            target={href.startsWith("mailto:") ? undefined : "_blank"}
            rel={href.startsWith("mailto:") ? undefined : "noreferrer noopener"}
            className={richStyles.link}
          >
            {label}
          </a>,
        );
      }
    } else if (m[5]) {
      // ***bold italic*** / ___bold italic___
      const innerBI: ReactNode[] = [];
      emphasis(tok.slice(3, -3), `${key}-bi${i}`, ctx, innerBI, sources, inLink);
      out.push(
        <strong key={`${key}-bi${i}`} className={richStyles.strong}>
          <em className={richStyles.em}>{innerBI}</em>
        </strong>,
      );
    } else if (m[6]) {
      // **bold** / __bold__ — recurse so **[[wikilink]]** and **text (`code`):** render cleanly
      const inner: ReactNode[] = [];
      emphasis(tok.slice(2, -2), `${key}-b${i}`, ctx, inner, sources, inLink);
      out.push(<strong key={`${key}-b${i}`} className={richStyles.strong}>{inner}</strong>);
    } else if (m[7]) {
      // ~~strikethrough~~ — recurse for nested formatting inside deleted text
      const innerD: ReactNode[] = [];
      emphasis(tok.slice(2, -2), `${key}-d${i}`, ctx, innerD, sources, inLink);
      out.push(<del key={`${key}-d${i}`} className={richStyles.del}>{innerD}</del>);
    } else if (m[8]) {
      // *italic* / _italic_ — recurse for the same reason
      const innerI: ReactNode[] = [];
      emphasis(tok.slice(1, -1), `${key}-i${i}`, ctx, innerI, sources, inLink);
      out.push(<em key={`${key}-i${i}`} className={richStyles.em}>{innerI}</em>);
    } else if (m[9] && m[10]) {
      const idxNum = Number(m[10]);
      const matched = !inLink && sources && idxNum >= 1 && idxNum <= sources.length ? sources[idxNum - 1] : undefined;
      if (matched) {
        out.push(<InlineCitationBadge key={`${key}-c${i}`} index={idxNum} source={matched} />);
      } else {
        hydrateChunk(tok, `${key}-cr${i}`, ctx, out, inLink);
      }
    } else if (m[11]) {
      // Inside a link label, keep bare URLs as plain text so we never emit nested <a> inside <a>.
      const decoded = unprotectRawString(m[11], ctx);
      if (inLink) {
        pushStreamableText(decoded, `${key}-bul${i}`, ctx, out);
      } else {
        // Bare GFM URL autolink (`https://...`) with smart trailing punctuation trimming
        const { url, trailing } = trimAutolinkTrailing(decoded);
        if (url.length > 8) {
          out.push(
            <a key={`${key}-bu${i}`} href={url} target="_blank" rel="noreferrer noopener" className={richStyles.link}>
              {url}
            </a>,
          );
          if (trailing) pushStreamableText(trailing, `${key}-but${i}`, ctx, out);
        } else {
          pushStreamableText(decoded, `${key}-bur${i}`, ctx, out);
        }
      }
    }
    last = re.lastIndex;
    i++;
  }
  if (last < text.length) hydrateChunk(text.slice(last), `${key}-t${i}`, ctx, out, inLink);
}

// ── <Card>/<CardGroup> fallback parity ─────────────────────────────────────────────
// This renderer is where docs land when their MDX compile FAILS, and agent-written docs
// use the Mintlify card vocabulary heavily — without this, every failed doc prints
// `<CardGroup cols={2}>` as literal text. Parse just those two tags (string/number
// attributes only, matching MdxDoc's no-expressions rule) and render the SAME Card /
// CardGroup components from ./docLinks.
export interface ParsedCard { title?: string; icon?: string; href?: string; body: string }
export interface ParsedCardBlock { cols: number; grouped: boolean; cards: ParsedCard[] }
const CARD_BLOCK_START = /^\s*<Card(Group)?\b/;
function parseCardAttrs(attrs: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of attrs.matchAll(/(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*(\d+)\s*\})/g))
    out[m[1]] = m[2] ?? m[3] ?? m[4];
  return out;
}
/** Parse one card block's source (a <CardGroup>…</CardGroup> or bare <Card>s). Exported for tests. */
export function parseCardBlock(src: string): ParsedCardBlock {
  const group = src.match(/<CardGroup\b([^>]*)>/);
  const cols = group ? Number(parseCardAttrs(group[1]).cols) || 2 : 2;
  const cards: ParsedCard[] = [];
  for (const m of src.matchAll(/<Card\b([^>]*?)(\/>|>([\s\S]*?)<\/Card>)/g)) {
    const a = parseCardAttrs(m[1]);
    cards.push({ title: a.title, icon: a.icon, href: a.href, body: (m[3] ?? "").trim() });
  }
  return { cols, grouped: Boolean(group), cards };
}

const HEADING_CLASS: Record<1 | 2 | 3 | 4 | 5 | 6, string> = {
  1: richStyles.h1,
  2: richStyles.h2,
  3: richStyles.h3,
  4: richStyles.h4,
  5: richStyles.h5,
  6: richStyles.h6,
};

type AlertKind = "note" | "tip" | "important" | "warning" | "caution";

const ALERT_META: Record<AlertKind, { label: string; cls: string }> = {
  note: { label: "Note", cls: richStyles.alertNote },
  tip: { label: "Tip", cls: richStyles.alertTip },
  important: { label: "Important", cls: richStyles.alertImportant },
  warning: { label: "Warning", cls: richStyles.alertWarning },
  caution: { label: "Caution", cls: richStyles.alertCaution },
};

function AlertIcon({ kind }: { kind: AlertKind }) {
  switch (kind) {
    case "tip":
      return <Lightbulb size={13} strokeWidth={1.85} aria-hidden="true" />;
    case "important":
      return <Sparkles size={13} strokeWidth={1.85} aria-hidden="true" />;
    case "warning":
      return <AlertTriangle size={13} strokeWidth={1.85} aria-hidden="true" />;
    case "caution":
      return <OctagonAlert size={13} strokeWidth={1.85} aria-hidden="true" />;
    default:
      return <Info size={13} strokeWidth={1.85} aria-hidden="true" />;
  }
}

const HEADING_RE = /^[ \t]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const HR_RE = /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const GITHUB_ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i;

type TableAlign = "left" | "center" | "right";

function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  const hasOuterPipes = trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length >= 2;
  let body = trimmed;
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|") && !isBackslashEscaped(body, body.length - 1)) {
    body = body.slice(0, -1);
  }

  const cells: string[] = [];
  let cell = "";
  let activeTicks = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "`") {
      let run = 1;
      while (i + run < body.length && body[i + run] === "`") run += 1;
      if (activeTicks === 0 && !isBackslashEscaped(body, i)) {
        activeTicks = run;
      } else if (activeTicks === run) {
        activeTicks = 0;
      }
      cell += body.slice(i, i + run);
      i += run - 1;
      continue;
    }
    if (activeTicks === 0 && ch === "\\" && body[i + 1] === "\\") {
      cell += "\\\\";
      i += 1;
      continue;
    }
    if (activeTicks === 0 && ch === "\\" && body[i + 1] === "|") {
      cell += "|";
      i += 1;
      continue;
    }
    if (activeTicks === 0 && ch === "|") {
      cells.push(cell.trim());
      cell = "";
      continue;
    }
    cell += ch;
  }
  cells.push(cell.trim());

  if (cells.length >= 2) return cells;
  if (hasOuterPipes && cells.length === 1 && cells[0].length > 0) return cells;
  return null;
}

function parseTableSeparator(line: string): TableAlign[] | null {
  const cells = splitTableRow(line);
  if (!cells) return null;

  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    const marker = cell.replace(/\s+/g, "");
    if (!/^:?-+?:?$/.test(marker)) return null;
    const left = marker.startsWith(":");
    const right = marker.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : "left");
  }
  return aligns;
}

function tableStart(lines: string[], index: number): { header: string[]; align: TableAlign[] } | null {
  if (index + 1 >= lines.length) return null;
  const header = splitTableRow(lines[index]);
  const align = parseTableSeparator(lines[index + 1]);
  if (!header || !align) return null;
  if ((header.length === 1 || align.length === 1) && header.length !== align.length) return null;

  const columns = Math.max(header.length, align.length);
  return {
    header: Array.from({ length: columns }, (_, col) => header[col] ?? ""),
    align: Array.from({ length: columns }, (_, col) => align[col] ?? "left"),
  };
}

function escapeCsvCell(value: string): string {
  const clean = value.replace(/<br\s*\/?>/gi, " ").replace(/\r?\n/g, " ");
  if (/[",]/.test(clean)) return `"${clean.replace(/"/g, '""')}"`;
  return clean;
}

function normalizeTableCellForCopy(cell: string, renderInlineTag?: InlineTagRenderer): string {
  if (!renderInlineTag || !cell.includes("<")) return cell;
  const spans: ProtectedSpan[] = [];
  let marker = "\uE000";
  while (cell.includes(marker)) marker += "\uE000";
  const openCode = `${marker}C`;
  const close = "\uE001";
  let text = protectInlineCodeSpans(cell, openCode, close, spans);
  INLINE_SEMANTIC_TAG_RE.lastIndex = 0;
  text = text.replace(
    INLINE_SEMANTIC_TAG_RE,
    (full, tagName: string, rawAttrs: string, offset: number, src: string) => {
      if (isBackslashEscaped(src, offset)) return full;
      const rendered = renderInlineTag(tagName.toLowerCase(), rawAttrs, `tc${offset}`);
      return rendered ? rendered.text : full;
    },
  );
  if (spans.length === 0) return text;
  const placeholderRe = new RegExp(`${marker}C(\\d+)${close}`, "g");
  return text.replace(placeholderRe, (_m, idxStr: string) => spans[Number(idxStr)]?.raw ?? "");
}

function formatTableAsCsv(header: string[], rows: string[][], renderInlineTag?: InlineTagRenderer): string {
  const norm = (cell: string) => escapeCsvCell(normalizeTableCellForCopy(cell, renderInlineTag));
  return [header, ...rows].map((row) => row.map(norm).join(",")).join("\n");
}

function formatTableAsMarkdown(
  header: string[],
  align: TableAlign[],
  rows: string[][],
  renderInlineTag?: InlineTagRenderer,
): string {
  const esc = (cell: string) =>
    normalizeTableCellForCopy(cell, renderInlineTag).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const headLine = `| ${header.map(esc).join(" | ")} |`;
  const sepLine = `| ${align
    .map((a) => (a === "center" ? ":---:" : a === "right" ? "---:" : "---"))
    .join(" | ")} |`;
  const bodyLines = rows.map((row) => `| ${row.map(esc).join(" | ")} |`);
  return [headLine, sepLine, ...bodyLines].join("\n");
}

function MarkdownTable({
  header,
  align,
  rows,
  sources,
  enableMath = false,
  renderInlineTag,
}: {
  header: string[];
  align: TableAlign[];
  rows: string[][];
  sources?: InlineCitationSource[];
  enableMath?: boolean;
  renderInlineTag?: InlineTagRenderer;
}) {
  const [copiedMode, setCopiedMode] = useState<"md" | "csv" | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const copyTable = (mode: "md" | "csv") => {
    const cb = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!cb?.writeText) return;
    const payload =
      mode === "csv"
        ? formatTableAsCsv(header, rows, renderInlineTag)
        : formatTableAsMarkdown(header, align, rows, renderInlineTag);
    void cb.writeText(payload).then(() => {
      setCopiedMode(mode);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopiedMode(null);
      }, 1800);
    }).catch(() => undefined);
  };

  const rowLabel = `${rows.length} ${rows.length === 1 ? "row" : "rows"} · ${header.length} ${header.length === 1 ? "col" : "cols"}`;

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
        <table className={richStyles.table}>
          <thead>
            <tr>
              {header.map((cell, col) => (
                <th
                  key={col}
                  scope="col"
                  className={`${richStyles.th} ${col < header.length - 1 ? richStyles.cellBorderRight : ""}`}
                  style={{ textAlign: align[col] }}
                >
                  {inline(cell, sources, false, enableMath, true, renderInlineTag)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr key={rowIndex} className={richStyles.tr}>
                {row.map((cell, col) => (
                  <td
                    key={col}
                    className={`${richStyles.td} ${rowIndex < rows.length - 1 ? richStyles.cellBorderBottom : ""} ${col < header.length - 1 ? richStyles.cellBorderRight : ""}`}
                    style={{ textAlign: align[col] }}
                  >
                    {inline(cell, sources, false, enableMath, true, renderInlineTag)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollArea>
    </div>
  );
}

interface ListNodeItem {
  lines: string[];
  checked?: boolean;
  children: ListNodeGroup[];
}
interface ListNodeGroup {
  ordered: boolean;
  start: number;
  indent: number;
  loose?: boolean;
  items: ListNodeItem[];
}

const LIST_LINE_RE = /^([ \t]*)(?:([-*+])|(\d{1,9})[.)])[ \t]+(.*)$/;
const TASK_ITEM_RE = /^\[( |x|X)\][ \t]+(.*)$/;

function buildListNodeItem(ordered: boolean, rawText: string): ListNodeItem {
  if (!ordered) {
    const taskMatch = TASK_ITEM_RE.exec(rawText);
    if (taskMatch) {
      return {
        lines: [taskMatch[2]],
        checked: taskMatch[1].toLowerCase() === "x",
        children: [],
      };
    }
  }
  return { lines: [rawText], children: [] };
}

function isNonListBlockStarter(lines: string[], idx: number, enableMath = false): boolean {
  const ln = lines[idx];
  return Boolean(
    matchOpeningFence(ln) ||
      (enableMath && matchBlockMath(lines, idx)) ||
      HEADING_RE.test(ln) ||
      /^\s*>/.test(ln) ||
      HR_RE.test(ln) ||
      CARD_BLOCK_START.test(ln) ||
      tableStart(lines, idx) ||
      matchWebSourcesBlock(lines, idx),
  );
}

function parseListBlock(
  lines: string[],
  startIndex: number,
  enableMath = false,
): { group: ListNodeGroup; nextIndex: number } | null {
  if (HR_RE.test(lines[startIndex])) return null;
  const first = LIST_LINE_RE.exec(lines[startIndex]);
  if (!first) return null;
  const root: ListNodeGroup = {
    ordered: Boolean(first[3]),
    start: first[3] ? Number(first[3]) : 1,
    indent: first[1].replace(/\t/g, "  ").length,
    items: [],
  };
  const stack: ListNodeGroup[] = [root];
  let idx = startIndex;

  while (idx < lines.length) {
    // Allow blank line separators in loose lists (`1. A\n\n2. B\n\n3. C`) without resetting `<ol>` numbering.
    if (/^\s*$/.test(lines[idx])) {
      let peek = idx;
      while (peek < lines.length && /^\s*$/.test(lines[peek])) peek += 1;
      if (peek < lines.length) {
        if (HR_RE.test(lines[peek])) break;
        const nextList = LIST_LINE_RE.exec(lines[peek]);
        if (nextList) {
          const nextIndent = nextList[1].replace(/\t/g, "  ").length;
          const nextOrdered = Boolean(nextList[3]);
          if (nextIndent > root.indent || (nextIndent === root.indent && nextOrdered === root.ordered)) {
            root.loose = true;
            stack[stack.length - 1].loose = true;
            idx = peek;
            continue;
          }
        }
      }
      break;
    }

    // Spaced horizontal rules (`- - -`, `* * *`) terminate the list instead of becoming bullets.
    if (HR_RE.test(lines[idx])) break;

    const match = LIST_LINE_RE.exec(lines[idx]);
    if (!match) {
      // Indented continuation line inside the current list item
      const top = stack[stack.length - 1];
      const lineIndent = lines[idx].match(/^([ \t]*)/)?.[1].replace(/\t/g, "  ").length ?? 0;
      if (lineIndent > top.indent && top.items.length > 0 && !isNonListBlockStarter(lines, idx, enableMath)) {
        top.items[top.items.length - 1].lines.push(lines[idx].trim());
        idx += 1;
        continue;
      }
      break;
    }

    const indent = match[1].replace(/\t/g, "  ").length;
    const ordered = Boolean(match[3]);
    const startNum = match[3] ? Number(match[3]) : 1;
    const item = buildListNodeItem(ordered, match[4]);

    while (stack.length > 1 && indent < stack[stack.length - 1].indent) {
      stack.pop();
    }
    const top = stack[stack.length - 1];
    if (indent > top.indent && top.items.length > 0) {
      const nested: ListNodeGroup = { ordered, start: startNum, indent, items: [item] };
      top.items[top.items.length - 1].children.push(nested);
      stack.push(nested);
    } else if (ordered !== top.ordered) {
      if (stack.length === 1) break;
      stack.pop();
      const parent = stack[stack.length - 1];
      if (parent.items.length === 0) break;
      const sibling: ListNodeGroup = { ordered, start: startNum, indent, items: [item] };
      parent.items[parent.items.length - 1].children.push(sibling);
      stack.push(sibling);
    } else {
      top.items.push(item);
    }
    idx += 1;
  }
  return { group: root, nextIndex: idx };
}

function renderListItemLines(
  itemLines: string[],
  sources: InlineCitationSource[] | undefined,
  streamSelf: boolean,
  enableMath: boolean,
  renderInlineTag?: InlineTagRenderer,
): ReactNode {
  return itemLines.map((ln, idx) => {
    const isLast = idx === itemLines.length - 1;
    return (
      <Fragment key={idx}>
        {idx > 0 && <br />}
        {inline(ln, sources, streamSelf && isLast, enableMath, false, renderInlineTag)}
      </Fragment>
    );
  });
}

function renderListGroup(
  group: ListNodeGroup,
  key: string | number,
  depth = 0,
  sources?: InlineCitationSource[],
  trailingStream = false,
  enableMath = false,
  renderInlineTag?: InlineTagRenderer,
): ReactNode {
  const Tag = group.ordered ? "ol" : "ul";
  const isPureTaskList = !group.ordered && group.items.length > 0 && group.items.every((it) => it.checked !== undefined);
  const bulletStyle = depth === 0 ? "disc" : depth === 1 ? "circle" : "square";
  return (
    <Tag
      key={key}
      start={group.ordered && group.start !== 1 ? group.start : undefined}
      className={
        isPureTaskList
          ? depth === 0
            ? richStyles.taskList
            : richStyles.taskListNested
          : depth === 0
            ? richStyles.list
            : richStyles.listNested
      }
      style={
        isPureTaskList
          ? undefined
          : {
              listStyleType: group.ordered ? "decimal" : bulletStyle,
              listStylePosition: "outside",
            }
      }
    >
      {group.items.map((item, j) => {
        const isLastItem = trailingStream && j === group.items.length - 1;
        const streamSelf = isLastItem && item.children.length === 0;
        if (item.checked !== undefined) {
          return (
            <li
              key={j}
              className={richStyles.taskItem}
              data-task-checked={item.checked ? "true" : "false"}
            >
              <span
                className={`${richStyles.taskBox} ${item.checked ? richStyles.taskBoxChecked : ""}`}
                role="img"
                aria-label={item.checked ? "Completed task" : "Open task"}
              >
                {item.checked && <Check size={10} strokeWidth={2.5} aria-hidden="true" />}
              </span>
              <span className={richStyles.taskContent}>
                <span className={item.checked ? richStyles.taskContentChecked : undefined}>
                  {renderListItemLines(item.lines, sources, streamSelf, enableMath, renderInlineTag)}
                </span>
                {streamSelf && <StreamingCaret />}
                {item.children.map((child, ci) =>
                  renderListGroup(
                    child,
                    `${key}-${j}-${ci}`,
                    depth + 1,
                    sources,
                    isLastItem && ci === item.children.length - 1,
                    enableMath,
                    renderInlineTag,
                  ),
                )}
              </span>
            </li>
          );
        }
        return (
          <li key={j} className={`${richStyles.listItem} ${group.loose ? richStyles.listItemLoose : ""}`}>
            {renderListItemLines(item.lines, sources, streamSelf, enableMath, renderInlineTag)}
            {streamSelf && <StreamingCaret />}
            {item.children.map((child, ci) =>
              renderListGroup(
                child,
                `${key}-${j}-${ci}`,
                depth + 1,
                sources,
                isLastItem && ci === item.children.length - 1,
                enableMath,
                renderInlineTag,
              ),
            )}
          </li>
        );
      })}
    </Tag>
  );
}

const INLINE_CODE_SPAN_RE = /(`+)(?:(?!\1).)*?\1/g;
const HALLUCINATED_HTML_UI_RE =
  /<button\b[^>]*>[\s\S]*?<\/button>|<a\b[^>]*\bon[a-z]+\s*=[^>]*>[\s\S]*?<\/a>|<script\b[^>]*>[\s\S]*?<\/script>|<button\b[^>\n]*(?:\bon[a-z]+\s*=|TINA\.open_ui)[^\n]*/gi;
const STANDALONE_BR_LINE_RE = /^[ \t]*(?:<br\s*\/?>[ \t]*)+$/gim;

function stripInlineHallucinatedHtml(segment: string): string {
  if (!segment.includes("<")) return segment;
  let out = "";
  let pos = 0;
  INLINE_CODE_SPAN_RE.lastIndex = 0;
  for (let m = INLINE_CODE_SPAN_RE.exec(segment); m !== null; m = INLINE_CODE_SPAN_RE.exec(segment)) {
    out += segment.slice(pos, m.index).replace(HALLUCINATED_HTML_UI_RE, "");
    out += m[0];
    pos = m.index + m[0].length;
  }
  out += segment.slice(pos).replace(HALLUCINATED_HTML_UI_RE, "");
  return out.replace(STANDALONE_BR_LINE_RE, "");
}

interface FenceOpen {
  char: "`" | "~";
  length: number;
  info: string;
}

/** CommonMark-compliant opening code fence matcher (3+ backticks or 3+ tildes; rejects inline backticks in info string). */
function matchOpeningFence(line: string): FenceOpen | null {
  const m = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
  if (!m) return null;
  const marker = m[1];
  const info = m[2] ?? "";
  const char = marker[0] as "`" | "~";
  if (char === "`" && info.includes("`")) return null;
  return { char, length: marker.length, info };
}

/** CommonMark-compliant closing code fence matcher (same char, >= opening length, optional trailing whitespace only). */
function isClosingFence(line: string, open: FenceOpen): boolean {
  const m = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!m) return false;
  return m[1][0] === open.char && m[1].length >= open.length;
}

/** Strip raw HTML tags and hallucinated pseudo-code UI calls emitted by weaker LLMs
 *  outside fenced code blocks and inline backtick code spans. */
export function stripHallucinatedHtmlUi(raw: string): string {
  if (!raw || !raw.includes("<")) return raw;
  const rawLines = raw.replace(/\r\n/g, "\n").split("\n");
  let activeFence: FenceOpen | null = null;
  let proseBuf: string[] = [];
  const out: string[] = [];
  const flushProse = () => {
    if (proseBuf.length > 0) {
      out.push(stripInlineHallucinatedHtml(proseBuf.join("\n")));
      proseBuf = [];
    }
  };
  for (const ln of rawLines) {
    if (!activeFence) {
      const opened = matchOpeningFence(ln);
      if (opened) {
        flushProse();
        activeFence = opened;
        out.push(ln);
        continue;
      }
      proseBuf.push(ln);
    } else {
      out.push(ln);
      if (isClosingFence(ln, activeFence)) {
        activeFence = null;
      }
    }
  }
  flushProse();
  const cleaned = out.join("\n");
  if (cleaned === raw.replace(/\r\n/g, "\n")) return raw;
  return cleaned
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface MarkdownCodeBlockInfo {
  lang: string;
  code: string;
  closed: boolean;
  index: number;
}

/** Match complete single- or multi-line display math blocks (`$$...$$` or `\[...\]`).
 *  Returns null while still unclosed during streaming so partial formulas never flash raw errors. */
function matchBlockMath(lines: string[], startIndex: number): { tex: string; nextIndex: number } | null {
  const first = lines[startIndex];
  const singleDollar = /^[ \t]*\$\$[ \t]*([\s\S]+?)[ \t]*\$\$[ \t]*$/.exec(first);
  if (singleDollar && singleDollar[1].trim()) {
    return { tex: singleDollar[1].trim(), nextIndex: startIndex + 1 };
  }
  const singleBracket = /^[ \t]*\\\[[ \t]*([\s\S]+?)[ \t]*\\\][ \t]*$/.exec(first);
  if (singleBracket && singleBracket[1].trim()) {
    return { tex: singleBracket[1].trim(), nextIndex: startIndex + 1 };
  }
  const openDollar = /^[ \t]*\$\$(.*)$/.exec(first);
  const openBracket = !openDollar ? /^[ \t]*\\\[(.*)$/.exec(first) : null;
  if (!openDollar && !openBracket) return null;
  const closeRe = openDollar ? /^(.*)\$\$[ \t]*$/ : /^(.*)\\\][ \t]*$/;
  const head = (openDollar?.[1] ?? openBracket?.[1] ?? "").trim();
  const buf: string[] = head ? [head] : [];
  for (let idx = startIndex + 1; idx < lines.length; idx += 1) {
    const cm = closeRe.exec(lines[idx]);
    if (cm) {
      const tail = cm[1].trim();
      if (tail) buf.push(tail);
      const tex = buf.join("\n").trim();
      return tex ? { tex, nextIndex: idx + 1 } : null;
    }
    buf.push(lines[idx]);
  }
  return null;
}

const MAX_BLOCKQUOTE_DEPTH = 6;

interface BlockRenderContext {
  effectiveSources?: InlineCitationSource[];
  structuredUrlSet: Set<string> | null;
  hideWebSourcesBlock: boolean;
  streaming: boolean;
  enableMath: boolean;
  renderCodeBlock?: (block: MarkdownCodeBlockInfo) => ReactNode | null;
  renderInlineTag?: InlineTagRenderer;
  codeBlockCounter: { count: number };
  depth: number;
}

function renderMarkdownBlocks(
  lines: string[],
  ctx: BlockRenderContext,
): { blocks: ReactNode[]; caretPlaced: boolean } {
  const { effectiveSources, structuredUrlSet, hideWebSourcesBlock, streaming, enableMath, renderCodeBlock, renderInlineTag, depth } = ctx;
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  let caretPlaced = false;
  const isTrailingAt = (nextIdx: number) => streaming && lines.slice(nextIdx).every((ln) => /^\s*$/.test(ln));

  while (i < lines.length) {
    const line = lines[i];

    // fenced code block (``` or ~~~, CommonMark-compliant)
    const fence = matchOpeningFence(line);
    if (fence) {
      const lang = fence.info;
      const buf: string[] = [];
      i++;
      while (i < lines.length && !isClosingFence(lines[i], fence)) { buf.push(lines[i]); i++; }
      const closed = i < lines.length;
      if (closed) i++; // closing fence
      const code = buf.join("\n");
      const blockIdx = ctx.codeBlockCounter.count++;
      const isStreamingCode = streaming && !closed;
      if (isStreamingCode && isTrailingAt(i)) caretPlaced = true;
      const custom = renderCodeBlock ? renderCodeBlock({ lang, code, closed, index: blockIdx }) : null;
      blocks.push(
        custom !== null && custom !== undefined ? (
          <Fragment key={key++}>{custom}</Fragment>
        ) : (
          <CodeBlock key={key++} lang={lang} code={code} isStreaming={isStreamingCode} />
        ),
      );
      continue;
    }

    // blank line
    if (/^\s*$/.test(line)) { i++; continue; }

    // display math block ($$...$$ or \[...\], opt-in via enableMath)
    if (enableMath) {
      const mathBlock = matchBlockMath(lines, i);
      if (mathBlock) {
        blocks.push(<MathExpr key={key++} tex={mathBlock.tex} display />);
        i = mathBlock.nextIndex;
        continue;
      }
    }

    // horizontal rule
    if (HR_RE.test(line)) {
      blocks.push(<hr key={key++} className={richStyles.hr} />);
      i++; continue;
    }

    // web sources bibliography block (Editorial Source Ledger)
    const webSources = matchWebSourcesBlock(lines, i);
    if (webSources) {
      const isTrailing = lines.slice(webSources.nextIndex).every((ln) => /^\s*$/.test(ln));
      const isBackendBib = /^nguồn\s+web\s+đã\s+(?:mở|tra\s+cứu)/iu.test(webSources.heading);
      const isCoveredByStructured =
        structuredUrlSet !== null && webSources.items.every((item) => structuredUrlSet.has(item.href));
      const shouldSuppress = hideWebSourcesBlock && isTrailing && (isBackendBib || isCoveredByStructured);
      if (!shouldSuppress) {
        blocks.push(
          <WebSourcesLedger
            key={key++}
            heading={webSources.heading}
            items={webSources.items}
          />,
        );
      }
      i = webSources.nextIndex;
      continue;
    }

    // heading (semantic h1..h6 + data-md-heading for LucianScrollToc compatibility)
    const h = HEADING_RE.exec(line);
    if (h) {
      const lvl = h[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      const HeadingTag = (`h${lvl}`) as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      const trail = isTrailingAt(i + 1);
      if (trail) caretPlaced = true;
      blocks.push(
        <HeadingTag
          key={key++}
          data-md-heading={lvl}
          className={`${richStyles.heading} ${HEADING_CLASS[lvl]}`}
        >
          {inline(h[2], effectiveSources, trail, enableMath, false, renderInlineTag)}
          {trail && <StreamingCaret />}
        </HeadingTag>,
      );
      i++; continue;
    }

    // blockquote (recursive blocks + GitHub Alerts: [!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION])
    if (/^\s*>/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>[ \t]?/, ""));
        i++;
      }
      const trail = isTrailingAt(i);
      const alertMatch = buf.length > 1 ? GITHUB_ALERT_RE.exec(buf[0].trim()) : null;
      if (alertMatch && depth < MAX_BLOCKQUOTE_DEPTH) {
        const kind = alertMatch[1].toLowerCase() as AlertKind;
        const meta = ALERT_META[kind];
        const inner = renderMarkdownBlocks(buf.slice(1), {
          ...ctx,
          streaming: trail,
          depth: depth + 1,
        });
        if (trail && inner.caretPlaced) caretPlaced = true;
        blocks.push(
          <aside
            key={key++}
            className={`${richStyles.alert} ${meta.cls}`}
            data-alert-kind={kind}
            aria-label={meta.label}
          >
            <div className={richStyles.alertTitle}>
              <AlertIcon kind={kind} />
              <span>{meta.label}</span>
            </div>
            <div className={richStyles.alertBody}>
              {inner.blocks}
              {trail && !inner.caretPlaced && <StreamingCaret />}
            </div>
          </aside>,
        );
        if (trail) caretPlaced = true;
        continue;
      }

      if (depth < MAX_BLOCKQUOTE_DEPTH) {
        const inner = renderMarkdownBlocks(buf, {
          ...ctx,
          streaming: trail,
          depth: depth + 1,
        });
        blocks.push(
          <blockquote key={key++} className={richStyles.blockquote}>
            {inner.blocks}
            {trail && !inner.caretPlaced && <StreamingCaret />}
          </blockquote>,
        );
        if (trail) caretPlaced = true;
      } else {
        if (trail) caretPlaced = true;
        blocks.push(
          <blockquote key={key++} className={richStyles.blockquote}>
            {inline(buf.join("\n"), effectiveSources, trail, enableMath, false, renderInlineTag)}
            {trail && <StreamingCaret />}
          </blockquote>,
        );
      }
      continue;
    }

    // bullet or numbered list (supports nested sub-lists, loose lists, `+` bullets, `<ol start>`)
    const parsedList = parseListBlock(lines, i, enableMath);
    if (parsedList) {
      const trail = isTrailingAt(parsedList.nextIndex);
      if (trail) caretPlaced = true;
      blocks.push(renderListGroup(parsedList.group, key++, 0, effectiveSources, trail, enableMath, renderInlineTag));
      i = parsedList.nextIndex;
      continue;
    }

    // <Card> / <CardGroup> block — same card UI MdxDoc renders (fallback parity)
    if (CARD_BLOCK_START.test(line)) {
      const isGroup = /^\s*<CardGroup\b/.test(line);
      const closeRe = isGroup ? /<\/CardGroup>/ : /(\/>\s*$|<\/Card>)/;
      const buf: string[] = [lines[i]];
      i++;
      while (i < lines.length && !closeRe.test(buf[buf.length - 1])) { buf.push(lines[i]); i++; }
      const parsed = parseCardBlock(buf.join("\n"));
      if (parsed.cards.length === 0) {
        // not actually card markup (e.g. a lone unclosed tag) — show it as literal text
        blocks.push(<p key={key++} className={richStyles.p}>{inline(buf.join(" "), effectiveSources, false, enableMath, false, renderInlineTag)}</p>);
        continue;
      }
      const rendered = parsed.cards.map((c, j) => (
        <Card key={j} title={c.title} icon={c.icon} href={c.href}>{c.body ? inline(c.body.replace(/\s*\n\s*/g, " "), effectiveSources, false, enableMath, false, renderInlineTag) : undefined}</Card>
      ));
      blocks.push(parsed.grouped
        ? <CardGroup key={key++} cols={parsed.cols}>{rendered}</CardGroup>
        : <div key={key++} className={richStyles.cardStack}>{rendered}</div>);
      continue;
    }

    // GFM pipe table
    const table = tableStart(lines, i);
    if (table) {
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const row = splitTableRow(lines[i]);
        if (!row) break;
        rows.push(Array.from({ length: table.header.length }, (_, col) => row[col] ?? ""));
        i++;
      }
      blocks.push(
        <MarkdownTable
          key={key++}
          header={table.header}
          align={table.align}
          rows={rows}
          sources={effectiveSources}
          enableMath={enableMath}
          renderInlineTag={renderInlineTag}
        />,
      );
      continue;
    }

    // paragraph — gather consecutive plain lines until a blank or a block starter
    const para: string[] = [];
    while (
      i < lines.length &&
      !/^\s*$/.test(lines[i]) &&
      !matchOpeningFence(lines[i]) &&
      !(enableMath && matchBlockMath(lines, i)) &&
      !HEADING_RE.test(lines[i]) &&
      !/^\s*>/.test(lines[i]) &&
      !LIST_LINE_RE.test(lines[i]) &&
      !HR_RE.test(lines[i]) &&
      !CARD_BLOCK_START.test(lines[i]) &&
      !tableStart(lines, i) &&
      !matchWebSourcesBlock(lines, i)
    ) {
      para.push(lines[i]);
      i++;
    }
    const trail = isTrailingAt(i);
    if (trail) caretPlaced = true;
    blocks.push(
      <p key={key++} className={richStyles.p}>
        {para.map((pl, j) => {
          const isTrailLine = trail && j === para.length - 1;
          return (
            <Fragment key={j}>
              {j > 0 && <br />}
              {inline(pl, effectiveSources, isTrailLine, enableMath, false, renderInlineTag)}
              {isTrailLine && <StreamingCaret />}
            </Fragment>
          );
        })}
      </p>,
    );
  }

  return { blocks, caretPlaced };
}

// ── block parser: split lines into headings, lists, code fences, quotes, rules, paras ──
export const Markdown = memo(function Markdown({
  children,
  style,
  sources,
  hideWebSourcesBlock = false,
  streaming = false,
  enableMath = false,
  renderCodeBlock,
  renderInlineTag,
}: {
  children: string;
  style?: React.CSSProperties;
  sources?: InlineCitationSource[];
  hideWebSourcesBlock?: boolean;
  streaming?: boolean;
  enableMath?: boolean;
  renderCodeBlock?: (block: MarkdownCodeBlockInfo) => ReactNode | null;
  renderInlineTag?: InlineTagRenderer;
}): ReactNode {
  const src = stripHallucinatedHtmlUi(children ?? "");
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  let effectiveSources: InlineCitationSource[] | undefined = sources && sources.length > 0 ? sources : undefined;
  if (!effectiveSources) {
    const extracted: InlineCitationSource[] = [];
    let activeFence: FenceOpen | null = null;
    for (let scan = 0; scan < lines.length; scan += 1) {
      if (!activeFence) {
        const opened = matchOpeningFence(lines[scan]);
        if (opened) {
          activeFence = opened;
          continue;
        }
      } else {
        if (isClosingFence(lines[scan], activeFence)) {
          activeFence = null;
        }
        continue;
      }
      const wb = matchWebSourcesBlock(lines, scan);
      if (wb) {
        for (const item of wb.items) {
          extracted.push({ url: item.href, title: item.title, host: item.host });
        }
        scan = wb.nextIndex - 1;
      }
    }
    if (extracted.length > 0) effectiveSources = extracted;
  }
  const structuredUrlSet = sources && sources.length > 0 ? new Set(sources.map((s) => s.url)) : null;
  const { blocks, caretPlaced } = renderMarkdownBlocks(lines, {
    effectiveSources,
    structuredUrlSet,
    hideWebSourcesBlock,
    streaming,
    enableMath,
    renderCodeBlock,
    renderInlineTag,
    codeBlockCounter: { count: 0 },
    depth: 0,
  });

  if (streaming && !caretPlaced && blocks.length > 0) {
    blocks.push(
      <div key="stream-caret-tail" className={streamStyles.caretRow}>
        <StreamingCaret />
      </div>,
    );
  }

  return (
    <div className={richStyles.root} style={style} data-streaming={streaming ? "true" : undefined}>
      {blocks}
    </div>
  );
});
