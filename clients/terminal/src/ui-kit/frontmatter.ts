/** frontmatter — Unified, zero-dependency YAML 1.2 frontmatter parser & lossless span patcher.
 *
 *  Single source of truth shared across ui-kit, surfaces, and web:
 *  - Handles UTF-8 BOM, LF/CRLF, empty frontmatter, and `---` / `...` closing markers.
 *  - Parses YAML 1.2 double-quoted escapes (`\xXX`, `\uXXXX`, `\UXXXXXXXX`, `\` PyYAML line
 *    continuations), single-quoted & plain multiline scalars, literal/folded block scalars
 *    (`|`, `>`, `|-`, `>-`, `|+`, `>+`, explicit indent digits), single- and multi-line flow
 *    collections (`[...]`, `{...}`), indented & PyYAML column-0 block sequences, nested block
 *    mappings (isolating nested extension keys), inline `# comments`, and quoted vs unquoted `null`.
 *  - Keeps exact source line spans for every top-level key so `patchYamlFrontmatterField` edits or
 *    deletes multiline scalars, block scalars with blank lines, and sequences losslessly while
 *    leaving every other line, comment, and byte intact.
 */

export type YamlValue = null | string | YamlValue[] | YamlMap;

export interface YamlMap {
  [key: string]: YamlValue;
}

export interface YamlTopField {
  key: string;
  keyLower: string;
  value: YamlValue;
  /** 0-based inclusive start line index within `rawFrontmatter`. */
  startLine: number;
  /** 0-based inclusive end line index within `rawFrontmatter` (trailing blank separator lines excluded). */
  endLine: number;
}

export interface FrontmatterEnvelope {
  hasFrontmatter: boolean;
  bom: string;
  eol: "\r\n" | "\n";
  rawFrontmatter: string;
  closingMarker: "---" | "..." | null;
  body: string;
  bodyStartOffset: number;
}

export interface ParsedYamlFrontmatter {
  fields: YamlTopField[];
  data: YamlMap;
  dataLower: YamlMap;
}

const MAX_YAML_DEPTH = 16;
const UNSAFE_YAML_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function safeSetYamlProp(target: YamlMap, key: string, value: YamlValue): void {
  if (!key || UNSAFE_YAML_KEYS.has(key)) return;
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

// ── Envelope splitting ───────────────────────────────────────────────────────

/** Split a Markdown document into its YAML frontmatter envelope and body without mutating bytes. */
export function splitFrontmatter(raw: string): FrontmatterEnvelope {
  const empty = (bom = ""): FrontmatterEnvelope => ({
    hasFrontmatter: false,
    bom,
    eol: raw.includes("\r\n") ? "\r\n" : "\n",
    rawFrontmatter: "",
    closingMarker: null,
    body: raw,
    bodyStartOffset: 0,
  });

  if (!raw) return empty();
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const start = bom.length;
  const openMatch = /^---[ \t]*(\r?\n)/.exec(raw.slice(start));
  if (!openMatch) return empty(bom);

  const eol: "\r\n" | "\n" = openMatch[1] === "\r\n" ? "\r\n" : "\n";
  const contentStart = start + openMatch[0].length;
  let pos = contentStart;

  while (pos <= raw.length) {
    const nlIdx = raw.indexOf("\n", pos);
    const lineEnd = nlIdx === -1 ? raw.length : nlIdx;
    const hasCr = lineEnd > pos && raw.charCodeAt(lineEnd - 1) === 13;
    const line = raw.slice(pos, hasCr ? lineEnd - 1 : lineEnd);

    if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) {
      const closingMarker: "---" | "..." = line.startsWith("...") ? "..." : "---";
      let fmEnd = pos;
      if (fmEnd > contentStart) {
        if (raw.charCodeAt(fmEnd - 1) === 10) fmEnd -= 1;
        if (fmEnd > contentStart && raw.charCodeAt(fmEnd - 1) === 13) fmEnd -= 1;
      }
      const bodyStartOffset = nlIdx === -1 ? raw.length : nlIdx + 1;
      return {
        hasFrontmatter: true,
        bom,
        eol,
        rawFrontmatter: raw.slice(contentStart, fmEnd),
        closingMarker,
        body: raw.slice(bodyStartOffset),
        bodyStartOffset,
      };
    }

    if (nlIdx === -1) break;
    pos = nlIdx + 1;
  }

  return empty(bom);
}

// ── Scalar helpers ───────────────────────────────────────────────────────────

/** Strip a YAML 1.2 §6.6 trailing inline `# ...` comment outside quotes (at start or after whitespace). */
export function stripYamlInlineComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        i += 1;
      } else if (ch === "'" && quote === "'" && raw[i + 1] === "'") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

