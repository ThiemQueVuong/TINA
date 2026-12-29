"use client";
/** Bespoke Modern Oriental SVG icons for TINA's Tết Nguyên Đán Đinh Mùi 2027 theme.
 *  Hand-crafted, lightweight inline vectors — zero external runtime dependencies. */
import { useId, type SVGProps } from "react";
import { TINA_BUBBLE_PATH, TINA_RIM_PATH, TINA_WAVE_BARS, type TinaWaveBarSpec } from "../../ui-kit/tinaBrandGeometry";
import brandStyles from "../../ui-kit/tinaBrandMark.module.css";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

const TET_BAR_CLASS: Record<TinaWaveBarSpec["key"], string> = {
  outer1: brandStyles.barOuter1,
  inner1: brandStyles.barInner1,
  center: brandStyles.barCenter,
  inner2: brandStyles.barInner2,
  outer2: brandStyles.barOuter2,
};

/** Đèn lồng Hội An tối giản — đỏ son trầm + khung & tua rua vàng đồng. */
export function TetLanternIcon({ size = 18, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <path d="M12 1.8v2.4" stroke="#B45309" strokeWidth="1.4" strokeLinecap="round" />
      <rect x="8.8" y="4.2" width="6.4" height="1.9" rx="0.9" fill="#D97706" />
      <ellipse cx="12" cy="11.6" rx="6.6" ry="5.6" fill="#B91C1C" />
      <ellipse cx="12" cy="11.6" rx="3.4" ry="5.5" stroke="#FDE68A" strokeOpacity="0.65" strokeWidth="0.95" />
      <path d="M12 6.1v11" stroke="#FDE68A" strokeOpacity="0.55" strokeWidth="0.85" />
      <rect x="9.1" y="17.1" width="5.8" height="1.8" rx="0.85" fill="#D97706" />
      <path d="M12 18.9v3.3M10.4 18.9l-.6 2.6M13.6 18.9l.6 2.6" stroke="#D97706" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

/** Hoa Mai 5 cánh vàng đồng — biểu tượng mùa Xuân phương Nam. */
export function TetApricotIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <g fill="#F59E0B" stroke="#B45309" strokeWidth="0.8">
        <circle cx="12" cy="6.2" r="3.4" />
        <circle cx="17.5" cy="10.2" r="3.4" />
        <circle cx="15.4" cy="16.7" r="3.4" />
        <circle cx="8.6" cy="16.7" r="3.4" />
        <circle cx="6.5" cy="10.2" r="3.4" />
      </g>
      <circle cx="12" cy="12" r="2.2" fill="#FFFDF9" />
      <circle cx="12" cy="12" r="1.15" fill="#B91C1C" />
      <g fill="#D97706">
        <circle cx="12" cy="9.4" r="0.55" />
        <circle cx="14.4" cy="11.2" r="0.55" />
        <circle cx="13.5" cy="14" r="0.55" />
        <circle cx="10.5" cy="14" r="0.55" />
        <circle cx="9.6" cy="11.2" r="0.55" />
      </g>
    </svg>
  );
}

/** Hoa Đào 5 cánh hồng phai — biểu tượng mùa Xuân phương Bắc. */
export function TetPeachIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <g fill="#FDA4AF" stroke="#E11D48" strokeOpacity="0.55" strokeWidth="0.75">
        <ellipse cx="12" cy="6.4" rx="2.7" ry="3.7" />
        <ellipse cx="17.3" cy="10.3" rx="2.7" ry="3.7" transform="rotate(72 17.3 10.3)" />
        <ellipse cx="15.3" cy="16.5" rx="2.7" ry="3.7" transform="rotate(144 15.3 16.5)" />
        <ellipse cx="8.7" cy="16.5" rx="2.7" ry="3.7" transform="rotate(216 8.7 16.5)" />
        <ellipse cx="6.7" cy="10.3" rx="2.7" ry="3.7" transform="rotate(288 6.7 10.3)" />
      </g>
      <circle cx="12" cy="12" r="2.1" fill="#FFF1F2" />
      <circle cx="12" cy="12" r="1.1" fill="#B91C1C" />
    </svg>
  );
}

