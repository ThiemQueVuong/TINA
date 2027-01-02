"use client";
/** OkfBrandMarks — Company domain logo (with safe same-origin proxy + instant square monogram fallback)
 *  and crisp inline brand SVG marks for Knowledge & Memory sources (Google Meet, Zoom, Teams,
 *  Slack, GitHub, Discord, Jitsi, Notion, Linear, Calendar). */
import { useEffect, useState, type CSSProperties } from "react";
import { KnowledgeIcon, type KnowledgeIconName } from "./KnowledgeIcon";
import {
  extractMeetingIdFromRecord,
  getRecordMonogram,
  type OkfMeetingPlatformRef,
} from "./okfWorkspaceModel";
import styles from "./okfBrandMarks.module.css";

const PUBLIC_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const PUBLIC_TLD_RE = /^[a-z]{2,24}$/;
const RESERVED_TLDS = new Set([
  "localhost",
  "local",
  "internal",
  "lan",
  "home",
  "corp",
  "intranet",
  "arpa",
  "test",
  "example",
  "invalid",
  "onion",
]);
const PERSONAL_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "icloud.com",
  "me.com",
  "proton.me",
  "protonmail.com",
  "fastmail.com",
]);
const SAFE_LOCAL_LOGO_RE = /^\/(?:platform-logos|provider-logos)\/[a-z0-9._-]+\.(?:svg|png|webp|jpg)$/i;

const failedLogoSrcs = new Set<string>();

export function resetCompanyLogoFailureCache(): void {
  failedLogoSrcs.clear();
}

