"use client";
// Lucian UX/UI Prompt #005 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#005
import { useEffect, useId, useRef, type RefObject } from "react";
import { getUiTheme, useUiTheme } from "../../app/theme";
import "./lucian-005.css";

export type PaperPlaneState = "idle" | "fly" | "done" | "back";

const FLYING_PLANE_SVG =
  '<svg viewBox="0 0 28 24">' +
  '<path d="M1 3 27 12 10 13Z" fill="#ffffff"/>' +
  '<path d="M10 13 27 12 6 22Z" fill="#d7f6ea"/>' +
  '<path d="M10 13 27 12 12.5 17Z" fill="#7ee8c0"/>' +
  '<path d="M1 3 27 12 10 13Z" fill="none" stroke="#176b5b" stroke-width=".85" stroke-linejoin="round"/>' +
  '<path d="M10 13 27 12 6 22Z" fill="none" stroke="#176b5b" stroke-width=".85" stroke-linejoin="round"/>' +
  "</svg>";

const FLYING_FIREWORK_SVG =
  '<svg viewBox="0 0 36 24">' +
  '<path d="M10 8.8 C6.5 9.2 3 10.6 0.6 12 C3 13.4 6.5 14.8 10 15.2 Z" fill="#f97316"/>' +
  '<path d="M10 10.1 C7.5 10.5 5 11.3 3.4 12 C5 12.7 7.5 13.5 10 13.9 Z" fill="#fef08a"/>' +
  '<path d="M10 8.8 L15.5 8.8 L12 4.2 L9 5.5 Z" fill="#f59e0b" stroke="#92400e" stroke-width=".6" stroke-linejoin="round"/>' +
  '<path d="M10 15.2 L15.5 15.2 L12 19.8 L9 18.5 Z" fill="#f59e0b" stroke="#92400e" stroke-width=".6" stroke-linejoin="round"/>' +
  '<rect x="10" y="8.2" width="15.5" height="7.6" rx="1.6" fill="#dc2626" stroke="#7f1d1d" stroke-width=".7"/>' +
  '<rect x="13.2" y="8.4" width="2.2" height="7.2" fill="#fbbf24"/>' +
  '<rect x="19.5" y="8.4" width="2.2" height="7.2" fill="#fbbf24"/>' +
  '<rect x="11" y="9.1" width="13.5" height="1.5" rx=".75" fill="rgba(255,255,255,.35)"/>' +
  '<path d="M25 7.4 L35 12 L25 16.6 Z" fill="#fbbf24" stroke="#b45309" stroke-width=".75" stroke-linejoin="round"/>' +
  '<path d="M25.5 8.3 L33.2 12 L25.5 12 Z" fill="#fef08a" opacity=".72"/>' +
  "</svg>";

const FIREWORK_BURST_MS = 580;

const FIREWORK_RAYS: ReadonlyArray<{ angle: number; dist: number; color: string; delay: number }> = [
  { angle: 0, dist: 50, color: "#fde047", delay: 0 },
  { angle: 26, dist: 34, color: "#ef4444", delay: 18 },
  { angle: 51, dist: 54, color: "#f59e0b", delay: 0 },
  { angle: 77, dist: 36, color: "#fb7185", delay: 24 },
  { angle: 103, dist: 52, color: "#fef08a", delay: 8 },
  { angle: 129, dist: 35, color: "#dc2626", delay: 20 },
  { angle: 154, dist: 48, color: "#fbbf24", delay: 0 },
  { angle: 180, dist: 34, color: "#fb7185", delay: 16 },
  { angle: 206, dist: 54, color: "#fde047", delay: 6 },
  { angle: 231, dist: 36, color: "#f97316", delay: 22 },
  { angle: 257, dist: 50, color: "#ef4444", delay: 0 },
  { angle: 283, dist: 34, color: "#fef3c7", delay: 18 },
  { angle: 309, dist: 52, color: "#f59e0b", delay: 8 },
  { angle: 334, dist: 36, color: "#fb7185", delay: 24 },
];

const FIREWORK_STARS: ReadonlyArray<{ angle: number; dist: number; color: string; delay: number }> = [
  { angle: 15, dist: 62, color: "#fef08a", delay: 70 },
  { angle: 75, dist: 58, color: "#fb7185", delay: 90 },
  { angle: 135, dist: 64, color: "#fbbf24", delay: 75 },
  { angle: 195, dist: 58, color: "#ef4444", delay: 95 },
  { angle: 255, dist: 62, color: "#fde047", delay: 80 },
  { angle: 315, dist: 60, color: "#fda4af", delay: 105 },
];