/** Decode YAML 1.2 double-quoted escape sequences (including PyYAML `\xXX`, `\uXXXX`, `\UXXXXXXXX`). */
export function decodeYamlDoubleQuoted(inner: string): string {
  return inner.replace(
    /\\(?:([\\"\/0abtnvfre N_LP])|x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8}))/g,
    (match, simple?: string, hex2?: string, hex4?: string, hex8?: string) => {
      if (simple !== undefined) {
        switch (simple) {
          case "\\":
            return "\\";
          case '"':
            return '"';
          case "/":
            return "/";
          case "0":
            return "\0";
          case "a":
            return "\x07";
          case "b":
            return "\b";
          case "t":
            return "\t";
          case "n":
            return "\n";
          case "v":
            return "\v";
          case "f":
            return "\f";
          case "r":
            return "\r";
          case "e":
            return "\x1b";
          case " ":
            return " ";
          case "N":
            return "\u0085";
          case "_":
            return "\u00a0";
          case "L":
            return "\u2028";
          case "P":
            return "\u2029";
          default:
            return simple;
        }
      }
      const hex = hex2 ?? hex4 ?? hex8;
      if (hex) {
        const cp = parseInt(hex, 16);
        if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
          try {
            return String.fromCodePoint(cp);
          } catch {
            return match;
          }
        }
      }
      return match;
    },
  );
}

/** Parse a YAML scalar, distinguishing unquoted null/`~`/empty (`null`) from quoted `"null"` (`"null"`). */
export function parseYamlScalar(raw: string): string | null {
  const stripped = stripYamlInlineComment(raw).trim();
  if (!stripped) return null;
  if (stripped.length >= 2 && stripped.startsWith('"') && stripped.endsWith('"')) {
    return decodeYamlDoubleQuoted(stripped.slice(1, -1));
  }
  if (stripped.length >= 2 && stripped.startsWith("'") && stripped.endsWith("'")) {
    return stripped.slice(1, -1).replace(/''/g, "'");
  }
  if (/^(?:null|~)$/i.test(stripped)) {
    return null;
  }
  return stripped;
}

/** Serialize a single-line YAML scalar safely (quotes ambiguous YAML 1.1/1.2 tokens, dates, numbers, symbols). */
export function formatYamlScalar(value: string): string {
  const clean = value
    .replace(/[\r\n\t\u0085\u2028\u2029]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
  if (!clean) return '""';
  const needsQuotes =
    /[:#[\]{}&*!|>'"%@`?,]/.test(clean) ||
    clean.startsWith("-") ||
    clean.startsWith("~") ||
    clean.startsWith(" ") ||
    clean.endsWith(" ") ||
    /^(=|<<|\.\.\.|---|~|null|true|false|yes|no|on|off|y|n)$/i.test(clean) ||
    /^[+-]?(\d[\d_]*(\.[\d_]*)?|\.\d[\d_]*)([eE][+-]?\d+)?$/.test(clean) ||
    /^[+-]?(0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+)$/i.test(clean) ||
    /^[+-]?(\.inf|\.nan)$/i.test(clean) ||
    /^\d{4}-\d{1,2}-\d{1,2}(?:[tT\s].*)?$/.test(clean);
  return needsQuotes ? JSON.stringify(clean) : clean;
}

// ── Line & token helpers ─────────────────────────────────────────────────────

function lineIndentWidth(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === " ") width += 1;
    else if (line[i] === "\t") width += 2;
    else break;
  }
  return width;
}

function isBlankOrComment(line: string): boolean {
  const t = line.trim();
  return !t || t.startsWith("#");
}

function hasOddTrailingBackslashes(value: string): boolean {
  let count = 0;
  for (let i = value.length - 1; i >= 0 && value[i] === "\\"; i -= 1) {
    count += 1;
  }
  return count % 2 === 1;
}

/** Find the closing index of a double-quoted YAML scalar starting at `startIdx`, or -1 if unclosed. */
function findDoubleQuoteEnd(text: string, startIdx: number): number {
  for (let i = startIdx + 1; i < text.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === '"') return i;
  }
  return -1;
}

/** Find the closing index of a single-quoted YAML scalar starting at `startIdx`, or -1 if unclosed. */
function findSingleQuoteEnd(text: string, startIdx: number): number {
  for (let i = startIdx + 1; i < text.length; i += 1) {
    if (text[i] === "'") {
      if (text[i + 1] === "'") {
        i += 1;
        continue;
      }
      return i;
    }
  }
  return -1;
}

/** Split a trimmed YAML mapping line into `{ key, rest }` if it starts with a valid mapping key. */
function splitMappingKeyValue(trimmed: string): { key: string; rest: string } | null {
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("[") || trimmed.startsWith("{")) {
    return null;
  }
  if (/^-(?:[ \t]|$)/.test(trimmed)) return null;

  if (trimmed[0] === '"') {
    const end = findDoubleQuoteEnd(trimmed, 0);
    if (end === -1) return null;
    const after = trimmed.slice(end + 1);
    const m = /^[ \t]*:(?:[ \t]+([\s\S]*)|[ \t]*)$/.exec(after);
    if (!m) return null;
    return { key: decodeYamlDoubleQuoted(trimmed.slice(1, end)), rest: m[1] ?? "" };
  }

  if (trimmed[0] === "'") {
    const end = findSingleQuoteEnd(trimmed, 0);
    if (end === -1) return null;
    const after = trimmed.slice(end + 1);
    const m = /^[ \t]*:(?:[ \t]+([\s\S]*)|[ \t]*)$/.exec(after);
    if (!m) return null;
    return { key: trimmed.slice(1, end).replace(/''/g, "'"), rest: m[1] ?? "" };
  }

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "#" && (i === 0 || trimmed[i - 1] === " " || trimmed[i - 1] === "\t")) {
      return null;
    }
    if (ch === ":") {
      const next = trimmed[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        const key = trimmed.slice(0, i).trim();
        if (!key) return null;
        return { key, rest: trimmed.slice(i + 1).trimStart() };
      }
    }
  }
  return null;
}

