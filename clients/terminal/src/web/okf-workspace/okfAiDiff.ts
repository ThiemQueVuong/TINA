/** okfAiDiff — Pure word-level LCS diff, hunk review, streaming edge stability,
 *  and structured AI edit proposal extraction for Knowledge AI Side Panel & AI Inline Edit. */
import { splitFrontmatter } from "../../ui-kit/frontmatter";

export interface WordDiffToken {
  kind: "equal" | "del" | "ins";
  text: string;
}

export type HunkDecision = "pending" | "accepted" | "rejected";

export type DiffSegment =
  | { kind: "equal"; text: string }
  | {
      kind: "hunk";
      id: string;
      before: string;
      after: string;
      label: string;
    };

export interface StreamingWordDiffResult {
  tokens: WordDiffToken[];
  remainingOriginal: string;
}

export interface OkfProposedEdit {
  id: string;
  label: string;
  before: string;
  after: string;
  docPath: string;
  tokens: WordDiffToken[];
  segments: DiffSegment[];
  hunkCount: number;
}

export interface AiInlineQuickAction {
  id: "shorten" | "clarify" | "formal" | "friendly" | "grammar" | "continue" | "summarize" | "actions" | "takeaways";
  label: string;
  hint: string;
  instruction: string;
}

export const AI_INLINE_QUICK_ACTIONS: readonly AiInlineQuickAction[] = [
  {
    id: "shorten",
    label: "Shorten",
    hint: "Tighter wording",
    instruction: "Shorten this passage to be tighter and more concise while preserving every fact, number, and [[wikilink]].",
  },
  {
    id: "clarify",
    label: "Make clearer",
    hint: "Direct prose",
    instruction: "Rewrite this passage to be clearer, sharper, and easier to scan without changing its meaning.",
  },
  {
    id: "formal",
    label: "More formal",
    hint: "Executive tone",
    instruction: "Rewrite this passage in a polished, concise, executive-ready tone.",
  },
  {
    id: "friendly",
    label: "Friendlier tone",
    hint: "Warm & natural",
    instruction: "Rewrite this passage in a warmer, clearer, conversational tone while staying concise.",
  },
  {
    id: "grammar",
    label: "Fix grammar",
    hint: "Minimal edits",
    instruction: "Fix grammar, spelling, and punctuation only. Keep wording and structure as close to the original as possible.",
  },
];

export const AI_INLINE_INSERT_ACTIONS: readonly AiInlineQuickAction[] = [
  {
    id: "continue",
    label: "Continue writing",
    hint: "Next paragraph",
    instruction: "Continue writing naturally from the preceding context in 2-3 concise sentences matching the page's style.",
  },
  {
    id: "summarize",
    label: "Summarize page",
    hint: "3-bullet TL;DR",
    instruction: "Write a concise 3-bullet TL;DR summary of this page based on the surrounding context.",
  },
  {
    id: "actions",
    label: "Draft action items",
    hint: "Checklist",
    instruction: "Draft 3 concrete Markdown checklist items (`- [ ] ...`) for the next steps implied by this page.",
  },
  {
    id: "takeaways",
    label: "Key takeaways",
    hint: "Highlights",
    instruction: "Write 3 concise bullet takeaways capturing the most important facts and decisions on this page.",
  },
];

/** Split text into alternating word/punctuation and whitespace tokens so diffs preserve spacing. */
export function tokenizeWords(text: string): string[] {
  if (!text) return [];
  return text.match(/\s+|[^\s]+/g) ?? [text];
}

/** Merge consecutive tokens of the same kind for clean DOM rendering. */
function coalesceTokens(raw: WordDiffToken[]): WordDiffToken[] {
  const out: WordDiffToken[] = [];
  for (const tok of raw) {
    if (!tok.text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.kind === tok.kind) {
      prev.text += tok.text;
    } else {
      out.push({ kind: tok.kind, text: tok.text });
    }
  }
  return out;
}

