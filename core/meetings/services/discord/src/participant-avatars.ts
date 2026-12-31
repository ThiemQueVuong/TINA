/**
 * Best-effort participant avatar reporter for Discord voice members.
 *
 * Discord members have stable CDN avatar URLs keyed by their snowflake `userId` — the exact same
 * `participant_id` carried on every `transcript.v1` segment. Validated strictly against
 * `https://cdn.discordapp.com/...` before reporting deltas to
 * `POST /bots/internal/callback/participant-avatars`.
 */
import type { Invocation } from './config.js';

const DISCORD_AVATAR_HOST = 'cdn.discordapp.com';
const DISCORD_AVATAR_PATH_RE =
  /^\/(?:avatars\/\d{15,21}\/[A-Za-z0-9_-]{1,128}\.(?:webp|png|jpe?g)|guilds\/\d{15,21}\/users\/\d{15,21}\/avatars\/[A-Za-z0-9_-]{1,128}\.(?:webp|png|jpe?g)|embed\/avatars\/[0-5]\.png)$/i;
const MAX_BATCH = 200;

export function validDiscordAvatarUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      url.hostname.toLowerCase() === DISCORD_AVATAR_HOST &&
      DISCORD_AVATAR_PATH_RE.test(url.pathname)
    ) {
      return url.href;
    }
  } catch {
    /* invalid URL */
  }
  return undefined;
}

export type DiscordAvatarReporter = (avatars: Record<string, string>) => Promise<void>;

export function createDiscordAvatarReporter(
  inv: Invocation,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): DiscordAvatarReporter {
  const sent = new Map<string, string>();
  let pending = Promise.resolve();

  return (rawAvatars) => {
    pending = pending
      .catch(() => {})
      .then(async () => {
        if (!inv.meetingApiCallbackUrl || !inv.internalSecret || !inv.meeting_id || !inv.connectionId) {
          return;
        }
        if (!rawAvatars || typeof rawAvatars !== 'object' || Array.isArray(rawAvatars)) return;

        const delta: Record<string, string> = {};
        let count = 0;
        for (const [participantId, rawUrl] of Object.entries(rawAvatars)) {
          if (count >= MAX_BATCH) break;
          if (typeof participantId !== 'string' || !participantId || participantId.length > 512) continue;
          const url = validDiscordAvatarUrl(rawUrl);
          if (!url) continue;
          if (sent.get(participantId) === url) continue;
          delta[participantId] = url;
          count++;
        }
        if (count === 0) return;

        let callbackUrl: URL;
        try {
          callbackUrl = new URL(inv.meetingApiCallbackUrl);
          callbackUrl.pathname = '/bots/internal/callback/participant-avatars';
          callbackUrl.search = '';
        } catch {
          return;
        }

        try {
          const response = await fetchImpl(callbackUrl, {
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
            for (const [pid, url] of Object.entries(delta)) {
              sent.set(pid, url);
            }
          }
        } catch {
          /* best-effort enrichment — never disrupt capture or lifecycle */
        }
      });
    return pending;
  };
}
