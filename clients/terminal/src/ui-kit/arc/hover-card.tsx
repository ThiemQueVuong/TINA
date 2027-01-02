"use client";
/** Official @uiarc/hover-card (https://uiarc.dev/r/hover-card.json)
 *  Powered by @radix-ui/react-popover + motion/react with origin-aware spring motion,
 *  mid-exit retargeting, 80ms rapid cross-fade handoff across dense triggers, and TINA token bridge. */
import { forwardRef, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { FocusEvent, HTMLAttributes, PointerEvent, ReactElement, ReactNode } from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { AnimatePresence, animate, motion, useMotionValue, usePresence, useReducedMotion } from "motion/react";
import { motionTokensV2 as motionTokens } from "./motion-tokens";
import "./arcTokens.css";
import styles from "./hover-card.module.css";

const OPEN_DELAY = 500;
const CLOSE_DELAY = 140;
/** Moving to another trigger within this window opens its card almost at once. */
const SKIP_WINDOW = 300;
/** Even warm, a trigger waits this long, so a pointer crossing it on the way into an open card does not steal the card. */
const INTENT = 80;
/** How far the card starts toward its trigger, in px. */
const TRAVEL = 4;
const enter = [...motionTokens.ease.enter] as [number, number, number, number];
const standard = [...motionTokens.ease.standard] as [number, number, number, number];

type Snapshot = { id: string | null; instant: boolean };
const IDLE: Snapshot = { id: null, instant: false };
let snapshot = IDLE;
let closedAt = -Infinity;
const listeners = new Set<() => void>();

/** One hover card is open at a time on the page. While one is open, or just after it closes, the next one opens without waiting and only fades. */
const cards = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  get: () => snapshot,
  server: () => IDLE,
  warm: () => snapshot.id !== null || performance.now() - closedAt < SKIP_WINDOW,
  open(id: string) {
    if (snapshot.id === id) return;
    snapshot = { id, instant: cards.warm() };
    listeners.forEach((listener) => listener());
  },
  close(id: string) {
    if (snapshot.id !== id) return;
    snapshot = IDLE;
    closedAt = performance.now();
    listeners.forEach((listener) => listener());
  },
};

export interface HoverCardProps {
  /** The trigger, such as a mention button or a link. It must accept a ref and be focusable. */
  children: ReactElement;
  /** The preview. `HoverCardProfile` covers people; any read only content works. */
  content: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  /** Milliseconds of hover before the first card opens. */
  openDelay?: number;
  /** Milliseconds of grace after the pointer leaves, so it can travel into the card. */
  closeDelay?: number;
  /** Suppress opening without unmounting the trigger element. */
  disabled?: boolean;
  /** When false (default true), clicking the trigger dismisses the card so click stays dedicated to navigation. */
  openOnClick?: boolean;
  /** Optional callback fired whenever open state changes (e.g. for lazy data loading). */
  onOpenChange?: (open: boolean) => void;
  /** Custom portal mount node (defaults to `.tina-web` when present so TINA theme tokens apply). */
  portalContainer?: HTMLElement | null;
  /** Optional attributes forwarded to the floating card surface (e.g. `data-testid`, `aria-label`). */
  contentProps?: Omit<HTMLAttributes<HTMLDivElement>, "onDrag" | "onDragStart" | "onDragEnd" | "onAnimationStart">;
  className?: string;
}

interface SurfaceProps
  extends Omit<HTMLAttributes<HTMLDivElement>, "onDrag" | "onDragStart" | "onDragEnd" | "onAnimationStart"> {
  instant: boolean;
  reduced: boolean;
}

/** Grows from the trigger edge: scale from .96 around the placed origin and a 4px offset toward the trigger on one smooth spring, with its own fade.
 *  Both retarget from where they are if the pointer comes back mid-exit, so the card turns around instead of jumping. */
