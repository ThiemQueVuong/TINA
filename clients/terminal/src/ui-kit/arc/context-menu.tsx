"use client";
/** Official @uiarc/context-menu (https://uiarc.dev/r/context-menu.json)
 *  Adapted minimally for TINA: icons mapped to @phosphor-icons/react/ssr, tokens bridged via arcTokens.css,
 *  plus controlled ContextMenuPortal for HTML table rows (<tr>) and rightClickOnly mode for interactive cards. */

import { createPortal } from "react-dom";
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FocusEvent, KeyboardEvent, ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { CheckIcon, CopyIcon, DotsThreeIcon, TrashIcon } from "@phosphor-icons/react/ssr";
import { motionTokensV2 as motionTokens } from "./motion-tokens";
import "./arcTokens.css";
import styles from "./context-menu.module.css";

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  shortcut?: string;
  separatorBefore?: boolean;
  onSelect?: () => void;
  disabled?: boolean;
  destructive?: boolean;
  checked?: boolean;
  testId?: string;
}

export interface ContextMenuProps {
  children: ReactNode;
  items: ContextMenuItem[];
  label?: string;
  /** When true, only right-click / ContextMenu / Shift+F10 opens the menu so inner left-clicks stay intact. */
  rightClickOnly?: boolean;
  className?: string;
  menuTestId?: string;
}

export interface ContextMenuPortalProps {
  open: boolean;
  x: number;
  y: number;
  openKey: number;
  items: ContextMenuItem[];
  label?: string;
  menuTestId?: string;
  returnFocusEl?: HTMLElement | null;
  onClose: () => void;
}

type Highlight = { index: number; top: number; height: number; danger: boolean; glide: boolean };

const MENU_WIDTH = 216;

// Keeps the menu 8px inside the viewport. Rows are ~32px with 5px padding and a 1px border; the real size is measured before paint.
function clampTo(x: number, y: number, width: number, height: number) {
  if (typeof window === "undefined") {
    return { x, y, originX: 0, originY: 0 };
  }
  const left = Math.max(8, Math.min(x, window.innerWidth - width - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - height - 8));
  // The menu grows from the pointer, even when it is clamped away from a viewport edge.
  return {
    x: left,
    y: top,
    originX: Math.max(0, Math.min(width, x - left)),
    originY: Math.max(0, Math.min(height, y - top)),
  };
}

