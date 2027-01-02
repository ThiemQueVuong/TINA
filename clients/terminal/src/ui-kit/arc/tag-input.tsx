"use client";
/** Official @uiarc/tag-input (https://uiarc.dev/r/tag-input.json)
 *  Adapted minimally for TINA: XIcon from @phosphor-icons/react/ssr, tokens bridged via arcTokens.css,
 *  safe CSS.escape for JSDOM, plus optional compact/hideLabel/disabled/suggestions props for Record Panel. */

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import { AnimatePresence, motion, useAnimate, useReducedMotion } from "motion/react";
import { XIcon } from "@phosphor-icons/react/ssr";
import { motionTokensV2 as motionTokens } from "./motion-tokens";
import "./arcTokens.css";
import styles from "./tag-input.module.css";

export interface TagInputProps {
  label: string;
  value?: string[];
  defaultValue?: string[];
  onValueChange?: (value: string[]) => void;
  placeholder?: string;
  description?: string;
  id?: string;
  /** Hide visible <label> when an external label (e.g., <dt>Tags</dt>) already names the field. */
  hideLabel?: boolean;
  /** Compact inline styling suitable for property drawers. */
  compact?: boolean;
  disabled?: boolean;
  /** Optional existing tags for instant 1-click / keyboard autocomplete. */
  suggestions?: readonly string[];
  inputTestId?: string;
  removeTestIdPrefix?: string;
  className?: string;
}

