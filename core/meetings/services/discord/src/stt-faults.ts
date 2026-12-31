/**
 * STT degradation accumulator for @tina/discord-connector.
 *
 * Mirrors @tina/bot's stt-faults.ts: collapses repeated per-chunk ASR failures into one bounded
 * summary attached to the terminal lifecycle.v1 event (`stt_fault` + human `reason`), while
 * ignoring expected teardown HTTP 409 audio-permit closures during shutdown.
 */

interface SttFaultLike {
  source?: string;
  kind?: string;
  status?: number;
  detail?: string;
  message?: string;
}

export interface SttFaultSummary {
  kind: string;
  count: number;
  status?: number;
  detail?: string;
  first_at: string;
}

export interface SttFaultReporter {
  record(fault: unknown): void;
  report(): Record<string, unknown> | undefined;
  total(): number;
}

const DETAIL_MAX = 300;

function isSttFault(f: SttFaultLike): boolean {
  return f?.source === 'stt' || typeof f?.kind === 'string';
}

export function isExpectedTeardownAudioClosedFault(fault: unknown, shuttingDown: boolean): boolean {
  if (!shuttingDown || !fault || typeof fault !== 'object') return false;
  const f = fault as SttFaultLike;
  return isSttFault(f) && f.status === 409;
}

export function createSttFaultReporter(
  log: (m: string) => void = (m) => console.error(m),
  now: () => Date = () => new Date(),
): SttFaultReporter {
  const byKind = new Map<string, SttFaultSummary>();
  let total = 0;

  return {
    total: () => total,
    record(fault: unknown): void {
      try {
        const f = (fault ?? {}) as SttFaultLike;
        if (!isSttFault(f)) return;
        total++;
        const kind = f.kind ?? 'unknown';
        const seen = byKind.get(kind);
        if (seen) {
          seen.count++;
          return;
        }
        const detail = (f.detail ?? f.message ?? '').slice(0, DETAIL_MAX) || undefined;
        byKind.set(kind, { kind, count: 1, status: f.status, detail, first_at: now().toISOString() });
        log(`[discord] STT DEGRADED (${kind}${f.status ? ` HTTP ${f.status}` : ''}): ${detail ?? 'no detail'} — transcription is failing`);
      } catch {
        /* an accumulator must never break the path that reports to it */
      }
    },
    report(): Record<string, unknown> | undefined {
      if (byKind.size === 0) return undefined;
      const faults = [...byKind.values()].sort((a, b) => b.count - a.count);
      return {
        stt_fault: {
          kinds: faults,
          total: faults.reduce((n, f) => n + f.count, 0),
        },
        reason: `stt_degraded: ${faults.map((f) => `${f.kind}×${f.count}`).join(', ')}`,
      };
    },
  };
}