/** Normalize a company `domain` or `website` value into a clean public hostname (or null). */
export function normalizeCompanyDomain(raw?: string | null): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (!value || value.length > 512 || /[\s<>'"\\]/.test(value)) return null;

  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    if (value.includes("://") || value.startsWith("//")) return null;
    value = `https://${value}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password) return null;

  let host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("www.")) host = host.slice(4);
  if (!host || host.length > 253 || !PUBLIC_HOSTNAME_RE.test(host)) return null;

  const labels = host.split(".");
  const tld = labels[labels.length - 1] ?? "";
  if (!PUBLIC_TLD_RE.test(tld) || RESERVED_TLDS.has(tld)) return null;
  if (labels.some((label) => label === "localhost")) return null;

  return host;
}

/** Resolve a company's public domain from OKF properties (`domain` → `website` → work `email`). */
export function resolveCompanyDomain(props?: Readonly<Record<string, string>> | null): string | null {
  if (!props) return null;
  const direct = normalizeCompanyDomain(props.domain) ?? normalizeCompanyDomain(props.website);
  if (direct) return direct;
  const email = (props.email || "").trim();
  const at = email.lastIndexOf("@");
  if (at > 0 && at < email.length - 1) {
    const emailDomain = normalizeCompanyDomain(email.slice(at + 1));
    if (emailDomain && !PERSONAL_EMAIL_DOMAINS.has(emailDomain)) return emailDomain;
  }
  return null;
}

/** Validate an explicit local asset path (`logo` frontmatter field) safely. */
export function resolveSafeCompanyLogoPath(raw?: string | null): string | null {
  const s = (raw || "").trim();
  return SAFE_LOCAL_LOGO_RE.test(s) ? s : null;
}

export interface CompanyLogoProps {
  name: string;
  domain?: string | null;
  logo?: string | null;
  /** Controls icon inset padding; pair with existing layout classes (`nameLeadCompany`, `drawerAvatarCompany`, etc.)
   *  or omit `className` to use built-in square badge sizing. */
  size?: "xs" | "sm" | "md" | "lg";
  className?: string;
  testId?: string;
}

export function CompanyLogo({
  name,
  domain,
  logo,
  size = "sm",
  className,
  testId,
}: CompanyLogoProps) {
  const cleanDomain = normalizeCompanyDomain(domain);
  const localLogo = resolveSafeCompanyLogoPath(logo);
  const imgSrc = localLogo ?? (cleanDomain ? `/api/company-logo?domain=${encodeURIComponent(cleanDomain)}` : null);

  const [status, setStatus] = useState<"loading" | "loaded" | "fallback">(() => {
    if (!imgSrc || failedLogoSrcs.has(imgSrc)) return "fallback";
    return "loading";
  });

  useEffect(() => {
    if (!imgSrc || failedLogoSrcs.has(imgSrc)) {
      setStatus("fallback");
    } else {
      setStatus("loading");
    }
  }, [imgSrc]);

  const monogram = getRecordMonogram(name);
  const sizeClass =
    size === "xs"
      ? className
        ? styles.companyBadgeMd
        : styles.companyBadgeXs
      : size === "lg"
        ? styles.companyBadgeLg
        : size === "md"
          ? styles.companyBadgeMd
          : className
            ? undefined
            : styles.companyBadgeSm;

  const insetStyle: CSSProperties | undefined =
    size === "xs" && className
      ? ({ "--company-logo-inset": "1.5px" } as CSSProperties)
      : undefined;

  return (
    <span
      className={[
        className,
        sizeClass,
        styles.companyLogoHost,
        status === "loaded" ? styles.companyLogoHostLoaded : "",
      ]
        .filter(Boolean)
        .join(" ")}
      style={insetStyle}
      aria-hidden="true"
      data-lead-shape="square"
      data-company-domain={cleanDomain || undefined}
      data-logo-state={status}
      data-testid={testId}
    >
      {status !== "loaded" && <span className={styles.companyLogoMonogram}>{monogram}</span>}
      {imgSrc && status !== "fallback" && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={imgSrc}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className={`${styles.companyLogoImg} ${status === "loaded" ? styles.companyLogoImgVisible : ""}`}
          onLoad={() => setStatus("loaded")}
          onError={() => {
            failedLogoSrcs.add(imgSrc);
            setStatus("fallback");
          }}
        />
      )}
    </span>
  );
}

/* ── Source / Platform Brand SVG Marks (100% inline, air-gapped safe) ── */

export type SourceBrandId =
  | "google_meet"
  | "zoom"
  | "teams"
  | "slack"
  | "github"
  | "discord"
  | "jitsi"
  | "notion"
  | "linear"
  | "calendar";

export const SOURCE_BRAND_LABELS: Readonly<Record<SourceBrandId, string>> = {
  google_meet: "Google Meet",
  zoom: "Zoom",
  teams: "Microsoft Teams",
  slack: "Slack",
  github: "GitHub",
  discord: "Discord",
  jitsi: "Jitsi Meet",
  notion: "Notion",
  linear: "Linear",
  calendar: "Google Calendar",
};

export interface SourceBrandHint {
  url?: string | null;
  resource?: string | null;
  platform?: string | null;
  label?: string | null;
  title?: string | null;
  description?: string | null;
  meetingId?: string | null;
  meetingLookup?: ReadonlyMap<string, OkfMeetingPlatformRef> | null;
}

const SOURCE_MEETING_URI_RE = /^(?:tina-meeting:\/\/|meeting:|\/meetings\/)(\d+)/i;

function extractMeetingIdFromSourceResource(raw?: string | null): string | null {
  const s = (raw || "").trim();
  if (!s) return null;
  const m = SOURCE_MEETING_URI_RE.exec(s);
  return m?.[1] ?? null;
}

/** Resolve a Meeting record's platform brand from frontmatter fields or live meeting lookup by meeting_id. */
export function resolveMeetingBrand(opts: {
  path?: string | null;
  properties?: Readonly<Record<string, string>> | null;
  title?: string | null;
  meetingId?: string | null;
  meetingLookup?: ReadonlyMap<string, OkfMeetingPlatformRef> | null;
}): SourceBrandId | null {
  const props = opts.properties ?? undefined;
  const direct = detectSourceBrand({
    url: props?.meeting_url || props?.url || props?.source_url,
    platform: props?.platform,
    title: opts.title,
    description: props?.summary,
  });
  if (direct) return direct;

  const lookup = opts.meetingLookup;
  if (!lookup || lookup.size === 0) return null;
  const mId = (opts.meetingId || "").trim() || extractMeetingIdFromRecord(opts.path, props);
  if (!mId) return null;
  const ref = lookup.get(mId);
  if (!ref) return null;
  return detectSourceBrand({ url: ref.meeting_url, platform: ref.platform });
}

function matchBrandByHost(rawUrl: string): SourceBrandId | null {
  const s = rawUrl.trim().toLowerCase();
  if (!s) return null;
  if (s.startsWith("slack://")) return "slack";

  let host = "";
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
    host = u.hostname.toLowerCase();
  } catch {
    host = "";
  }
  if (!host) return null;

  if (host === "meet.google.com" || host.endsWith(".meet.google.com")) return "google_meet";
  if (host === "zoom.us" || host.endsWith(".zoom.us") || host === "zoom.com" || host.endsWith(".zoom.com") || host.endsWith(".zoomgov.com")) {
    return "zoom";
  }
  if (host === "teams.microsoft.com" || host.endsWith(".teams.microsoft.com") || host === "teams.live.com") {
    return "teams";
  }
  if (host === "slack.com" || host.endsWith(".slack.com")) return "slack";
  if (host === "github.com" || host.endsWith(".github.com") || host === "raw.githubusercontent.com") {
    return "github";
  }
  if (host === "discord.com" || host.endsWith(".discord.com") || host === "discord.gg") return "discord";
  if (host === "meet.jit.si" || host.endsWith(".jit.si")) return "jitsi";
  if (host === "notion.so" || host.endsWith(".notion.so") || host.endsWith(".notion.site")) return "notion";
  if (host === "linear.app" || host.endsWith(".linear.app")) return "linear";
  if (host === "calendar.google.com") return "calendar";
  return null;
}

function matchBrandByText(rawText: string): SourceBrandId | null {
  const text = rawText.trim().toLowerCase();
  if (!text) return null;
  if (/\b(google\s*meet|google_meet|gmeet)\b/.test(text) || text.includes("meet.google.com")) {
    return "google_meet";
  }
  if (/\b(microsoft\s*teams|ms[\s_-]*teams)\b/.test(text) || text.includes("teams.microsoft.com") || text.includes("teams.live.com")) {
    return "teams";
  }
  if (/\bzoom\b/.test(text) || text.includes("zoom.us")) return "zoom";
  if (/\bslack\b/.test(text) || text.includes("slack.com")) return "slack";
  if (/\bgithub\b/.test(text) || text.includes("github.com")) return "github";
  if (/\bdiscord\b/.test(text) || text.includes("discord.gg")) return "discord";
  if (/\bjitsi\b/.test(text) || text.includes("jit.si")) return "jitsi";
  if (/\bnotion\b/.test(text) || text.includes("notion.so")) return "notion";
  if (/\blinear\b/.test(text) || text.includes("linear.app")) return "linear";
  if (/\bgoogle\s*calendar\b/.test(text) || text.includes("calendar.google.com")) return "calendar";
  return null;
}

/** Detect a known source platform brand (Meet / Zoom / Teams / Slack / GitHub / …) from URL or metadata. */
export function detectSourceBrand(hint: SourceBrandHint): SourceBrandId | null {
  for (const candidate of [hint.url, hint.resource]) {
    if (!candidate) continue;
    const byHost = matchBrandByHost(candidate);
    if (byHost) return byHost;
  }

  // Explicit platform field supports short tokens like "meet" or "teams"
  const platformKey = (hint.platform || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (platformKey) {
    if (platformKey === "googlemeet" || platformKey === "gmeet" || platformKey === "meet") return "google_meet";
    if (platformKey === "zoom") return "zoom";
    if (platformKey === "teams" || platformKey === "msteams" || platformKey === "microsoftteams") return "teams";
    if (platformKey === "slack") return "slack";
    if (platformKey === "github") return "github";
    if (platformKey === "discord") return "discord";
    if (platformKey === "jitsi" || platformKey === "jitsimeet") return "jitsi";
    if (platformKey === "notion") return "notion";
    if (platformKey === "linear") return "linear";
    if (platformKey === "calendar" || platformKey === "googlecalendar") return "calendar";
  }

  // Resolve meeting references (`tina-meeting://116`, `/meetings/116`, or explicit `meetingId`) via live meetingLookup
  if (hint.meetingLookup && hint.meetingLookup.size > 0) {
    const mId =
      (hint.meetingId || "").trim() ||
      extractMeetingIdFromSourceResource(hint.resource) ||
      extractMeetingIdFromSourceResource(hint.url);
    if (mId) {
      const ref = hint.meetingLookup.get(mId);
      if (ref) {
        const byMeeting = detectSourceBrand({ url: ref.meeting_url, platform: ref.platform });
        if (byMeeting) return byMeeting;
      }
    }
  }

  for (const text of [hint.resource, hint.label, hint.title, hint.description]) {
    if (!text) continue;
    const byText = matchBrandByText(text);
    if (byText) return byText;
  }

  return null;
}

/** Collect up to `maxIcons` unique detected source brands from a list of OKF source resource URIs. */
export function collectSourceBrands(
  resources: readonly string[],
  meetingLookup?: ReadonlyMap<string, OkfMeetingPlatformRef> | null,
  maxIcons = 3,
): SourceBrandId[] {
  const seen = new Set<SourceBrandId>();
  const out: SourceBrandId[] = [];
  for (const res of resources) {
    const brand = detectSourceBrand({ resource: res, meetingLookup });
    if (brand && !seen.has(brand)) {
      seen.add(brand);
      out.push(brand);
      if (out.length >= maxIcons) break;
    }
  }
  return out;
}

function renderBrandSvg(brand: SourceBrandId, size: number, cls: string) {
  switch (brand) {
    case "google_meet":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 256 211"
          fill="none"
          className={cls}
          aria-hidden="true"
          data-source-brand="google_meet"
        >
          <path
            fill="#00832D"
            d="m144.822 105.322 24.957 28.527 33.562 21.445 5.838-49.792-5.838-48.669-34.205 18.839z"
          />
          <path
            fill="#0066DA"
            d="M0 150.66v42.43c0 9.688 7.864 17.554 17.554 17.554h42.43l8.786-32.059-8.786-27.925-29.11-8.786z"
          />
          <path
            fill="#E94235"
            d="M59.984 0 0 59.984l30.876 8.765 29.108-8.765 8.626-27.545z"
          />
          <path fill="#2684FC" d="M.001 150.679h59.983V59.983H.001z" />
          <path
            fill="#00AC47"
            d="M241.659 25.398 203.34 56.834v98.46l38.477 31.558c5.76 4.512 14.186.4 14.186-6.922V32.18c0-7.403-8.627-11.495-14.345-6.781"
          />
          <path
            fill="#00AC47"
            d="M144.822 105.322v45.338H59.984v59.984h125.804c9.69 0 17.553-7.866 17.553-17.554v-37.796z"
          />
          <path
            fill="#FFBA00"
            d="M185.788 0H59.984v59.984h84.838v45.338l58.52-48.49V17.555c0-9.69-7.864-17.554-17.554-17.554"
          />
        </svg>
      );

    case "zoom":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={cls}
          aria-hidden="true"
          data-source-brand="zoom"
        >
          <rect width="24" height="24" rx="6" fill="#2D8CFF" />
          <path
            d="M5.2 9.2c0-1 .8-1.8 1.8-1.8h6.1c1.3 0 2.3 1 2.3 2.3v5.1c0 .9-.7 1.6-1.6 1.6H7.5c-1.3 0-2.3-1-2.3-2.3V9.2Z"
            fill="#FFFFFF"
          />
          <path
            d="M16.2 10.6 19.3 8.4c.5-.3 1.1 0 1.1.6v6c0 .6-.6.9-1.1.6l-3.1-2.2v-2.8Z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case "teams":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={cls}
          aria-hidden="true"
          data-source-brand="teams"
        >
          <circle cx="19.2" cy="7.5" r="2.3" fill="#5059C9" />
          <path
            d="M16.8 10.7h4.2c.8 0 1.5.7 1.5 1.5v3.5c0 1.5-1.2 2.7-2.7 2.7h-.4c-1.4 0-2.6-1.1-2.6-2.5v-5.2Z"
            fill="#5059C9"
          />
          <circle cx="13.8" cy="6.2" r="3" fill="#7B83EB" />
          <path
            d="M9.6 10.4h7.4c1 0 1.8.8 1.8 1.8v4.6a4.7 4.7 0 0 1-4.7 4.7h-.3a4.6 4.6 0 0 1-4.6-4.6v-6.1c0-.2.2-.4.4-.4Z"
            fill="#7B83EB"
          />
          <rect x="2" y="6.8" width="10.4" height="10.4" rx="2.2" fill="#4B53BC" />
          <path d="M4.8 9.6h4.8v1.3H7.9v4.1H6.5v-4.1H4.8V9.6Z" fill="#FFFFFF" />
        </svg>
      );

    case "slack":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={cls}
          aria-hidden="true"
          data-source-brand="slack"
        >
          <path
            fill="#E01E5A"
            d="M6.1 15.1a2 2 0 1 1-2-2h2v2Zm1 0a2 2 0 0 1 4 0v5a2 2 0 1 1-4 0v-5Z"
          />
          <path
            fill="#36C5F0"
            d="M9.1 6.1a2 2 0 1 1 2-2v2h-2Zm0 1a2 2 0 0 1 0 4h-5a2 2 0 1 1 0-4h5Z"
          />
          <path
            fill="#2EB67D"
            d="M18.1 9.1a2 2 0 1 1 2 2h-2v-2Zm-1 0a2 2 0 0 1-4 0v-5a2 2 0 1 1 4 0v5Z"
          />
          <path
            fill="#ECB22E"
            d="M15.1 18.1a2 2 0 1 1-2 2v-2h2Zm0-1a2 2 0 0 1 0-4h5a2 2 0 1 1 0 4h-5Z"
          />
        </svg>
      );

    case "github":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="currentColor"
          className={cls}
          aria-hidden="true"
          data-source-brand="github"
        >
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M12 2C6.475 2 2 6.475 2 12a9.994 9.994 0 0 0 6.838 9.488c.5.087.687-.213.687-.476 0-.237-.013-1.024-.013-1.862-2.512.463-3.162-.612-3.362-1.175-.113-.288-.6-1.175-1.025-1.413-.35-.187-.85-.65-.013-.662.788-.013 1.35.725 1.538 1.025.9 1.512 2.338 1.087 2.912.825.088-.65.35-1.087.638-1.337-2.225-.25-4.55-1.113-4.55-4.938 0-1.088.387-1.987 1.025-2.688-.1-.25-.45-1.275.1-2.65 0 0 .837-.262 2.75 1.026a9.28 9.28 0 0 1 2.5-.338c.85 0 1.7.112 2.5.337 1.912-1.3 2.75-1.024 2.75-1.024.55 1.375.2 2.4.1 2.65.637.7 1.025 1.587 1.025 2.687 0 3.838-2.337 4.688-4.562 4.938.362.312.675.912.675 1.85 0 1.337-.013 2.412-.013 2.75 0 .262.188.574.688.474A10.016 10.016 0 0 0 22 12c0-5.525-4.475-10-10-10Z"
          />
        </svg>
      );

    case "discord":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={cls}
          aria-hidden="true"
          data-source-brand="discord"
        >
          <rect width="24" height="24" rx="6" fill="#5865F2" />
          <path
            fill="#FFFFFF"
            d="M15.4 7.2a12.5 12.5 0 0 0-1.9-.6c-.1.2-.2.5-.3.7a11.6 11.6 0 0 0-2.4 0c-.1-.2-.2-.5-.3-.7-.7.1-1.3.3-1.9.6-1.2 1.8-1.5 3.6-1.4 5.3a12.7 12.7 0 0 0 2.4 1.2c.2-.3.4-.6.5-.9-.3-.1-.6-.2-.8-.4l.2-.2c1.5.7 3.3.7 4.8 0l.2.2c-.3.2-.5.3-.8.4.1.3.3.6.5.9.8-.3 1.7-.7 2.4-1.2.2-2-.3-3.7-1.2-5.3Zm-5.1 4.2c-.5 0-.9-.4-.9-1s.4-1 .9-1 .9.4.9 1-.4 1-.9 1Zm3.4 0c-.5 0-.9-.4-.9-1s.4-1 .9-1 .9.4.9 1-.4 1-.9 1Z"
          />
        </svg>
      );

    case "jitsi":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={cls}
          aria-hidden="true"
          data-source-brand="jitsi"
        >
          <rect width="24" height="24" rx="6" fill="#1D76BA" />
          <path
            d="M8.5 7.2v6.6a3.5 3.5 0 1 1-3-3.46M15.5 7.2v9.6m0-9.6 3.5 2.4"
            stroke="#FFFFFF"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "notion":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={cls}
          aria-hidden="true"
          data-source-brand="notion"
        >
          <rect
            x="3.2"
            y="3.2"
            width="17.6"
            height="17.6"
            rx="3.2"
            stroke="currentColor"
            strokeWidth="1.75"
          />
          <path
            d="M8.4 16.4V7.6h1.7l4.3 6.2V7.6h1.6v8.8h-1.6l-4.4-6.3v6.3H8.4Z"
            fill="currentColor"
          />
        </svg>
      );

    case "linear":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={cls}
          aria-hidden="true"
          data-source-brand="linear"
        >
          <path
            fill="currentColor"
            d="M3.1 13.7a9 9 0 0 0 7.2 7.2l-7.2-7.2Zm-.1-2.5 9.8 9.8c.5-.1 1-.2 1.4-.4L3.4 9.8c-.2.4-.3.9-.4 1.4Zm1.1-3.1 11.8 11.8c.4-.2.8-.5 1.1-.8L4.9 7c-.3.3-.6.7-.8 1.1Zm2-2.2 12 12a9 9 0 0 0-12-12Z"
          />
        </svg>
      );

    case "calendar":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          className={cls}
          aria-hidden="true"
          data-source-brand="calendar"
        >
          <path d="M17.2 2.5H6.8L2.5 6.8v10.4l4.3 4.3h10.4l4.3-4.3V6.8l-4.3-4.3Z" fill="#FFFFFF" />
          <path d="M17.2 2.5H6.8v4.3h10.4V2.5Z" fill="#4285F4" />
          <path d="M6.8 6.8H2.5v10.4h4.3V6.8Z" fill="#4285F4" />
          <path d="M6.8 2.5H4.6A2.1 2.1 0 0 0 2.5 4.6v2.2h4.3V2.5Z" fill="#1967D2" />
          <path d="M21.5 6.8h-4.3v10.4h4.3V6.8Z" fill="#FBBC04" />
          <path d="M17.2 17.2H6.8v4.3h10.4v-4.3Z" fill="#34A853" />
          <path d="M2.5 17.2v2.2a2.1 2.1 0 0 0 2.1 2.1h2.2v-4.3H2.5Z" fill="#188038" />
          <path d="M21.5 17.2h-4.3v4.3l4.3-4.3Z" fill="#EA4335" />
          <path d="M19.4 2.5h-2.2v4.3h4.3V4.6a2.1 2.1 0 0 0-2.1-2.1Z" fill="#1967D2" />
          <path
            d="M8.7 14.3c.4.3 1 .5 1.5.5.8 0 1.3-.4 1.3-1 0-.6-.5-.9-1.4-.9h-.6v-1.1h.6c.7 0 1.2-.3 1.2-.8 0-.5-.4-.8-1.1-.8-.5 0-1 .2-1.3.4l-.4-1c.5-.3 1.2-.6 2-.6 1.5 0 2.3.8 2.3 1.8 0 .7-.4 1.3-1.1 1.5.8.2 1.3.8 1.3 1.6 0 1.2-1 2.1-2.7 2.1-.9 0-1.7-.2-2.2-.6l.5-1.1Zm6.4 1.5v-5l-1.2.8-.5-1 1.9-1.3h1.2v6.5h-1.4Z"
            fill="#4285F4"
          />
        </svg>
      );
  }
}