const Surface = forwardRef<HTMLDivElement, SurfaceProps>(function Surface(
  { instant, reduced, className, style, children, ...props },
  forwardedRef,
) {
  const [isPresent, safeToRemove] = usePresence();
  const node = useRef<HTMLDivElement | null>(null);
  const progress = useMotionValue(0);
  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const scale = useMotionValue(1);
  // Start near-opaque on mount so background tabs / slow first paints never flash transparent ghosts
  const opacity = useMotionValue(reduced ? 1 : 0.85);
  const [still] = useState(() => instant || reduced);

  const setRef = useCallback(
    (element: HTMLDivElement | null) => {
      node.current = element;
      if (typeof forwardedRef === "function") forwardedRef(element);
      else if (forwardedRef) forwardedRef.current = element;
    },
    [forwardedRef],
  );

  useEffect(() => {
    let cancelled = false;
    const apply = (value: number) => {
      const side = node.current?.dataset.side;
      const travel = still ? 0 : (1 - value) * TRAVEL;
      x.set(side === "left" ? travel : side === "right" ? -travel : 0);
      y.set(side === "top" ? travel : side === "bottom" ? -travel : 0);
      scale.set(still ? 1 : 0.96 + 0.04 * value);
    };
    const unsubscribe = progress.on("change", apply);
    apply(progress.get());
    const controls = isPresent
      ? animate(
          progress,
          1,
          still ? { duration: reduced ? 0 : motionTokens.duration.fast, ease: enter } : motionTokens.spring.snappy,
        )
      : animate(progress, 0, { duration: motionTokens.duration.instant, ease: standard });
    const fade = isPresent
      ? animate(opacity, 1, { duration: reduced ? 0 : motionTokens.duration.fast, ease: enter })
      : animate(opacity, 0, { duration: reduced ? 0 : motionTokens.duration.exit, ease: standard });
    if (!isPresent) {
      fade.then(() => {
        if (!cancelled) safeToRemove?.();
      });
    }
    return () => {
      cancelled = true;
      unsubscribe();
      controls.stop();
      fade.stop();
    };
  }, [isPresent, still, reduced, progress, x, y, scale, opacity, safeToRemove]);

  return (
    <motion.div
      {...props}
      ref={setRef}
      className={[styles.card, className].filter(Boolean).join(" ")}
      style={{ ...style, x, y, scale, opacity }}
    >
      {children}
    </motion.div>
  );
});

export function HoverCard({
  children,
  content,
  side = "bottom",
  align = "start",
  openDelay = OPEN_DELAY,
  closeDelay = CLOSE_DELAY,
  disabled = false,
  openOnClick = true,
  onOpenChange,
  portalContainer,
  contentProps,
  className,
}: HoverCardProps) {
  const id = useId();
  const cardId = `${id}-card`;
  const state = useSyncExternalStore(cards.subscribe, cards.get, cards.server);
  const open = !disabled && state.id === id;
  const reduced = useReducedMotion() ?? false;
  const triggerRef = useRef<HTMLDivElement>(null);
  const cardNodeRef = useRef<HTMLDivElement | null>(null);
  const timers = useRef({ open: 0, close: 0 });
  const inside = useRef({ trigger: false, card: false, focus: false, cardFocus: false });
  const dismissed = useRef(false);
  const pointerType = useRef("");

  useEffect(() => {
    const pending = timers.current;
    return () => {
      window.clearTimeout(pending.open);
      window.clearTimeout(pending.close);
      cards.close(id);
    };
  }, [id]);

  useEffect(() => {
    if (disabled && cards.get().id === id) {
      cards.close(id);
    }
  }, [disabled, id]);

  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  const clearTimers = useCallback(() => {
    window.clearTimeout(timers.current.open);
    window.clearTimeout(timers.current.close);
  }, []);

  const show = useCallback(() => {
    if (disabled) return;
    clearTimers();
    dismissed.current = false;
    cards.open(id);
  }, [clearTimers, disabled, id]);

  const hide = useCallback(() => {
    clearTimers();
    cards.close(id);
  }, [clearTimers, id]);

  // Dismiss cleanly on Escape or external container scroll while open
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        dismissed.current = true;
        hide();
      }
    };
    const onScroll = (e: Event) => {
      if (cardNodeRef.current && e.target instanceof Node && cardNodeRef.current.contains(e.target)) {
        return;
      }
      hide();
    };
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [hide, open]);

  const scheduleOpen = () => {
    if (disabled) return;
    window.clearTimeout(timers.current.close);
    if (dismissed.current || cards.get().id === id) return;
    window.clearTimeout(timers.current.open);
    timers.current.open = window.setTimeout(() => cards.open(id), cards.warm() ? INTENT : openDelay);
  };

  const scheduleClose = () => {
    window.clearTimeout(timers.current.open);
    const { trigger, card, focus, cardFocus } = inside.current;
    if (trigger || card || focus || cardFocus) return;
    window.clearTimeout(timers.current.close);
    timers.current.close = window.setTimeout(() => cards.close(id), closeDelay);
  };

  const mouse = (event: PointerEvent) => event.pointerType !== "touch";
  const resolvedPortalContainer =
    portalContainer !== undefined
      ? portalContainer ?? undefined
      : open && typeof document !== "undefined"
        ? ((document.querySelector(".tina-web") as HTMLElement | null) ?? undefined)
        : undefined;

  return (
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) hide();
      }}
    >
      <PopoverPrimitive.Anchor
        asChild
        ref={triggerRef}
        aria-describedby={open ? cardId : undefined}
        data-hover-card={open ? "open" : "closed"}
        onPointerEnter={(event: PointerEvent) => {
          if (!mouse(event)) return;
          inside.current.trigger = true;
          scheduleOpen();
        }}
        onPointerLeave={(event: PointerEvent) => {
          if (!mouse(event)) return;
          inside.current.trigger = false;
          dismissed.current = false;
          scheduleClose();
        }}
        onMouseEnter={() => {
          if (pointerType.current === "touch") return;
          inside.current.trigger = true;
          scheduleOpen();
        }}
        onMouseLeave={() => {
          if (pointerType.current === "touch") return;
          inside.current.trigger = false;
          dismissed.current = false;
          scheduleClose();
        }}
        onPointerDown={(event: PointerEvent) => {
          pointerType.current = event.pointerType;
          if (!openOnClick && event.pointerType !== "touch") {
            hide();
          }
        }}
        onClick={() => {
          const isOpen = cards.get().id === id;
          if (pointerType.current === "touch") {
            if (isOpen) hide();
            else show();
          } else if (openOnClick) {
            if (!isOpen) show();
          } else if (isOpen) {
            hide();
          }
          pointerType.current = "";
        }}
        onFocus={(event: FocusEvent<HTMLElement>) => {
          if (typeof event.currentTarget.matches === "function") {
            try {
              if (!event.currentTarget.matches(":focus-visible")) return;
            } catch {
              return;
            }
          }
          inside.current.focus = true;
          show();
        }}
        onBlur={() => {
          inside.current.focus = false;
          dismissed.current = false;
          scheduleClose();
        }}
      >
        {children}
      </PopoverPrimitive.Anchor>
      <AnimatePresence>
        {open && (
          <PopoverPrimitive.Portal forceMount container={resolvedPortalContainer} key="card">
            <PopoverPrimitive.Content
              forceMount
              asChild
              id={cardId}
              role="tooltip"
              side={side}
              align={align}
              sideOffset={8}
              collisionPadding={12}
              onOpenAutoFocus={(event) => event.preventDefault()}
              onCloseAutoFocus={(event) => event.preventDefault()}
              onEscapeKeyDown={() => {
                dismissed.current = true;
              }}
              onInteractOutside={(event) => {
                if (triggerRef.current?.contains(event.target as Node)) event.preventDefault();
              }}
              onPointerEnter={(event: PointerEvent) => {
                if (!mouse(event)) return;
                inside.current.card = true;
                window.clearTimeout(timers.current.close);
              }}
              onPointerLeave={(event: PointerEvent) => {
                if (!mouse(event)) return;
                inside.current.card = false;
                scheduleClose();
              }}
              onMouseEnter={() => {
                inside.current.card = true;
                window.clearTimeout(timers.current.close);
              }}
              onMouseLeave={() => {
                inside.current.card = false;
                scheduleClose();
              }}
              onFocusCapture={() => {
                inside.current.cardFocus = true;
                window.clearTimeout(timers.current.close);
              }}
              onBlurCapture={(event) => {
                const next = event.relatedTarget as Node | null;
                if (next && event.currentTarget.contains(next)) return;
                inside.current.cardFocus = false;
                scheduleClose();
              }}
            >
              <Surface
                ref={cardNodeRef}
                instant={state.instant}
                reduced={reduced}
                className={className}
                {...contentProps}
              >
                {content}
              </Surface>
            </PopoverPrimitive.Content>
          </PopoverPrimitive.Portal>
        )}
      </AnimatePresence>
    </PopoverPrimitive.Root>
  );
}