/** Vân mây cát tường cách điệu theo mỹ thuật Á Đông hiện đại. */
export function TetCloudIcon({ size = 20, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 28 18"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <path
        d="M3.5 13.5h19.2c2.1 0 3.3-1.2 3.3-2.6 0-1.4-1.2-2.5-2.7-2.5-.5 0-1 .1-1.4.4-.5-2.6-2.8-4.5-5.6-4.5-2.4 0-4.4 1.3-5.3 3.3-.6-.4-1.3-.6-2.1-.6-2 0-3.6 1.5-3.8 3.4-.5-.2-1-.3-1.6-.3-1.4 0-2.5 1-2.5 2.1 0 1 1 1.3 2.5 1.3Z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M11.5 13.5c0-1.2 1-2.1 2.2-2.1 1 0 1.8.7 1.8 1.6"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Phong bao Lì Xì tối giản với khóa tròn vàng đồng. */
export function TetEnvelopeIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <rect x="5" y="2.5" width="14" height="19" rx="2.4" fill="#B91C1C" stroke="#D97706" strokeWidth="1.2" />
      <path d="M5.4 7.5c4.2 3.1 9 3.1 13.2 0" stroke="#FDE68A" strokeWidth="1.25" strokeLinecap="round" />
      <circle cx="12" cy="10.2" r="2.2" fill="#F59E0B" stroke="#FFFDF9" strokeWidth="0.8" />
      <rect x="11.15" y="9.35" width="1.7" height="1.7" rx="0.25" fill="#991B1B" />
    </svg>
  );
}

/** Ấn triện vuông son đỏ Đinh Mùi 2027 (chữ triện cách điệu tối giản). */
export function TetSealIcon({ size = 20, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <rect x="2" y="2" width="20" height="20" rx="4" fill="#B91C1C" stroke="#D97706" strokeWidth="1.25" />
      <rect x="4.5" y="4.5" width="15" height="15" rx="2.2" stroke="#FDE68A" strokeOpacity="0.7" strokeWidth="0.9" />
      <text
        x="12"
        y="15.3"
        textAnchor="middle"
        fill="#FFFDF9"
        fontSize="8.6"
        fontWeight="700"
        fontFamily="Georgia, 'Times New Roman', serif"
        letterSpacing="0.04em"
      >
        27
      </text>
    </svg>
  );
}

/** Mặt Trời Trống Đồng Đông Sơn 12 cánh sao tối giản — biểu tượng di sản Việt Nam. */
export function TetDongSonIcon({ size = 18, ...props }: IconProps) {
  const rays = Array.from({ length: 12 }, (_, i) => i * 30);
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <circle cx="12" cy="12" r="10.2" stroke="#B45309" strokeWidth="1.15" />
      <circle cx="12" cy="12" r="7.5" stroke="#D97706" strokeWidth="0.8" strokeDasharray="1.8 1.5" />
      <circle cx="12" cy="12" r="2.6" fill="#B91C1C" stroke="#D97706" strokeWidth="0.8" />
      {rays.map((deg) => (
        <path
          key={deg}
          d="M12 4.9L12.75 8.8H11.25L12 4.9Z"
          fill="#D97706"
          transform={`rotate(${deg} 12 12)`}
        />
      ))}
    </svg>
  );
}

const TET_STATE_CLASS: Record<"idle" | "live" | "thinking" | "approval", string> = {
  idle: "",
  live: brandStyles.live,
  thinking: brandStyles.thinking,
  approval: brandStyles.approval,
};