export interface SourceBrandMarkProps {
  brand?: SourceBrandId | null;
  hint?: SourceBrandHint;
  size?: number;
  tone?: "brand" | "mono";
  fallbackIcon?: KnowledgeIconName | null;
  className?: string;
}

export function SourceBrandMark({
  brand,
  hint,
  size = 13,
  tone = "brand",
  fallbackIcon = null,
  className,
}: SourceBrandMarkProps) {
  const resolved = brand ?? (hint ? detectSourceBrand(hint) : null);
  if (!resolved) {
    return fallbackIcon ? <KnowledgeIcon name={fallbackIcon} size={size} className={className} /> : null;
  }
  const cls = [styles.sourceBrandSvg, tone === "mono" ? styles.sourceBrandMono : "", className]
    .filter(Boolean)
    .join(" ");
  return renderBrandSvg(resolved, size, cls);
}

export interface SourceBrandStackProps {
  resources: readonly string[];
  count: number;
  size?: number;
  showLabel?: boolean;
  /** Optional linked meeting ID for non-meeting records (e.g. meeting-extracted Tasks) whose frontmatter has `meeting_id` without explicit `sources:`. */
  meetingId?: string | null;
  meetingLookup?: ReadonlyMap<string, OkfMeetingPlatformRef> | null;
  testId?: string;
}