// ── Flow collection parser (`[...]` and `{...}`) ─────────────────────────────

/** Return the index of the closing `]` / `}` matching the opening delimiter at index 0, or -1 if unclosed. */
function findFlowCollectionClose(text: string): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i += 1;
      } else if (ch === "'" && quote === "'" && text[i + 1] === "'") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || text[i - 1] === " " || text[i - 1] === "\t" || text[i - 1] === "\n")) {
      const nl = text.indexOf("\n", i);
      if (nl === -1) break;
      i = nl;
    } else if (ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

function skipFlowWsAndComments(src: string, pos: number): number {
  let i = pos;
  while (i < src.length) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "#") {
      const nl = src.indexOf("\n", i);
      if (nl === -1) return src.length;
      i = nl + 1;
      continue;
    }
    break;
  }
  return i;
}

function foldQuotedLines(rawInner: string, isDouble: boolean): string {
  const parts = rawInner.split(/\r?\n/);
  if (parts.length === 1) {
    return isDouble ? decodeYamlDoubleQuoted(rawInner) : rawInner.replace(/''/g, "'");
  }
  let out = "";
  let emptyRun = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i];
    if (i === 0) {
      out = seg;
      continue;
    }
    if (!seg.trim()) {
      emptyRun += 1;
      continue;
    }
    if (isDouble && emptyRun === 0 && hasOddTrailingBackslashes(out)) {
      out = `${out.slice(0, -1)}${seg.trimStart()}`;
    } else if (emptyRun > 0) {
      out = `${out.trimEnd()}${"\n".repeat(emptyRun)}${seg.trimStart()}`;
      emptyRun = 0;
    } else {
      out = `${out.trimEnd()} ${seg.trimStart()}`;
    }
  }
  if (emptyRun > 0) {
    out = `${out.trimEnd()}${"\n".repeat(emptyRun)}`;
  }
  return isDouble ? decodeYamlDoubleQuoted(out) : out.replace(/''/g, "'");
}

function parseFlowValueAt(src: string, pos: number, depth: number): { value: YamlValue; next: number } {
  const i = skipFlowWsAndComments(src, pos);
  if (i >= src.length) return { value: null, next: i };
  if (depth > MAX_YAML_DEPTH) return { value: src.slice(i).trim() || null, next: src.length };

  const ch = src[i];
  if (ch === "[") {
    const arr: YamlValue[] = [];
    let cur = skipFlowWsAndComments(src, i + 1);
    while (cur < src.length && src[cur] !== "]") {
      if (src[cur] === ",") {
        cur = skipFlowWsAndComments(src, cur + 1);
        continue;
      }
      const item = parseFlowValueAt(src, cur, depth + 1);
      arr.push(item.value);
      cur = skipFlowWsAndComments(src, item.next);
      if (src[cur] === ",") {
        cur = skipFlowWsAndComments(src, cur + 1);
      } else if (src[cur] !== "]") {
        // Recover cleanly from malformed flow syntax
        const nextSep = src.indexOf(",", cur);
        const nextEnd = src.indexOf("]", cur);
        if (nextSep !== -1 && (nextEnd === -1 || nextSep < nextEnd)) {
          cur = skipFlowWsAndComments(src, nextSep + 1);
        } else {
          cur = nextEnd === -1 ? src.length : nextEnd;
        }
      }
    }
    return { value: arr, next: src[cur] === "]" ? cur + 1 : cur };
  }

  if (ch === "{") {
    const obj: YamlMap = {};
    let cur = skipFlowWsAndComments(src, i + 1);
    while (cur < src.length && src[cur] !== "}") {
      if (src[cur] === ",") {
        cur = skipFlowWsAndComments(src, cur + 1);
        continue;
      }
      let keyStr = "";
      if (src[cur] === '"') {
        const end = findDoubleQuoteEnd(src, cur);
        if (end === -1) break;
        keyStr = foldQuotedLines(src.slice(cur + 1, end), true);
        cur = skipFlowWsAndComments(src, end + 1);
      } else if (src[cur] === "'") {
        const end = findSingleQuoteEnd(src, cur);
        if (end === -1) break;
        keyStr = foldQuotedLines(src.slice(cur + 1, end), false);
        cur = skipFlowWsAndComments(src, end + 1);
      } else {
        const start = cur;
        while (cur < src.length && src[cur] !== ":" && src[cur] !== "," && src[cur] !== "}") {
          cur += 1;
        }
        keyStr = src.slice(start, cur).trim();
      }

      if (src[cur] === ":") {
        cur = skipFlowWsAndComments(src, cur + 1);
        if (src[cur] === "," || src[cur] === "}" || cur >= src.length) {
          safeSetYamlProp(obj, keyStr, null);
        } else {
          const valRes = parseFlowValueAt(src, cur, depth + 1);
          safeSetYamlProp(obj, keyStr, valRes.value);
          cur = skipFlowWsAndComments(src, valRes.next);
        }
      } else {
        safeSetYamlProp(obj, keyStr, null);
      }

      if (src[cur] === ",") {
        cur = skipFlowWsAndComments(src, cur + 1);
      } else if (src[cur] !== "}") {
        const nextSep = src.indexOf(",", cur);
        const nextEnd = src.indexOf("}", cur);
        if (nextSep !== -1 && (nextEnd === -1 || nextSep < nextEnd)) {
          cur = skipFlowWsAndComments(src, nextSep + 1);
        } else {
          cur = nextEnd === -1 ? src.length : nextEnd;
        }
      }
    }
    return { value: obj, next: src[cur] === "}" ? cur + 1 : cur };
  }

  if (ch === '"') {
    const end = findDoubleQuoteEnd(src, i);
    if (end !== -1) {
      return { value: foldQuotedLines(src.slice(i + 1, end), true), next: end + 1 };
    }
    return { value: src.slice(i), next: src.length };
  }

  if (ch === "'") {
    const end = findSingleQuoteEnd(src, i);
    if (end !== -1) {
      return { value: foldQuotedLines(src.slice(i + 1, end), false), next: end + 1 };
    }
    return { value: src.slice(i), next: src.length };
  }

  const start = i;
  let cur = i;
  while (cur < src.length) {
    const c = src[cur];
    if (c === "," || c === "]" || c === "}") break;
    if (c === "#" && (cur === start || src[cur - 1] === " " || src[cur - 1] === "\t")) break;
    cur += 1;
  }
  const token = src.slice(start, cur).trim();
  if (!token || /^(?:null|~)$/i.test(token)) {
    return { value: null, next: cur };
  }
  return { value: token, next: cur };
}

