"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
  type UIEventHandler,
} from "react";
import "./scrollArea.css";

/**
 * ScrollArea — Adapted from Affect UI `scroll-area-clean` (https://www.affectui.com/r/scroll-area-clean.json).
 * Keeps native scrolling (wheel, trackpad, touch, keyboard, find-in-page) while drawing a slim floating
 * overlay scrollbar that reveals on hover/scroll, expands on bar hover, supports thumb drag + track paging,
 * and composes cleanly with TINA's `ScrollFade` overlay via `overlaySlot`.
 */
type DataAttrs = Record<`data-${string}`, string | number | boolean | undefined>;

export type ScrollAreaProps = Omit<ComponentPropsWithRef<"div">, "onScroll"> & {
  /** Which axis scrolls: vertical, horizontal, or both. */
  orientation?: "vertical" | "horizontal" | "both";
  /** When the overlay bar shows: on hover & scroll, only while scrolling, or always when overflowing. */
  type?: "hover" | "scroll" | "always";
  /** Soft edge mask fades where there is more content to scroll. */
  fade?: boolean;
  /** Optional max-height shorthand applied to the outer container. */
  maxHeight?: number | string;
  /** Ref forwarded to the native scrollable viewport element (e.g. for `useScrollFade` or `scrollTo`). */
  viewportRef?: Ref<HTMLDivElement>;
  /** Extra class name applied to the scrolling viewport element. */
  viewportClassName?: string;
  /** Extra class name applied to the inner content wrapper inside the viewport. */
  contentClassName?: string;
  /** Extra attributes/handlers forwarded directly to the scrolling viewport (e.g. `inert`, `data-testid`, `onWheel`). */
  viewportProps?: Omit<ComponentPropsWithRef<"div">, "ref" | "onScroll" | "className" | "children"> & DataAttrs;
  /** Stationary overlay rendered above the viewport and beneath the floating scrollbar (e.g. `<ScrollFade />`). */
  overlaySlot?: ReactNode;
  /** Fires on the native scrolling viewport element. */
  onScroll?: UIEventHandler<HTMLDivElement>;
};

type Axis = "y" | "x";