/** Compact inline brand SVG stack + count for OKF Table `Sources` cells and Board card footers. */
export function SourceBrandStack({
  resources,
  count,
  size = 12,
  showLabel = false,
  meetingId,
  meetingLookup,
  testId,
}: SourceBrandStackProps) {
  const cleanMeetingId = (meetingId || "").trim();
  const effectiveResources = cleanMeetingId
    ? [...resources, `tina-meeting://${cleanMeetingId}`]
    : resources;
  const brands = collectSourceBrands(effectiveResources, meetingLookup, 3);
  const inferredFromMeeting = count === 0 && Boolean(cleanMeetingId) && brands.length > 0;
  const labelText = inferredFromMeeting
    ? `#${cleanMeetingId}`
    : showLabel
      ? `${count} ${count === 1 ? "source" : "sources"}`
      : String(count);

  if (brands.length === 0) {
    return <span className={styles.sourceBrandCount} data-testid={testId}>{labelText}</span>;
  }

  const brandNames = brands.map((b) => SOURCE_BRAND_LABELS[b]).join(", ");
  const title = inferredFromMeeting
    ? `From ${brandNames} · Meeting #${cleanMeetingId}`
    : `Sources: ${brandNames}`;
  return (
    <span className={styles.sourceBrandStack} title={title} data-testid={testId}>
      <span className={styles.sourceBrandIcons} aria-hidden="true">
        {brands.map((b) => (
          <SourceBrandMark key={b} brand={b} size={size} />
        ))}
      </span>
      <span className={styles.sourceBrandCount}>{labelText}</span>
    </span>
  );
}
