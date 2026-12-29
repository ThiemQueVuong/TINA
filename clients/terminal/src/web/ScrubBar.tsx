"use client";
/** ScrubBar — Composable audio timeline scrubbing primitives inspired by ElevenLabs UI Scrub Bar
 *  (ScrubBarContainer, ScrubBarTrack, ScrubBarProgress, ScrubBarThumb, ScrubBarTimeLabel).
 *  Supports pointer drag scrubbing, hover fill preview, clamped hover tooltips, keyboard ±5s/±15s
 *  and Home/End navigation, and full screen-reader slider semantics. */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import styles from "./scrubBar.module.css";

export function formatScrubTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const totalSec = Math.floor(seconds);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export interface ScrubBarHoverInfo {
  pct: number;
  seconds: number;
}

export interface ScrubBarRange {
  startPct: number;
  endPct: number;
}

interface ScrubBarContextValue {
  duration: number;
  value: number;
  displayValue: number;
  progressPct: number;
  bufferedPct: number;
  bufferedRanges?: ReadonlyArray<ScrubBarRange>;
  disabled: boolean;
  scrubbing: boolean;
  hover: ScrubBarHoverInfo | null;
  ariaLabel: string;
  showTooltip: boolean;
  tooltipTestId?: string;
  renderTooltip?: (info: ScrubBarHoverInfo) => ReactNode;
  onScrub?: (seconds: number) => void;
  onScrubStart?: () => void;
  onScrubEnd?: (seconds: number) => void;
  setScrubbing: (next: boolean) => void;
  setDragValue: (next: number | null) => void;
  setHover: (next: ScrubBarHoverInfo | null) => void;
}

const ScrubBarContext = createContext<ScrubBarContextValue | null>(null);

export function useScrubBarContext(): ScrubBarContextValue {
  const ctx = useContext(ScrubBarContext);
  if (!ctx) {
    throw new Error("ScrubBar sub-components must be used inside <ScrubBarContainer>.");
  }
  return ctx;
}

export function ScrubBarContainer({
  duration,
  value,
  bufferedPct = 0,
  bufferedRanges,
  disabled = false,
  ariaLabel = "Seek audio",
  showTooltip = true,
  tooltipTestId,
  renderTooltip,
  onScrub,
  onScrubStart,
  onScrubEnd,
  className,
  children,
}: {
  duration: number;
  value: number;
  bufferedPct?: number;
  bufferedRanges?: ReadonlyArray<ScrubBarRange>;
  disabled?: boolean;
  ariaLabel?: string;
  showTooltip?: boolean;
  tooltipTestId?: string;
  renderTooltip?: (info: ScrubBarHoverInfo) => ReactNode;
  onScrub?: (seconds: number) => void;
  onScrubStart?: () => void;
  onScrubEnd?: (seconds: number) => void;
  className?: string;
  children: ReactNode;
}) {
  const [scrubbing, setScrubbing] = useState(false);
  const [dragValue, setDragValue] = useState<number | null>(null);
  const [hover, setHover] = useState<ScrubBarHoverInfo | null>(null);

  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const safeValue = Number.isFinite(value) && value >= 0 ? value : 0;
  const displayValue = scrubbing && dragValue !== null ? dragValue : safeValue;
  const progressPct =
    safeDuration > 0 ? Math.min(100, Math.max(0, (displayValue / safeDuration) * 100)) : 0;
  const safeBufferedPct = Number.isFinite(bufferedPct) ? Math.min(100, Math.max(0, bufferedPct)) : 0;

  const ctx = useMemo<ScrubBarContextValue>(
    () => ({
      duration: safeDuration,
      value: safeValue,
      displayValue,
      progressPct,
      bufferedPct: safeBufferedPct,
      bufferedRanges,
      disabled: disabled || safeDuration <= 0,
      scrubbing,
      hover,
      ariaLabel,
      showTooltip,
      tooltipTestId,
      renderTooltip,
      onScrub,
      onScrubStart,
      onScrubEnd,
      setScrubbing,
      setDragValue,
      setHover,
    }),
    [
      ariaLabel,
      bufferedRanges,
      disabled,
      displayValue,
      hover,
      onScrub,
      onScrubEnd,
      onScrubStart,
      progressPct,
      renderTooltip,
      safeBufferedPct,
      safeDuration,
      safeValue,
      scrubbing,
      showTooltip,
      tooltipTestId,
    ],
  );

  return (
    <ScrubBarContext.Provider value={ctx}>
      <div
        className={className ? `${styles.container} ${className}` : styles.container}
        data-scrubbing={scrubbing ? "true" : undefined}
        data-disabled={ctx.disabled ? "true" : undefined}
      >
        {children}
      </div>
    </ScrubBarContext.Provider>
  );
}

