"use client";

import { useEffect, useId, useState, type SVGProps } from "react";
import { useShouldReduceMotion } from "@animate-ui/react/utils/motion";
import { useUiTheme } from "../app/theme";
import { TetBrandLogo } from "../web/tet/TetIcons";
import { TINA_BUBBLE_PATH, TINA_RIM_PATH, TINA_WAVE_BARS, type TinaWaveBarSpec } from "./tinaBrandGeometry";
import styles from "./tinaBrandMark.module.css";

export type TinaBrandMarkState = "idle" | "live" | "thinking" | "approval";

export interface TinaBrandMarkProps extends Omit<SVGProps<SVGSVGElement>, "width" | "height"> {
  /** Square icon size in px (default 22). */
  size?: number;
  /** Semantic Meeting Agent state: idle, live (in-call), thinking (processing), approval (needs confirmation). */
  state?: TinaBrandMarkState;
  /** Convenience shorthand for live meeting status; sets state="live" when `state` is not passed. */
  live?: boolean;
  /** Enable one-shot subtle acoustic ripple when hovering the logo or its `.tina-brand-hover-host` / `.tina-web-brand-btn` parent while idle. */
  interactive?: boolean;
  /** Follow UI theme overrides such as Tết 2027 (default true). */
  themeAware?: boolean;
}

const BAR_CLASS: Record<TinaWaveBarSpec["key"], string> = {
  outer1: styles.barOuter1,
  inner1: styles.barInner1,
  center: styles.barCenter,
  inner2: styles.barInner2,
  outer2: styles.barOuter2,
};

const STATE_CLASS: Record<TinaBrandMarkState, string> = {
  idle: "",
  live: styles.live,
  thinking: styles.thinking,
  approval: styles.approval,
};

/**
 * MeetTINA V2 Arched Pro brand mark — sculpted superellipse conversation bubble
 * with G1-rounded tail and 5-bar acoustic wave T. Static at rest; adapts across
 * `live`, `thinking`, and `approval` agent states (pauses when tab is hidden or
 * reduced motion is enabled) and supports a crisp one-shot hover ripple.
 */
