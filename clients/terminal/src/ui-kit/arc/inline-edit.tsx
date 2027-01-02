"use client";
/** Official @uiarc/inline-edit (https://uiarc.dev/r/inline-edit.json)
 *  Adapted minimally for TINA: React 19.1-safe ref callback (no React 19.2 useEffectEvent),
 *  @phosphor-icons/react/ssr icons, and optional testId forwarding. */
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type {
  ChangeEvent,
  FocusEvent as ReactFocusEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
} from "react";
import { AnimatePresence, animate, motion, useIsPresent, useMotionValue, useReducedMotion } from "motion/react";
import type { TargetAndTransition, Variants } from "motion/react";
import { CheckIcon, PencilSimpleIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react/ssr";
import { Button } from "./button";
import { motionTokensV2 as motionTokens } from "./motion-tokens";
import "./arcTokens.css";
import styles from "./inline-edit.module.css";

export interface InlineEditProps {
  /** The saved value. A new value from outside replaces the text while it is not being edited. */
  value: string;
  /** Persists the new value. Return a promise to show the saving state, and reject it to roll back. */
  onSave: (next: string) => void | Promise<unknown>;
  /** Accessible name, for example "Page title". */
  label: string;
  /** Returns a message when the draft cannot be saved. */
  validate?: (next: string) => string | null | undefined;
  /** Shown when the value is empty. */
  placeholder?: string;
  /** Wraps onto several lines and grows in height. Enter still saves; Shift+Enter adds a line break. */
  multiline?: boolean;
  /** `title` for names and headings, `body` for descriptions. */
  variant?: "title" | "body";
  /** The element that holds the text, so a title can stay a heading. */
  as?: "span" | "p" | "h1" | "h2" | "h3";
  /** Optional `data-testid` applied to the root element. */
  testId?: string;
  className?: string;
}

type Phase = "idle" | "saving" | "saved" | "failed";

const enter = [...motionTokens.ease.enter] as [number, number, number, number];
const standard = [...motionTokens.ease.standard] as [number, number, number, number];
const blur = (px: number) => `blur(${px}px)`;
const noop = () => () => {};
const typingSpring = { ...motionTokens.spring.snappy, visualDuration: motionTokens.duration.fast, bounce: 0 };

function useReduced() {
  const hydrated = useSyncExternalStore(noop, () => true, () => false);
  const reduced = useReducedMotion() ?? false;
  return hydrated && reduced;
}

const textMotion: Variants = {
  enter: { opacity: 0 },
  rest: { opacity: 1, transition: { duration: motionTokens.duration.fast, ease: enter } },
  exit: { opacity: 0, transition: { duration: motionTokens.duration.instant, ease: standard } },
};
const textFade: Variants = { enter: { opacity: 1 }, rest: { opacity: 1 }, exit: { opacity: 0, transition: { duration: 0 } } };
const rest: TargetAndTransition = { opacity: 1, scale: 1, filter: blur(0) };
const iconIn: TargetAndTransition = { opacity: 0, scale: 0.9, filter: blur(motionTokens.blur.subtle) };
const iconOut: TargetAndTransition = { ...iconIn, transition: { duration: motionTokens.duration.fast, ease: standard } };
const fadeIn: TargetAndTransition = { opacity: 0 };
const fadeOut: TargetAndTransition = { opacity: 0, transition: { duration: motionTokens.duration.instant } };
const iconEnter = {
  ...motionTokens.spring.snappy,
  opacity: { duration: motionTokens.duration.fast, ease: enter },
  filter: { duration: motionTokens.duration.fast, ease: enter },
};

/** Keeps exiting AnimatePresence crossfade snapshots out of the accessible heading/button name. */
function InlineEditTextLayer({
  layerKey,
  direction,
  reduced,
  children,
}: {
  layerKey: number;
  direction: number;
  reduced: boolean;
  children: string;
}) {
  const present = useIsPresent();
  return (
    <motion.span
      data-layer={layerKey}
      className={styles.text}
      aria-hidden={!present || undefined}
      custom={direction}
      variants={reduced ? textFade : textMotion}
      initial="enter"
      animate="rest"
      exit="exit"
    >
      {children}
    </motion.span>
  );
}

/** The tick draws itself from its short stroke, the way a hand would write it. */
function DrawnCheck({ reduced }: { reduced: boolean }) {
  return (
    <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <motion.path
        d="M4 12.5l5 5L20 6.5"
        initial={reduced ? false : { pathLength: 0, opacity: 0 }}
        animate={{ pathLength: 1, opacity: 1 }}
        transition={{
          pathLength: { duration: motionTokens.duration.standard, ease: enter, delay: 0.06 },
          opacity: { duration: 0.05, delay: 0.06 },
        }}
      />
    </svg>
  );
}

function Reveal({
  id,
  message,
  reduced,
}: {
  id: string;
  message: { key: string; tone: "error" | "failed"; node: ReactNode } | null;
  reduced: boolean;
}) {
  const inner = useRef<HTMLSpanElement>(null);
  const height = useMotionValue(0);
  useEffect(() => {
    const node = inner.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    let measured = false;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const next = entry.borderBoxSize?.[0]?.blockSize ?? node.offsetHeight;
      if (!measured || reduced) {
        measured = true;
        height.jump(next);
        return;
      }
      animate(height, next, motionTokens.spring.smooth);
    });
    observer.observe(node, { box: "border-box" });
    return () => {
      observer.disconnect();
      height.stop();
    };
  }, [height, reduced]);
  return (
    <motion.span className={styles.reveal} style={{ height }}>
      <span ref={inner} id={id} className={styles.revealInner} aria-live="polite">
        <AnimatePresence mode="popLayout" initial={false} custom={1}>
          {message && (
            <motion.span
              key={message.key}
              className={styles.message}
              data-tone={message.tone}
              custom={1}
              variants={reduced ? textFade : textMotion}
              initial="enter"
              animate="rest"
              exit="exit"
            >
              {message.node}
            </motion.span>
          )}
        </AnimatePresence>
      </span>
    </motion.span>
  );
}