function spawnFireworkBurst(stage: HTMLElement, cx: number, cy: number): HTMLDivElement {
  const burst = document.createElement("div");
  burst.className = "u005-fw-burst";
  burst.setAttribute("aria-hidden", "true");
  burst.style.left = `${Math.round(cx)}px`;
  burst.style.top = `${Math.round(cy)}px`;

  const flash = document.createElement("span");
  flash.className = "u005-fw-flash";
  burst.appendChild(flash);

  const ring = document.createElement("span");
  ring.className = "u005-fw-ring";
  burst.appendChild(ring);

  for (const ray of FIREWORK_RAYS) {
    const rad = (ray.angle * Math.PI) / 180;
    const dx = Math.round(Math.cos(rad) * ray.dist);
    const dy = Math.round(Math.sin(rad) * ray.dist);
    const el = document.createElement("i");
    el.className = "u005-fw-spark";
    el.style.setProperty("--fw-dx", `${dx}px`);
    el.style.setProperty("--fw-dy", `${dy}px`);
    el.style.setProperty("--fw-rot", `${ray.angle}deg`);
    el.style.setProperty("--fw-c", ray.color);
    el.style.setProperty("--fw-delay", `${ray.delay}ms`);
    burst.appendChild(el);
  }

  for (const star of FIREWORK_STARS) {
    const rad = (star.angle * Math.PI) / 180;
    const dx = Math.round(Math.cos(rad) * star.dist);
    const dy = Math.round(Math.sin(rad) * star.dist);
    const el = document.createElement("i");
    el.className = "u005-fw-star";
    el.style.setProperty("--fw-dx", `${dx}px`);
    el.style.setProperty("--fw-dy", `${dy}px`);
    el.style.setProperty("--fw-c", star.color);
    el.style.setProperty("--fw-delay", `${star.delay}ms`);
    burst.appendChild(el);
  }

  stage.appendChild(burst);
  return burst;
}

export function canAnimatePaperPlane(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return false;
  }
  return typeof Element !== "undefined" && typeof Element.prototype.animate === "function";
}

export const PAPER_PLANE_FLIGHT_MS = 1100;

/**
 * Compute a smooth cubic Bézier path from the Send button origin to the detected platform pill.
 * Sweeping slightly left of the target before banking up-right keeps the plane nose-first and
 * right-side up when it lands on Meet, Zoom, Teams, Jitsi, or Discord.
 */
export function buildPaperPlanePath(
  origin: { x: number; y: number },
  target?: { x: number; y: number } | null,
  bounds?: { width: number; height: number },
): string {
  const x = Math.round(origin.x);
  const y = Math.round(origin.y);
  if (!target) {
    return (
      `M${x} ${y}` +
      ` C${x - 30} ${y - 60} ${x - 150} ${y - 70} ${x - 150} ${y - 140}` +
      ` C${x - 150} ${y - 205} ${x - 70} ${y - 215} ${x - 60} ${y - 165}` +
      ` C${x - 50} ${y - 120} ${x - 125} ${y - 110} ${x - 120} ${y - 170}` +
      ` C${x - 115} ${y - 235} ${x - 10} ${y - 280} ${x + 90} ${y - 330}`
    );
  }
  const pad = 12;
  const maxX = bounds ? Math.max(pad, Math.round(bounds.width - pad)) : Number.POSITIVE_INFINITY;
  const maxY = bounds ? Math.max(pad, Math.round(bounds.height - pad)) : Number.POSITIVE_INFINITY;
  const clampX = (v: number) => Math.round(Math.max(pad, Math.min(maxX, v)));
  const clampY = (v: number) => Math.round(Math.max(pad, Math.min(maxY, v)));
  const tx = clampX(target.x);
  const ty = clampY(target.y);
  const dy = ty - y;
  const c1x = clampX(Math.min(x - 65, tx - 35));
  const c1y = clampY(y + dy * 0.25);
  const c2x = clampX(Math.max(18, tx - 72));
  const c2y = clampY(ty - dy * 0.32);
  return `M${x} ${y} C${c1x} ${c1y} ${c2x} ${c2y} ${tx} ${ty}`;
}

/**
 * Sky flight layer (#005) mounted inside the Capture modal card so the paper plane lifts off
 * from the Send TINA bot button and flies along a dotted arc directly into the active platform pill.
 */
