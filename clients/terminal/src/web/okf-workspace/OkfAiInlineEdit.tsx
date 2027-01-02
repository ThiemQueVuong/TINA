"use client";
/** OkfAiInlineEdit — Floating Cmd/Ctrl+K inline AI rewrite prompt & streaming word-diff review
 *  (Pro pattern inspired by uiarc.dev/components/blocks/ai-inline-edit).
 *  Supports:
 *   - 5 quick actions + free-form instruction combobox (ArrowUp/Down + Enter)
 *   - Real SSE token streaming via TINA `/api/chat` (`streamChatTurn`) with AbortController Stop
 *   - Streaming-safe word diff (<del>/<ins> + dimmed unreached suffix)
 *   - Hunk-by-hunk review (Tab between hunks, Enter accept, Backspace reject, Cmd+Enter accept all, Esc reject/close)
 *   - Optional `onRequestRewrite` injection for deterministic testing */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { motion, useReducedMotion } from "motion/react";
import { KnowledgeIcon } from "./KnowledgeIcon";
import { streamChatTurn } from "../../surfaces/chatStream";
import {
  AI_INLINE_INSERT_ACTIONS,
  AI_INLINE_QUICK_ACTIONS,
  buildInlineRewritePrompt,
  buildWordDiffHunks,
  computeStreamingWordDiff,
  computeWordDiff,
  resolveDiffWithDecisions,
  stripRewriteWrapper,
  type AiInlineQuickAction,
  type HunkDecision,
} from "./okfAiDiff";
import { motionTokensV2 as motionTokens } from "../../ui-kit/arc/motion-tokens";
import styles from "./okfObjectWorkspace.module.css";

export interface OkfAiInlineEditRequest {
  selectedText: string;
  instruction: string;
  actionId?: AiInlineQuickAction["id"];
  docPath?: string | null;
  docTitle?: string | null;
  slug?: string;
}

export type OkfAiInlineEditPhase = "prompt" | "streaming" | "review" | "applied" | "error";

export interface OkfAiInlineEditProps {
  open: boolean;
  selectedText: string;
  /** `"rewrite"` replaces selectedText; `"insert"` drafts fresh Markdown at an empty cursor. */
  mode?: "rewrite" | "insert";
  /** Optional pre-seeded instruction (e.g., from `/summarize`). */
  initialInstruction?: string;
  /** When true alongside `initialInstruction`, immediately begins streaming on open. */
  autoRun?: boolean;
  docPath?: string | null;
  docTitle?: string | null;
  slug?: string;
  surroundingBefore?: string;
  surroundingAfter?: string;
  /** Optional anchor coordinates (viewport px) for floating reader placement; omitted in editor inline dock. */
  anchor?: { x: number; y: number } | null;
  /** Optional custom rewrite stream/promise (defaults to live TINA `streamChatTurn`). */
  onRequestRewrite?: (
    req: OkfAiInlineEditRequest,
    signal: AbortSignal,
    onDelta: (partial: string) => void,
  ) => Promise<string>;
  onApply: (replacement: string, original: string) => void | Promise<void>;
  onUndoApplied?: () => void | Promise<void>;
  onClose: () => void;
  testId?: string;
}

const isMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform);

