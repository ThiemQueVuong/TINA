"use client";
/** OkfResizeHandle — Accessible, 60fps pointer & keyboard pane splitter for Knowledge panels
 *  (Objects Sidebar, Docked Record Panel, Ask Tina Drawer, and Page Context Rail).
 *  Persists per-panel widths in localStorage and resets cleanly on double-click or Enter/0. */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import styles from "./okfObjectWorkspace.module.css";

export type OkfPanelId = "sidebar" | "drawer" | "copilot" | "outline";

export interface OkfPanelBounds {
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
}

export const OKF_PANEL_BOUNDS: Readonly<Record<OkfPanelId, OkfPanelBounds>> = {
  sidebar: { defaultWidth: 216, minWidth: 176, maxWidth: 340 },
  drawer: { defaultWidth: 380, minWidth: 300, maxWidth: 660 },
  copilot: { defaultWidth: 380, minWidth: 320, maxWidth: 640 },
  outline: { defaultWidth: 244, minWidth: 196, maxWidth: 360 },
};

const PANEL_WIDTHS_STORAGE_KEY = "tina.okf.panelWidths.v1";
const PANEL_SHARES_STORAGE_KEY = "tina.okf.panelShares.v1";
const KEY_STEP = 16;
const KEY_STEP_LARGE = 48;

export function readOkfSplitShare(key: string, defaultShare: number, minShare = 10, maxShare = 45): number {
  if (typeof window === "undefined") return defaultShare;
  try {
    const raw = window.localStorage.getItem(PANEL_SHARES_STORAGE_KEY);
    if (!raw) return defaultShare;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const val = parsed?.[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return Math.min(maxShare, Math.max(minShare, val));
    }
  } catch {
    // Ignore storage errors.
  }
  return defaultShare;
}

