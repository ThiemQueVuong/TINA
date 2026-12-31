"use client";

import { useRef, type CSSProperties, type ReactNode } from "react";
import { BorderBeam, type BorderBeamColorVariant, type BorderBeamSize } from "border-beam";
import { useTheme, useUiTheme } from "../app/theme";
import styles from "./agentComposerBeam.module.css";

const COMPOSER_BEAM_CSS = `
[data-beam="{id}"] {
  overflow: visible;
}
@media (prefers-reduced-motion: reduce) {
  [data-beam="{id}"],
  [data-beam="{id}"][data-active],
  [data-beam="{id}"][data-fading],
  [data-beam="{id}"][data-active]::after,
  [data-beam="{id}"][data-fading]::after,
  [data-beam="{id}"][data-active]::before,
  [data-beam="{id}"][data-fading]::before,
  [data-beam="{id}"][data-active] [data-beam-bloom],
  [data-beam="{id}"][data-fading] [data-beam-bloom] {
    animation: none !important;
  }
}
`;

export type AgentComposerBeamMode = "idle" | "busy" | "input" | "approval";

export interface AgentComposerBeamProps {
  children: ReactNode;
  /** Semantic processing state. When omitted, falls back to `busy ? "busy" : "idle"`. */
  mode?: AgentComposerBeamMode;
  /** Convenience shorthand for `mode="busy"` when `mode` is not supplied. */
  busy?: boolean;
  /** Explicitly disables the beam when false (e.g. read-only / disabled composer). */
  active?: boolean;
  /** Override Libraries.dev BorderBeam preset. */
  size?: BorderBeamSize;
  /** Override beam color palette (avoids forest/candy/ice/gold presets with syntax bugs in border-beam@1.4.1). */
  colorVariant?: BorderBeamColorVariant;
  /** Override glow intensity (0–1). */
  strength?: number;
  /** Override animation cycle duration in seconds. */
  duration?: number;
  /** Explicit radius in px matching the wrapped composer box. */
  borderRadius?: number;
  className?: string;
  style?: CSSProperties;
  "data-testid"?: string;
}

const MODE_PRESETS: Record<
  Exclude<AgentComposerBeamMode, "idle">,
  { size: BorderBeamSize; strength: number; duration: number; variant: "colorful" | "ocean" | "sunset" }
> = {
  busy: { size: "md", strength: 0.75, duration: 2.4, variant: "colorful" },
  input: { size: "line", strength: 0.6, duration: 2.8, variant: "ocean" },
  approval: { size: "pulse-inner", strength: 0.72, duration: 2.6, variant: "sunset" },
};

/**
 * State-aware Libraries.dev BorderBeam frame for every TINA agent chat composer.
 * Stays completely off while idle; animates only when processing:
 * - "busy": full traveling border beam (`md`, colorful / sunset on Tết)
 * - "input": subtle bottom traveling bar (`line`, ocean / sunset on Tết) for voice/upload
 * - "approval": calm contained breathing pulse (`pulse-inner`, sunset) for pending tool approvals
 */
export function AgentComposerBeam({
  children,
  mode,
  busy = false,
  active = true,
  size,
  colorVariant,
  strength,
  duration,
  borderRadius,
  className,
  style,
  "data-testid": testId = "agent-composer-beam",
}: AgentComposerBeamProps) {
  const [theme] = useTheme();
  const [uiTheme] = useUiTheme();
  const lastActiveModeRef = useRef<Exclude<AgentComposerBeamMode, "idle">>("busy");

  const effectiveMode: AgentComposerBeamMode = !active
    ? "idle"
    : mode ?? (busy ? "busy" : "idle");

  if (effectiveMode !== "idle") {
    lastActiveModeRef.current = effectiveMode;
  }

  // Keep the previous active style during the 0.5s fade-out so the beam doesn't jump shapes.
  const visualMode = effectiveMode === "idle" ? lastActiveModeRef.current : effectiveMode;
  const preset = MODE_PRESETS[visualMode];
  const resolvedVariant: BorderBeamColorVariant =
    colorVariant ?? (uiTheme === "tet-2027" ? "sunset" : preset.variant);
  const isActive = effectiveMode !== "idle";
  const mergedClass = className ? `${styles.beam} ${className}` : styles.beam;

  return (
    <BorderBeam
      size={size ?? preset.size}
      colorVariant={resolvedVariant}
      theme={theme}
      strength={strength ?? preset.strength}
      duration={duration ?? preset.duration}
      active={isActive}
      borderRadius={borderRadius}
      css={COMPOSER_BEAM_CSS}
      className={mergedClass}
      style={style}
      data-testid={testId}
      data-beam-mode={effectiveMode}
      data-busy={effectiveMode === "busy" ? "true" : undefined}
    >
      {children}
    </BorderBeam>
  );
}