export function LucianPaperPlaneSky({
  stageRef,
  originRef,
  targetRef,
  targetPlatform,
  launchCount,
  aborted = false,
  onArrive,
}: {
  stageRef: RefObject<HTMLDivElement | null>;
  originRef: RefObject<HTMLSpanElement | null>;
  targetRef?: RefObject<HTMLElement | null>;
  targetPlatform?: string | null;
  launchCount: number;
  aborted?: boolean;
  onArrive?: () => void;
}) {
  const [uiTheme] = useUiTheme();
  const isTet = uiTheme === "tet-2027";
  const rawId = useId();
  const maskId = `u005-m-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const svgRef = useRef<SVGSVGElement>(null);
  const trailRef = useRef<SVGPathElement>(null);
  const maskPathRef = useRef<SVGPathElement>(null);
  const activeCleanupRef = useRef<(() => void) | null>(null);
  const onArriveRef = useRef(onArrive);

  useEffect(() => {
    onArriveRef.current = onArrive;
  }, [onArrive]);

  useEffect(() => {
    if (aborted && activeCleanupRef.current) {
      activeCleanupRef.current();
      activeCleanupRef.current = null;
    }
  }, [aborted]);

  useEffect(() => {
    if (launchCount <= 0 || !canAnimatePaperPlane()) return;
    const stage = stageRef.current;
    const origin = originRef.current;
    const svg = svgRef.current;
    const tr = trailRef.current;
    const mk = maskPathRef.current;
    if (!stage || !origin || !svg || !tr || !mk) return;

    const stageRect = stage.getBoundingClientRect();
    const btnRect = origin.getBoundingClientRect();
    if (!stageRect.width || !stageRect.height) return;

    const w = Math.max(1, stage.offsetWidth || stageRect.width);
    const h = Math.max(1, stage.offsetHeight || stageRect.height);
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);

    const k = w / stageRect.width;
    const x = (btnRect.left - stageRect.left + btnRect.width / 2) * k;
    const y = (btnRect.top - stageRect.top + btnRect.height / 2) * k;

    const targetEl = targetRef?.current ?? null;
    const targetRect = targetEl?.getBoundingClientRect();
    const target =
      targetRect && targetRect.width > 0 && targetRect.height > 0
        ? {
            x: (targetRect.left - stageRect.left + targetRect.width / 2) * k,
            y: (targetRect.top - stageRect.top + targetRect.height / 2) * k,
          }
        : null;

    const tetFirework = getUiTheme() === "tet-2027";
    const d = buildPaperPlanePath({ x, y }, target, { width: w, height: h });

    tr.setAttribute("d", d);
    mk.setAttribute("d", d);
    tr.style.opacity = "";

    const fp = document.createElement("div");
    fp.className = tetFirework ? "u005-fp u005-fp--firework" : "u005-fp";
    fp.setAttribute("aria-hidden", "true");
    fp.innerHTML = tetFirework ? FLYING_FIREWORK_SVG : FLYING_PLANE_SVG;
    stage.appendChild(fp);

    const dur = target ? 1150 : 1500;
    const ease = "cubic-bezier(.42,0,.22,1)";
    const canPath =
      typeof window.CSS !== "undefined" &&
      typeof window.CSS.supports === "function" &&
      window.CSS.supports("offset-path", 'path("M0 0L1 1")');

    let planeAnim: Animation | undefined;
    if (canPath && typeof fp.animate === "function") {
      fp.style.offsetPath = `path("${d}")`;
      fp.style.offsetRotate = "auto";
      planeAnim = fp.animate(
        target
          ? [
              { offsetDistance: "0%", transform: "scale(.75)", opacity: 1 },
              { offsetDistance: "42%", transform: "scale(1.18)", opacity: 1, offset: 0.42 },
              { offsetDistance: "88%", transform: "scale(.82)", opacity: 1, offset: 0.88 },
              { offsetDistance: "100%", transform: "scale(.45)", opacity: 0 },
            ]
          : [
              { offsetDistance: "0%", transform: "scale(.75)" },
              { offsetDistance: "35%", transform: "scale(1.25)", offset: 0.35 },
              { offsetDistance: "100%", transform: "scale(.7)" },
            ],
        { duration: dur, easing: ease, fill: "forwards" },
      );
    } else if (typeof fp.animate === "function") {
      const endX = target ? target.x : x + 90;
      const endY = target ? target.y : y - 330;
      planeAnim = fp.animate(
        [
          { transform: `translate(${x - 17}px,${y - 15}px) scale(.75)`, opacity: 1 },
          { transform: `translate(${endX - 17}px,${endY - 15}px) rotate(-36deg) scale(.5)`, opacity: 0 },
        ],
        { duration: dur, easing: ease, fill: "forwards" },
      );
    }

    let maskAnim: Animation | undefined;
    if (typeof mk.animate === "function") {
      maskAnim = mk.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], {
        duration: dur,
        easing: ease,
        fill: "forwards",
      });
    }

    let burstEl: HTMLDivElement | null = null;
    let burstCleanupTimer: number | null = null;
    const arriveDelay = Math.round(dur * 0.82);
    const burstDelay = Math.round(dur * 0.76);

    const arriveTimer = target
      ? window.setTimeout(() => {
          onArriveRef.current?.();
        }, arriveDelay)
      : null;

    const burstTimer = tetFirework
      ? window.setTimeout(() => {
          const bx = target ? target.x : Math.min(w - 36, Math.max(36, x + 90));
          const by = target ? target.y : Math.max(40, y - 220);
          burstEl = spawnFireworkBurst(stage, bx, by);
          burstCleanupTimer = window.setTimeout(() => {
            burstEl?.remove();
            burstEl = null;
          }, FIREWORK_BURST_MS);
        }, burstDelay)
      : null;

    const cleanupTimer = window.setTimeout(() => {
      fp.remove();
      tr.style.opacity = "0";
    }, dur + 80);

    const stopFlight = () => {
      if (arriveTimer !== null) window.clearTimeout(arriveTimer);
      if (burstTimer !== null) window.clearTimeout(burstTimer);
      if (burstCleanupTimer !== null) window.clearTimeout(burstCleanupTimer);
      window.clearTimeout(cleanupTimer);
      planeAnim?.cancel();
      maskAnim?.cancel();
      fp.remove();
      burstEl?.remove();
      burstEl = null;
      tr.style.opacity = "0";
    };
    activeCleanupRef.current = stopFlight;

    return () => {
      activeCleanupRef.current = null;
      stopFlight();
    };
  }, [launchCount, stageRef, originRef, targetRef]);

  return (
    <svg
      ref={svgRef}
      className="u005-sky"
      viewBox="0 0 540 340"
      data-target-platform={targetPlatform ?? undefined}
      data-theme-fx={isTet ? "tet-firework" : "paper-plane"}
      aria-hidden="true"
    >
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x="-80" y="-120" width="760" height="620">
          <path
            ref={maskPathRef}
            className="u005-mk"
            fill="none"
            stroke="#fff"
            strokeWidth="8"
            strokeLinecap="round"
            pathLength={1}
            strokeDasharray="1 1"
            strokeDashoffset={1}
          />
        </mask>
      </defs>
      <path ref={trailRef} className="u005-tr" mask={`url(#${maskId})`} />
    </svg>
  );
}