function escapeAttr(val: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(val);
  }
  return val.replace(/["\\]/g, "\\$&");
}

/** Changed words rise in and unblur while unchanged words hold still. Assistive tech reads the plain copy. */
function MotionText({ text }: { text: string }) {
  const reduced = useReducedMotion();
  const words = text.split(" ");
  return (
    <>
      <span className={styles.srOnly}>{text}</span>
      <span className={styles.words} aria-hidden="true">
        <AnimatePresence initial={false} mode="popLayout">
          {words.map((word, index) => (
            <motion.span
              key={`${index}:${word}`}
              className={styles.word}
              initial={reduced ? { opacity: 0 } : { opacity: 0, y: "0.35em", filter: `blur(${motionTokens.blur.soft}px)` }}
              animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
              exit={
                reduced
                  ? { opacity: 0, transition: { duration: 0 } }
                  : {
                      opacity: 0,
                      y: "-0.35em",
                      filter: `blur(${motionTokens.blur.subtle}px)`,
                      transition: { duration: motionTokens.duration.instant, ease: [...motionTokens.ease.standard] },
                    }
              }
              transition={
                reduced
                  ? { duration: 0 }
                  : { duration: motionTokens.duration.standard, ease: [...motionTokens.ease.enter] }
              }
            >
              {index < words.length - 1 ? `${word} ` : word}
            </motion.span>
          ))}
        </AnimatePresence>
      </span>
    </>
  );
}

/** Helper copy: the row opens its height on a spring, then the words settle in. */
function FieldMessage({ id, text, className }: { id?: string; text?: string; className?: string }) {
  return (
    <AnimatePresence initial={false}>
      {text ? <MessageRow key="message" id={id} text={text} className={className} /> : null}
    </AnimatePresence>
  );
}

/** The row tracks the measured copy, so a longer message that wraps opens its next line instead of snapping. */
function MessageRow({ id, text, className }: { id?: string; text: string; className?: string }) {
  const reduced = useReducedMotion();
  const copyRef = useRef<HTMLSpanElement>(null);
  const [height, setHeight] = useState<number | "auto">("auto");
  useEffect(() => {
    const node = copyRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) =>
      setHeight(entry?.borderBoxSize?.[0]?.blockSize ?? node.offsetHeight),
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return (
    <motion.span
      className={styles.messageSlot}
      initial={reduced ? false : { height: 0, opacity: 0 }}
      animate={{ height, opacity: 1 }}
      exit={{
        height: 0,
        opacity: 0,
        transition: reduced
          ? { duration: 0 }
          : { height: motionTokens.spring.smooth, opacity: { duration: motionTokens.duration.instant } },
      }}
      transition={
        reduced
          ? { duration: 0 }
          : { height: motionTokens.spring.smooth, opacity: { duration: motionTokens.duration.fast } }
      }
    >
      <motion.span
        ref={copyRef}
        id={id}
        className={className}
        initial={reduced ? false : { y: "0.35em", filter: `blur(${motionTokens.blur.soft}px)` }}
        animate={{ y: 0, filter: "blur(0px)" }}
        transition={{ duration: reduced ? 0 : motionTokens.duration.standard, ease: [...motionTokens.ease.enter] }}
      >
        <MotionText text={text} />
      </motion.span>
    </motion.span>
  );
}

/**
 * Tags keep the field still: a new tag blurs in where its text was typed while the caret glides aside, a removed tag
 * leaves its slot and the rest glide in, and the shell follows wrapped rows on a spring. Backspace or the arrow keys
 * pick a tag first, a ring glides to it, and the next Backspace removes it.
 */
export function TagInput({
  label,
  value,
  defaultValue = [],
  onValueChange,
  placeholder = "Add a tag",
  description,
  id,
  hideLabel = false,
  compact = false,
  disabled = false,
  suggestions = [],
  inputTestId,
  removeTestIdPrefix,
  className,
}: TagInputProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const hintId = description ? `${inputId}-description` : undefined;
  const [internal, setInternal] = useState(defaultValue);
  const [draft, setDraft] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [suggestIndex, setSuggestIndex] = useState(-1);
  const [notice, setNotice] = useState("");
  const reduced = useReducedMotion();
  const [duplicate, setDuplicate] = useState<string | null>(null);
  const [scope, animate] = useAnimate<HTMLDivElement>();
  const contentRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const ringRef = useRef<HTMLSpanElement>(null);
  const ringAt = useRef("");
  const [height, setHeight] = useState<number | "auto">("auto");
  const tags = value ?? internal;
  const active = picked !== null && tags.includes(picked) ? picked : null;

  const filteredSuggestions = useMemo(() => {
    if (disabled || suggestions.length === 0) return [];
    const existingLower = new Set(tags.map((t) => t.toLowerCase()));
    const q = draft.trim().toLowerCase();
    return suggestions
      .filter((s) => {
        const clean = s.trim();
        if (!clean || existingLower.has(clean.toLowerCase())) return false;
        return q ? clean.toLowerCase().includes(q) : true;
      })
      .slice(0, 6);
  }, [disabled, suggestions, tags, draft]);

  const showSuggestions = focused && !disabled && filteredSuggestions.length > 0;

  useEffect(() => {
    setSuggestIndex(-1);
  }, [draft, filteredSuggestions.length]);

  useEffect(() => {
    const node = contentRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setHeight(node.offsetHeight));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // The ring measures the picked tag's resting box, glides between picks, and fades in place when the pick clears.
  useLayoutEffect(() => {
    const ring = ringRef.current;
    const node =
      active === null
        ? null
        : contentRef.current?.querySelector<HTMLElement>(`[data-tag="${escapeAttr(active)}"]`);
    if (!ring) return;
    if (!node) {
      if (ringAt.current) {
        animate(ring, reduced ? { opacity: 0 } : { opacity: 0, scale: 0.9 }, {
          duration: reduced ? 0 : motionTokens.duration.instant,
          ease: [...motionTokens.ease.standard],
        });
      }
      ringAt.current = "";
      return;
    }
    const box = { x: node.offsetLeft, y: node.offsetTop, width: node.offsetWidth, height: node.offsetHeight };
    const at = Object.values(box).join(" ");
    if (at === ringAt.current) return;
    if (!reduced && (ringAt.current || Number(getComputedStyle(ring).opacity) > 0.02)) {
      animate(ring, { ...box, opacity: 1, scale: 1 }, { ...motionTokens.spring.morph, opacity: { duration: motionTokens.duration.fast } });
    } else {
      animate(
        ring,
        { ...box, opacity: [0, 1], scale: [reduced ? 1 : 0.9, 1] },
        reduced ? { duration: 0 } : { duration: 0, opacity: { duration: motionTokens.duration.fast }, scale: motionTokens.spring.snappy },
      );
    }
    ringAt.current = at;
  });

  function say(message: string) {
    setNotice((previous) => (previous === message ? `${message}\u00a0` : message));
  }
  function update(next: string[]) {
    if (value === undefined) setInternal(next);
    onValueChange?.(next);
  }
  function pick(tag: string | null) {
    setPicked(tag);
    if (tag !== null) say(`${tag} selected. Press Backspace to remove it.`);
  }
  function add(rawTag?: string) {
    if (disabled) return;
    const tag = (rawTag ?? draft).replace(/,/g, "").trim();
    if (!tag) return;
    const existing = tags.find((item) => item.toLowerCase() === tag.toLowerCase());
    if (existing) {
      setDuplicate(existing);
      say(`${existing} is already added`);
      return;
    }
    update([...tags, tag]);
    setDraft("");
    setPicked(null);
    setDuplicate(null);
    say(`Added ${tag}`);
  }
  function remove(tag: string) {
    if (disabled) return;
    update(tags.filter((item) => item !== tag));
    setPicked(null);
    say(`Removed ${tag}`);
    inputRef.current?.focus();
  }
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (disabled || event.nativeEvent.isComposing || event.keyCode === 229) return;
    const { key, currentTarget: input } = event;
    const atStart = input.selectionStart === 0 && input.selectionEnd === 0;
    const index = active === null ? tags.length : tags.indexOf(active);
    let handled = true;
    if (showSuggestions && key === "ArrowDown") {
      setSuggestIndex((i) => (i + 1) % filteredSuggestions.length);
    } else if (showSuggestions && key === "ArrowUp") {
      setSuggestIndex((i) => (i <= 0 ? filteredSuggestions.length - 1 : i - 1));
    } else if (key === "Enter" || key === ",") {
      if (key === "Enter" && showSuggestions && suggestIndex >= 0 && filteredSuggestions[suggestIndex]) {
        add(filteredSuggestions[suggestIndex]);
      } else {
        add();
      }
    } else if ((key === "Backspace" || key === "Delete") && active !== null) {
      remove(active);
    } else if (key === "Backspace" && atStart && tags.length) {
      pick(tags[tags.length - 1]!);
    } else if (key === "ArrowLeft" && (atStart || active !== null) && index > 0) {
      pick(tags[index - 1]!);
    } else if (key === "ArrowRight" && active !== null) {
      pick(tags[index + 1] ?? null);
    } else if (key === "Escape") {
      if (active !== null) {
        pick(null);
      } else if (draft) {
        setDraft("");
      } else {
        setFocused(false);
        input.blur();
      }
      event.stopPropagation();
    } else {
      handled = false;
    }
    if (handled) event.preventDefault();
  }

  function onTagPointer(event: MouseEvent<HTMLElement>, tag?: string) {
    if (disabled) return;
    if ((event.target as HTMLElement).closest("button")) return;
    if (!tag) {
      event.preventDefault();
      return;
    }
    pick(active === tag ? null : tag);
    inputRef.current?.focus();
  }

  const move = reduced ? { duration: 0 } : motionTokens.spring.morph;
  const glide = reduced ? { duration: 0 } : motionTokens.spring.smooth;

  return (
    <div
      className={[styles.field, compact ? styles.compact : "", className].filter(Boolean).join(" ")}
      data-editing={focused ? "true" : undefined}
    >
      {!hideLabel && <label htmlFor={inputId}>{label}</label>}
      <motion.div
        ref={scope}
        className={styles.control}
        data-disabled={disabled ? "true" : undefined}
        initial={false}
        animate={{ height }}
        transition={glide}
      >
        <div
          ref={contentRef}
          className={styles.content}
          onClick={(event) => {
            if (!disabled && event.target === event.currentTarget) inputRef.current?.focus();
          }}
        >
          <span ref={ringRef} className={styles.ring} aria-hidden="true" />
          <AnimatePresence initial={false}>
            {!draft && !tags.length && (
              <motion.span
                key="placeholder"
                className={styles.placeholder}
                aria-hidden="true"
                initial={reduced ? { opacity: 0 } : { opacity: 0, y: "0.3em", filter: `blur(${motionTokens.blur.soft}px)` }}
                animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
                exit={{ opacity: 0, transition: { duration: 0 } }}
                transition={
                  reduced
                    ? { duration: 0 }
                    : { duration: motionTokens.duration.standard, ease: [...motionTokens.ease.enter] }
                }
              >
                {placeholder}
              </motion.span>
            )}
          </AnimatePresence>
          <AnimatePresence initial={false} mode="popLayout">
            {tags.map((tag) => (
              <motion.span
                layout={reduced ? false : "position"}
                className={styles.tag}
                key={tag}
                data-tag={tag}
                data-duplicate={tag === duplicate || undefined}
                data-picked={tag === active || undefined}
                onMouseDown={(event) => onTagPointer(event)}
                onClick={(event) => onTagPointer(event, tag)}
                initial={
                  reduced ? { opacity: 0 } : { opacity: 0, scale: 0.9, filter: `blur(${motionTokens.blur.soft}px)` }
                }
                animate={{ opacity: 1, scale: 1, filter: "blur(0px)", transitionEnd: { filter: "none" } }}
                exit={
                  reduced
                    ? { opacity: 0, transition: { duration: 0 } }
                    : {
                        opacity: 0,
                        scale: 0.9,
                        filter: `blur(${motionTokens.blur.subtle}px)`,
                        transition: { duration: motionTokens.duration.instant, ease: [...motionTokens.ease.standard] },
                      }
                }
                transition={
                  reduced
                    ? { duration: 0 }
                    : {
                        ...motionTokens.spring.morph,
                        layout: move,
                        opacity: { duration: motionTokens.duration.fast, ease: [...motionTokens.ease.enter] },
                        filter: { duration: motionTokens.duration.standard, ease: [...motionTokens.ease.enter] },
                      }
                }
              >
                <span className={styles.tagLabel}>{tag}</span>
                {!disabled && (
                  <button
                    type="button"
                    onClick={() => remove(tag)}
                    aria-label={`Remove tag ${tag}`}
                    data-testid={removeTestIdPrefix ? `${removeTestIdPrefix}${tag}` : undefined}
                  >
                    <XIcon size={compact ? 11 : 13} weight="bold" aria-hidden="true" />
                  </button>
                )}
              </motion.span>
            ))}
          </AnimatePresence>
          {!disabled && (
            <motion.input
              layout={reduced ? false : "position"}
              transition={{ layout: move }}
              ref={inputRef}
              id={inputId}
              value={draft}
              aria-label={hideLabel ? label : undefined}
              data-testid={inputTestId}
              onFocus={() => setFocused(true)}
              onChange={(event) => {
                setDuplicate(null);
                setDraft(event.currentTarget.value);
                setPicked(null);
              }}
              onKeyDown={onKeyDown}
              onBlur={() => {
                add();
                setPicked(null);
                setDuplicate(null);
                setFocused(false);
              }}
              placeholder={tags.length ? "" : placeholder}
              aria-describedby={hintId}
            />
          )}
        </div>
      </motion.div>

      {showSuggestions && (
        <div
          className={styles.suggestions}
          role="listbox"
          aria-label="Suggested tags"
          data-testid="okf-tag-suggestions"
        >
          <div className={styles.suggestionHeader}>Existing tags</div>
          {filteredSuggestions.map((tag, idx) => (
            <button
              key={tag}
              type="button"
              role="option"
              aria-selected={idx === suggestIndex}
              className={[styles.suggestionItem, idx === suggestIndex ? styles.suggestionItemActive : ""]
                .filter(Boolean)
                .join(" ")}
              onMouseDown={(e) => {
                e.preventDefault();
              }}
              onClick={() => add(tag)}
              data-testid={`okf-tag-suggest-${tag}`}
            >
              <span>#{tag}</span>
              <span className={styles.suggestionHint}>Add</span>
            </button>
          ))}
        </div>
      )}

      <span className={styles.srOnly} aria-live="polite">
        {notice}
      </span>
      <FieldMessage id={hintId} text={description} className={styles.hint} />
    </div>
  );
}

export default TagInput;