async function defaultStreamRewrite(
  req: OkfAiInlineEditRequest,
  signal: AbortSignal,
  onDelta: (partial: string) => void,
  surroundingBefore?: string,
  surroundingAfter?: string,
): Promise<string> {
  const prompt = buildInlineRewritePrompt({
    selectedText: req.selectedText,
    instruction: req.instruction,
    docTitle: req.docTitle,
    surroundingBefore,
    surroundingAfter,
  });
  const safeSlug = (req.slug || "personal").replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 20);
  const session = `kb-inline-${safeSlug}-${Date.now().toString(36)}`;
  let accum = "";
  let finalReply = "";
  let streamError: string | null = null;

  const turnResult = await streamChatTurn(
    {
      prompt,
      session,
      active: req.docPath ? { kind: "file", ref: `@file:${req.docPath}` } : undefined,
      context: {
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
        surface: { list: "files", tab: { kind: "doc" } },
        focus: req.docPath ? { kind: "file", ref: `@file:${req.docPath}` } : null,
      },
    },
    {
      onDelta: (chunk) => {
        accum += chunk;
        onDelta(accum);
      },
      onReply: (reply) => {
        if (reply) {
          finalReply = reply;
          onDelta(reply);
        }
      },
      onTool: () => {},
      onCommit: () => {},
      onRejected: () => {
        streamError = "This space does not allow AI edits.";
      },
      onModelFailure: (reply) => {
        streamError = reply || "Tina could not rewrite this selection.";
      },
      onError: (msg) => {
        streamError = msg || "Rewrite failed.";
      },
      onStarting: () => {},
    },
    { signal },
  );

  if (turnResult.aborted || signal.aborted) {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }
  if (streamError) throw new Error(streamError);
  if (!turnResult.terminal) {
    throw new Error("Tina timed out before finishing this rewrite.");
  }
  const resolved = stripRewriteWrapper(finalReply || accum);
  if (!resolved) throw new Error("Tina returned an empty rewrite.");
  return resolved;
}