export function writeOkfSplitShare(key: string, share: number): void {
  if (typeof window === "undefined" || !Number.isFinite(share)) return;
  let parsed: Record<string, number> = {};
  try {
    const raw = window.localStorage.getItem(PANEL_SHARES_STORAGE_KEY);
    const candidate = raw ? (JSON.parse(raw) as unknown) : {};
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, number>;
    }
  } catch {
    parsed = {};
  }
  try {
    parsed[key] = Math.round(share * 100) / 100;
    window.localStorage.setItem(PANEL_SHARES_STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

export function clampPanelWidth(width: number, minWidth: number, maxWidth: number): number {
  const safeMin = Math.min(minWidth, maxWidth);
  const safeMax = Math.max(minWidth, maxWidth);
  if (!Number.isFinite(width)) return safeMin;
  return Math.round(Math.min(safeMax, Math.max(safeMin, width)));
}

function readAllPanelWidths(): Partial<Record<OkfPanelId, number>> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(PANEL_WIDTHS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    return parsed as Partial<Record<OkfPanelId, number>>;
  } catch {
    return {};
  }
}

export function readOkfPanelWidth(panelId: OkfPanelId): number {
  const bounds = OKF_PANEL_BOUNDS[panelId];
  const stored = readAllPanelWidths()[panelId];
  if (typeof stored === "number" && Number.isFinite(stored)) {
    return clampPanelWidth(stored, bounds.minWidth, bounds.maxWidth);
  }
  return bounds.defaultWidth;
}

export function writeOkfPanelWidth(panelId: OkfPanelId, width: number): void {
  if (typeof window === "undefined") return;
  const bounds = OKF_PANEL_BOUNDS[panelId];
  const clamped = clampPanelWidth(width, bounds.minWidth, bounds.maxWidth);
  try {
    const all = readAllPanelWidths();
    all[panelId] = clamped;
    window.localStorage.setItem(PANEL_WIDTHS_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

export function clearOkfPanelWidth(panelId: OkfPanelId): void {
  if (typeof window === "undefined") return;
  try {
    const all = readAllPanelWidths();
    delete all[panelId];
    if (Object.keys(all).length === 0) {
      window.localStorage.removeItem(PANEL_WIDTHS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(PANEL_WIDTHS_STORAGE_KEY, JSON.stringify(all));
    }
  } catch {
    // Ignore storage errors.
  }
}

export interface UseResizablePanelOptions {
  minWidth?: number;
  maxWidth?: number;
  defaultWidth?: number;
}

export function useResizablePanel(panelId: OkfPanelId, opts?: UseResizablePanelOptions) {
  const bounds = OKF_PANEL_BOUNDS[panelId];
  const minWidth = opts?.minWidth ?? bounds.minWidth;
  const maxWidth = Math.max(minWidth, opts?.maxWidth ?? bounds.maxWidth);
  const defaultWidth = clampPanelWidth(opts?.defaultWidth ?? bounds.defaultWidth, minWidth, maxWidth);

  const [width, setWidthState] = useState<number>(() =>
    clampPanelWidth(readOkfPanelWidth(panelId), minWidth, maxWidth),
  );
  const [isResizing, setIsResizing] = useState(false);

  // Keep current width clamped whenever dynamic maxWidth shrinks (e.g. viewport resize)
  const effectiveWidth = clampPanelWidth(width, minWidth, maxWidth);

  const handleResize = useCallback(
    (nextWidth: number) => {
      setWidthState(clampPanelWidth(nextWidth, minWidth, maxWidth));
    },
    [minWidth, maxWidth],
  );

  const handleResizeEnd = useCallback(
    (finalWidth: number) => {
      const clamped = clampPanelWidth(finalWidth, minWidth, maxWidth);
      setWidthState(clamped);
      setIsResizing(false);
      writeOkfPanelWidth(panelId, clamped);
    },
    [panelId, minWidth, maxWidth],
  );

  const handleReset = useCallback(() => {
    setWidthState(defaultWidth);
    setIsResizing(false);
    clearOkfPanelWidth(panelId);
  }, [defaultWidth, panelId]);

  return {
    width: effectiveWidth,
    minWidth,
    maxWidth,
    defaultWidth,
    isResizing,
    onResizeStart: useCallback(() => setIsResizing(true), []),
    onResize: handleResize,
    onResizeEnd: handleResizeEnd,
    onReset: handleReset,
  };
}

export interface OkfResizeHandleProps {
  /** Accessible label describing which pane is resized (e.g. "Resize objects sidebar"). */
  label: string;
  /** Which edge of the panel the handle sits on:
   *  - "right": panel is to the LEFT of the handle (dragging right widens it).
   *  - "left": panel is to the RIGHT of the handle (dragging left widens it). */
  edge: "left" | "right";
  width: number;
  minWidth: number;
  maxWidth: number;
  defaultWidth: number;
  isResizing: boolean;
  onResizeStart: () => void;
  onResize: (nextWidth: number) => void;
  onResizeEnd: (finalWidth: number) => void;
  onReset: () => void;
  className?: string;
  testId?: string;
}

export function OkfResizeHandle({
  label,
  edge,
  width,
  minWidth,
  maxWidth,
  defaultWidth,
  isResizing,
  onResizeStart,
  onResize,
  onResizeEnd,
  onReset,
  className,
  testId,
}: OkfResizeHandleProps) {
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    lastWidth: number;
    prevCursor: string;
    prevUserSelect: string;
  } | null>(null);

  const propsRef = useRef({ edge, minWidth, maxWidth, onResize, onResizeEnd });
  propsRef.current = { edge, minWidth, maxWidth, onResize, onResizeEnd };

  const finishDrag = useCallback((commit: boolean) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    if (typeof document !== "undefined") {
      document.body.style.cursor = drag.prevCursor;
      document.body.style.userSelect = drag.prevUserSelect;
    }
    if (commit) {
      propsRef.current.onResizeEnd(drag.lastWidth);
    } else {
      propsRef.current.onResizeEnd(drag.startWidth);
    }
  }, []);

  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      const { edge: curEdge, minWidth: curMin, maxWidth: curMax, onResize: curOnResize } = propsRef.current;
      const delta = curEdge === "right" ? e.clientX - drag.startX : drag.startX - e.clientX;
      const next = clampPanelWidth(drag.startWidth + delta, curMin, curMax);
      drag.lastWidth = next;
      curOnResize(next);
    };
    const onPointerUp = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      finishDrag(true);
    };
    const onPointerCancel = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;
      finishDrag(false);
    };
    const onBlur = () => {
      if (dragRef.current) finishDrag(true);
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("blur", onBlur);
      if (dragRef.current) {
        if (typeof document !== "undefined") {
          document.body.style.cursor = dragRef.current.prevCursor;
          document.body.style.userSelect = dragRef.current.prevUserSelect;
        }
        dragRef.current = null;
      }
    };
  }, [finishDrag]);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const target = e.currentTarget;
    if (typeof target.setPointerCapture === "function") {
      try {
        target.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic pointer events in tests may not register an active pointer id.
      }
    }
    const prevCursor = typeof document !== "undefined" ? document.body.style.cursor : "";
    const prevUserSelect = typeof document !== "undefined" ? document.body.style.userSelect : "";
    if (typeof document !== "undefined") {
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
    }
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startWidth: width,
      lastWidth: width,
      prevCursor,
      prevUserSelect,
    };
    onResizeStart();
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
    const widenKey = edge === "right" ? "ArrowRight" : "ArrowLeft";
    const narrowKey = edge === "right" ? "ArrowLeft" : "ArrowRight";

    if (e.key === widenKey) {
      e.preventDefault();
      const next = clampPanelWidth(width + step, minWidth, maxWidth);
      onResizeEnd(next);
      return;
    }
    if (e.key === narrowKey) {
      e.preventDefault();
      const next = clampPanelWidth(width - step, minWidth, maxWidth);
      onResizeEnd(next);
      return;
    }
    if (e.key === "Home") {
      e.preventDefault();
      onResizeEnd(minWidth);
      return;
    }
    if (e.key === "End") {
      e.preventDefault();
      onResizeEnd(maxWidth);
      return;
    }
    if (e.key === "Enter" || e.key === "0") {
      e.preventDefault();
      onReset();
    }
  };

  const isModified = Math.abs(Math.round(width) - defaultWidth) >= 2;

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={minWidth}
      aria-valuemax={maxWidth}
      aria-valuenow={Math.round(width)}
      tabIndex={0}
      title={
        isModified
          ? `${label} (${Math.round(width)}px) · Double-click or press 0 to reset`
          : `${label} · Drag or use arrow keys · Double-click to reset`
      }
      className={[styles.resizeHandle, isResizing ? styles.resizeHandleActive : "", className ?? ""]
        .filter(Boolean)
        .join(" ")}
      data-resizing={isResizing ? "true" : undefined}
      data-modified={isModified ? "true" : undefined}
      data-testid={testId}
      onPointerDown={handlePointerDown}
      onDoubleClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onReset();
      }}
      onKeyDown={handleKeyDown}
    >
      <span className={styles.resizeHandleTrack} aria-hidden="true" />
      <span className={styles.resizeHandleThumb} aria-hidden="true" />
    </div>
  );
}