// ── Block scalar & multiline scalar parsing ──────────────────────────────────

const BLOCK_SCALAR_HEADER_RE = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?$/;

function parseBlockScalar(
  lines: string[],
  headerLineIdx: number,
  parentIndent: number,
  headerToken: string,
): { value: string; nextLine: number; lastContentLine: number } | null {
  const m = BLOCK_SCALAR_HEADER_RE.exec(headerToken);
  if (!m) return null;
  const style = m[1] as "|" | ">";
  const chomp = (m[2] ?? m[5] ?? "") as "" | "-" | "+";
  const explicitIndentStr = m[3] ?? m[4];
  const explicitIndent = explicitIndentStr ? Number(explicitIndentStr) : null;

  let contentIndent: number | null = explicitIndent !== null ? parentIndent + explicitIndent : null;
  let j = headerLineIdx + 1;
  const collected: Array<{ blank: boolean; text: string; lineIdx: number }> = [];

  while (j < lines.length) {
    const rawLine = lines[j];
    const isBlank = /^[ \t]*$/.test(rawLine);
    if (isBlank) {
      collected.push({ blank: true, text: "", lineIdx: j });
      j += 1;
      continue;
    }
    const indent = lineIndentWidth(rawLine);
    if (contentIndent === null) {
      if (indent <= parentIndent) break;
      contentIndent = indent;
    }
    if (indent < contentIndent) break;
    collected.push({ blank: false, text: sliceIndentColumns(rawLine, contentIndent), lineIdx: j });
    j += 1;
  }

  let trailingBlankCount = 0;
  while (trailingBlankCount < collected.length && collected[collected.length - 1 - trailingBlankCount].blank) {
    trailingBlankCount += 1;
  }
  const core = collected.slice(0, collected.length - trailingBlankCount);
  const lastContentLine = core.length > 0 ? core[core.length - 1].lineIdx : headerLineIdx;

  if (core.length === 0) {
    return {
      value: chomp === "+" ? "\n".repeat(trailingBlankCount) : "",
      nextLine: j,
      lastContentLine,
    };
  }

  let text: string;
  if (style === "|") {
    text = core.map((c) => (c.blank ? "" : c.text)).join("\n");
  } else {
    // Folded scalar (`>`, YAML 1.2 §8.1.3): single newline between normal lines folds to space;
    // blank lines separate paragraphs (1 blank line -> 1 \n); more-indented lines keep their newlines.
    let out = "";
    let blankRun = 0;
    let prevWasMoreIndented = false;
    let hasStarted = false;
    for (let k = 0; k < core.length; k += 1) {
      const cur = core[k];
      if (cur.blank) {
        blankRun += 1;
        continue;
      }
      const curMoreIndented = /^[ \t]/.test(cur.text);
      if (!hasStarted) {
        if (blankRun > 0) out += "\n".repeat(blankRun);
        out += cur.text;
        hasStarted = true;
      } else if (blankRun > 0) {
        const extra = prevWasMoreIndented || curMoreIndented ? 1 : 0;
        out += "\n".repeat(blankRun + extra) + cur.text;
      } else if (prevWasMoreIndented || curMoreIndented) {
        out += `\n${cur.text}`;
      } else {
        out += ` ${cur.text}`;
      }
      blankRun = 0;
      prevWasMoreIndented = curMoreIndented;
    }
    text = out;
  }

  if (chomp === "-") {
    // strip: no trailing newline
  } else if (chomp === "+") {
    text += "\n" + "\n".repeat(trailingBlankCount);
  } else {
    text += "\n";
  }

  return { value: text, nextLine: j, lastContentLine };
}