/** Word-level LCS diff between `before` and `after`. Falls back safely on very large inputs. */
export function computeWordDiff(before: string, after: string, maxDpCells = 400_000): WordDiffToken[] {
  if (before === after) {
    return before ? [{ kind: "equal", text: before }] : [];
  }
  if (!before) return after ? [{ kind: "ins", text: after }] : [];
  if (!after) return [{ kind: "del", text: before }];

  const a = tokenizeWords(before);
  const b = tokenizeWords(after);

  // Trim identical prefix/suffix to shrink the DP table sharply
  let prefixLen = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) {
    prefixLen += 1;
  }
  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const aMid = a.slice(prefixLen, a.length - suffixLen);
  const bMid = b.slice(prefixLen, b.length - suffixLen);
  const m = aMid.length;
  const n = bMid.length;

  const result: WordDiffToken[] = [];
  if (prefixLen > 0) {
    result.push({ kind: "equal", text: a.slice(0, prefixLen).join("") });
  }

  // Guard extreme DP memory (> 400k cells) with a clean full-block replace
  if (m === 0) {
    if (n > 0) result.push({ kind: "ins", text: bMid.join("") });
  } else if (n === 0) {
    result.push({ kind: "del", text: aMid.join("") });
  } else if (m * n > maxDpCells) {
    result.push({ kind: "del", text: aMid.join("") });
    result.push({ kind: "ins", text: bMid.join("") });
  } else {
    const stride = n + 1;
    const dp = new Uint32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (aMid[i] === bMid[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        result.push({ kind: "equal", text: aMid[i]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        result.push({ kind: "del", text: aMid[i]! });
        i += 1;
      } else {
        result.push({ kind: "ins", text: bMid[j]! });
        j += 1;
      }
    }
    while (i < m) {
      result.push({ kind: "del", text: aMid[i]! });
      i += 1;
    }
    while (j < n) {
      result.push({ kind: "ins", text: bMid[j]! });
      j += 1;
    }
  }

  if (suffixLen > 0) {
    result.push({ kind: "equal", text: a.slice(a.length - suffixLen).join("") });
  }

  return coalesceTokens(result);
}

/** Streaming-safe word diff: snaps to completed words and leaves unreached tail of `before`
 *  dimmed so the diff grows cleanly at the stream edge without flickering between alignments. */
export function computeStreamingWordDiff(before: string, partialAfter: string): StreamingWordDiffResult {
  const cleanPartial = stripRewriteWrapper(partialAfter);
  if (!cleanPartial) {
    return { tokens: [], remainingOriginal: before };
  }
  const origWords = tokenizeWords(before);
  const partialWords = tokenizeWords(cleanPartial);
  // Estimate how much of `before` has been reached proportionally by word count
  const reachedWordCount = Math.min(origWords.length, Math.max(2, Math.ceil(partialWords.length * 1.15)));
  const reachedOriginal = origWords.slice(0, reachedWordCount).join("");
  const remainingOriginal = origWords.slice(reachedWordCount).join("");
  return {
    tokens: computeWordDiff(reachedOriginal, cleanPartial, 80_000),
    remainingOriginal,
  };
}

function summarizeHunkLabel(before: string, after: string): string {
  const b = before.trim();
  const a = after.trim();
  const clip = (s: string) => (s.length > 36 ? `${s.slice(0, 35)}…` : s);
  if (b && a) return `Change "${clip(b)}" to "${clip(a)}"`;
  if (b) return `Remove "${clip(b)}"`;
  return `Add "${clip(a)}"`;
}

/** Group word-diff tokens into interactive reviewable hunks (adjacent del + ins pairs). */
export function buildWordDiffHunks(tokens: readonly WordDiffToken[]): DiffSegment[] {
  const segments: DiffSegment[] = [];
  let hunkIdx = 0;
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.kind === "equal") {
      segments.push({ kind: "equal", text: tok.text });
      i += 1;
      continue;
    }

    let before = "";
    let after = "";
    while (i < tokens.length && tokens[i]!.kind !== "equal") {
      const cur = tokens[i]!;
      if (cur.kind === "del") before += cur.text;
      else after += cur.text;
      i += 1;
    }

    // Bridge tiny whitespace-only equal gaps between two adjacent edits into a single cleaner hunk
    while (
      i + 1 < tokens.length &&
      tokens[i]!.kind === "equal" &&
      /^\s+$/.test(tokens[i]!.text) &&
      tokens[i + 1]!.kind !== "equal"
    ) {
      const ws = tokens[i]!.text;
      before += ws;
      after += ws;
      i += 1;
      while (i < tokens.length && tokens[i]!.kind !== "equal") {
        const cur = tokens[i]!;
        if (cur.kind === "del") before += cur.text;
        else after += cur.text;
        i += 1;
      }
    }

    segments.push({
      kind: "hunk",
      id: `hunk-${hunkIdx++}`,
      before,
      after,
      label: summarizeHunkLabel(before, after),
    });
  }

  return segments;
}

