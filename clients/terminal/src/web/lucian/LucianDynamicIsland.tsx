"use client";
// Lucian UX/UI Prompt #459 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#459
import { useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, ChevronDown, ChevronLeft, ChevronRight, Video } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { MeetingPlatformIcon, resolvePlatformVisual } from "../MeetingPlatformIcon";
import type { MeetingMock } from "../../surfaces/meetingModel";
import { ScrollArea } from "../../ui-kit/ScrollArea";
import "./lucian-459.css";

interface LiveStatusMeta {
  tone: "live" | "warn";
  label: string;
  compactLabel: string | null;
  capturing: boolean;
}

function resolveLiveMeta(liveStatus?: string): LiveStatusMeta {
  const s = (liveStatus ?? "").trim().toLowerCase();
  if (s === "joining" || s === "requested") {
    return { tone: "warn", label: "Joining meeting", compactLabel: "Joining", capturing: false };
  }
  if (s === "awaiting_admission") {
    return { tone: "warn", label: "Waiting for host", compactLabel: "Waiting", capturing: false };
  }
  if (s === "needs_help") {
    return { tone: "warn", label: "Needs attention", compactLabel: "Needs help", capturing: false };
  }
  if (s === "stopping") {
    return { tone: "warn", label: "Wrapping up", compactLabel: "Stopping", capturing: false };
  }
  return { tone: "live", label: "Live", compactLabel: null, capturing: true };
}