function sliceIndentColumns(line: string, cols: number): string {
  let width = 0;
  let i = 0;
  while (i < line.length && width < cols) {
    if (line[i] === " ") {
      width += 1;
      i += 1;
    } else if (line[i] === "\t") {
      width += 2;
      i += 1;
    } else {
      break;
    }
  }
  return line.slice(i);
}

/** Parse an inline value (after `key:` or `- `) which may span multiple lines (block scalar, flow, quoted, plain). */
function parseValueFromRest(
  lines: string[],
  startLineIdx: number,
  parentIndent: number,
  restRaw: string,
  depth: number,
): { value: YamlValue; nextLine: number; lastContentLine: number } {
  const trimmedRest = restRaw.trim();
  const strippedRest = stripYamlInlineComment(trimmedRest).trim();

  // 1. Empty after key → look ahead for nested block sequence or mapping
  if (!strippedRest) {
    return parseNestedBlockValue(lines, startLineIdx, parentIndent, depth);
  }

  // 2. Block scalar (`|`, `>`, `|-`, `>-`, `|+`, `>+`, `|2`, etc.)
  const blockScalar = parseBlockScalar(lines, startLineIdx, parentIndent, strippedRest);
  if (blockScalar) return blockScalar;

  // 3. Flow collection (`[...]` or `{...}`), single-line or multi-line.
  //    Fail closed when unclosed (never swallow following keys) or when non-comment text trails the closer
  //    (e.g. `title: [WIP] Sprint Plan` stays a plain string; `verified: [...] junk` fails closed in OKF).
  if (strippedRest.startsWith("[") || strippedRest.startsWith("{")) {
    let combined = trimmedRest;
    let j = startLineIdx;
    let closeIdx = findFlowCollectionClose(combined);
    while (closeIdx === -1 && j + 1 < lines.length) {
      j += 1;
      combined += `\n${lines[j]}`;
      closeIdx = findFlowCollectionClose(combined);
    }
    if (closeIdx === -1) {
      return { value: strippedRest, nextLine: startLineIdx + 1, lastContentLine: startLineIdx };
    }
    const trailing = stripYamlInlineComment(combined.slice(closeIdx + 1)).trim();
    if (trailing) {
      return { value: strippedRest, nextLine: startLineIdx + 1, lastContentLine: startLineIdx };
    }
    const parsed = parseFlowValueAt(combined.slice(0, closeIdx + 1), 0, depth + 1);
    return { value: parsed.value, nextLine: j + 1, lastContentLine: j };
  }

  // 4. Double-quoted scalar (single-line or multi-line, including PyYAML `\` continuations)
  if (trimmedRest.startsWith('"')) {
    let combined = trimmedRest;
    let j = startLineIdx;
    while (findDoubleQuoteEnd(combined, 0) === -1 && j + 1 < lines.length) {
      j += 1;
      combined += `\n${lines[j]}`;
    }
    const end = findDoubleQuoteEnd(combined, 0);
    if (end !== -1) {
      return {
        value: foldQuotedLines(combined.slice(1, end), true),
        nextLine: j + 1,
        lastContentLine: j,
      };
    }
    return { value: parseYamlScalar(trimmedRest), nextLine: startLineIdx + 1, lastContentLine: startLineIdx };
  }

  // 5. Single-quoted scalar (single-line or multi-line)
  if (trimmedRest.startsWith("'")) {
    let combined = trimmedRest;
    let j = startLineIdx;
    while (findSingleQuoteEnd(combined, 0) === -1 && j + 1 < lines.length) {
      j += 1;
      combined += `\n${lines[j]}`;
    }
    const end = findSingleQuoteEnd(combined, 0);
    if (end !== -1) {
      return {
        value: foldQuotedLines(combined.slice(1, end), false),
        nextLine: j + 1,
        lastContentLine: j,
      };
    }
    return { value: parseYamlScalar(trimmedRest), nextLine: startLineIdx + 1, lastContentLine: startLineIdx };
  }

  // 6. Plain scalar (possibly folded onto more-indented continuation lines)
  const parts: string[] = [strippedRest];
  let j = startLineIdx + 1;
  let lastContentLine = startLineIdx;
  let pendingBlanks = 0;

  while (j < lines.length) {
    const rawLine = lines[j];
    const t = rawLine.trim();
    if (!t) {
      pendingBlanks += 1;
      j += 1;
      continue;
    }
    if (t.startsWith("#")) break;
    const indent = lineIndentWidth(rawLine);
    if (indent <= parentIndent) break;
    const cleanCont = stripYamlInlineComment(t).trim();
    if (cleanCont) {
      if (pendingBlanks > 0) {
        parts[parts.length - 1] += "\n".repeat(pendingBlanks) + cleanCont;
      } else {
        parts.push(cleanCont);
      }
      pendingBlanks = 0;
      lastContentLine = j;
    }
    j += 1;
  }

  const joined = parts.join(" ");
  return {
    value: /^(?:null|~)$/i.test(joined) ? null : joined,
    nextLine: lastContentLine + 1,
    lastContentLine,
  };
}