/** Reassemble final text from hunk decisions (`pending` defaults to `acceptPending`). */
export function resolveDiffWithDecisions(
  segments: readonly DiffSegment[],
  decisions: Record<string, HunkDecision>,
  acceptPending = true,
): string {
  return segments
    .map((seg) => {
      if (seg.kind === "equal") return seg.text;
      const decision = decisions[seg.id] ?? "pending";
      if (decision === "rejected") return seg.before;
      if (decision === "accepted") return seg.after;
      return acceptPending ? seg.after : seg.before;
    })
    .join("");
}

/** Strip accidental outer markdown fences or matching outer quotes from a model rewrite response. */
export function stripRewriteWrapper(raw: string): string {
  let out = raw.trim();
  const fence = out.match(/^```(?:markdown|md|text|tina-edit)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  if (fence) {
    out = fence[1]!.trim();
  }
  if (
    out.length >= 2 &&
    ((out.startsWith('"') && out.endsWith('"') && !out.slice(1, -1).includes('"')) ||
      (out.startsWith("“") && out.endsWith("”")))
  ) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

/** Build a tight prompt for `⌘K` inline rewriting or `/ai` insertion that returns ONLY Markdown prose. */
export function buildInlineRewritePrompt(opts: {
  selectedText: string;
  instruction: string;
  docTitle?: string | null;
  surroundingBefore?: string;
  surroundingAfter?: string;
}): string {
  const ctxLines = [
    opts.docTitle ? `Document: "${opts.docTitle}"` : null,
    opts.surroundingBefore?.trim() ? `Preceding context: ${opts.surroundingBefore.trim().slice(-420)}` : null,
    opts.surroundingAfter?.trim() ? `Following context: ${opts.surroundingAfter.trim().slice(0, 320)}` : null,
  ].filter(Boolean);

  if (!opts.selectedText.trim()) {
    return [
      "You are an inline writing assistant inside a Knowledge workspace editor. Draft new Markdown to insert directly at the cursor.",
      "Rules:",
      "- Output ONLY the Markdown content to insert. Do not include preamble, explanation, or outer code fences.",
      "- Preserve factual accuracy and link known concepts using [[wikilink]] syntax when appropriate.",
      "- Match the language of the document unless the instruction asks to translate.",
      ctxLines.length > 0 ? ctxLines.join("\n") : null,
      `Instruction: ${opts.instruction.trim()}`,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  return [
    "You are an inline writing editor. Rewrite ONLY the selected passage according to the instruction.",
    "Rules:",
    "- Output ONLY the replacement text for the selected passage. Do not include preamble, explanation, bullet labels, quotes, or markdown code fences.",
    "- Preserve existing Markdown formatting (links, [[wikilinks]], inline code) and factual accuracy.",
    "- Match the language of the selected passage unless the instruction asks to translate.",
    ctxLines.length > 0 ? ctxLines.join("\n") : null,
    `Instruction: ${opts.instruction.trim()}`,
    "Selected passage:",
    opts.selectedText,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Build a side-panel prompt instructing Tina to return a concise note + a structured ```tina-edit``` diff block. */
export function buildSidePanelEditPrompt(opts: {
  docTitle: string;
  instruction: string;
  selectionText?: string | null;
  targetSnippet?: string | null;
}): string {
  const target = (opts.selectionText || opts.targetSnippet || "").trim();
  return [
    `${opts.instruction.trim()} on "${opts.docTitle}".`,
    target ? `Target passage:\n${target}` : null,
    [
      "Respond with 1–2 short sentences explaining the edit, followed by ONE fenced proposal block in this exact format (do NOT directly overwrite files yet; let me review and click Apply):",
      "```tina-edit",
      "label: Section or passage name",
      "<<<BEFORE",
      "<exact verbatim lines from the current page to replace>",
      "===",
      "<proposed replacement lines>",
      ">>>AFTER",
      "```",
    ].join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Match `needle` inside `haystack` (exact first, then flexible single-whitespace match) and return its exact slice. */
function findMatchingSlice(haystack: string, needle: string): { start: number; end: number; matched: string } | null {
  const trimmed = needle.trim();
  if (!trimmed) return null;
  const exactIdx = haystack.indexOf(needle);
  if (exactIdx >= 0) {
    return { start: exactIdx, end: exactIdx + needle.length, matched: needle };
  }
  const trimmedIdx = haystack.indexOf(trimmed);
  if (trimmedIdx >= 0) {
    return { start: trimmedIdx, end: trimmedIdx + trimmed.length, matched: trimmed };
  }
  // Flexible whitespace regex fallback (caps length to keep regex fast & safe)
  if (trimmed.length <= 1600) {
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    try {
      const re = new RegExp(escaped);
      const match = re.exec(haystack);
      if (match && match.index >= 0) {
        return { start: match.index, end: match.index + match[0].length, matched: match[0] };
      }
    } catch {
      return null;
    }
  }
  return null;
}

/** Extract ```tina-edit``` proposals from an Ask Tina agent reply and ground each against `docContent`. */
export function extractAiEditProposals(
  replyText: string,
  docContent: string | null,
  docPath: string | null,
  selectionText?: string | null,
): { cleanReply: string; proposals: OkfProposedEdit[] } {
  if (!replyText || !docPath) {
    return { cleanReply: replyText, proposals: [] };
  }

  const proposals: OkfProposedEdit[] = [];
  const blockRe = /```tina-edit\s*\r?\n([\s\S]*?)```/gi;
  const bodySlice = docContent ? splitFrontmatter(docContent).body : "";

  let idx = 0;
  const cleanReply = replyText
    .replace(blockRe, (fullMatch, inner: string) => {
      const content = inner.trim();
      let label = "Proposed edit";
      let rawBefore = "";
      let rawAfter = "";

      // Format 1: <<<BEFORE ... === ... >>>AFTER
      const markerMatch = content.match(
        /(?:^|\n)<<<BEFORE\s*\r?\n([\s\S]*?)\r?\n===\s*\r?\n([\s\S]*?)\r?\n>>>AFTER/i,
      );
      if (markerMatch) {
        const labelMatch = content.match(/^(?:label|section)\s*:\s*(.+)$/im);
        if (labelMatch?.[1]?.trim()) label = labelMatch[1].trim();
        rawBefore = markerMatch[1] ?? "";
        rawAfter = markerMatch[2] ?? "";
      } else if (content.startsWith("{")) {
        // Format 2: JSON { label?, before, after }
        try {
          const parsed = JSON.parse(content) as { label?: string; before?: string; after?: string };
          if (typeof parsed.label === "string" && parsed.label.trim()) label = parsed.label.trim();
          if (typeof parsed.before === "string") rawBefore = parsed.before;
          if (typeof parsed.after === "string") rawAfter = parsed.after;
        } catch {
          return fullMatch;
        }
      } else if (selectionText?.trim()) {
        // Format 3: plain replacement text when selection was supplied
        label = "Selection";
        rawBefore = selectionText.trim();
        rawAfter = content;
      } else {
        return fullMatch;
      }

      if (!rawBefore.trim() && !rawAfter.trim()) return fullMatch;
      if (rawBefore === rawAfter) return "";

      // Ground `before` to exact document slice when document content is available
      const matched = bodySlice && rawBefore.trim() ? findMatchingSlice(bodySlice, rawBefore) : null;
      const before = matched ? matched.matched : rawBefore;
      const after = rawAfter;

      const tokens = computeWordDiff(before, after);
      const segments = buildWordDiffHunks(tokens);
      const hunkCount = segments.filter((s) => s.kind === "hunk").length;
      if (hunkCount === 0) return "";

      proposals.push({
        id: `edit-${idx++}`,
        label,
        before,
        after,
        docPath,
        tokens,
        segments,
        hunkCount,
      });
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { cleanReply, proposals };
}

/** Apply an accepted text replacement to a Markdown document body while preserving YAML frontmatter. */
export function applyDocumentSliceEdit(
  docContent: string,
  before: string,
  after: string,
): string | null {
  if (!before.trim()) return null;
  const env = splitFrontmatter(docContent);
  const headerLen = docContent.length - env.body.length;
  const header = docContent.slice(0, headerLen);
  const match = findMatchingSlice(env.body, before);
  if (!match) return null;
  const nextBody = `${env.body.slice(0, match.start)}${after}${env.body.slice(match.end)}`;
  return `${header}${nextBody}`;
}

/** Extract the first substantial prose paragraph from a document body (for quick "Tighten intro" suggestions). */
export function extractLeadParagraph(docContent: string | null): string | null {
  if (!docContent) return null;
  const { body } = splitFrontmatter(docContent);
  const blocks = body
    .split(/\r?\n\s*\r?\n/)
    .map((b) => b.trim())
    .filter((b) => b.length >= 24 && !b.startsWith("#") && !b.startsWith("```") && !b.startsWith("|"));
  return blocks[0] ?? null;
}

/** Expand a collapsed caret position in a Markdown textarea to the enclosing sentence or paragraph. */
export function selectSentenceAroundCaret(
  text: string,
  caret: number,
): { start: number; end: number; text: string } | null {
  if (!text.trim()) return null;
  const clamped = Math.max(0, Math.min(text.length, caret));

  // Locate enclosing paragraph bounds
  let paraStart = text.lastIndexOf("\n\n", Math.max(0, clamped - 1));
  paraStart = paraStart < 0 ? 0 : paraStart + 2;
  let paraEnd = text.indexOf("\n\n", clamped);
  if (paraEnd < 0) paraEnd = text.length;

  const para = text.slice(paraStart, paraEnd);
  if (!para.trim()) return null;

  // If paragraph is short (<= 320 chars), select the whole paragraph cleanly
  if (para.trim().length <= 320) {
    const leadTrim = para.length - para.trimStart().length;
    const trailTrim = para.length - para.trimEnd().length;
    const start = paraStart + leadTrim;
    const end = paraEnd - trailTrim;
    return { start, end, text: text.slice(start, end) };
  }

  // Otherwise locate sentence boundaries around the caret within the paragraph
  const rel = clamped - paraStart;
  let sentStart = 0;
  for (let i = rel - 1; i >= 0; i -= 1) {
    if (/[.!?]/.test(para[i]!) && /\s/.test(para[i + 1] ?? " ")) {
      sentStart = i + 1;
      break;
    }
  }
  while (sentStart < para.length && /\s/.test(para[sentStart]!)) sentStart += 1;

  let sentEnd = para.length;
  for (let i = Math.max(sentStart, rel); i < para.length; i += 1) {
    if (/[.!?]/.test(para[i]!) && (i + 1 === para.length || /\s/.test(para[i + 1]!))) {
      sentEnd = i + 1;
      break;
    }
  }

  const start = paraStart + sentStart;
  const end = paraStart + sentEnd;
  const slice = text.slice(start, end).trim();
  return slice ? { start, end, text: slice } : null;
}