function formatElapsed(startIso?: string): string {
  if (!startIso) return "Live";
  const start = Date.parse(startIso);
  if (!Number.isFinite(start)) return "Live";
  const sec = Math.max(0, Math.floor((Date.now() - start) / 1000));
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const rem = sec % 60;
  if (hrs > 0) return `${hrs}:${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  return `${mins}:${String(rem).padStart(2, "0")}`;
}

function formatCompactTitle(title: string, platformLabel: string): string {
  const escaped = platformLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = title.replace(new RegExp(`^${escaped}\\s*[·•:\\-–—]\\s*`, "i"), "").trim();
  return stripped || title;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function CompactPlatformGlyph({ platform }: { platform?: string }) {
  const visual = resolvePlatformVisual(platform);
  if (visual.logoSrc) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={visual.logoSrc}
        width={14}
        height={14}
        alt=""
        decoding="async"
        className="u459-pf-img"
        aria-hidden="true"
      />
    );
  }
  return <Video size={13} strokeWidth={1.9} className="u459-pf-svg" aria-hidden="true" />;
}

export function LucianDynamicIsland({
  liveMeetings,
  onOpenMeeting,
}: {
  liveMeetings: MeetingMock[];
  onOpenMeeting: (meetingId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [index, setIndex] = useState(0);
  const [pressed, setPressed] = useState(false);
  const [, setTick] = useState(0);
  const reducedMotion = useReducedMotion();

  const rootRef = useRef<HTMLDivElement>(null);
  const atRef = useRef<HTMLDivElement>(null);
  const islRef = useRef<HTMLDivElement>(null);
  const tapRef = useRef<HTMLButtonElement>(null);
  const detailsId = useId();
  const swipedRef = useRef(false);
  const dragRef = useRef<{ x: number; dx: number; id: number; cap: boolean } | null>(null);

  const count = liveMeetings.length;
  const safeIdx = count > 0 ? index % count : 0;
  const active = liveMeetings[safeIdx];

  useEffect(() => {
    if (count === 0) {
      setExpanded(false);
      return;
    }
    const timer = window.setInterval(() => setTick((t) => t + 1), 1000);
    return () => window.clearInterval(timer);
  }, [count]);

  useEffect(() => {
    if (!expanded) return;
    const onOutside = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setExpanded(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (rootRef.current?.contains(document.activeElement)) tapRef.current?.focus();
      setExpanded(false);
    };
    document.addEventListener("mousedown", onOutside);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onOutside);
      window.removeEventListener("keydown", onKey);
    };
  }, [expanded]);

  if (!active) return null;

  const title = (active.title_custom || active.title || "Live meeting").trim();
  const visual = resolvePlatformVisual(active.platform);
  const compactTitle = formatCompactTitle(title, visual.label);
  const liveMeta = resolveLiveMeta(active.live_status);
  const elapsed = formatElapsed(active.start_time);
  const compactStatus = liveMeta.compactLabel ?? elapsed;
  const participantCount = active.participants?.length || active.attendees?.length || 0;
  const otherMeetings = count > 1 ? liveMeetings.filter((m) => m.id !== active.id) : [];

  const nudge = (dir: number) => {
    const el = atRef.current;
    if (!el || reducedMotion || prefersReducedMotion() || typeof el.animate !== "function") return;
    el.animate(
      [
        { transform: `translateX(${dir * 10}px)` },
        { transform: `translateX(${-dir * 3}px)`, offset: 0.55 },
        { transform: "none" },
      ],
      { duration: 380, easing: "ease-out" },
    );
  };

  const cycle = (dir: number, quiet = false) => {
    if (count <= 1) return;
    setIndex((cur) => (cur + dir + count) % count);
    if (!quiet) nudge(dir);
  };

  const finishDrag = () => {
    const drag = dragRef.current;
    if (!drag) return;
    const d = drag.dx;
    dragRef.current = null;
    setPressed(false);
    if (atRef.current) {
      atRef.current.classList.remove("is-drag");
      atRef.current.style.transform = "";
    }
    if (count > 1 && Math.abs(d) > 36) {
      swipedRef.current = true;
      window.setTimeout(() => {
        swipedRef.current = false;
      }, 0);
      setExpanded(false);
      cycle(d < 0 ? 1 : -1, true);
    }
  };

  const ariaLabel = `Live meeting: ${title}, ${compactStatus}${expanded ? ", expanded" : ""}`;

  return (
    <div
      ref={rootRef}
      className="ux u459"
      data-testid="lucian-dynamic-island"
      data-tone={liveMeta.tone}
      data-expanded={expanded ? "true" : undefined}
    >
      <div ref={atRef} className="u459-at">
        <div
          ref={islRef}
          className={`u459-i ${pressed ? "is-press" : ""}`}
          onClick={() => {
            if (swipedRef.current) {
              swipedRef.current = false;
              return;
            }
            setExpanded((v) => !v);
          }}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            dragRef.current = { x: e.clientX, dx: 0, id: e.pointerId, cap: false };
            setPressed(true);
            atRef.current?.classList.add("is-drag");
          }}
          onPointerMove={(e) => {
            const drag = dragRef.current;
            if (!drag) return;
            drag.dx = e.clientX - drag.x;
            const r = Math.sign(drag.dx) * Math.min(40, Math.abs(drag.dx) * 0.36);
            if (atRef.current) atRef.current.style.transform = `translateX(${r.toFixed(1)}px)`;
            if (Math.abs(drag.dx) > 8) {
              setPressed(false);
              if (!drag.cap && islRef.current) {
                drag.cap = true;
                try {
                  islRef.current.setPointerCapture(drag.id);
                } catch {
                  /* ignore */
                }
              }
            }
          }}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onLostPointerCapture={finishDrag}
        >
          <button
            ref={tapRef}
            type="button"
            className="u459-tap"
            aria-expanded={expanded}
            aria-controls={expanded ? detailsId : undefined}
            aria-label={ariaLabel}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                e.preventDefault();
                cycle(e.key === "ArrowRight" ? 1 : -1);
              } else if (e.key === "Escape" && expanded) {
                e.preventDefault();
                e.stopPropagation();
                setExpanded(false);
              }
            }}
          />

          <div className="u459-v u459-cp is-on" aria-hidden="true">
            <span className="u459-live-dot" />
            <span className="u459-pf">
              <CompactPlatformGlyph platform={active.platform} />
            </span>
            <span className="u459-cp-title">{compactTitle}</span>
            <span className="u459-cp-sep" />
            <span className="u459-ct">{compactStatus}</span>
            {liveMeta.capturing && (
              <span className="u459-eq">
                <i />
                <i />
                <i />
                <i />
              </span>
            )}
            {count > 1 && <span className="u459-count">+{count - 1}</span>}
            <ChevronDown size={13} strokeWidth={2} className="u459-chev" />
          </div>
        </div>
      </div>

      {expanded && (
        <div className="u459-xp-anchor">
          <motion.div
            id={detailsId}
            className="u459-xp"
            data-tone={liveMeta.tone}
            initial={reducedMotion ? false : { opacity: 0, y: -6, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={
              reducedMotion
                ? { duration: 0 }
                : { type: "spring", stiffness: 460, damping: 32, mass: 0.7 }
            }
          >
            <div className="u459-xp-head">
              <span className="u459-xp-status">
                <span className="u459-live-dot" aria-hidden="true" />
                <span>{liveMeta.label}</span>
                {liveMeta.capturing && (
                  <span className="u459-eq u459-eq-sm" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                    <i />
                  </span>
                )}
              </span>

              <div className="u459-xp-meta-right">
                {elapsed !== "Live" && <span className="u459-xp-elapsed">{elapsed}</span>}
                {count > 1 && (
                  <div className="u459-xp-pager">
                    <button
                      type="button"
                      className="u459-nav-btn"
                      aria-label="Previous live meeting"
                      title="Previous live meeting"
                      onClick={() => cycle(-1, true)}
                    >
                      <ChevronLeft size={13} strokeWidth={2} aria-hidden="true" />
                    </button>
                    <span className="u459-xp-pager-num">
                      {safeIdx + 1}/{count}
                    </span>
                    <button
                      type="button"
                      className="u459-nav-btn"
                      aria-label="Next live meeting"
                      title="Next live meeting"
                      onClick={() => cycle(1, true)}
                    >
                      <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>
            </div>

            <div className="u459-xp-main">
              <div className="u459-who">
                <MeetingPlatformIcon platform={active.platform} phase="live" size={34} />
                <div className="u459-wt">
                  <strong title={title}>{title}</strong>
                  <span>
                    {visual.label}
                    {participantCount > 0
                      ? ` · ${participantCount} ${participantCount === 1 ? "participant" : "participants"}`
                      : ""}
                  </span>
                </div>
              </div>

              <button
                type="button"
                className="u459-open-btn"
                aria-label="Open live meeting"
                title="Open Live Assist"
                onClick={() => {
                  setExpanded(false);
                  onOpenMeeting(active.id);
                }}
              >
                <span>Open</span>
                <ArrowUpRight size={14} strokeWidth={2.1} aria-hidden="true" />
              </button>
            </div>

            {otherMeetings.length > 0 && (
              <div className="u459-others" role="group" aria-label="Other live meetings">
                <div className="u459-others-head">Also live</div>
                <ScrollArea
                  maxHeight={148}
                  className="u459-others-list"
                  contentClassName="u459-others-list-content"
                >
                  {otherMeetings.map((m) => {
                    const mTitle = (m.title_custom || m.title || "Live meeting").trim();
                    const mMeta = resolveLiveMeta(m.live_status);
                    const mElapsed = mMeta.compactLabel ?? formatElapsed(m.start_time);
                    return (
                      <button
                        key={m.id}
                        type="button"
                        className="u459-other-row"
                        onClick={() => {
                          setExpanded(false);
                          onOpenMeeting(m.id);
                        }}
                      >
                        <span className="u459-other-pf" aria-hidden="true">
                          <CompactPlatformGlyph platform={m.platform} />
                        </span>
                        <span className="u459-other-title">{mTitle}</span>
                        <span
                          className={`u459-other-time ${mMeta.tone === "warn" ? "is-warn" : ""}`}
                        >
                          {mElapsed}
                        </span>
                      </button>
                    );
                  })}
                </ScrollArea>
              </div>
            )}
          </motion.div>
        </div>
      )}

      <p className="u459-live" role="status">
        {expanded ? ariaLabel : ""}
      </p>
    </div>
  );
}