export function OkfAiInlineEdit({
  open,
  selectedText,
  mode = "rewrite",
  initialInstruction = "",
  autoRun = false,
  docPath,
  docTitle,
  slug,
  surroundingBefore,
  surroundingAfter,
  anchor,
  onRequestRewrite,
  onApply,
  onUndoApplied,
  onClose,
  testId = "okf-ai-inline-edit",
}: OkfAiInlineEditProps) {
  const isInsertMode = mode === "insert" || !selectedText.trim();
  const quickActions = isInsertMode ? AI_INLINE_INSERT_ACTIONS : AI_INLINE_QUICK_ACTIONS;
  const reduced = useReducedMotion() ?? false;
  const listboxId = `ai-inline-list-${useId().replace(/:/g, "")}`;
  const inputRef = useRef<HTMLInputElement>(null);
  const hunkRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const deltaRafRef = useRef<number | null>(null);
  const pendingPartialRef = useRef<string | null>(null);
  const lastRequestRef = useRef<{ instruction: string; actionId?: AiInlineQuickAction["id"] } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (deltaRafRef.current !== null) {
        window.cancelAnimationFrame(deltaRafRef.current);
        deltaRafRef.current = null;
      }
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const [phase, setPhase] = useState<OkfAiInlineEditPhase>("prompt");
  const [instruction, setInstruction] = useState(initialInstruction);
  const [activeIdx, setActiveIdx] = useState(0);
  const [streamedText, setStreamedText] = useState("");
  const [finalSuggestion, setFinalSuggestion] = useState("");
  const [decisions, setDecisions] = useState<Record<string, HunkDecision>>({});
  const [applying, setApplying] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");

  // Reset state whenever modal opens for a new selection
  useEffect(() => {
    if (deltaRafRef.current !== null) {
      window.cancelAnimationFrame(deltaRafRef.current);
      deltaRafRef.current = null;
    }
    pendingPartialRef.current = null;
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      return;
    }
    setPhase("prompt");
    setInstruction(initialInstruction);
    setActiveIdx(0);
    setStreamedText("");
    setFinalSuggestion("");
    setDecisions({});
    setApplying(false);
    setErrorMsg(null);
    setAnnouncement(isInsertMode ? "Write with AI prompt open" : "Edit with AI prompt open");
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
    });
    return () => {
      window.cancelAnimationFrame(raf);
      if (deltaRafRef.current !== null) {
        window.cancelAnimationFrame(deltaRafRef.current);
        deltaRafRef.current = null;
      }
      pendingPartialRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [open, selectedText, initialInstruction, isInsertMode]);

  const filteredActions = useMemo(() => {
    const q = instruction.trim().toLowerCase();
    if (!q) return quickActions;
    return quickActions.filter(
      (a) => a.label.toLowerCase().includes(q) || a.hint.toLowerCase().includes(q),
    );
  }, [instruction, quickActions]);

  // Option 0 is free-form instruction when user typed text, followed by matching quick actions
  const optionCount = (instruction.trim() ? 1 : 0) + filteredActions.length;
  const clampedActiveIdx = optionCount > 0 ? Math.min(activeIdx, optionCount - 1) : 0;

  const streamingDiff = useMemo(
    () => (phase === "streaming" ? computeStreamingWordDiff(selectedText, streamedText) : null),
    [phase, selectedText, streamedText],
  );

  const reviewSegments = useMemo(() => {
    if (phase !== "review") return [];
    return buildWordDiffHunks(computeWordDiff(selectedText, finalSuggestion));
  }, [phase, selectedText, finalSuggestion]);

  const reviewHunks = useMemo(
    () => reviewSegments.filter((s): s is Extract<typeof s, { kind: "hunk" }> => s.kind === "hunk"),
    [reviewSegments],
  );

  const pendingHunkCount = useMemo(
    () => reviewHunks.filter((h) => (decisions[h.id] ?? "pending") === "pending").length,
    [reviewHunks, decisions],
  );

  const acceptedHunkCount = useMemo(
    () => reviewHunks.filter((h) => decisions[h.id] === "accepted").length,
    [reviewHunks, decisions],
  );

  const runRewrite = useCallback(
    async (nextInstruction: string, actionId?: AiInlineQuickAction["id"]) => {
      const trimmed = nextInstruction.trim();
      if (!trimmed || (!isInsertMode && !selectedText.trim())) return;

      abortRef.current?.abort();
      if (deltaRafRef.current !== null) {
        window.cancelAnimationFrame(deltaRafRef.current);
        deltaRafRef.current = null;
      }
      pendingPartialRef.current = null;
      const controller = new AbortController();
      abortRef.current = controller;
      lastRequestRef.current = { instruction: trimmed, actionId };

      setPhase("streaming");
      setStreamedText("");
      setFinalSuggestion("");
      setDecisions({});
      setErrorMsg(null);
      setAnnouncement(isInsertMode ? "Drafting content…" : "Rewriting selection…");

      let latestPartial = "";
      const schedulePartialUpdate = (partial: string) => {
        latestPartial = partial;
        if (controller.signal.aborted || !mountedRef.current || abortRef.current !== controller) return;
        pendingPartialRef.current = partial;
        if (deltaRafRef.current === null && typeof window !== "undefined") {
          deltaRafRef.current = window.requestAnimationFrame(() => {
            deltaRafRef.current = null;
            if (!mountedRef.current || controller.signal.aborted || abortRef.current !== controller) return;
            if (pendingPartialRef.current !== null) {
              setStreamedText(pendingPartialRef.current);
            }
          });
        }
      };
      const handleAbortedStop = () => {
        if (!mountedRef.current || abortRef.current !== controller) return;
        if (deltaRafRef.current !== null) {
          window.cancelAnimationFrame(deltaRafRef.current);
          deltaRafRef.current = null;
        }
        pendingPartialRef.current = null;
        const partialClean = stripRewriteWrapper(latestPartial);
        if (partialClean && partialClean !== selectedText) {
          setFinalSuggestion(partialClean);
          setPhase("review");
          setAnnouncement("Stopped. Partial rewrite ready to review.");
        } else {
          setPhase("prompt");
          setAnnouncement("Stopped.");
        }
      };
      try {
        const req: OkfAiInlineEditRequest = {
          selectedText,
          instruction: trimmed,
          actionId,
          docPath,
          docTitle,
          slug,
        };
        const result = onRequestRewrite
          ? await onRequestRewrite(req, controller.signal, schedulePartialUpdate)
          : await defaultStreamRewrite(
              req,
              controller.signal,
              schedulePartialUpdate,
              surroundingBefore,
              surroundingAfter,
            );

        if (controller.signal.aborted) {
          handleAbortedStop();
          return;
        }
        if (!mountedRef.current || abortRef.current !== controller) return;
        if (deltaRafRef.current !== null) {
          window.cancelAnimationFrame(deltaRafRef.current);
          deltaRafRef.current = null;
        }
        pendingPartialRef.current = null;
        const clean = stripRewriteWrapper(result);
        setFinalSuggestion(clean);
        setPhase("review");
        const hunkTotal = buildWordDiffHunks(computeWordDiff(selectedText, clean)).filter(
          (s) => s.kind === "hunk",
        ).length;
        setAnnouncement(
          hunkTotal === 0
            ? "No changes suggested."
            : `${hunkTotal} ${hunkTotal === 1 ? "change" : "changes"} ready to review.`,
        );
      } catch (err) {
        if (controller.signal.aborted) {
          handleAbortedStop();
          return;
        }
        if (!mountedRef.current || abortRef.current !== controller) return;
        if (deltaRafRef.current !== null) {
          window.cancelAnimationFrame(deltaRafRef.current);
          deltaRafRef.current = null;
        }
        pendingPartialRef.current = null;
        setErrorMsg(err instanceof Error ? err.message : "Could not rewrite this passage.");
        setPhase("error");
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [selectedText, isInsertMode, docPath, docTitle, slug, onRequestRewrite, surroundingBefore, surroundingAfter],
  );

  // Auto-run seeded slash commands (e.g., `/summarize`) immediately upon open
  const autoRanKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open || !autoRun || !initialInstruction.trim()) {
      if (!open) autoRanKeyRef.current = null;
      return;
    }
    const key = `${docPath ?? ""}:${initialInstruction}`;
    if (autoRanKeyRef.current === key) return;
    autoRanKeyRef.current = key;
    void runRewrite(initialInstruction);
  }, [open, autoRun, initialInstruction, docPath, runRewrite]);

  const commitReview = useCallback(
    async (nextDecisions: Record<string, HunkDecision>, acceptRemaining: boolean) => {
      const merged = resolveDiffWithDecisions(reviewSegments, nextDecisions, acceptRemaining);
      if (merged === selectedText) {
        onClose();
        return;
      }
      setApplying(true);
      try {
        await onApply(merged, selectedText);
        setPhase("applied");
        setAnnouncement("Changes applied.");
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : "Could not save changes.");
        setPhase("error");
      } finally {
        setApplying(false);
      }
    },
    [reviewSegments, selectedText, onApply, onClose],
  );

  const decideHunk = useCallback(
    (hunkId: string, decision: "accepted" | "rejected", hunkIndex: number) => {
      const next: Record<string, HunkDecision> = { ...decisions, [hunkId]: decision };
      setDecisions(next);
      setAnnouncement(decision === "accepted" ? "Change accepted" : "Change rejected");

      const nextPendingIdx = reviewHunks.findIndex(
        (h, i) => i > hunkIndex && (next[h.id] ?? "pending") === "pending",
      );
      if (nextPendingIdx >= 0) {
        window.requestAnimationFrame(() => hunkRefs.current[nextPendingIdx]?.focus());
        return;
      }
      const anyPending = reviewHunks.some((h) => (next[h.id] ?? "pending") === "pending");
      if (!anyPending) {
        void commitReview(next, false);
      }
    },
    [decisions, reviewHunks, commitReview],
  );

  // Global keyboard shortcuts while inline-edit layer is active
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (phase === "streaming") {
          abortRef.current?.abort();
        } else {
          onClose();
        }
        return;
      }
      if (phase === "review" && (e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        void commitReview(decisions, true);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, phase, onClose, commitReview, decisions]);

  if (!open) return null;

  const handlePromptKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" && optionCount > 0) {
      e.preventDefault();
      setActiveIdx((i) => (i + 1) % optionCount);
      return;
    }
    if (e.key === "ArrowUp" && optionCount > 0) {
      e.preventDefault();
      setActiveIdx((i) => (i - 1 + optionCount) % optionCount);
      return;
    }
    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      const hasCustom = instruction.trim().length > 0;
      if (hasCustom && clampedActiveIdx === 0) {
        void runRewrite(instruction.trim());
        return;
      }
      const action = filteredActions[hasCustom ? clampedActiveIdx - 1 : clampedActiveIdx];
      if (action) {
        void runRewrite(action.instruction, action.id);
      } else if (hasCustom) {
        void runRewrite(instruction.trim());
      }
    }
  };

  const floatingStyle = anchor
    ? {
        position: "fixed" as const,
        left: `${Math.max(16, Math.min(typeof window !== "undefined" ? window.innerWidth - 404 : 600, anchor.x - 190))}px`,
        top: `${Math.max(64, Math.min(typeof window !== "undefined" ? window.innerHeight - 320 : 420, anchor.y + 10))}px`,
        zIndex: 92,
      }
    : undefined;

  const modKey = isMac() ? "⌘" : "Ctrl+";
  const excerptPreview =
    selectedText.replace(/\s+/g, " ").trim().length > 74
      ? `${selectedText.replace(/\s+/g, " ").trim().slice(0, 73)}…`
      : selectedText.replace(/\s+/g, " ").trim();

  return (
    <motion.div
      layout={!reduced}
      initial={reduced ? { opacity: 1 } : { opacity: 0, y: 6, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={reduced ? { duration: 0 } : motionTokens.spring.smooth}
      className={`${styles.aiInlineCard} ${anchor ? styles.aiInlineCardFloating : styles.aiInlineCardDocked}`}
      style={floatingStyle}
      role="dialog"
      aria-label="Edit selection with AI"
      data-phase={phase}
      data-testid={testId}
    >
      <span className={styles.srOnly} role="status" aria-live="polite">
        {announcement}
      </span>

      <div className={styles.aiInlineHeader}>
        <span className={styles.aiInlineBadge}>
          <KnowledgeIcon name="sparkleSmall" size={12} weight="duotone" />
          <span>{isInsertMode ? "Write with Tina" : "Edit with Tina"}</span>
        </span>
        <span className={styles.aiInlineExcerpt} title={selectedText || docTitle || "Insert at cursor"}>
          {isInsertMode ? "Insert at cursor" : `“${excerptPreview}”`}
        </span>
        <button
          type="button"
          className={styles.aiInlineCloseBtn}
          aria-label="Close AI inline edit"
          title="Close (Esc)"
          onClick={() => {
            abortRef.current?.abort();
            onClose();
          }}
        >
          <KnowledgeIcon name="close" size={13} />
        </button>
      </div>

      {phase === "prompt" && (
        <div className={styles.aiInlinePromptBody}>
          <div className={styles.aiInlineInputRow}>
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded={optionCount > 0}
              aria-controls={listboxId}
              aria-activedescendant={optionCount > 0 ? `${listboxId}-opt-${clampedActiveIdx}` : undefined}
              aria-label={isInsertMode ? "Describe what Tina should write" : "Describe how Tina should rewrite this selection"}
              className={styles.aiInlineInput}
              placeholder={isInsertMode ? "Ask Tina to draft a section, summary, or checklist…" : "Ask Tina how to rewrite this…"}
              value={instruction}
              onChange={(e) => {
                setInstruction(e.target.value);
                setActiveIdx(0);
              }}
              onKeyDown={handlePromptKeyDown}
              data-testid={`${testId}-input`}
            />
            <button
              type="button"
              className={styles.aiInlineSendBtn}
              disabled={!instruction.trim()}
              onClick={() => void runRewrite(instruction.trim())}
              data-testid={`${testId}-submit`}
            >
              <span>{isInsertMode ? "Draft" : "Rewrite"}</span>
            </button>
          </div>

          <div
            id={listboxId}
            role="listbox"
            aria-label="Quick rewrite actions"
            className={styles.aiInlineActionList}
          >
            {instruction.trim().length > 0 && (
              <button
                id={`${listboxId}-opt-0`}
                type="button"
                role="option"
                aria-selected={clampedActiveIdx === 0}
                className={`${styles.aiInlineActionRow} ${clampedActiveIdx === 0 ? styles.aiInlineActionRowActive : ""}`}
                onMouseEnter={() => setActiveIdx(0)}
                onClick={() => void runRewrite(instruction.trim())}
              >
                <span className={styles.aiInlineActionLabel}>“{instruction.trim()}”</span>
                <span className={styles.aiInlineActionHint}>↵ Run</span>
              </button>
            )}
            {filteredActions.map((action, idx) => {
              const optIdx = instruction.trim() ? idx + 1 : idx;
              const isActive = clampedActiveIdx === optIdx;
              return (
                <button
                  key={action.id}
                  id={`${listboxId}-opt-${optIdx}`}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  className={`${styles.aiInlineActionRow} ${isActive ? styles.aiInlineActionRowActive : ""}`}
                  onMouseEnter={() => setActiveIdx(optIdx)}
                  onClick={() => void runRewrite(action.instruction, action.id)}
                  data-testid={`${testId}-action-${action.id}`}
                >
                  <span className={styles.aiInlineActionLabel}>{action.label}</span>
                  <span className={styles.aiInlineActionHint}>{action.hint}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {phase === "streaming" && (
        <div className={styles.aiInlineStreamBody}>
          <div className={styles.aiInlineDiffCanvas} data-testid={`${testId}-stream-diff`}>
            {streamingDiff && streamingDiff.tokens.length > 0 ? (
              <>
                {streamingDiff.tokens.map((tok, i) =>
                  tok.kind === "equal" ? (
                    <span key={i}>{tok.text}</span>
                  ) : tok.kind === "del" ? (
                    <del key={i} className={styles.aiDiffDel}>{tok.text}</del>
                  ) : (
                    <ins key={i} className={styles.aiDiffIns}>{tok.text}</ins>
                  ),
                )}
                {streamingDiff.remainingOriginal && (
                  <span className={styles.aiDiffDimmed}>{streamingDiff.remainingOriginal}</span>
                )}
              </>
            ) : (
              <span className={styles.aiDiffDimmed}>{selectedText}</span>
            )}
          </div>
          <div className={styles.aiInlineFooter}>
            <span className={styles.aiEditStatusRow}>
              <span className={styles.aiEditSpinner} aria-hidden="true" />
              <span>Rewriting…</span>
            </span>
            <button
              type="button"
              className={styles.aiInlineStopBtn}
              onClick={() => abortRef.current?.abort()}
              data-testid={`${testId}-stop`}
            >
              <KnowledgeIcon name="stop" size={10} weight="fill" />
              <span>Stop</span>
            </button>
          </div>
        </div>
      )}

      {phase === "review" && (
        <div className={styles.aiInlineReviewBody}>
          <div className={styles.aiInlineDiffCanvas} data-testid={`${testId}-review-diff`}>
            {(() => {
              let hunkCounter = 0;
              return reviewSegments.map((seg, i) => {
                if (seg.kind === "equal") return <span key={`eq-${i}`}>{seg.text}</span>;
                const currentHunkIndex = hunkCounter++;
                const dec = decisions[seg.id] ?? "pending";
                return (
                  <span
                    key={seg.id}
                    ref={(el) => {
                      hunkRefs.current[currentHunkIndex] = el;
                    }}
                    className={styles.aiInlineHunk}
                    role="group"
                    tabIndex={0}
                    aria-label={`${seg.label}. Press Enter to accept or Backspace to reject.`}
                    data-decision={dec}
                    data-testid={`${testId}-hunk-${currentHunkIndex}`}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) {
                        e.preventDefault();
                        decideHunk(seg.id, "accepted", currentHunkIndex);
                      } else if (e.key === "Backspace") {
                        e.preventDefault();
                        decideHunk(seg.id, "rejected", currentHunkIndex);
                      }
                    }}
                  >
                    {seg.before && (
                      <del className={dec === "rejected" ? styles.aiDiffKept : styles.aiDiffDel}>
                        {seg.before}
                      </del>
                    )}
                    {seg.after && dec !== "rejected" && (
                      <ins className={dec === "accepted" ? styles.aiDiffAccepted : styles.aiDiffIns}>
                        {seg.after}
                      </ins>
                    )}
                    {dec === "pending" && (
                      <span className={styles.aiHunkMiniBar}>
                        <button
                          type="button"
                          className={styles.aiHunkMiniAccept}
                          aria-label={`Accept: ${seg.label}`}
                          title="Accept change (Enter)"
                          onClick={() => decideHunk(seg.id, "accepted", currentHunkIndex)}
                          data-testid={`${testId}-hunk-accept-${currentHunkIndex}`}
                        >
                          <KnowledgeIcon name="check" size={10} weight="bold" />
                        </button>
                        <button
                          type="button"
                          className={styles.aiHunkMiniReject}
                          aria-label={`Reject: ${seg.label}`}
                          title="Reject change (Backspace)"
                          onClick={() => decideHunk(seg.id, "rejected", currentHunkIndex)}
                          data-testid={`${testId}-hunk-reject-${currentHunkIndex}`}
                        >
                          <KnowledgeIcon name="close" size={10} weight="bold" />
                        </button>
                      </span>
                    )}
                  </span>
                );
              });
            })()}
          </div>

          <div className={styles.aiInlineFooter}>
            <span className={styles.aiEditCardHint}>
              {reviewHunks.length === 0
                ? "No changes"
                : `${pendingHunkCount} of ${reviewHunks.length} pending${acceptedHunkCount > 0 ? ` · ${acceptedHunkCount} accepted` : ""}`}
            </span>
            <div className={styles.aiEditCardActions}>
              {lastRequestRef.current && (
                <button
                  type="button"
                  className={styles.aiEditDiscardBtn}
                  disabled={applying}
                  onClick={() =>
                    void runRewrite(lastRequestRef.current!.instruction, lastRequestRef.current!.actionId)
                  }
                  data-testid={`${testId}-retry`}
                >
                  <KnowledgeIcon name="rotateCcw" size={11} />
                  <span>Retry</span>
                </button>
              )}
              <button
                type="button"
                className={styles.aiEditDiscardBtn}
                disabled={applying}
                onClick={onClose}
                data-testid={`${testId}-reject-all`}
              >
                <span>Reject</span>
              </button>
              <button
                type="button"
                className={styles.aiEditApplyBtn}
                disabled={applying || reviewHunks.length === 0}
                onClick={() => void commitReview(decisions, true)}
                data-testid={`${testId}-accept-all`}
              >
                <KnowledgeIcon name="check" size={12} weight="bold" />
                <span>{applying ? "Applying…" : `Accept all (${modKey}↵)`}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {phase === "applied" && (
        <div className={styles.aiInlineFooter}>
          <span className={styles.aiEditStatusApplied} role="status">
            <KnowledgeIcon name="check" size={13} weight="bold" />
            <span>Applied to document</span>
          </span>
          <div className={styles.aiEditCardActions}>
            {onUndoApplied && (
              <button
                type="button"
                className={styles.aiEditUndoInlineBtn}
                onClick={() => {
                  void onUndoApplied();
                  onClose();
                }}
                data-testid={`${testId}-undo`}
              >
                <KnowledgeIcon name="rotateCcw" size={11} />
                <span>Undo</span>
              </button>
            )}
            <button
              type="button"
              className={styles.aiEditDiscardBtn}
              onClick={onClose}
              data-testid={`${testId}-done`}
            >
              <span>Done</span>
            </button>
          </div>
        </div>
      )}

      {phase === "error" && (
        <div className={styles.aiInlineErrorWrap} role="alert">
          <div className={styles.aiInlineErrorMsg}>
            <KnowledgeIcon name="alertCircle" size={14} weight="duotone" />
            <span>{errorMsg || "Could not rewrite this passage."}</span>
          </div>
          <div className={styles.aiEditCardActions}>
            <button
              type="button"
              className={styles.aiEditDiscardBtn}
              onClick={() => setPhase("prompt")}
            >
              <span>Back</span>
            </button>
            {lastRequestRef.current && (
              <button
                type="button"
                className={styles.aiEditApplyBtn}
                onClick={() =>
                  void runRewrite(lastRequestRef.current!.instruction, lastRequestRef.current!.actionId)
                }
              >
                <KnowledgeIcon name="rotateCcw" size={11} />
                <span>Try again</span>
              </button>
            )}
          </div>
        </div>
      )}
    </motion.div>
  );
}
