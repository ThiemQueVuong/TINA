"use client";
/** OkfUndoToast — Studio-grade reversible-action toast inspired by uiarc.dev/components/undo-toast.
 *  Features an SVG countdown ring with tabular seconds, hover/focus/tab-hidden pause, repeat-batch
 *  merging with ring refill & scale nudge, global Cmd/Ctrl+Z undo (safe around text inputs),
 *  async restoring spinner, and animated restored check confirmation. */
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AnimatePresence,
  animate,
  motion,
  useMotionValue,
  useMotionValueEvent,
  useReducedMotion,
} from "motion/react";
import type { AnimationPlaybackControls } from "motion/react";
import { KnowledgeIcon } from "./KnowledgeIcon";
import { motionTokensV2 as motionTokens } from "../../ui-kit/arc/motion-tokens";
import "../../ui-kit/arc/arcTokens.css";
import styles from "./okfObjectWorkspace.module.css";

export type OkfUndoKind = "deprecate" | "delete" | "ai-edit";

export interface OkfUndoSnapshot {
  path: string;
  title: string;
  previousContent: string;
  kind: OkfUndoKind;
  slug?: string;
  wsId: string;
}

export interface OkfUndoBatch {
  id: number;
  revision: number;
  entries: readonly OkfUndoSnapshot[];
}

export interface OkfUndoToastProps {
  batch: OkfUndoBatch | null;
  /** Milliseconds the undo window remains open before auto-dismissing (default 7000ms). */
  duration?: number;
  /** Executes real backend restoration for all entries in the batch. Rejecting displays retry copy. */
  onUndo: (entries: readonly OkfUndoSnapshot[]) => Promise<void>;
  /** Called when the countdown finishes or user dismisses the toast. */
  onDismiss: () => void;
}

type ToastPhase = "active" | "restoring" | "restored" | "error";

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"], [role="textbox"], [role="combobox"]'));
}

function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
}

export function formatOkfUndoLabel(entries: readonly OkfUndoSnapshot[]): string {
  if (entries.length === 0) return "";
  if (entries.length === 1) {
    const item = entries[0]!;
    const verb = item.kind === "delete" ? "Deleted" : item.kind === "ai-edit" ? "Edited" : "Deprecated";
    return `${verb} “${item.title}”`;
  }
  const deprecatedCount = entries.filter((e) => e.kind === "deprecate").length;
  const deletedCount = entries.filter((e) => e.kind === "delete").length;
  const aiEditCount = entries.filter((e) => e.kind === "ai-edit").length;
  if (aiEditCount > 0 && deprecatedCount === 0 && deletedCount === 0) {
    return `Edited ${aiEditCount} pages`;
  }
  if (deprecatedCount > 0 && deletedCount > 0) {
    return `${deprecatedCount} deprecated, ${deletedCount} deleted`;
  }
  if (deletedCount > 0) {
    return `Deleted ${deletedCount} pages`;
  }
  return `Deprecated ${deprecatedCount} records`;
}

function formatRestoredLabel(entries: readonly OkfUndoSnapshot[]): string {
  if (entries.length === 1) {
    return `Restored “${entries[0]!.title}”`;
  }
  return `Restored ${entries.length} records`;
}

