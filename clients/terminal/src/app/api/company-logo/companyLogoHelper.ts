/** Shared domain validation, redirect pinning, and bounded LRU cache helpers for /api/company-logo. */

const MAX_DOMAIN_LEN = 253;
const MAX_LOGO_BYTES = 128 * 1024;
const MIN_LOGO_BYTES = 64;
const FETCH_TIMEOUT_MS = 2500;
export const POSITIVE_TTL_MS = 6 * 60 * 60 * 1000;
export const NEGATIVE_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 256;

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
const ALLOWED_IMAGE_MIME_RE =
  /^image\/(png|jpeg|webp|x-icon|vnd\.microsoft\.icon|gif)(?:\s*;|$)/i;

export type LogoCacheEntry =
  | { kind: "hit"; bytes: Uint8Array; contentType: string; expiresAt: number }
  | { kind: "miss"; expiresAt: number };

const logoCache = new Map<string, LogoCacheEntry>();

export function resetCompanyLogoProxyCache(): void {
  logoCache.clear();
}

export function normalizePublicCompanyDomain(raw: string | null | undefined): string | null {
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
  if (!host || host.length > MAX_DOMAIN_LEN) return null;
  if (!PUBLIC_HOSTNAME_RE.test(host)) return null;

  const labels = host.split(".");
  const tld = labels[labels.length - 1] ?? "";
  if (!PUBLIC_TLD_RE.test(tld) || RESERVED_TLDS.has(tld)) return null;
  if (labels.some((label) => label === "localhost")) return null;

  return host;
}

function isAllowedUpstreamRedirect(location: string, base: string): string | null {
  let target: URL;
  try {
    target = new URL(location, base);
  } catch {
    return null;
  }
  if (target.protocol !== "https:") return null;
  const host = target.hostname.toLowerCase();
  if (host === "www.google.com" || host.endsWith(".gstatic.com")) {
    return target.toString();
  }
  return null;
}

export function readLogoCache(domain: string, now: number): LogoCacheEntry | null {
  const entry = logoCache.get(domain);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    logoCache.delete(domain);
    return null;
  }
  logoCache.delete(domain);
  logoCache.set(domain, entry);
  return entry;
}

export function writeLogoCache(domain: string, entry: LogoCacheEntry): void {
  if (logoCache.has(domain)) logoCache.delete(domain);
  logoCache.set(domain, entry);
  while (logoCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = logoCache.keys().next().value;
    if (oldestKey === undefined) break;
    logoCache.delete(oldestKey);
  }
}

export async function fetchPublicFavicon(
  domain: string,
): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  const primaryUrl = `https://t2.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=${encodeURIComponent(`https://${domain}`)}&size=64`;
  let url = primaryUrl;

  for (let hop = 0; hop < 2; hop += 1) {
    const res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { Accept: "image/png,image/webp,image/jpeg,image/x-icon;q=0.8" },
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      const next = loc ? isAllowedUpstreamRedirect(loc, url) : null;
      if (!next) return null;
      url = next;
      continue;
    }

    if (!res.ok) return null;

    const rawMime = (res.headers.get("content-type") || "").trim();
    if (!ALLOWED_IMAGE_MIME_RE.test(rawMime)) return null;
    const contentType = rawMime.split(";", 1)[0].trim().toLowerCase();

    const contentLength = Number(res.headers.get("content-length") || "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_LOGO_BYTES) return null;

    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength < MIN_LOGO_BYTES || buf.byteLength > MAX_LOGO_BYTES) return null;

    return { bytes: buf, contentType };
  }

  return null;
}