/** Shared portaled Context Menu surface — powers both <ContextMenu> and imperative table-row right-click menus. */
export function ContextMenuPortal({
  open,
  x,
  y,
  openKey,
  items,
  label = "Context menu",
  menuTestId,
  returnFocusEl,
  onClose,
}: ContextMenuPortalProps) {
  const reduced = useReducedMotion();
  const [portal, setPortal] = useState(false);
  const [point, setPoint] = useState(() => ({
    ...clampTo(x, y, MENU_WIDTH, Math.min(340, items.length * 34 + 14)),
    key: openKey,
  }));
  const [highlight, setHighlight] = useState<Highlight | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pointer = useRef(false);
  const clearTimer = useRef(0);
  const live = useRef(false);
  const anchor = useRef({ x, y });

  useEffect(() => {
    live.current = open;
    if (open) setPortal(true);
  }, [open]);

  // Re-anchor whenever opened at a new point
  useEffect(() => {
    if (!open) return;
    anchor.current = { x, y };
    const estimate = clampTo(x, y, MENU_WIDTH, Math.min(340, items.length * 34 + 14));
    setPoint({ ...estimate, key: openKey });
    window.clearTimeout(clearTimer.current);
    pointer.current = false;
    setHighlight(null);
  }, [open, x, y, openKey, items.length]);

  // Re-clamp against the menu's real size before the first frame, so long labels or many rows never overflow the viewport.
  useLayoutEffect(() => {
    const node = menuRef.current;
    if (!open || !node) return;
    const next = clampTo(anchor.current.x, anchor.current.y, node.offsetWidth, node.offsetHeight);
    setPoint((current) =>
      current.x === next.x &&
      current.y === next.y &&
      current.originX === next.originX &&
      current.originY === next.originY
        ? current
        : { ...next, key: current.key },
    );
  }, [open, point.key]);

  useEffect(() => () => window.clearTimeout(clearTimer.current), []);

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
    const closeOnPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    const closeOnViewportChange = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      onClose();
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        returnFocusEl?.focus?.();
      }
    };
    document.addEventListener("pointerdown", closeOnPointerDown, true);
    document.addEventListener("keydown", closeOnEscape, true);
    window.addEventListener("scroll", closeOnViewportChange, true);
    window.addEventListener("resize", closeOnViewportChange);
    return () => {
      document.removeEventListener("pointerdown", closeOnPointerDown, true);
      document.removeEventListener("keydown", closeOnEscape, true);
      window.removeEventListener("scroll", closeOnViewportChange, true);
      window.removeEventListener("resize", closeOnViewportChange);
    };
  }, [open, point.key, onClose, returnFocusEl]);

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const enabled = items.map((item, index) => ({ item, index })).filter(({ item }) => !item.disabled);
    const current = document.activeElement?.getAttribute("data-index");
    const currentPosition = enabled.findIndex(({ index }) => String(index) === current);
    let nextPosition: number | undefined;
    if (event.key === "ArrowDown") nextPosition = (currentPosition + 1) % enabled.length;
    if (event.key === "ArrowUp")
      nextPosition = currentPosition < 0 ? enabled.length - 1 : (currentPosition - 1 + enabled.length) % enabled.length;
    if (event.key === "Home") nextPosition = 0;
    if (event.key === "End") nextPosition = enabled.length - 1;
    if (nextPosition !== undefined && enabled.length) {
      event.preventDefault();
      event.currentTarget.querySelector<HTMLElement>(`[data-index="${enabled[nextPosition]!.index}"]`)?.focus();
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      returnFocusEl?.focus?.();
    }
  }

  function place(item: HTMLElement, glide: boolean) {
    window.clearTimeout(clearTimer.current);
    const next = {
      index: Number(item.dataset.index),
      top: item.offsetTop,
      height: item.offsetHeight,
      danger: item.dataset.tone === "danger",
    };
    setHighlight((current) => ({ ...next, glide: glide && current !== null }));
  }

  // Keyboard focus places the highlight instantly; the pointer makes it glide between rows.
  function onMenuFocus(event: FocusEvent<HTMLDivElement>) {
    const item = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('[role^="menuitem"]') : null;
    if (item) {
      if (!pointer.current && item.matches(":focus-visible")) place(item, false);
      return;
    }
    window.clearTimeout(clearTimer.current);
    clearTimer.current = window.setTimeout(() => setHighlight(null), pointer.current ? 70 : 0);
  }

  if (!portal || typeof document === "undefined") return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          key={point.key}
          ref={(node) => {
            menuRef.current = node;
          }}
          className={styles.menu}
          role="menu"
          aria-label={label}
          data-testid={menuTestId}
          tabIndex={-1}
          style={{ left: point.x, top: point.y, transformOrigin: `${point.originX}px ${point.originY}px` }}
          onContextMenu={(e) => e.preventDefault()}
          onKeyDown={onMenuKeyDown}
          onFocus={onMenuFocus}
          onPointerMoveCapture={() => {
            pointer.current = true;
          }}
          onKeyDownCapture={() => {
            pointer.current = false;
          }}
          onPointerLeave={(event) => {
            if (live.current) event.currentTarget.focus({ preventScroll: true });
          }}
          initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={
            reduced
              ? { opacity: 0, transition: { duration: motionTokens.duration.instant } }
              : {
                  opacity: 0,
                  scale: 0.98,
                  transition: { duration: motionTokens.duration.instant, ease: [...motionTokens.ease.standard] },
                }
          }
          transition={
            reduced
              ? { duration: 0 }
              : {
                  default: motionTokens.spring.snappy,
                  opacity: { duration: motionTokens.duration.fast, ease: [...motionTokens.ease.enter] },
                }
          }
        >
          <motion.span
            className={styles.highlight}
            data-tone={highlight?.danger ? "danger" : undefined}
            aria-hidden="true"
            initial={false}
            animate={highlight ? { y: highlight.top, height: highlight.height, opacity: 1 } : { opacity: 0 }}
            transition={{
              default:
                highlight?.glide && !reduced
                  ? { type: "tween", duration: motionTokens.duration.instant, ease: motionTokens.ease.standard }
                  : { duration: 0 },
              opacity: { duration: reduced ? 0 : motionTokens.duration.instant },
            }}
          />
          {items.map((item, index) => (
            <Fragment key={item.id}>
              {item.separatorBefore && index > 0 && <div className={styles.separator} role="separator" />}
              <button
                type="button"
                role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
                aria-checked={item.checked}
                tabIndex={-1}
                data-index={index}
                data-tone={item.destructive ? "danger" : undefined}
                data-testid={item.testId}
                disabled={item.disabled}
                className={[styles.item, item.destructive ? styles.destructive : ""].filter(Boolean).join(" ")}
                onPointerMove={(event) => {
                  if (!live.current) return;
                  window.clearTimeout(clearTimer.current);
                  if (document.activeElement !== event.currentTarget) {
                    event.currentTarget.focus({ preventScroll: true });
                  }
                  if (highlight?.index !== index) place(event.currentTarget, true);
                }}
                onPointerLeave={() => {
                  if (live.current) menuRef.current?.focus({ preventScroll: true });
                }}
                onClick={(event) => {
                  event.stopPropagation();
                  if (!live.current) return;
                  item.onSelect?.();
                  if (item.checked !== undefined) return;
                  live.current = false;
                  onClose();
                  returnFocusEl?.focus?.();
                }}
              >
                <span className={styles.icon} aria-hidden="true">
                  {item.icon ?? <DotsThreeIcon size={15} weight="regular" />}
                </span>
                <span className={styles.label}>{item.label}</span>
                {item.shortcut && <span className={styles.shortcut}>{item.shortcut}</span>}
                {item.checked !== undefined && (
                  <span className={styles.check}>
                    {item.checked && <CheckIcon size={14} weight="bold" aria-hidden="true" />}
                  </span>
                )}
              </button>
            </Fragment>
          ))}
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