export function OkfUndoToast({
  batch,
  duration = 7000,
  onUndo,
  onDismiss,
}: OkfUndoToastProps) {
  const reduced = useReducedMotion() ?? false;
  const [phase, setPhase] = useState<ToastPhase>("active");
  const [restoredSummary, setRestoredSummary] = useState<string | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(() => Math.max(1, Math.ceil(duration / 1000)));
  const [apple, setApple] = useState(false);

  const progress = useMotionValue(1);
  const nudgeScale = useMotionValue(1);
  const clockRef = useRef<AnimationPlaybackControls | null>(null);
  const holdsRef = useRef({ hover: false, focus: false, hidden: false });
  const batchRef = useRef(batch);
  batchRef.current = batch;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const onUndoRef = useRef(onUndo);
  onUndoRef.current = onUndo;
  const dismissTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const [portalReady, setPortalReady] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    setPortalReady(true);
    setApple(isApplePlatform());
    return () => {
      mountedRef.current = false;
      if (clockRef.current) {
        clockRef.current.stop();
        clockRef.current = null;
      }
      if (dismissTimerRef.current !== null) {
        window.clearTimeout(dismissTimerRef.current);
        dismissTimerRef.current = null;
      }
    };
  }, []);

  useMotionValueEvent(progress, "change", (v) => {
    const nextSec = Math.max(1, Math.ceil((v * duration) / 1000));
    setSecondsLeft((prev) => (prev === nextSec ? prev : nextSec));
  });

  const syncClock = useCallback(() => {
    const ctrl = clockRef.current;
    if (!ctrl) return;
    const paused = holdsRef.current.hover || holdsRef.current.focus || holdsRef.current.hidden;
    if (paused) ctrl.pause();
    else ctrl.play();
  }, []);

  const stopClock = useCallback(() => {
    if (clockRef.current) {
      clockRef.current.stop();
      clockRef.current = null;
    }
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
  }, []);

  const startCountdown = useCallback(() => {
    stopClock();
    setSecondsLeft(Math.max(1, Math.ceil(duration / 1000)));
    progress.jump(1);
    const ctrl = animate(progress, 0, { duration: duration / 1000, ease: "linear" });
    clockRef.current = ctrl;
    ctrl.then(() => {
      if (clockRef.current === ctrl) {
        clockRef.current = null;
        if (phaseRef.current === "active" || phaseRef.current === "error") {
          onDismissRef.current();
        }
      }
    });
    syncClock();
  }, [duration, progress, stopClock, syncClock]);

  // Restart countdown & nudge scale whenever a new batch arrives or repeat actions merge
  const prevBatchIdRef = useRef<number | null>(batch?.id ?? null);
  useEffect(() => {
    const nextBatchId = batch && batch.entries.length > 0 ? batch.id : null;
    if (!nextBatchId || prevBatchIdRef.current !== nextBatchId) {
      holdsRef.current.hover = false;
      holdsRef.current.focus = false;
    }
    prevBatchIdRef.current = nextBatchId;
    if (!batch || batch.entries.length === 0) {
      stopClock();
      setPhase("active");
      setRestoredSummary(null);
      return;
    }
    setPhase("active");
    setRestoredSummary(null);
    startCountdown();
    if (batch.revision > 1 && !reduced) {
      nudgeScale.jump(1.028);
      animate(nudgeScale, 1, motionTokens.spring.snappy);
    }
    return () => stopClock();
  }, [batch?.id, batch?.revision, batch?.entries.length, nudgeScale, reduced, startCountdown, stopClock]);

  // Pause countdown when browser tab is hidden
  useEffect(() => {
    const onVis = () => {
      holdsRef.current.hidden = document.hidden;
      syncClock();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [syncClock]);

  const handleUndo = useCallback(async () => {
    const currentBatch = batchRef.current;
    if (!currentBatch || currentBatch.entries.length === 0) return;
    if (phaseRef.current === "restoring" || phaseRef.current === "restored") return;

    const capturedId = currentBatch.id;
    const capturedRev = currentBatch.revision;
    stopClock();
    phaseRef.current = "restoring";
    setPhase("restoring");
    const entries = [...currentBatch.entries];
    try {
      await onUndoRef.current(entries);
      if (!mountedRef.current) return;
      const latest = batchRef.current;
      if (!latest || latest.id !== capturedId || latest.revision !== capturedRev) return;
      setRestoredSummary(formatRestoredLabel(entries));
      setPhase("restored");
      dismissTimerRef.current = window.setTimeout(() => {
        dismissTimerRef.current = null;
        if (!mountedRef.current) return;
        const active = batchRef.current;
        if (!active || active.id !== capturedId || active.revision !== capturedRev) return;
        onDismissRef.current();
      }, 2000);
    } catch {
      if (!mountedRef.current) return;
      const latest = batchRef.current;
      if (!latest || latest.id !== capturedId || latest.revision !== capturedRev) return;
      setPhase("error");
      startCountdown();
    }
  }, [startCountdown, stopClock]);

  // Global Cmd+Z / Ctrl+Z shortcut while undo window is open (never hijacks text-field undo)
  useEffect(() => {
    if (!batch || batch.entries.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.shiftKey || e.altKey) return;
      if (phaseRef.current !== "active" && phaseRef.current !== "error") return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        if (isEditableElement(e.target) || isEditableElement(document.activeElement)) return;
        e.preventDefault();
        void handleUndo();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [batch, handleUndo]);

  const portalHost =
    portalReady && typeof document !== "undefined"
      ? (document.querySelector(".tina-web") ?? document.body)
      : null;

  if (!portalHost) return null;

  const isVisible = Boolean(batch && batch.entries.length > 0);
  const labelText =
    phase === "restoring"
      ? "Restoring…"
      : phase === "restored"
        ? restoredSummary ?? "Restored"
        : phase === "error"
          ? "Couldn’t undo — try again"
          : batch
            ? formatOkfUndoLabel(batch.entries)
            : "";

  const shortcutHint = apple ? "⌘Z" : "Ctrl+Z";

  return createPortal(
    <div className={styles.undoToastHost} aria-live="polite" aria-atomic="true">
      <AnimatePresence>
        {isVisible && batch && (
          <motion.div
            key={batch.id}
            role="group"
            aria-label={labelText}
            data-testid="okf-undo-toast"
            data-phase={phase}
            className={styles.undoToast}
            style={{ scale: nudgeScale }}
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 18, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={
              reduced
                ? { opacity: 0, transition: { duration: 0.1 } }
                : {
                    opacity: 0,
                    y: 12,
                    scale: 0.97,
                    transition: { duration: motionTokens.duration.exit, ease: [...motionTokens.ease.exit] },
                  }
            }
            transition={reduced ? { duration: 0.12 } : motionTokens.spring.morph}
            onPointerEnter={() => {
              holdsRef.current.hover = true;
              syncClock();
            }}
            onPointerLeave={() => {
              holdsRef.current.hover = false;
              syncClock();
            }}
            onFocus={() => {
              holdsRef.current.focus = true;
              syncClock();
            }}
            onBlur={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              holdsRef.current.focus = false;
              syncClock();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                stopClock();
                onDismiss();
              }
            }}
          >
            <span className={styles.undoToastVisual} aria-hidden="true">
              {phase === "restoring" ? (
                <KnowledgeIcon name="loader" size={16} className={styles.undoToastSpinner} />
              ) : phase === "restored" ? (
                <span className={styles.undoToastCheckBadge}>
                  <KnowledgeIcon name="check" size={13} weight="bold" />
                </span>
              ) : phase === "error" ? (
                <KnowledgeIcon name="alertCircle" size={16} weight="duotone" className={styles.undoToastErrorIcon} />
              ) : (
                <span className={styles.undoToastRingWrap}>
                  <svg className={styles.undoToastRing} viewBox="0 0 24 24" fill="none">
                    <circle className={styles.undoToastRingTrack} cx="12" cy="12" r="9.5" strokeWidth="1.8" />
                    <motion.circle
                      className={styles.undoToastRingFill}
                      cx="12"
                      cy="12"
                      r="9.5"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      style={{ pathLength: progress, rotate: -90, transformOrigin: "12px 12px" }}
                    />
                  </svg>
                  <span className={styles.undoToastSeconds}>{secondsLeft}</span>
                </span>
              )}
            </span>

            <span className={styles.undoToastText} data-testid="okf-undo-toast-text">
              {labelText}
            </span>

            {(phase === "active" || phase === "error") && (
              <div className={styles.undoToastActions}>
                <button
                  type="button"
                  className={styles.undoToastBtn}
                  aria-keyshortcuts={apple ? "Meta+Z" : "Control+Z"}
                  onClick={() => void handleUndo()}
                  data-testid="okf-undo-toast-btn"
                >
                  <span>Undo</span>
                  <kbd className={styles.undoToastKbd} aria-hidden="true">
                    {shortcutHint}
                  </kbd>
                </button>
                <button
                  type="button"
                  className={styles.undoToastClose}
                  aria-label="Dismiss undo notice"
                  onClick={() => {
                    stopClock();
                    onDismiss();
                  }}
                  data-testid="okf-undo-toast-dismiss"
                >
                  <KnowledgeIcon name="close" size={13} />
                </button>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>,
    portalHost,
  );
}