export function ScrollArea({
  orientation = "vertical",
  type = "hover",
  fade = false,
  maxHeight,
  viewportRef,
  viewportClassName,
  contentClassName,
  viewportProps,
  overlaySlot,
  onScroll,
  className,
  style,
  children,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledby,
  ref,
  ...rest
}: ScrollAreaProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const view = useRef<HTMLDivElement | null>(null);
  const content = useRef<HTMLDivElement | null>(null);
  const thumbs = useRef<Record<Axis, HTMLDivElement | null>>({ y: null, x: null });
  const idle = useRef(0);
  const drag = useRef<{ axis: Axis; from: number; start: number; per: number } | null>(null);
  // Only re-render when scrollability flips so keyboard Tab stops appear only on scrollable regions.
  const [scrolls, setScrolls] = useState(false);
  const wantY = orientation !== "horizontal";
  const wantX = orientation !== "vertical";

  /** Sizes and positions thumbs and edge fades directly on the DOM with zero React re-renders. */
  const update = useCallback(() => {
    const v = view.current;
    const r = root.current;
    if (!v || !r) return;
    const cs = getComputedStyle(r);
    const rtl = cs.direction === "rtl";
    const cap = parseFloat(cs.getPropertyValue("--ui-sac-fade")) || 24;
    const has = {
      y: wantY && v.scrollHeight - v.clientHeight > 1,
      x: wantX && v.scrollWidth - v.clientWidth > 1,
    };

    for (const axis of ["y", "x"] as const) {
      r.toggleAttribute(`data-scroll-${axis}`, has[axis]);
      const t = thumbs.current[axis];
      const bar = t?.parentElement;
      if (!has[axis] || !t || !bar) continue;
      const size = axis === "y" ? v.clientHeight : v.clientWidth;
      const full = axis === "y" ? v.scrollHeight : v.scrollWidth;
      const pos = Math.abs(axis === "y" ? v.scrollTop : v.scrollLeft);
      const track = axis === "y" ? bar.clientHeight : bar.clientWidth;
      const len = Math.max(Math.min(24, track), Math.round((track * size) / Math.max(1, full)));
      const at = full - size > 0 ? ((track - len) * Math.min(pos, full - size)) / (full - size) : 0;
      if (axis === "y") {
        t.style.height = `${len}px`;
        t.style.transform = `translate3d(0, ${at}px, 0)`;
      } else {
        t.style.width = `${len}px`;
        t.style.transform = `translate3d(${rtl ? -at : at}px, 0, 0)`;
      }
      const end = full - size - pos;
      r.style.setProperty(`--ui-sac-${axis}-start`, `${Math.min(pos, cap)}px`);
      r.style.setProperty(`--ui-sac-${axis}-end`, `${Math.min(Math.max(end, 0), cap)}px`);
    }

    if (!has.y) {
      r.style.setProperty("--ui-sac-y-start", "0px");
      r.style.setProperty("--ui-sac-y-end", "0px");
    }
    if (!has.x) {
      r.style.setProperty("--ui-sac-x-start", "0px");
      r.style.setProperty("--ui-sac-x-end", "0px");
    }
    setScrolls(has.x || has.y);
  }, [wantX, wantY]);

  useLayoutEffect(() => {
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => update());
    if (view.current) ro.observe(view.current);
    if (content.current) ro.observe(content.current);
    return () => ro.disconnect();
  }, [update]);

  useEffect(() => () => window.clearTimeout(idle.current), []);

  const scrolled: UIEventHandler<HTMLDivElement> = (e) => {
    update();
    const r = root.current;
    if (r) {
      r.setAttribute("data-scrolling", "");
      window.clearTimeout(idle.current);
      idle.current = window.setTimeout(() => r.removeAttribute("data-scrolling"), 800);
    }
    onScroll?.(e);
  };

  const grab = (axis: Axis) => (e: ReactPointerEvent<HTMLDivElement>) => {
    const v = view.current;
    const t = thumbs.current[axis];
    const bar = t?.parentElement;
    if (e.button !== 0 || !v || !t || !bar) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = bar.getBoundingClientRect();
    const scale =
      axis === "y"
        ? rect.height / (bar.offsetHeight || 1)
        : rect.width / (bar.offsetWidth || 1);
    const track = axis === "y" ? bar.clientHeight : bar.clientWidth;
    const len = axis === "y" ? t.offsetHeight : t.offsetWidth;
    const room = axis === "y" ? v.scrollHeight - v.clientHeight : v.scrollWidth - v.clientWidth;
    drag.current = {
      axis,
      from: axis === "y" ? e.clientY : e.clientX,
      start: axis === "y" ? v.scrollTop : v.scrollLeft,
      per: room / Math.max(1, track - len) / (scale || 1),
    };
    t.setPointerCapture?.(e.pointerId);
    root.current?.setAttribute("data-dragging", "");
  };

  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    const v = view.current;
    if (!d || !v) return;
    const by = ((d.axis === "y" ? e.clientY : e.clientX) - d.from) * d.per;
    if (d.axis === "y") v.scrollTop = d.start + by;
    else v.scrollLeft = d.start + by;
  };

  const drop = () => {
    drag.current = null;
    root.current?.removeAttribute("data-dragging");
  };

  const page = (axis: Axis) => (e: ReactPointerEvent<HTMLDivElement>) => {
    const v = view.current;
    const t = thumbs.current[axis];
    if (e.button !== 0 || !v || !t || e.target === t) return;
    e.preventDefault();
    const tr = t.getBoundingClientRect();
    const before =
      axis === "y"
        ? e.clientY < tr.top
        : getComputedStyle(v).direction === "rtl"
          ? e.clientX > tr.right
          : e.clientX < tr.left;
    const step = (axis === "y" ? v.clientHeight : v.clientWidth) * 0.9 * (before ? -1 : 1);
    const rtl = axis === "x" && getComputedStyle(v).direction === "rtl" ? -1 : 1;
    const smooth = !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (typeof v.scrollBy === "function") {
      v.scrollBy({
        [axis === "y" ? "top" : "left"]: step * rtl,
        behavior: smooth ? "smooth" : "auto",
      });
    } else if (axis === "y") {
      v.scrollTop += step;
    } else {
      v.scrollLeft += step * rtl;
    }
  };

  const setView = useCallback(
    (el: HTMLDivElement | null) => {
      view.current = el;
      assign(viewportRef, el);
    },
    [viewportRef],
  );

  const setRoot = useCallback(
    (el: HTMLDivElement | null) => {
      root.current = el;
      assign(ref, el);
    },
    [ref],
  );

  const renderBar = (axis: Axis) => (
    <div className="ui-sac__bar" data-axis={axis} aria-hidden="true" onPointerDown={page(axis)}>
      <div
        className="ui-sac__thumb"
        ref={(el) => {
          thumbs.current[axis] = el;
        }}
        onPointerDown={grab(axis)}
        onPointerMove={move}
        onPointerUp={drop}
        onPointerCancel={drop}
        onLostPointerCapture={drop}
      />
    </div>
  );

  const mergedViewportTabIndex =
    viewportProps?.tabIndex !== undefined ? viewportProps.tabIndex : scrolls ? 0 : undefined;
  const mergedViewportRole =
    viewportProps?.role ?? (ariaLabel || ariaLabelledby ? "region" : undefined);

  return (
    <div
      ref={setRoot}
      className={["ui-sac", className].filter(Boolean).join(" ")}
      data-orientation={orientation}
      data-type={type}
      data-fade={fade ? "" : undefined}
      style={maxHeight != null ? ({ maxHeight, ...style } as CSSProperties) : style}
      {...rest}
    >
      {overlaySlot}
      <div
        {...viewportProps}
        ref={setView}
        className={["ui-sac__viewport", viewportClassName].filter(Boolean).join(" ")}
        tabIndex={mergedViewportTabIndex}
        role={mergedViewportRole}
        aria-label={viewportProps?.["aria-label"] ?? ariaLabel}
        aria-labelledby={viewportProps?.["aria-labelledby"] ?? ariaLabelledby}
        onScroll={scrolled}
      >
        <div
          ref={content}
          className={["ui-sac__content", contentClassName].filter(Boolean).join(" ")}
        >
          {children}
        </div>
      </div>
      {wantY && renderBar("y")}
      {wantX && renderBar("x")}
    </div>
  );
}

function assign<T>(ref: Ref<T> | undefined, el: T | null) {
  if (typeof ref === "function") ref(el);
  else if (ref) (ref as { current: T | null }).current = el;
}