/**
 * Paper plane send button (#005) adapted into TINA's primary `Send TINA bot` CTA pill.
 */
export function LucianPaperPlaneButton({
  label = "Send TINA bot",
  busyLabel = "Sending bot…",
  doneLabel = "Bot dispatched",
  state = "idle",
  disabled = false,
  originRef,
}: {
  label?: string;
  busyLabel?: string;
  doneLabel?: string;
  state?: PaperPlaneState;
  disabled?: boolean;
  originRef: RefObject<HTMLSpanElement | null>;
}) {
  const [uiTheme] = useUiTheme();
  const isTet = uiTheme === "tet-2027";
  const isBusy = state === "fly";
  const isDone = state === "done";
  const text = isDone ? doneLabel : isBusy ? busyLabel : label;

  return (
    <button
      type="submit"
      className={`ux u005-cta ${state !== "idle" ? state : ""}`}
      data-testid="lucian-paper-plane-button"
      data-state={state}
      data-theme-fx={isTet ? "tet-firework" : "paper-plane"}
      disabled={disabled || isBusy || isDone}
      aria-busy={isBusy || undefined}
    >
      <span ref={originRef} className="u005-btn" aria-hidden="true">
        <svg className="u005-rg" viewBox="0 0 50 50" aria-hidden="true">
          <circle cx="25" cy="25" r="23" />
        </svg>
        <svg className="u005-pl" viewBox="0 0 28 24" aria-hidden="true">
          {isTet ? (
            <>
              <path d="M19 6.5 27 12 19 17.5Z" fill="currentColor" />
              <path d="M8 8.2h11.2v7.6H8a1.4 1.4 0 0 1-1.4-1.4V9.6A1.4 1.4 0 0 1 8 8.2Z" fill="currentColor" opacity="0.88" />
              <path d="M7.5 8.2 11.5 8.2 8.8 4.4 6.5 5.4Z" fill="currentColor" opacity="0.65" />
              <path d="M7.5 15.8 11.5 15.8 8.8 19.6 6.5 18.6Z" fill="currentColor" opacity="0.65" />
              <path d="M6.6 9.6C4.2 10.1 2 11.1.8 12c1.2.9 3.4 1.9 5.8 2.4Z" fill="currentColor" opacity="0.52" />
            </>
          ) : (
            <>
              <path d="M1 3 27 12 10 13Z" fill="currentColor" />
              <path d="M10 13 27 12 6 22Z" fill="currentColor" opacity="0.72" />
              <path d="M10 13 27 12 12.5 17Z" fill="currentColor" opacity="0.46" />
            </>
          )}
        </svg>
        <svg className="u005-ck" viewBox="0 0 20 20" aria-hidden="true">
          <path d="M4 10.5 8.3 14.5 16 6" />
        </svg>
      </span>
      <span>{text}</span>
    </button>
  );
}
