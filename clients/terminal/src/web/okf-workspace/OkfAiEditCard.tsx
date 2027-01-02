"use client";
/** OkfAiEditCard — Reviewable inline word-diff edit card for Ask Tina AI Side Panel
 *  (inspired by uiarc.dev/components/blocks/ai-side-panel).
 *  Renders semantic <del>/<ins> tokens, optional hunk-level toggle, Apply / Discard / Undo states
 *  with zero layout shift inside a fixed-height footer slot. */
import { useMemo, useState } from "react";
import { KnowledgeIcon } from "./KnowledgeIcon";
import {
  resolveDiffWithDecisions,
  type HunkDecision,
  type OkfProposedEdit,
} from "./okfAiDiff";
import styles from "./okfObjectWorkspace.module.css";

export type EditCardStatus = "pending" | "applying" | "applied" | "discarded" | "undone";

export function OkfAiEditCard({
  proposal,
  status,
  disabled,
  readOnly,
  error,
  onApply,
  onDiscard,
  onUndo,
  onRestore,
}: {
  proposal: OkfProposedEdit;
  status: EditCardStatus;
  disabled?: boolean;
  readOnly?: boolean;
  error?: string | null;
  onApply: (mergedAfter: string) => void | Promise<void>;
  onDiscard: () => void;
  onUndo?: () => void | Promise<void>;
  onRestore?: () => void;
}) {
  const [decisions, setDecisions] = useState<Record<string, HunkDecision>>({});

  const hunkIds = useMemo(
    () => proposal.segments.filter((s) => s.kind === "hunk").map((s) => s.id),
    [proposal.segments],
  );

  const rejectedCount = useMemo(
    () => hunkIds.filter((id) => decisions[id] === "rejected").length,
    [hunkIds, decisions],
  );

  const activeChangeCount = Math.max(0, hunkIds.length - rejectedCount);
  const canToggleHunks = status === "pending" && hunkIds.length > 1 && !readOnly && !disabled;

  const toggleHunk = (id: string) => {
    if (!canToggleHunks) return;
    setDecisions((prev) => ({
      ...prev,
      [id]: prev[id] === "rejected" ? "accepted" : "rejected",
    }));
  };

  const handleApplyClick = () => {
    const merged = resolveDiffWithDecisions(proposal.segments, decisions, true);
    void onApply(merged);
  };

  return (
    <div
      className={styles.aiEditCard}
      data-status={status}
      data-testid={`okf-ai-edit-card-${proposal.id}`}
      role="region"
      aria-label={`Proposed edit for ${proposal.label}`}
    >
      <div className={styles.aiEditCardHead}>
        <span className={styles.aiEditCardTitle}>
          <KnowledgeIcon name="sparkleSmall" size={12} weight="duotone" className={styles.aiEditCardIcon} />
          <span>{proposal.label}</span>
        </span>
        <span className={styles.aiEditCardCount}>
          {activeChangeCount === 1 ? "1 change" : `${activeChangeCount} changes`}
        </span>
      </div>

      <div className={styles.aiEditCardBody}>
        {proposal.segments.map((seg, i) => {
          if (seg.kind === "equal") {
            return <span key={`eq-${i}`}>{seg.text}</span>;
          }
          const dec = decisions[seg.id] ?? "pending";
          const isRejected = dec === "rejected";
          return (
            <span
              key={seg.id}
              className={styles.aiDiffHunk}
              data-decision={dec}
              data-interactive={canToggleHunks ? "true" : undefined}
              role={canToggleHunks ? "button" : undefined}
              tabIndex={canToggleHunks ? 0 : undefined}
              aria-pressed={canToggleHunks ? !isRejected : undefined}
              aria-label={canToggleHunks ? `${seg.label}. Click to ${isRejected ? "include" : "skip"} change.` : undefined}
              title={canToggleHunks ? (isRejected ? "Click to include this change" : "Click to skip this change") : undefined}
              onClick={canToggleHunks ? () => toggleHunk(seg.id) : undefined}
              onKeyDown={
                canToggleHunks
                  ? (e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        toggleHunk(seg.id);
                      } else if (e.key === "Backspace") {
                        e.preventDefault();
                        setDecisions((prev) => ({ ...prev, [seg.id]: "rejected" }));
                      }
                    }
                  : undefined
              }
            >
              {seg.before && (
                <del className={isRejected ? styles.aiDiffKept : styles.aiDiffDel}>{seg.before}</del>
              )}
              {seg.after && !isRejected && <ins className={styles.aiDiffIns}>{seg.after}</ins>}
            </span>
          );
        })}
      </div>

      {error && (
        <div className={styles.aiEditCardError} role="alert">
          {error}
        </div>
      )}

      <div className={styles.aiEditCardFoot}>
        {status === "pending" || status === "undone" ? (
          <>
            <span className={styles.aiEditCardHint}>
              {status === "undone"
                ? "Undone"
                : readOnly
                  ? "View-only space"
                  : canToggleHunks
                    ? "Click any change to toggle"
                    : "Review before applying"}
            </span>
            <div className={styles.aiEditCardActions}>
              <button
                type="button"
                className={styles.aiEditDiscardBtn}
                disabled={disabled}
                onClick={onDiscard}
                data-testid={`okf-ai-edit-discard-${proposal.id}`}
              >
                <KnowledgeIcon name="close" size={12} />
                <span>Discard</span>
              </button>
              <button
                type="button"
                className={styles.aiEditApplyBtn}
                disabled={disabled || readOnly || activeChangeCount === 0}
                onClick={handleApplyClick}
                data-testid={`okf-ai-edit-apply-${proposal.id}`}
              >
                <KnowledgeIcon name="check" size={12} weight="bold" />
                <span>{status === "undone" ? "Re-apply" : "Apply to page"}</span>
              </button>
            </div>
          </>
        ) : status === "applying" ? (
          <span className={styles.aiEditStatusRow} role="status">
            <span className={styles.aiEditSpinner} aria-hidden="true" />
            <span>Applying to page…</span>
          </span>
        ) : status === "applied" ? (
          <>
            <span className={styles.aiEditStatusApplied} role="status">
              <KnowledgeIcon name="check" size={13} weight="bold" />
              <span>Applied to page</span>
            </span>
            {onUndo && (
              <button
                type="button"
                className={styles.aiEditUndoInlineBtn}
                onClick={() => void onUndo()}
                data-testid={`okf-ai-edit-undo-${proposal.id}`}
              >
                <KnowledgeIcon name="rotateCcw" size={11} />
                <span>Undo</span>
              </button>
            )}
          </>
        ) : (
          <>
            <span className={styles.aiEditStatusMuted} role="status">
              Discarded
            </span>
            {onRestore && (
              <button
                type="button"
                className={styles.aiEditUndoInlineBtn}
                onClick={onRestore}
              >
                <span>Restore</span>
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
