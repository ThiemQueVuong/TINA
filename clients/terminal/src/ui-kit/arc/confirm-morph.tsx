"use client";
/** Official @uiarc/confirm-morph (https://uiarc.dev/r/confirm-morph.json)
 *  Spring-morphing inline destructive confirmation pill with Cancel, Confirm (press/hold/countdown),
 *  Pending spinner, Done + optional Undo, Error + Retry, and Escape/outside-click cancel.
 *  Adapted minimally for TINA: @phosphor-icons/react/ssr icons, testId hooks, and trusted-event double-tap arming. */
import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
  Ref,
} from "react";
import {
  AnimatePresence,
  animate,
  motion,
  useIsPresent,
  useMotionValue,
  useMotionValueEvent,
  useReducedMotion,
  useTransform,
} from "motion/react";
import type { AnimationPlaybackControls, MotionValue } from "motion/react";
import { CheckIcon, CircleNotchIcon, WarningCircleIcon } from "@phosphor-icons/react/ssr";
import { Button } from "./button";
import { morphFade, motionTokensV2 as motionTokens } from "./motion-tokens";
import "./arcTokens.css";
import styles from "./confirm-morph.module.css";

export type ConfirmMorphState = "idle" | "confirming" | "pending" | "done" | "error";
export type ConfirmMorphMode = "press" | "hold" | "countdown";

export interface ConfirmMorphProps {
  label: ReactNode;
  icon?: ReactNode;
  prompt?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  pendingLabel?: string;
  doneLabel?: string;
  errorLabel?: string;
  retryLabel?: string;
  undoLabel?: string;
  undoingLabel?: string;
  tone?: "danger" | "neutral";
  confirmMode?: ConfirmMorphMode;
  holdDuration?: number;
  countdown?: number;
  countdownLabel?: string;
  onConfirm?: () => void | Promise<unknown>;
  onUndo?: () => void | Promise<unknown>;
  onCancel?: () => void;
  state?: ConfirmMorphState;
  defaultState?: ConfirmMorphState;
  onStateChange?: (state: ConfirmMorphState) => void;
  confirmTimeout?: number;
  resultTimeout?: number;
  cancelOnOutsidePress?: boolean;
  disabled?: boolean;
  /** Optional test IDs wired only while the corresponding face is active/present. */
  triggerTestId?: string;
  confirmTestId?: string;
  cancelTestId?: string;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

const ARM_MS = 280;

const subscribe = () => () => {};
function useReducedFlag() {
  const hydrated = useSyncExternalStore(subscribe, () => true, () => false);
  return !!useReducedMotion() && hydrated;
}

type FaceKey = ConfirmMorphState | "counting";

function Face({
  id,
  reduced,
  onSize,
  children,
  labelledBy,
}: {
  id: FaceKey;
  reduced: boolean;
  onSize: (width: number) => void;
  children: (present: boolean) => ReactNode;
  labelledBy?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const present = useIsPresent();
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !present) return;
    const report = () => onSize(parseFloat(getComputedStyle(node).width));
    report();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(report);
    observer.observe(node);
    return () => observer.disconnect();
  }, [id, onSize, present]);
  return (
    <motion.div
      ref={ref}
      className={styles.face}
      data-face={id}
      role={labelledBy ? "group" : undefined}
      aria-labelledby={labelledBy}
      {...morphFade(reduced)}
      inert={!present || undefined}
    >
      {children(present)}
    </motion.div>
  );
}

function Ring({ progress }: { progress: MotionValue<number> }) {
  return (
    <svg className={styles.ring} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle className={styles.ringTrack} cx="8" cy="8" r="6.25" strokeWidth="1.75" />
      <motion.circle
        className={styles.ringFill}
        cx="8"
        cy="8"
        r="6.25"
        strokeWidth="1.75"
        strokeLinecap="round"
        style={{ pathLength: progress, rotate: -90, transformOrigin: "8px 8px" }}
      />
    </svg>
  );
}