type CaretDocument = Document & {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

export function InlineEdit({
  value,
  onSave,
  label,
  validate,
  placeholder = "",
  multiline = false,
  variant = "title",
  as: Tag = "span",
  testId,
  className,
}: InlineEditProps) {
  const reduced = useReduced();
  const ids = useId();
  const displayHintId = `${ids}-display`;
  const editHintId = `${ids}-edit`;
  const messageId = `${ids}-message`;
  const [committed, setCommitted] = useState(value);
  const [shown, setShown] = useState(value);
  const [seen, setSeen] = useState(value);
  const [layer, setLayer] = useState({ key: 0, direction: 1 });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [flash, setFlash] = useState<"on" | "off" | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const display = useRef<HTMLButtonElement>(null);
  const control = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const selection = useRef<number | "all" | null>(null);
  const focusDisplay = useRef(false);
  const saveRun = useRef(0);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const frame = useRef<HTMLSpanElement>(null);
  const box = useRef<HTMLSpanElement>(null);
  const frameWidth = useMotionValue<number | string>("100%");
  const boxHeight = useMotionValue<number | string>("auto");
  const size = useRef(0);
  const wasEditing = useRef(false);

  if (value !== seen) {
    setSeen(value);
    if (value !== committed) {
      setCommitted(value);
      if (!editing && phase !== "saving") {
        if (failed !== null) setFailed(null);
        if (error !== null) setError(null);
        if (value !== shown) {
          setShown(value);
          setLayer((current) => ({ key: current.key + 1, direction: 1 }));
        }
      }
    }
  }

  const layerText = editing ? draft : shown;
  const saving = phase === "saving";
  const later = (fn: () => void, ms: number) => {
    timers.current.push(setTimeout(fn, ms));
  };
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const naturalSize = () => {
    const node = display.current;
    return node ? parseFloat(getComputedStyle(node)[multiline ? "height" : "width"]) : 0;
  };

  const snap = (next: number) => {
    const field = control.current;
    if (multiline && field) {
      field.style.height = `${next}px`;
      field.scrollTop = 0;
    }
    const surface = multiline ? box.current : frame.current;
    if (surface) surface.style[multiline ? "height" : "width"] = `${next}px`;
    (multiline ? boxHeight : frameWidth).jump(next);
  };

  const onContentChangeRef = useRef(() => {});
  onContentChangeRef.current = () => {
    const next = naturalSize();
    const previous = size.current;
    const typing = editing && wasEditing.current;
    size.current = next;
    wasEditing.current = editing;
    if (!next) return;
    const field = control.current;
    if (multiline && field) {
      field.style.height = `${next}px`;
      field.scrollTop = 0;
    }
    const target = multiline ? boxHeight : frameWidth;
    if (!previous || reduced || typeof target.get() !== "number") {
      snap(next);
      return;
    }
    if (Math.abs(next - previous) < 0.1) return;
    animate(target, next, multiline ? motionTokens.spring.smooth : typing ? typingSpring : motionTokens.spring.morph);
  };
  useLayoutEffect(() => {
    onContentChangeRef.current();
  }, [layerText, editing, multiline, reduced]);

  const onResizeRef = useRef(() => {});
  onResizeRef.current = () => {
    const next = naturalSize();
    if (!next || Math.abs(next - size.current) < 0.1) return;
    size.current = next;
    snap(next);
  };
  useEffect(() => {
    const node = display.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => onResizeRef.current());
    observer.observe(node, { box: "border-box" });
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const field = control.current;
    if (editing && field && selection.current !== null) {
      const at = selection.current;
      selection.current = null;
      field.focus({ preventScroll: true });
      if (at === "all") field.select();
      else field.setSelectionRange(at, at);
    }
    if (!editing && focusDisplay.current) {
      focusDisplay.current = false;
      display.current?.focus({ preventScroll: true });
    }
  });

  function startEdit(at: number | "all", text = shown) {
    if (editing || saving) return;
    setDraft(text);
    setEditing(true);
    setError(null);
    setFailed(null);
    setFlash(null);
    if (phase !== "idle") setPhase("idle");
    selection.current = at;
  }

  function caretAt(x: number, y: number) {
    const node = display.current?.querySelector(`[data-layer="${layer.key}"]`)?.firstChild;
    if (!node || !shown) return shown.length;
    const doc = document as CaretDocument;
    const position = doc.caretPositionFromPoint?.(x, y);
    if (position) return position.offsetNode === node ? Math.min(position.offset, shown.length) : shown.length;
    const range = doc.caretRangeFromPoint?.(x, y);
    return range && range.startContainer === node ? Math.min(range.startOffset, shown.length) : shown.length;
  }

  function onDisplayClick(event: ReactMouseEvent<HTMLButtonElement>) {
    if (saving) return;
    startEdit(event.detail === 0 ? "all" : caretAt(event.clientX, event.clientY));
  }

  const clean = (text: string) => (multiline ? text.trim() : text.replace(/\s+/g, " ").trim());

  function submit(source: "key" | "button" | "blur") {
    const next = clean(draft);
    const problem = validate?.(next) || null;
    if (problem) {
      setError(problem);
      if (source !== "blur") control.current?.focus();
      return;
    }
    setEditing(false);
    setError(null);
    if (source !== "blur") focusDisplay.current = true;
    if (next !== draft) setLayer((current) => ({ key: current.key + 1, direction: 1 }));
    if (next === shown) return;
    const previous = committed;
    const run = ++saveRun.current;
    setShown(next);
    setPhase("saving");
    setAnnouncement(`Saving ${label.toLowerCase()}`);
    Promise.resolve()
      .then(() => onSave(next))
      .then(
        () => {
          if (run !== saveRun.current) return;
          setCommitted(next);
          setPhase("saved");
          setAnnouncement(`${label} saved`);
          later(() => setPhase((current) => (current === "saved" ? "idle" : current)), 1800);
        },
        () => {
          if (run !== saveRun.current) return;
          setShown(previous);
          setLayer((current) => ({ key: current.key + 1, direction: -1 }));
          setPhase("failed");
          setFailed(next);
          setFlash("on");
          setAnnouncement("");
          later(() => setFlash((current) => (current === "on" ? "off" : current)), 1400);
          later(() => setFlash((current) => (current === "off" ? null : current)), 2000);
        },
      );
  }

  function cancel() {
    setEditing(false);
    setError(null);
    focusDisplay.current = true;
    if (draft !== shown) setLayer((current) => ({ key: current.key + 1, direction: -1 }));
  }

  function retry() {
    if (!failed) return;
    startEdit(failed.length, failed);
  }

  function onChange(event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) {
    const next = event.target.value;
    setDraft(next);
    if (error) setError(validate?.(clean(next)) || null);
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancel();
      return;
    }
    if (event.key === "Enter" && !event.nativeEvent.isComposing && !(multiline && event.shiftKey)) {
      event.preventDefault();
      submit("key");
    }
  }

  function onBlur(event: ReactFocusEvent<HTMLDivElement>) {
    if (!editing) return;
    const next = event.relatedTarget as Node | null;
    if (next && root.current?.contains(next)) return;
    if (!next && !document.hasFocus()) return;
    submit("blur");
  }

  const noun = label.toLowerCase();
  const message = error
    ? {
        key: `error:${error}`,
        tone: "error" as const,
        node: (
          <>
            <WarningCircleIcon size={13} weight="duotone" className={styles.messageIcon} aria-hidden="true" data-icon-family="phosphor" />
            <span>{error}</span>
          </>
        ),
      }
    : failed && !editing
      ? {
          key: `failed:${failed}`,
          tone: "failed" as const,
          node: (
            <>
              <WarningCircleIcon size={13} weight="duotone" className={styles.messageIcon} aria-hidden="true" data-icon-family="phosphor" />
              <span>
                {`Couldn’t save ${noun}.`}{" "}
                <Button size="sm" variant="ghost" className={styles.retry} onClick={retry}>
                  Try again
                </Button>
              </span>
            </>
          ),
        }
      : null;

  const slot = editing ? "edit" : phase;
  const describedBy = (hint: string) => [hint, message ? messageId : null].filter(Boolean).join(" ");
  const fieldProps = {
    className: styles.control,
    value: draft,
    onChange,
    onKeyDown,
    placeholder,
    "aria-label": label,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": describedBy(editHintId),
    autoComplete: "off",
    spellCheck: variant === "body",
  };

  return (
    <div
      ref={root}
      className={[styles.root, className].filter(Boolean).join(" ")}
      data-variant={variant}
      data-multiline={multiline || undefined}
      data-editing={editing || undefined}
      data-phase={phase}
      data-invalid={error ? "" : undefined}
      data-flash={flash ?? undefined}
      data-testid={testId}
      onBlur={onBlur}
    >
      <Tag className={styles.line}>
        <motion.span ref={box} className={styles.box} style={multiline ? { height: boxHeight } : undefined}>
          <button
            ref={display}
            type="button"
            className={styles.display}
            onClick={onDisplayClick}
            tabIndex={editing ? -1 : undefined}
            aria-label={shown ? undefined : `${label}: ${placeholder}`}
            aria-describedby={describedBy(displayHintId)}
            aria-disabled={saving || undefined}
            data-testid={testId ? `${testId}-trigger` : undefined}
          >
            <span className={styles.layer} data-empty={layerText ? undefined : ""}>
              <AnimatePresence mode="popLayout" initial={false} custom={layer.direction}>
                <InlineEditTextLayer
                  key={layer.key}
                  layerKey={layer.key}
                  direction={layer.direction}
                  reduced={reduced}
                >
                  {(layerText || placeholder || "\u200b") + (multiline && editing ? "\u200b" : "")}
                </InlineEditTextLayer>
              </AnimatePresence>
            </span>
          </button>
          {editing &&
            (multiline ? (
              <textarea
                ref={(node) => {
                  control.current = node;
                }}
                {...fieldProps}
                rows={1}
                enterKeyHint="done"
                data-testid={testId ? `${testId}-input` : undefined}
              />
            ) : (
              <input
                ref={(node) => {
                  control.current = node;
                }}
                {...fieldProps}
                type="text"
                enterKeyHint="done"
                data-testid={testId ? `${testId}-input` : undefined}
              />
            ))}
          <motion.span ref={frame} className={styles.frame} style={multiline ? undefined : { width: frameWidth }}>
            <span className={styles.slot}>
              <AnimatePresence initial={false}>
                <motion.span
                  key={slot}
                  className={styles.slotItem}
                  initial={reduced ? fadeIn : iconIn}
                  animate={rest}
                  exit={reduced ? fadeOut : iconOut}
                  transition={reduced ? { duration: motionTokens.duration.fast } : iconEnter}
                >
                  {slot === "edit" ? (
                    <span className={styles.actions}>
                      <Button
                        size="sm"
                        variant="primary"
                        className={styles.save}
                        aria-label={`Save ${noun}`}
                        onPointerDown={(event) => event.preventDefault()}
                        onClick={() => submit("button")}
                      >
                        <CheckIcon size={14} weight="bold" aria-hidden="true" data-icon-family="phosphor" />
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        className={styles.cancel}
                        aria-label="Cancel editing"
                        onPointerDown={(event) => event.preventDefault()}
                        onClick={cancel}
                      >
                        <XIcon size={14} weight="bold" aria-hidden="true" data-icon-family="phosphor" />
                      </Button>
                    </span>
                  ) : slot === "saving" ? (
                    <span className={styles.spinner} aria-hidden="true" />
                  ) : slot === "saved" ? (
                    <span className={styles.saved} aria-hidden="true" data-testid={testId ? `${testId}-saved` : undefined}>
                      <DrawnCheck reduced={reduced} />
                    </span>
                  ) : slot === "failed" ? (
                    <WarningCircleIcon size={15} weight="duotone" className={styles.failedIcon} aria-hidden="true" data-icon-family="phosphor" />
                  ) : (
                    <Button
                      variant="ghost"
                      size="sm"
                      className={styles.pencil}
                      aria-label={`Edit ${noun}`}
                      tabIndex={-1}
                      onClick={() => startEdit(shown.length)}
                    >
                      <PencilSimpleIcon size={13} aria-hidden="true" data-icon-family="phosphor" />
                    </Button>
                  )}
                </motion.span>
              </AnimatePresence>
            </span>
          </motion.span>
        </motion.span>
      </Tag>
      <Reveal id={messageId} message={message} reduced={reduced} />
      <span id={displayHintId} className={styles.srOnly}>
        Activate to edit.
      </span>
      <span id={editHintId} className={styles.srOnly}>
        {multiline ? "Enter saves, Shift+Enter adds a line break, Escape cancels." : "Enter saves, Escape cancels."}
      </span>
      <span className={styles.srOnly} role="status">
        {announcement}
      </span>
    </div>
  );
}

export default InlineEdit;