export function ScrubBarTrack({
  variant = "inline",
  className,
  trackClassName,
  overlay,
  children,
}: {
  variant?: "inline" | "docked";
  className?: string;
  trackClassName?: string;
  /** Optional markers layer rendered over the track (e.g. sentiment markers). */
  overlay?: ReactNode;
  children: ReactNode;
}) {
  const {
    duration,
    displayValue,
    bufferedPct,
    bufferedRanges,
    disabled,
    scrubbing,
    hover,
    ariaLabel,
    showTooltip,
    tooltipTestId,
    renderTooltip,
    onScrub,
    onScrubStart,
    onScrubEnd,
    setScrubbing,
    setDragValue,
    setHover,
  } = useScrubBarContext();
  const wrapRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const lastDragSecRef = useRef(displayValue);

  useEffect(() => {
    if (!disabled) return;
    draggingRef.current = false;
    setScrubbing(false);
    setDragValue(null);
    setHover(null);
  }, [disabled, setDragValue, setHover, setScrubbing]);

  const computeFromClientX = useCallback(
    (clientX: number): ScrubBarHoverInfo | null => {
      const rect = wrapRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || duration <= 0) return null;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      return { pct: ratio * 100, seconds: ratio * duration };
    },
    [duration],
  );

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    const info = computeFromClientX(event.clientX);
    if (!info) return;
    setHover(info);
    if (draggingRef.current) {
      lastDragSecRef.current = info.seconds;
      setDragValue(info.seconds);
      onScrub?.(info.seconds);
    }
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0) return;
    const info = computeFromClientX(event.clientX);
    if (!info) return;
    draggingRef.current = true;
    lastDragSecRef.current = info.seconds;
    setScrubbing(true);
    setDragValue(info.seconds);
    setHover(info);
    onScrubStart?.();
    onScrub?.(info.seconds);
    if (typeof event.currentTarget.setPointerCapture === "function") {
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        /* jsdom / synthetic pointer events do not support pointer capture */
      }
    }
  };

  const finishDrag = (event: PointerEvent<HTMLDivElement>, clearHover: boolean) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    const info = computeFromClientX(event.clientX);
    const finalSec = info ? info.seconds : lastDragSecRef.current;
    setScrubbing(false);
    setDragValue(null);
    if (clearHover) setHover(null);
    onScrubEnd?.(finalSec);
    if (typeof event.currentTarget.releasePointerCapture === "function") {
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        /* ignore if not captured */
      }
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (disabled || duration <= 0) return;
    let next: number | null = null;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      next = Math.max(0, displayValue - 5);
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      next = Math.min(duration, displayValue + 5);
    } else if (event.key === "PageDown") {
      next = Math.max(0, displayValue - 15);
    } else if (event.key === "PageUp") {
      next = Math.min(duration, displayValue + 15);
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = duration;
    }
    if (next === null) return;
    event.preventDefault();
    onScrub?.(next);
    onScrubEnd?.(next);
  };

  const activeTooltip = showTooltip && !disabled ? hover : null;
  const tooltipStyle = activeTooltip
    ? activeTooltip.pct <= 15
      ? { left: "8px", transform: "none" }
      : activeTooltip.pct >= 85
        ? { right: "8px", left: "auto", transform: "none" }
        : { left: `${activeTooltip.pct.toFixed(2)}%`, transform: "translateX(-50%)" }
    : undefined;

  const wrapClasses = [
    styles.trackWrap,
    variant === "docked" ? styles.trackWrapDocked : styles.trackWrapInline,
    className,
  ]
    .filter(Boolean)
    .join(" ");

  const railClasses = [
    styles.track,
    variant === "docked" ? styles.trackDocked : styles.trackInline,
    trackClassName,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      ref={wrapRef}
      className={wrapClasses}
      data-scrubbing={scrubbing ? "true" : undefined}
      onPointerMove={handlePointerMove}
      onPointerDown={handlePointerDown}
      onPointerUp={(e) => finishDrag(e, false)}
      onPointerCancel={(e) => finishDrag(e, true)}
      onPointerLeave={() => {
        if (!draggingRef.current) setHover(null);
      }}
    >
      {activeTooltip && (
        <div
          className={styles.tooltip}
          style={tooltipStyle}
          aria-hidden="true"
          data-testid={tooltipTestId}
        >
          {renderTooltip ? renderTooltip(activeTooltip) : <b>{formatScrubTime(activeTooltip.seconds)}</b>}
        </div>
      )}
      <div className={railClasses} aria-hidden="true">
        {bufferedRanges !== undefined
          ? bufferedRanges.map((range, idx) => (
              <span
                key={idx}
                data-buffered-range=""
                className={styles.buffered}
                style={{
                  left: `${range.startPct}%`,
                  width: `${Math.max(0, range.endPct - range.startPct)}%`,
                }}
              />
            ))
          : bufferedPct > 0 && (
              <span className={styles.buffered} style={{ width: `${bufferedPct}%` }} />
            )}
        {hover && !disabled && (
          <span className={styles.hoverFill} style={{ width: `${hover.pct}%` }} />
        )}
        {children}
      </div>
      {overlay}
      <input
        className={styles.rangeInput}
        type="range"
        min={0}
        max={duration || 1}
        step={0.1}
        value={Math.min(displayValue, duration || displayValue)}
        aria-label={ariaLabel}
        aria-valuetext={`${formatScrubTime(displayValue)} of ${formatScrubTime(duration)}`}
        disabled={disabled}
        onChange={(e) => {
          if (draggingRef.current) return;
          onScrub?.(Number(e.currentTarget.value));
        }}
        onKeyDown={handleKeyDown}
        onBlur={() => {
          if (!draggingRef.current) setHover(null);
        }}
      />
    </div>
  );
}

export function ScrubBarProgress({ className }: { className?: string }) {
  const { progressPct } = useScrubBarContext();
  return (
    <span
      className={className ? `${styles.progress} ${className}` : styles.progress}
      style={{ width: `${progressPct}%` }}
    />
  );
}

export function ScrubBarThumb({
  alwaysVisible = false,
  className,
}: {
  alwaysVisible?: boolean;
  className?: string;
}) {
  const { progressPct, disabled, scrubbing } = useScrubBarContext();
  if (disabled) return null;
  return (
    <span
      aria-hidden="true"
      className={[
        styles.handle,
        alwaysVisible ? styles.handleVisible : "",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      data-scrubbing={scrubbing ? "true" : undefined}
      style={{ left: `${progressPct}%` }}
    />
  );
}

export function ScrubBarTimeLabel({
  time,
  remaining = false,
  className,
}: {
  time: number;
  remaining?: boolean;
  className?: string;
}) {
  return (
    <span className={className ? `${styles.timeLabel} ${className}` : styles.timeLabel}>
      {remaining && time > 0 ? `-${formatScrubTime(time)}` : formatScrubTime(time)}
    </span>
  );
}
