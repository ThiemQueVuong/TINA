/** Best-effort reporter for observed participant avatars (Google Meet URLs & Teams thumbnails). */
import type { Invocation } from './config.js';

const GOOGLE_AVATAR_HOST = /^lh\d+\.googleusercontent\.com$/;
const TEAMS_AVATAR_SOURCE_HOST =
  /^(?:teams\.microsoft\.com|teams\.live\.com|graph\.microsoft\.com|substrate\.office\.com|(?:[a-z0-9-]+\.)+(?:teams\.microsoft\.com|teams\.live\.com|skype\.com|cdn\.office\.net|office365\.com|sharepoint\.com))$/i;
const AVATAR_DATA_URL_RE = /^data:(image\/(?:webp|jpeg|png));base64,([A-Za-z0-9+/]+={0,2})$/;
const MAX_BATCH = 200;
const MAX_DATA_URL_BYTES = 24 * 1024;
const MAX_REQUEST_BYTES = 450 * 1024;

export function validGoogleAvatarUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port
        && GOOGLE_AVATAR_HOST.test(url.hostname)) {
      return url.href;
    }
  } catch { /* invalid URL */ }
  return undefined;
}

export function validTeamsAvatarSourceUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port
        && TEAMS_AVATAR_SOURCE_HOST.test(url.hostname)) {
      return url.href;
    }
  } catch { /* invalid URL */ }
  return undefined;
}

export function hasValidImageMagic(mime: string, bytes: Uint8Array): boolean {
  if (bytes.length < 16) return false;
  if (mime === 'image/png') {
    return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  }
  if (mime === 'image/jpeg') {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === 'image/webp') {
    return bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  }
  return false;
}

export function validAvatarDataUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length < 32 || value.length > 34_000) return undefined;
  const m = AVATAR_DATA_URL_RE.exec(value);
  if (!m) return undefined;
  const [, mime, b64] = m;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(b64, 'base64');
  } catch {
    return undefined;
  }
  if (bytes.length < 16 || bytes.length > MAX_DATA_URL_BYTES) return undefined;
  if (!hasValidImageMagic(mime, bytes)) return undefined;
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

export function validParticipantAvatarValue(value: unknown, platform?: string): string | undefined {
  const google = validGoogleAvatarUrl(value);
  if (google) return google;
  if (platform === 'teams') {
    return validAvatarDataUrl(value);
  }
  return undefined;
}

export type ParticipantAvatarReporter = (avatars: Record<string, string>) => Promise<void>;

export function createParticipantAvatarReporter(
  inv: Invocation,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): ParticipantAvatarReporter {
  const sent = new Map<string, string>();
  let pending = Promise.resolve();

  return (rawAvatars) => {
    pending = pending.catch(() => {}).then(async () => {
      if (!inv.meetingApiCallbackUrl || !inv.internalSecret || !inv.meeting_id || !inv.connectionId) {
        return;
      }
      if (!rawAvatars || typeof rawAvatars !== 'object' || Array.isArray(rawAvatars)) return;

      const entries: Array<[string, string]> = [];
      for (const [participantId, rawValue] of Object.entries(rawAvatars)) {
        if (entries.length >= MAX_BATCH) break;
        if (typeof participantId !== 'string' || !participantId || participantId.length > 512) continue;
        if (inv.platform === 'teams' && !participantId.startsWith('name:')) continue;
        const val = validParticipantAvatarValue(rawValue, inv.platform);
        if (!val) continue;
        if (sent.get(participantId) === val) continue;
        entries.push([participantId, val]);
      }
      if (entries.length === 0) return;

      let url: URL;
      try {
        url = new URL(inv.meetingApiCallbackUrl);
        url.pathname = '/bots/internal/callback/participant-avatars';
        url.search = '';
      } catch {
        return;
      }

      // Split into bounded chunks so Teams base64 thumbnails stay well under request body limits.
      const batches: Array<Record<string, string>> = [];
      let current: Record<string, string> = {};
      let currentBytes = 0;
      for (const [pid, val] of entries) {
        const itemBytes = pid.length + val.length + 16;
        if (currentBytes > 0 && currentBytes + itemBytes > MAX_REQUEST_BYTES) {
          batches.push(current);
          current = {};
          currentBytes = 0;
        }
        current[pid] = val;
        currentBytes += itemBytes;
      }
      if (currentBytes > 0) batches.push(current);

      for (const delta of batches) {
        try {
          const response = await fetchImpl(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-internal-secret': inv.internalSecret,
            },
            body: JSON.stringify({
              meeting_id: inv.meeting_id,
              session_uid: inv.connectionId,
              avatars: delta,
            }),
            signal: AbortSignal.timeout(3000),
          });
          if (response.ok) {
            for (const [participantId, avatarVal] of Object.entries(delta)) {
              sent.set(participantId, avatarVal);
            }
          }
        } catch {
          /* best-effort enrichment — never disrupt capture or lifecycle */
        }
      }
    });
    return pending;
  };
}