export interface HoverCardStat {
  label: string;
  value: string | number;
}

export interface HoverCardProfileProps {
  name: string;
  role?: string;
  avatar?: string | ReactNode;
  bio?: string;
  stats?: HoverCardStat[];
  meta?: ReactNode;
}

function Portrait({ src }: { src: string }) {
  const image = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    const node = image.current;
    if (node && !node.complete) node.dataset.loading = "";
  }, [src]);
  // eslint-disable-next-line @next/next/no-img-element
  return (
    <img
      ref={image}
      src={src}
      alt=""
      width={48}
      height={48}
      decoding="async"
      onLoad={(event) => {
        delete event.currentTarget.dataset.loading;
      }}
    />
  );
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
}

export function HoverCardProfile({ name, role, avatar, bio, stats = [], meta }: HoverCardProfileProps) {
  return (
    <div className={styles.profile}>
      <div className={styles.head}>
        <span className={styles.avatar} aria-hidden="true">
          {typeof avatar === "string" ? <Portrait src={avatar} /> : avatar ?? initialsOf(name)}
        </span>
        <span className={styles.identity}>
          <span className={styles.name}>{name}</span>
          {role && <span className={styles.role}>{role}</span>}
        </span>
      </div>
      {bio && <p className={styles.bio}>{bio}</p>}
      {stats.length > 0 && (
        <dl className={styles.stats}>
          {stats.map((stat) => (
            <div key={stat.label} className={styles.stat}>
              <dt>{stat.label}</dt>
              <dd>{stat.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {meta && <div className={styles.meta}>{meta}</div>}
    </div>
  );
}

/** Reset singleton hover card state (useful in unit tests). */
export function resetArcHoverCardState(): void {
  snapshot = IDLE;
  closedAt = -Infinity;
  listeners.forEach((listener) => listener());
}

export default HoverCard;