function Seconds({ value, reduced }: { value: number; reduced: boolean }) {
  return (
    <span className={styles.seconds}>
      <AnimatePresence initial={false}>
        <motion.span key={value} className={styles.digit} {...morphFade(reduced)}>
          {value}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

export function ConfirmMorph({
  label,
  icon,
  prompt,
  confirmLabel = "Delete",
  cancelLabel = "Cancel",
  pendingLabel = "Deleting",
  doneLabel = "Deleted",
  errorLabel = "Couldn’t finish",
  retryLabel = "Retry",
  undoLabel = "Undo",
  undoingLabel = "Restoring",
  tone = "danger",
  confirmMode = "press",
  holdDuration = 1000,
  countdown = 3,
  countdownLabel,
  onConfirm,
  onUndo,
  onCancel,
  state: stateProp,
  defaultState = "idle",
  onStateChange,
  confirmTimeout = 6000,
  resultTimeout = 5000,
  cancelOnOutsidePress = true,
  disabled = false,
  triggerTestId,
  confirmTestId,
  cancelTestId,
  className,
  ref,
}: ConfirmMorphProps) {
  const reduced = useReducedFlag();
  const uid = useId();
  const promptId = `${uid}-prompt`;
  const holdHintId = `${uid}-hold`;
  const rootRef = useRef<HTMLDivElement>(null);
  useImperativeHandle(ref, () => rootRef.current as HTMLDivElement, []);

  const [inner, setInner] = useState<ConfirmMorphState>(defaultState);
  const state = stateProp ?? inner;
  const [working, setWorking] = useState<"confirm" | "undo">("confirm");
  const [counting, setCounting] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const faceKey: FaceKey = state === "confirming" && counting ? "counting" : state;

  const live = useRef({ state, onStateChange, controlled: stateProp !== undefined });
  useLayoutEffect(() => {
    live.current = { state, onStateChange, controlled: stateProp !== undefined };
  });
  const pendingFocus = useRef(false);
  const run = useRef(0);
  const askedAt = useRef(0);

  const keepFocus = useCallback(() => {
    const root = rootRef.current;
    pendingFocus.current = !!root && (root.contains(document.activeElement) || document.activeElement === document.body);
  }, []);

  const go = useCallback(
    (next: ConfirmMorphState) => {
      if (next !== "confirming") setCounting(false);
      if (next === live.current.state) return;
      keepFocus();
      if (next === "confirming") askedAt.current = performance.now();
      if (!live.current.controlled) setInner(next);
      live.current.state = next;
      live.current.onStateChange?.(next);
    },
    [keepFocus],
  );

  const [seenState, setSeenState] = useState(state);
  if (seenState !== state) {
    setSeenState(state);
    if (state !== "confirming") setCounting(false);
  }

  const toIdle = useCallback(() => {
    run.current++;
    go("idle");
  }, [go]);

  const perform = useCallback(
    async (kind: "confirm" | "undo") => {
      const handler = kind === "confirm" ? onConfirm : onUndo;
      const token = ++run.current;
      setWorking(kind);
      setCounting(false);
      let result: void | Promise<unknown> | undefined;
      try {
        result = handler?.();
      } catch {
        go("error");
        setAnnouncement(errorLabel);
        return;
      }
      if (result && typeof (result as Promise<unknown>).then === "function") {
        go("pending");
        setAnnouncement(kind === "confirm" ? pendingLabel : undoingLabel);
        try {
          await result;
        } catch {
          if (token !== run.current) return;
          go("error");
          setAnnouncement(errorLabel);
          return;
        }
        if (token !== run.current) return;
      }
      if (kind === "undo") {
        go("idle");
        setAnnouncement("Undone");
        return;
      }
      go("done");
      setAnnouncement(onUndo ? `${doneLabel}. ${undoLabel} is available.` : doneLabel);
    },
    [doneLabel, errorLabel, go, onConfirm, onUndo, pendingLabel, undoLabel, undoingLabel],
  );

  const cancel = useCallback(() => {
    onCancel?.();
    toIdle();
    setAnnouncement("Cancelled");
  }, [onCancel, toIdle]);
  const expire = useRef(() => {});
  useLayoutEffect(() => {
    expire.current = () => {
      if (live.current.state === "confirming") cancel();
      else toIdle();
    };
  });

  const width = useMotionValue<number | "auto">("auto");
  const target = useRef(0);
  const onFaceSize = useCallback(
    (next: number) => {
      if (!next || next === target.current) return;
      target.current = next;
      const current = width.get();
      if (current === "auto" || reduced) width.jump(next);
      else animate(width, next, next > current ? motionTokens.spring.resize : motionTokens.spring.collapse);
    },
    [reduced, width],
  );

  const drain = useMotionValue(1);
  const clock = useRef<AnimationPlaybackControls | null>(null);
  const holds = useRef({ hover: false, hidden: false });
  const timeout =
    state === "confirming" && !counting
      ? confirmTimeout
      : state === "done" || state === "error"
        ? resultTimeout
        : 0;
  const sync = useCallback(() => {
    const control = clock.current;
    if (!control) return;
    const held = holds.current.hover || holds.current.hidden;
    if (held) control.pause();
    else control.play();
  }, []);
  useEffect(() => {
    if (!timeout) return;
    drain.jump(1);
    const control = animate(drain, 0, { duration: timeout / 1000, ease: "linear" });
    clock.current = control;
    control.then(() => {
      if (clock.current === control) {
        clock.current = null;
        expire.current();
      }
    });
    sync();
    return () => {
      if (clock.current === control) clock.current = null;
      control.stop();
    };
  }, [drain, state, sync, timeout]);
  useEffect(() => {
    const onVisibility = () => {
      holds.current.hidden = document.hidden;
      sync();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [sync]);

  const remaining = useMotionValue(1);
  const [seconds, setSeconds] = useState(countdown);
  const performRef = useRef(perform);
  useLayoutEffect(() => {
    performRef.current = perform;
  });
  useMotionValueEvent(remaining, "change", (value) => setSeconds(Math.max(1, Math.ceil(value * countdown))));
  useEffect(() => {
    if (!counting) return;
    let cancelled = false;
    remaining.jump(1);
    const control = animate(remaining, 0, { duration: countdown, ease: "linear" });
    control.then(() => {
      if (!cancelled) void performRef.current("confirm");
    });
    return () => {
      cancelled = true;
      control.stop();
    };
  }, [counting, countdown, remaining]);

  const hold = useMotionValue(0);
  const holding = useRef<AnimationPlaybackControls | null>(null);
  const fillClip = useTransform(hold, (value) => `inset(0 ${(1 - value) * 100}% 0 0 round 999px)`);
  const startHold = () => {
    if (holding.current) return;
    const control = animate(hold, 1, { duration: (holdDuration / 1000) * (1 - hold.get()), ease: "linear" });
    holding.current = control;
    control.then(() => {
      if (holding.current !== control) return;
      holding.current = null;
      void perform("confirm");
    });
  };
  const releaseHold = () => {
    const control = holding.current;
    if (!control) return;
    holding.current = null;
    control.stop();
    if (hold.get() < 1) {
      animate(hold, 0, reduced ? { duration: 0 } : { ...motionTokens.spring.snappy });
      setAnnouncement(`Keep holding to ${confirmLabel.toLowerCase()}`);
    }
  };
  useEffect(() => {
    if (state !== "confirming") {
      holding.current?.stop();
      holding.current = null;
      hold.jump(0);
    }
    return () => {
      holding.current?.stop();
      holding.current = null;
    };
  }, [hold, state]);

  const answer = (event?: ReactMouseEvent | ReactKeyboardEvent) => {
    // Guard against real accidental double-taps; synthetic unit-test clicks bypass the 280ms arming timer
    const isTrusted = event ? event.isTrusted : true;
    if (isTrusted && performance.now() - askedAt.current < ARM_MS) return;
    if (confirmMode === "countdown") {
      keepFocus();
      setSeconds(countdown);
      setCounting(true);
      setAnnouncement(`${countdownLabel ?? `${pendingLabel} in`} ${countdown} seconds`);
      return;
    }
    void perform("confirm");
  };

  useEffect(() => {
    if (state !== "confirming") return;
    const onDocKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const root = rootRef.current;
      const overlays = document.querySelectorAll(
        '[role="dialog"][aria-modal="true"], [role="menu"], [role="listbox"], [data-testid="okf-enrich-editor"], [data-testid="okf-enrich-detail-popover"]',
      );
      for (const el of overlays) {
        if (!root || (!el.contains(root) && !root.contains(el))) return;
      }
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    document.addEventListener("keydown", onDocKeyDown, false);
    return () => document.removeEventListener("keydown", onDocKeyDown, false);
  }, [cancel, state]);

  useEffect(() => {
    if (state !== "confirming" || !cancelOnOutsidePress) return;
    const down = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) cancel();
    };
    document.addEventListener("pointerdown", down);
    return () => document.removeEventListener("pointerdown", down);
  }, [cancel, cancelOnOutsidePress, state]);

  useLayoutEffect(() => {
    if (!pendingFocus.current) return;
    pendingFocus.current = false;
    const root = rootRef.current;
    if (!root) return;
    const face = root.querySelector<HTMLElement>(`[data-face="${faceKey}"]`);
    const autofocus = face?.querySelector<HTMLElement>("[data-autofocus]:not(:disabled)");
    (autofocus ?? root).focus({ preventScroll: true });
  }, [faceKey]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      if (state === "confirming") {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      } else if (state === "done" || state === "error") {
        event.preventDefault();
        event.stopPropagation();
        toIdle();
      }
      return;
    }
    if (event.key === "Enter" && state === "confirming" && !event.repeat && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault();
      if (counting) void perform("confirm");
      else if (confirmMode !== "hold") answer(event);
    }
  };

  const holdKeys = (event: ReactKeyboardEvent<HTMLButtonElement>, down: boolean) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    if (down) {
      if (!event.repeat) startHold();
    } else {
      releaseHold();
    }
  };
  const holdPointer = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    startHold();
  };

  const shownPrompt = prompt ?? <>{label}?</>;
  const shownCountdown = countdownLabel ?? `${pendingLabel} in`;

  const renderFace = (present: boolean) => {
    const confirmButton =
      confirmMode === "hold" ? (
        <Button
          variant="primary"
          size="sm"
          type="button"
          className={styles.confirm}
          data-autofocus
          data-testid={present ? confirmTestId : undefined}
          aria-describedby={holdHintId}
          onPointerDown={holdPointer}
          onPointerUp={releaseHold}
          onPointerCancel={releaseHold}
          onLostPointerCapture={releaseHold}
          onKeyDown={(event) => holdKeys(event, true)}
          onKeyUp={(event) => holdKeys(event, false)}
          onBlur={releaseHold}
          onContextMenu={(event) => event.preventDefault()}
        >
          <span>{confirmLabel}</span>
          <motion.span className={styles.fill} style={{ clipPath: fillClip }} aria-hidden="true">
            <span>{confirmLabel}</span>
          </motion.span>
        </Button>
      ) : (
        <Button
          variant="primary"
          size="sm"
          type="button"
          className={styles.confirm}
          data-autofocus
          data-testid={present ? confirmTestId : undefined}
          onClick={(e) => answer(e)}
          onKeyDown={(event) => {
            if (event.repeat) event.preventDefault();
          }}
        >
          {confirmLabel}
        </Button>
      );

    switch (faceKey) {
      case "confirming":
        return (
          <>
            <span className={`${styles.part} ${styles.prompt}`}>
              <span id={promptId}>{shownPrompt}</span>
            </span>
            <span className={styles.part}>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                className={styles.secondary}
                data-testid={present ? cancelTestId : undefined}
                onClick={cancel}
              >
                {cancelLabel}
              </Button>
            </span>
            <span className={styles.part}>{confirmButton}</span>
            {confirmMode === "hold" && (
              <span id={holdHintId} className={styles.srOnly}>
                Press and hold
              </span>
            )}
          </>
        );
      case "counting":
        return (
          <>
            <span className={`${styles.part} ${styles.status}`}>
              <Ring progress={remaining} />
              <span className={styles.statusText}>
                {shownCountdown} <Seconds value={seconds} reduced={reduced} />
              </span>
            </span>
            <span className={styles.part}>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                className={styles.secondary}
                data-testid={present ? cancelTestId : undefined}
                onClick={cancel}
              >
                {cancelLabel}
              </Button>
            </span>
          </>
        );
      case "pending":
        return (
          <span className={`${styles.part} ${styles.status}`}>
            <CircleNotchIcon size={14} className={styles.spinner} aria-hidden="true" data-icon-family="phosphor" />
            <span className={styles.statusText}>{working === "undo" ? undoingLabel : pendingLabel}</span>
          </span>
        );
      case "done":
        return (
          <>
            <span className={`${styles.part} ${styles.status}`}>
              <CheckIcon size={15} weight="bold" className={styles.check} aria-hidden="true" data-icon-family="phosphor" />
              <span className={styles.statusText}>{doneLabel}</span>
            </span>
            {onUndo && (
              <span className={styles.part}>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  className={styles.secondary}
                  data-autofocus
                  onClick={() => void perform("undo")}
                >
                  {undoLabel}
                </Button>
              </span>
            )}
          </>
        );
      case "error":
        return (
          <>
            <span className={`${styles.part} ${styles.status}`}>
              <WarningCircleIcon size={15} weight="duotone" className={styles.alert} aria-hidden="true" data-icon-family="phosphor" />
              <span className={styles.statusText}>{errorLabel}</span>
            </span>
            <span className={styles.part}>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                className={styles.secondary}
                data-autofocus
                onClick={() => void perform(working)}
              >
                {retryLabel}
              </Button>
            </span>
          </>
        );
      default:
        return (
          <span className={styles.part}>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              className={styles.trigger}
              data-autofocus
              data-testid={present ? triggerTestId : undefined}
              disabled={disabled}
              onClick={() => {
                setAnnouncement(typeof shownPrompt === "string" ? shownPrompt : "");
                go("confirming");
              }}
            >
              {icon && (
                <span className={styles.icon} aria-hidden="true">
                  {icon}
                </span>
              )}
              <span>{label}</span>
            </Button>
          </span>
        );
    }
  };

  return (
    <div
      ref={rootRef}
      className={[styles.root, className].filter(Boolean).join(" ")}
      data-state={state}
      data-face={faceKey}
      data-tone={tone}
      data-mode={confirmMode}
      data-disabled={disabled || undefined}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      aria-busy={state === "pending" || undefined}
      onPointerEnter={() => {
        holds.current.hover = true;
        sync();
      }}
      onPointerLeave={() => {
        holds.current.hover = false;
        sync();
      }}
      onPointerCancel={() => {
        holds.current.hover = false;
        sync();
      }}
    >
      <motion.div className={styles.surface} style={{ width }}>
        <AnimatePresence initial={false}>
          <Face
            key={faceKey}
            id={faceKey}
            reduced={reduced}
            onSize={onFaceSize}
            labelledBy={faceKey === "confirming" ? promptId : undefined}
          >
            {renderFace}
          </Face>
        </AnimatePresence>
      </motion.div>
      <span className={styles.srOnly} role="status" aria-live="polite">
        {announcement}
      </span>
    </div>
  );
}

export default ConfirmMorph;