function parseNestedBlockValue(
  lines: string[],
  headerLineIdx: number,
  parentIndent: number,
  depth: number,
): { value: YamlValue; nextLine: number; lastContentLine: number } {
  if (depth > MAX_YAML_DEPTH) {
    return { value: null, nextLine: headerLineIdx + 1, lastContentLine: headerLineIdx };
  }
  let j = headerLineIdx + 1;
  while (j < lines.length && isBlankOrComment(lines[j])) {
    j += 1;
  }
  if (j >= lines.length) {
    return { value: null, nextLine: headerLineIdx + 1, lastContentLine: headerLineIdx };
  }

  const nextLine = lines[j];
  const nextIndent = lineIndentWidth(nextLine);
  const nextTrimmed = nextLine.trim();
  const isSeqStart = /^-(?:[ \t]|$)/.test(nextTrimmed);

  // Support both indented block sequences AND PyYAML column-0 sequences (`verified:\n- by: ...`).
  if (isSeqStart && nextIndent >= parentIndent) {
    return parseBlockSequence(lines, j, nextIndent, depth + 1);
  }
  if (nextIndent <= parentIndent) {
    return { value: null, nextLine: headerLineIdx + 1, lastContentLine: headerLineIdx };
  }

  if (splitMappingKeyValue(nextTrimmed)) {
    return parseBlockMapping(lines, j, nextIndent, depth + 1);
  }

  // Indented scalar or flow collection directly beneath key
  return parseValueFromRest(lines, j, parentIndent, nextTrimmed, depth + 1);
}

function parseBlockSequence(
  lines: string[],
  startIdx: number,
  seqIndent: number,
  depth: number,
): { value: YamlValue[]; nextLine: number; lastContentLine: number } {
  const items: YamlValue[] = [];
  let i = startIdx;
  let lastContentLine = startIdx;

  while (i < lines.length) {
    if (isBlankOrComment(lines[i])) {
      i += 1;
      continue;
    }
    const indent = lineIndentWidth(lines[i]);
    const trimmed = lines[i].trim();
    if (indent < seqIndent) break;
    if (indent > seqIndent) {
      // Stray extra indentation — advance safely to avoid infinite loop
      i += 1;
      continue;
    }
    const dashMatch = /^-(?:([ \t]+)(.*)|())$/.exec(trimmed);
    if (!dashMatch) break;

    const spacesAfterDash = dashMatch[1] ?? "";
    const rest = (dashMatch[2] ?? "").trim();
    const restStripped = stripYamlInlineComment(rest).trim();
    lastContentLine = i;

    if (!restStripped) {
      // Bare `-` item: nested block begins on subsequent indented line
      const nested = parseNestedBlockValue(lines, i, seqIndent, depth + 1);
      items.push(nested.value);
      lastContentLine = Math.max(lastContentLine, nested.lastContentLine);
      i = Math.max(i + 1, nested.nextLine);
      continue;
    }

    const kv = splitMappingKeyValue(rest);
    if (kv) {
      // Compact mapping inside sequence item (`- by: human:7\n  at: ...`)
      const itemIndent = seqIndent + 1 + lineIndentWidth(spacesAfterDash);
      const obj: YamlMap = {};
      const firstVal = parseValueFromRest(lines, i, itemIndent, kv.rest, depth + 1);
      safeSetYamlProp(obj, kv.key, firstVal.value);
      lastContentLine = Math.max(lastContentLine, firstVal.lastContentLine);
      let nextIdx = Math.max(i + 1, firstVal.nextLine);

      // Parse remaining keys belonging to this sequence item's mapping
      let peek = nextIdx;
      while (peek < lines.length && isBlankOrComment(lines[peek])) peek += 1;
      if (peek < lines.length && lineIndentWidth(lines[peek]) === itemIndent) {
        const restMap = parseBlockMapping(lines, peek, itemIndent, depth + 1);
        for (const [mk, mv] of Object.entries(restMap.value)) {
          safeSetYamlProp(obj, mk, mv);
        }
        lastContentLine = Math.max(lastContentLine, restMap.lastContentLine);
        nextIdx = Math.max(nextIdx, restMap.nextLine);
      }

      items.push(obj);
      i = nextIdx;
      continue;
    }

    // Scalar or flow value inside sequence item
    const itemIndent = seqIndent + 1 + lineIndentWidth(spacesAfterDash);
    const valRes = parseValueFromRest(lines, i, itemIndent - 1, rest, depth + 1);
    items.push(valRes.value);
    lastContentLine = Math.max(lastContentLine, valRes.lastContentLine);
    i = Math.max(i + 1, valRes.nextLine);
  }

  return { value: items, nextLine: lastContentLine + 1, lastContentLine };
}