export function ContextMenu({
  children,
  items,
  label = "Context menu",
  rightClickOnly = false,
  className,
  menuTestId,
}: ContextMenuProps) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState({ x: 0, y: 0, key: 0 });
  const targetRef = useRef<HTMLDivElement>(null);
  const pressedWhileOpen = useRef(false);
  const handleClose = useCallback(() => setOpen(false), []);

  function showMenu(x: number, y: number) {
    setAnchor((cur) => ({ x, y, key: cur.key + 1 }));
    setOpen(true);
  }

  function onTargetKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const isContextKey = event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
    const isActivate = !rightClickOnly && (event.key === "Enter" || event.key === " ");
    if (isContextKey || isActivate) {
      event.preventDefault();
      event.stopPropagation();
      const rect = targetRef.current?.getBoundingClientRect();
      if (rect) showMenu(rect.left + 12, rect.bottom + 8);
    }
  }

  function onTargetClick() {
    if (rightClickOnly) return;
    if (pressedWhileOpen.current) {
      pressedWhileOpen.current = false;
      return;
    }
    const rect = targetRef.current?.getBoundingClientRect();
    if (rect) showMenu(rect.left + 12, rect.bottom + 8);
  }

  return (
    <>
      <div
        ref={targetRef}
        className={[styles.target, className].filter(Boolean).join(" ")}
        tabIndex={rightClickOnly ? undefined : 0}
        onPointerDown={(event) => {
          pressedWhileOpen.current = open && event.button === 0;
        }}
        onClick={onTargetClick}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          showMenu(event.clientX, event.clientY);
        }}
        onKeyDown={onTargetKeyDown}
        aria-label={rightClickOnly ? undefined : label}
        aria-haspopup={rightClickOnly ? undefined : "menu"}
        aria-expanded={rightClickOnly ? undefined : open}
      >
        {children}
      </div>
      <ContextMenuPortal
        open={open}
        x={anchor.x}
        y={anchor.y}
        openKey={anchor.key}
        items={items}
        label={label}
        menuTestId={menuTestId}
        returnFocusEl={targetRef.current}
        onClose={handleClose}
      />
    </>
  );
}

export const contextMenuExampleItems: ContextMenuItem[] = [
  { id: "copy", label: "Copy link", icon: <CopyIcon size={15} weight="regular" /> },
  { id: "delete", label: "Delete project", icon: <TrashIcon size={15} weight="regular" />, destructive: true },
];

export default ContextMenu;