/** Logo MeetTINA phiên bản Tết Đỏ Son & Nhũ Vàng (đồng bộ hình học V2 Arched Pro + Multi-State Wave). */
export function TetBrandLogo({
  size = 22,
  live = false,
  state,
  interactive = false,
  className,
  ...props
}: IconProps & {
  live?: boolean;
  state?: "idle" | "live" | "thinking" | "approval";
  interactive?: boolean;
}) {
  const uid = useId().replace(/:/g, "");
  const gradId = `tet-bg-${uid}`;
  const glowId = `tet-gl-${uid}`;
  const goldId = `tet-gd-${uid}`;
  const rimId = `tet-rm-${uid}`;
  const clipId = `tet-cl-${uid}`;
  const resolvedState = state ?? (live ? "live" : "idle");
  const mergedClass = [
    brandStyles.mark,
    TET_STATE_CLASS[resolvedState],
    interactive && resolvedState === "idle" ? brandStyles.interactive : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className={mergedClass}
      {...props}
    >
      <defs>
        <linearGradient id={gradId} x1="10" y1="4" x2="54" y2="57" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#DC2626" />
          <stop offset="50%" stopColor="#B91C1C" />
          <stop offset="100%" stopColor="#7F1D1D" />
        </linearGradient>
        <radialGradient id={glowId} cx="32" cy="18" r="28" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FBBF24" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#7F1D1D" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={goldId} x1="0" y1="15" x2="0" y2="26" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FEF3C7" />
          <stop offset="100%" stopColor="#F59E0B" />
        </linearGradient>
        <linearGradient id={rimId} x1="32" y1="4.5" x2="32" y2="59" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FDE68A" stopOpacity="0.72" />
          <stop offset="50%" stopColor="#D97706" stopOpacity="0.45" />
          <stop offset="100%" stopColor="#78350F" stopOpacity="0.35" />
        </linearGradient>
        <clipPath id={clipId}>
          <path d={TINA_BUBBLE_PATH} />
        </clipPath>
      </defs>
      <path d={TINA_BUBBLE_PATH} fill={`url(#${gradId})`} />
      <path d={TINA_BUBBLE_PATH} fill={`url(#${glowId})`} />
      <g clipPath={`url(#${clipId})`} fill="none" stroke="#FDE68A" strokeWidth="0.9">
        <circle className={brandStyles.ringPulse} cx="32" cy="24" r="15.5" strokeOpacity="0.12" />
        <circle className={brandStyles.ringPulse} cx="32" cy="24" r="23.5" strokeOpacity="0.07" />
      </g>
      <path d={TINA_RIM_PATH} fill="none" stroke={`url(#${rimId})`} strokeWidth="1.4" />
      <g fill="#450A0A" fillOpacity="0.32" transform="translate(0, 1.5)">
        {TINA_WAVE_BARS.map((bar) => (
          <rect
            key={`ts-${bar.key}`}
            className={TET_BAR_CLASS[bar.key]}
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
          key={`t-${bar.key}`}
          className={TET_BAR_CLASS[bar.key]}
          x={bar.x}
          y={bar.y}
          width={bar.width}
          height={bar.height}
          rx={bar.rx}
          fill={bar.role === "outer" ? `url(#${goldId})` : "#FFFDF9"}
        />
      ))}
    </svg>
  );
}

/** Biểu tượng nhỏ đầu Lân Tết cho badge / menu. */
export function TetLionIcon({ size = 16, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" {...props}>
      <path d="M12 2.5L13.6 6H10.4L12 2.5Z" fill="#F59E0B" />
      <circle cx="5.5" cy="8.5" r="2.6" fill="#FFFDF9" stroke="#D97706" strokeWidth="1" />
      <circle cx="18.5" cy="8.5" r="2.6" fill="#FFFDF9" stroke="#D97706" strokeWidth="1" />
      <rect x="5" y="6" width="14" height="12.5" rx="5.5" fill="#B91C1C" stroke="#D97706" strokeWidth="1.2" />
      <path d="M7.5 10.2c.8-.9 2-.9 2.8 0M13.7 10.2c.8-.9 2-.9 2.8 0" stroke="#FDE68A" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="9" cy="12.5" r="1.4" fill="#1F1412" />
      <circle cx="15" cy="12.5" r="1.4" fill="#1F1412" />
      <circle cx="8.6" cy="12.1" r="0.45" fill="#FFFDF9" />
      <circle cx="14.6" cy="12.1" r="0.45" fill="#FFFDF9" />
      <ellipse cx="12" cy="15" rx="2.1" ry="1.4" fill="#F59E0B" />
      <path d="M8.5 18.8h7" stroke="#FFFDF9" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}