export function TinaBrandMark({
  size = 22,
  state,
  live = false,
  interactive = false,
  themeAware = true,
  className,
  ...svgProps
}: TinaBrandMarkProps) {
  const uid = useId().replace(/:/g, "");
  const [uiTheme] = useUiTheme();
  const reducedMotion = useShouldReduceMotion();
  const [tabHidden, setTabHidden] = useState(false);

  const resolvedState: TinaBrandMarkState = state ?? (live ? "live" : "idle");
  const isLiveFlag = live || resolvedState === "live";

  useEffect(() => {
    if (resolvedState === "idle" || typeof document === "undefined") {
      setTabHidden(false);
      return;
    }
    const sync = () => setTabHidden(document.hidden);
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, [resolvedState]);

  const animating = resolvedState !== "idle" && !reducedMotion && !tabHidden;
  const hoverInteractive = interactive && resolvedState === "idle" && !reducedMotion;
  const mergedClass = [
    styles.mark,
    animating ? STATE_CLASS[resolvedState] : "",
    hoverInteractive ? styles.interactive : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  if (themeAware && uiTheme === "tet-2027") {
    return (
      <TetBrandLogo
        size={size}
        state={animating ? resolvedState : "idle"}
        live={animating && resolvedState === "live"}
        interactive={hoverInteractive}
        className={mergedClass}
        data-brand-mark="tet-2027"
        data-state={resolvedState}
        data-live={isLiveFlag ? "true" : "false"}
        data-animating={animating ? "true" : "false"}
        {...svgProps}
      />
    );
  }

  const isApproval = resolvedState === "approval";
  const bgId = `tina-bg-${uid}`;
  const glowId = `tina-gl-${uid}`;
  const sheenId = `tina-sh-${uid}`;
  const rimId = `tina-rm-${uid}`;
  const outerId = `tina-mt-${uid}`;
  const innerId = `tina-in-${uid}`;
  const clipId = `tina-cl-${uid}`;

  const fillForRole = (role: TinaWaveBarSpec["role"]): string => {
    if (role === "outer") return `url(#${outerId})`;
    if (role === "inner") return `url(#${innerId})`;
    return "#FFFFFF";
  };

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className={mergedClass}
      data-brand-mark="tina-v2"
      data-state={resolvedState}
      data-live={isLiveFlag ? "true" : "false"}
      data-animating={animating ? "true" : "false"}
      {...svgProps}
    >
      <defs>
        <linearGradient id={bgId} x1="10" y1="4" x2="54" y2="57" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#24977F" />
          <stop offset="48%" stopColor="#166A5A" />
          <stop offset="100%" stopColor="#09312A" />
        </linearGradient>
        <radialGradient id={glowId} cx="32" cy="18" r="28" gradientUnits="userSpaceOnUse">
          <stop
            offset="0%"
            stopColor={isApproval ? "#FBBF24" : "#58DFB9"}
            stopOpacity={isApproval ? "0.34" : "0.36"}
          />
          <stop offset="55%" stopColor="#1A7A67" stopOpacity="0.07" />
          <stop offset="100%" stopColor="#09312A" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={sheenId} x1="32" y1="4.5" x2="32" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#DDFDF2" stopOpacity="0.22" />
          <stop offset="100%" stopColor="#DDFDF2" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={rimId} x1="32" y1="4.5" x2="32" y2="59" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={isApproval ? "#FDE68A" : "#CEF8E8"} stopOpacity={isApproval ? "0.72" : "0.6"} />
          <stop offset="42%" stopColor={isApproval ? "#F59E0B" : "#7FD5B8"} stopOpacity={isApproval ? "0.28" : "0.18"} />
          <stop offset="100%" stopColor="#06221C" stopOpacity="0.28" />
        </linearGradient>
        <linearGradient id={outerId} x1="0" y1="15" x2="0" y2="26" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={isApproval ? "#FEF3C7" : "#DCFCF0"} />
          <stop offset="100%" stopColor={isApproval ? "#F59E0B" : "#65C9A7"} />
        </linearGradient>
        <linearGradient id={innerId} x1="0" y1="14" x2="0" y2="30" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor={isApproval ? "#FEF3C7" : "#D2F6E9"} />
        </linearGradient>
        <clipPath id={clipId}>
          <path d={TINA_BUBBLE_PATH} />
        </clipPath>
      </defs>

      <path d={TINA_BUBBLE_PATH} fill={`url(#${bgId})`} />
      <path d={TINA_BUBBLE_PATH} fill={`url(#${glowId})`} />
      <path d={TINA_BUBBLE_PATH} fill={`url(#${sheenId})`} />

      <g clipPath={`url(#${clipId})`} fill="none" stroke={isApproval ? "#FDE68A" : "#B6F2DC"} strokeWidth="0.9">
        <circle className={styles.ringPulse} cx="32" cy="24" r="15.5" strokeOpacity="0.1" />
        <circle className={styles.ringPulse} cx="32" cy="24" r="23.5" strokeOpacity="0.06" />
      </g>

      <path d={TINA_RIM_PATH} fill="none" stroke={`url(#${rimId})`} strokeWidth="1.35" />

      <g fill="#051E19" fillOpacity="0.3" transform="translate(0, 1.6)">
        {TINA_WAVE_BARS.map((bar) => (
          <rect
            key={`s-${bar.key}`}
            className={BAR_CLASS[bar.key]}
            x={bar.x}
            y={bar.y}
            width={bar.width}
            height={bar.height}
            rx={bar.rx}
          />
        ))}
      </g>

      {TINA_WAVE_BARS.map((bar) => (
        <rect
          key={bar.key}
          className={BAR_CLASS[bar.key]}
          x={bar.x}
          y={bar.y}
          width={bar.width}
          height={bar.height}
          rx={bar.rx}
          fill={fillForRole(bar.role)}
        />
      ))}
    </svg>
  );
}

export default TinaBrandMark;
