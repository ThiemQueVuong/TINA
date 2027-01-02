/** Shared domain validation, redirect pinning, and bounded LRU cache helpers for /api/company-logo. */

const MAX_DOMAIN_LEN = 253;
const MAX_LOGO_BYTES = 128 * 1024;
const MIN_LOGO_BYTES = 64;
const FETCH_TIMEOUT_MS = 2500;
export const POSITIVE_TTL_MS = 6 * 60 * 60 * 1000;
export const NEGATIVE_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 256;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const AUTH_CACHE_TTL_MS = 30_000;
const AUTH_CACHE_MAX_ENTRIES = 256;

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
let logoCacheBytes = 0;
const inflightFetches = new Map<string, Promise<LogoCacheEntry>>();
const verifiedTokenCache = new Map<string, number>();

function entryByteSize(entry: LogoCacheEntry): number {
  return entry.kind === "hit" ? entry.bytes.byteLength : 0;
}

export function resetCompanyLogoProxyCache(): void {
  logoCache.clear();
  logoCacheBytes = 0;
  inflightFetches.clear();
  verifiedTokenCache.clear();
}

export function readVerifiedLogoTokenCache(tokenHash: string, now: number): boolean {
  const cachedUntil = verifiedTokenCache.get(tokenHash);
  if (cachedUntil === undefined) return false;
  if (cachedUntil <= now) {
    verifiedTokenCache.delete(tokenHash);
    return false;
  }
  verifiedTokenCache.delete(tokenHash);
  verifiedTokenCache.set(tokenHash, cachedUntil);
  return true;
}

export function writeVerifiedLogoTokenCache(tokenHash: string, now: number): void {
  verifiedTokenCache.set(tokenHash, now + AUTH_CACHE_TTL_MS);
  while (verifiedTokenCache.size > AUTH_CACHE_MAX_ENTRIES) {
    const oldest = verifiedTokenCache.keys().next().value;
    if (oldest === undefined) break;
    verifiedTokenCache.delete(oldest);
  }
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
  if (target.username || target.password) return null;
  if (target.port && target.port !== "443") return null;
  const host = target.hostname.toLowerCase();
  if (host === "gstatic.com" || host.endsWith(".gstatic.com")) {
    return target.toString();
  }
  if (host === "www.google.com" && (target.pathname.startsWith("/s2/favicons") || target.pathname.startsWith("/favicon"))) {
    return target.toString();
  }
  return null;
}

function hasValidRasterMagicBytes(bytes: Uint8Array, contentType: string): boolean {
  if (bytes.byteLength < 12) return false;
  const isPng =
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a;
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isWebp =
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50;
  const isGif =
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61;
  const isIco =
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    (bytes[2] === 0x01 || bytes[2] === 0x02) &&
    bytes[3] === 0x00;

  if (contentType === "image/png") return isPng;
  if (contentType === "image/jpeg") return isJpeg;
  if (contentType === "image/webp") return isWebp;
  if (contentType === "image/gif") return isGif;
  if (contentType === "image/x-icon" || contentType === "image/vnd.microsoft.icon") {
    return isIco || isPng;
  }
  return false;
}

async function readBoundedResponseBytes(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength <= maxBytes ? buf : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function readLogoCache(domain: string, now: number): LogoCacheEntry | null {
  const entry = logoCache.get(domain);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    logoCache.delete(domain);
    logoCacheBytes = Math.max(0, logoCacheBytes - entryByteSize(entry));
    return null;
  }
  logoCache.delete(domain);
  logoCache.set(domain, entry);
  return entry;
}

export function writeLogoCache(domain: string, entry: LogoCacheEntry): void {
  const prev = logoCache.get(domain);
  if (prev) {
    logoCache.delete(domain);
    logoCacheBytes = Math.max(0, logoCacheBytes - entryByteSize(prev));
  }
  const addedBytes = entryByteSize(entry);
  logoCache.set(domain, entry);
  logoCacheBytes += addedBytes;
  while (logoCache.size > MAX_CACHE_ENTRIES || (logoCacheBytes > MAX_CACHE_BYTES && logoCache.size > 1)) {
    const oldestKey = logoCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = logoCache.get(oldestKey);
    logoCache.delete(oldestKey);
    if (oldest) logoCacheBytes = Math.max(0, logoCacheBytes - entryByteSize(oldest));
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
      void res.body?.cancel().catch(() => {});
      const next = loc ? isAllowedUpstreamRedirect(loc, url) : null;
      if (!next) return null;
      url = next;
      continue;
    }

    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return null;
    }

    const rawMime = (res.headers.get("content-type") || "").trim();
    if (!ALLOWED_IMAGE_MIME_RE.test(rawMime)) {
      void res.body?.cancel().catch(() => {});
      return null;
    }
    const contentType = rawMime.split(";", 1)[0].trim().toLowerCase();

    const contentLength = Number(res.headers.get("content-length") || "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_LOGO_BYTES) {
      void res.body?.cancel().catch(() => {});
      return null;
    }

    const buf = await readBoundedResponseBytes(res, MAX_LOGO_BYTES);
    if (!buf || buf.byteLength < MIN_LOGO_BYTES || buf.byteLength > MAX_LOGO_BYTES) return null;
    if (!hasValidRasterMagicBytes(buf, contentType)) return null;

    return { bytes: buf, contentType };
  }

  return null;
}

export async function getOrFetchLogoEntry(domain: string): Promise<LogoCacheEntry> {
  const now = Date.now();
  const cached = readLogoCache(domain, now);
  if (cached) return cached;

  const existing = inflightFetches.get(domain);
  if (existing) return existing;

  const task = Promise.resolve().then(async (): Promise<LogoCacheEntry> => {
    try {
      const fetched = await fetchPublicFavicon(domain);
      const entry: LogoCacheEntry = fetched
        ? {
            kind: "hit",
            bytes: fetched.bytes,
            contentType: fetched.contentType,
            expiresAt: Date.now() + POSITIVE_TTL_MS,
          }
        : { kind: "miss", expiresAt: Date.now() + NEGATIVE_TTL_MS };
      writeLogoCache(domain, entry);
      return entry;
    } catch {
      const miss: LogoCacheEntry = { kind: "miss", expiresAt: Date.now() + NEGATIVE_TTL_MS };
      writeLogoCache(domain, miss);
      return miss;
    } finally {
      if (inflightFetches.get(domain) === task) {
        inflightFetches.delete(domain);
      }
    }
  });

  inflightFetches.set(domain, task);
  return task;
}