function parseBlockMapping(
  lines: string[],
  startIdx: number,
  mapIndent: number,
  depth: number,
): { value: YamlMap; fields: YamlTopField[]; nextLine: number; lastContentLine: number } {
  const obj: YamlMap = {};
  const fields: YamlTopField[] = [];
  let i = startIdx;
  let lastContentLine = startIdx;

  while (i < lines.length) {
    if (isBlankOrComment(lines[i])) {
      i += 1;
      continue;
    }
    const indent = lineIndentWidth(lines[i]);
    if (indent < mapIndent) break;
    if (indent > mapIndent) {
      i += 1;
      continue;
    }
    const trimmed = lines[i].trim();
    const kv = splitMappingKeyValue(trimmed);
    if (!kv) break;

    const fieldStart = i;
    const parsedVal = parseValueFromRest(lines, i, mapIndent, kv.rest, depth + 1);
    const fieldEnd = Math.max(fieldStart, parsedVal.lastContentLine);
    safeSetYamlProp(obj, kv.key, parsedVal.value);
    if (!UNSAFE_YAML_KEYS.has(kv.key)) {
      fields.push({
        key: kv.key,
        keyLower: kv.key.toLowerCase(),
        value: parsedVal.value,
        startLine: fieldStart,
        endLine: fieldEnd,
      });
    }
    lastContentLine = fieldEnd;
    i = Math.max(fieldEnd + 1, parsedVal.nextLine);
  }

  return { value: obj, fields, nextLine: lastContentLine + 1, lastContentLine };
}

// ── Public document API ──────────────────────────────────────────────────────

/** Parse a raw YAML frontmatter block (without the `---` fences) into structured fields & maps. */
export function parseYamlFrontmatter(rawFrontmatter: string): ParsedYamlFrontmatter {
  if (!rawFrontmatter.trim()) {
    return { fields: [], data: {}, dataLower: {} };
  }
  const lines = rawFrontmatter.split(/\r?\n/);
  let firstIdx = 0;
  while (firstIdx < lines.length && isBlankOrComment(lines[firstIdx])) {
    firstIdx += 1;
  }
  if (firstIdx >= lines.length) {
    return { fields: [], data: {}, dataLower: {} };
  }

  const rootIndent = lineIndentWidth(lines[firstIdx]);
  const parsed = parseBlockMapping(lines, firstIdx, rootIndent, 0);
  const dataLower: YamlMap = {};
  for (const field of parsed.fields) {
    safeSetYamlProp(dataLower, field.keyLower, field.value);
  }
  return {
    fields: parsed.fields,
    data: parsed.value,
    dataLower,
  };
}

/** Split AND parse a Markdown document's YAML frontmatter in one call. */
export function parseFrontmatterDocument(raw: string): FrontmatterEnvelope & ParsedYamlFrontmatter {
  const envelope = splitFrontmatter(raw);
  const parsed = envelope.hasFrontmatter
    ? parseYamlFrontmatter(envelope.rawFrontmatter)
    : { fields: [], data: {}, dataLower: {} };
  return { ...envelope, ...parsed };
}

// ── Typed value accessors ────────────────────────────────────────────────────

export function isYamlMap(val: YamlValue | undefined): val is YamlMap {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

/** Return scalar string value, or null for absent/null/complex collections. */
export function yamlAsString(val: YamlValue | undefined): string | null {
  return typeof val === "string" ? val : null;
}

/** Return a list of non-empty strings from either a YAML sequence or a single scalar string. */
export function yamlAsStringList(val: YamlValue | undefined): string[] {
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean);
  }
  if (typeof val === "string" && val.trim()) {
    return [val.trim()];
  }
  return [];
}

/** Return a lowercase-keyed map if `val` is a YAML mapping, else null. */
export function yamlAsLowerMap(val: YamlValue | undefined): Record<string, YamlValue> | null {
  if (!isYamlMap(val)) return null;
  const out: Record<string, YamlValue> = {};
  for (const [k, v] of Object.entries(val)) {
    safeSetYamlProp(out, k.toLowerCase(), v);
  }
  return out;
}

/** Return lowercase-keyed maps from either a YAML sequence of mappings OR a single bare mapping. */
export function yamlAsLowerMapList(val: YamlValue | undefined): Array<Record<string, YamlValue>> {
  if (isYamlMap(val)) {
    const m = yamlAsLowerMap(val);
    return m ? [m] : [];
  }
  if (Array.isArray(val)) {
    const out: Array<Record<string, YamlValue>> = [];
    for (const item of val) {
      const m = yamlAsLowerMap(item);
      if (m) out.push(m);
    }
    return out;
  }
  return [];
}

/** Format any parsed YAML value for compact human display (e.g. Terminal FrontmatterCard). */
export function formatYamlDisplayValue(val: YamlValue): string {
  if (val === null) return "";
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    const scalars = val.filter((v): v is string => typeof v === "string");
    if (scalars.length === val.length) {
      return `[${scalars.join(", ")}]`;
    }
    return `${val.length} item${val.length === 1 ? "" : "s"}`;
  }
  const pairs = Object.entries(val)
    .filter(([, v]) => typeof v === "string" && v.trim())
    .map(([k, v]) => `${k}: ${v}`);
  return pairs.join(" · ");
}

// ── Lossless span-based frontmatter patching ─────────────────────────────────

/** Surgically update, insert, or delete a top-level scalar YAML field using parsed block spans,
 *  preserving every other line, comment, BOM, line ending, and closing delimiter byte-intact. */
export function patchYamlFrontmatterField(raw: string, key: string, value: string): string {
  const envelope = splitFrontmatter(raw);
  if (!envelope.hasFrontmatter) return raw;

  const { bom, eol, rawFrontmatter, closingMarker, body } = envelope;
  const lines = rawFrontmatter === "" ? [] : rawFrontmatter.split(/\r?\n/);
  const parsed = parseYamlFrontmatter(rawFrontmatter);
  const keyLower = key.toLowerCase();
  const trimmedVal = value.trim();

  const matches = parsed.fields.filter((f) => f.keyLower === keyLower);
  const nextLines: string[] = [];

  if (matches.length > 0) {
    // Replace the first occurrence and remove any duplicate top-level occurrences cleanly.
    let cursor = 0;
    for (let mIdx = 0; mIdx < matches.length; mIdx += 1) {
      const span = matches[mIdx];
      while (cursor < span.startLine) {
        nextLines.push(lines[cursor]);
        cursor += 1;
      }
      if (mIdx === 0 && trimmedVal) {
        nextLines.push(`${span.key}: ${formatYamlScalar(trimmedVal)}`);
      }
      cursor = span.endLine + 1;
    }
    while (cursor < lines.length) {
      nextLines.push(lines[cursor]);
      cursor += 1;
    }
  } else {
    nextLines.push(...lines);
    if (trimmedVal) {
      nextLines.push(`${key}: ${formatYamlScalar(trimmedVal)}`);
    }
  }

  const close = closingMarker ?? "---";
  const fmBody = nextLines.length > 0 ? `${nextLines.join(eol)}${eol}` : "";
  const hadTrailingNewlineAfterClose =
    envelope.bodyStartOffset < raw.length || raw.endsWith("\n");
  const afterClose = hadTrailingNewlineAfterClose ? eol : "";
  return `${bom}---${eol}${fmBody}${close}${afterClose}${body}`;
}

/** Surgically update, insert, or delete a top-level YAML string-list field (e.g. `tags:`) using
 *  parsed block spans, preserving every other line, comment, BOM, and line ending byte-intact. */
export function patchYamlFrontmatterList(
  raw: string,
  key: string,
  items: readonly string[],
): string {
  const envelope = splitFrontmatter(raw);
  if (!envelope.hasFrontmatter) return raw;

  const { bom, eol, rawFrontmatter, closingMarker, body } = envelope;
  const lines = rawFrontmatter === "" ? [] : rawFrontmatter.split(/\r?\n/);
  const parsed = parseYamlFrontmatter(rawFrontmatter);
  const keyLower = key.toLowerCase();

  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const rawItem of items) {
    const val = rawItem.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
    if (!val) continue;
    const norm = val.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    cleaned.push(val);
    if (cleaned.length >= 20) break;
  }

  const renderBlock = (fieldKey: string): string[] =>
    cleaned.length > 0 ? [`${fieldKey}:`, ...cleaned.map((item) => `  - ${formatYamlScalar(item)}`)] : [];

  const matches = parsed.fields.filter((f) => f.keyLower === keyLower);
  const nextLines: string[] = [];

  if (matches.length > 0) {
    let cursor = 0;
    for (let mIdx = 0; mIdx < matches.length; mIdx += 1) {
      const span = matches[mIdx];
      while (cursor < span.startLine) {
        nextLines.push(lines[cursor]);
        cursor += 1;
      }
      if (mIdx === 0) {
        nextLines.push(...renderBlock(span.key));
      }
      cursor = span.endLine + 1;
    }
    while (cursor < lines.length) {
      nextLines.push(lines[cursor]);
      cursor += 1;
    }
  } else {
    nextLines.push(...lines);
    nextLines.push(...renderBlock(key));
  }

  const close = closingMarker ?? "---";
  const fmBody = nextLines.length > 0 ? `${nextLines.join(eol)}${eol}` : "";
  const hadTrailingNewlineAfterClose =
    envelope.bodyStartOffset < raw.length || raw.endsWith("\n");
  const afterClose = hadTrailingNewlineAfterClose ? eol : "";
  return `${bom}---${eol}${fmBody}${close}${afterClose}${body}`;
}
