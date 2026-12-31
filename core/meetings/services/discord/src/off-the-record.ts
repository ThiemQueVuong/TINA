/**
 * Off-the-Record RAM/Audio Capture Gate (Pillar 1 — Verifiable Privacy) for Discord.
 *
 * Mirrors @tina/bot's OffTheRecordGate verbatim on privacy invariants:
 *   - Entering OTR works via voice command (`"TINA, đoạn này off-the-record"`) OR 1-click UI/API
 *     (`acts.v1 off_the_record`); exiting is strictly via UI/API, `maxDurationMs` watchdog, or
 *     graceful teardown (zero audio sent to STT while active).
 *   - Cuts and zero-fills audio in RAM BEFORE ASR (HTTP, LiveKitStt, TinyASR), BEFORE recording,
 *     and suppresses transcript & chat segments while active.
 *   - Emits ONE transparent canonical UTC tombstone (`[HH:MM–HH:MM · Redacted off-the-record]`)
 *     plus a verifiable SHA-256 receipt synced to `meeting-api` `/off-the-record`.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { ConnectorTranscriptSegment, ConnectorTranscriptSink } from './egress.js';
import type { LanePort } from './ports.js';
import type { DiscordRecordingSink } from './recording.js';

export type OffTheRecordTrigger = 'button' | 'voice' | 'timeout' | 'teardown';

export interface OffTheRecordReceipt {
  redaction_id: string;
  start_ms: number;
  end_ms: number;
  trigger: OffTheRecordTrigger;
  resume_trigger: OffTheRecordTrigger;
  marker: string;
  dropped_audio_frames: number;
  dropped_recording_chunks: number;
  dropped_telemetry_frames: number;
  sha256_receipt: string;
}

export interface OffTheRecordState {
  active: boolean;
  redaction_id?: string;
  started_at_ms?: number;
  expires_at_ms?: number;
  trigger?: OffTheRecordTrigger;
  receipts: OffTheRecordReceipt[];
}

export interface OffTheRecordCommand {
  action: 'start';
  matched: string;
}

const DEFAULT_MAX_DURATION_MS = 5 * 60 * 1000;
const MIN_DURATION_MS = 10_000;
const MAX_DURATION_MS = 30 * 60 * 1000;

const START_RE =
  /^(?:hey\s+tina|hi\s+tina|tina(?:\s+ơi)?|ti\s*na(?:\s+ơi)?)\s*[,!:.…—–-]*\s*(?:(?:đoạn này|phần này|chỗ này|khúc này|bây giờ|từ giờ)\s+)?(?:off[\s-]*the[\s-]*record|tắt ghi(?: âm)?(?:\s+(?:đoạn|phần)\s+này)?|ngừng ghi(?:\s+(?:đoạn|phần)\s+này)?|không ghi(?:\s+(?:đoạn|phần)\s+này)?|go\s+off[\s-]*the[\s-]*record|pause\s+recording)\b/iu;

export function detectOffTheRecordCommand(text: string): OffTheRecordCommand | null {
  const cleaned = text.normalize('NFKC').trim();
  if (!cleaned || cleaned.length > 240) return null;
  const startMatch = START_RE.exec(cleaned);
  if (startMatch) return { action: 'start', matched: startMatch[0].trim() };
  return null;
}

export function formatRedactionMarker(startMs: number, endMs: number, utc = true): string {
  const fmt = (ms: number): string => {
    const d = new Date(ms);
    const h = utc ? d.getUTCHours() : d.getHours();
    const m = utc ? d.getUTCMinutes() : d.getMinutes();
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  };
  return `[${fmt(startMs)}–${fmt(endMs)} · Redacted off-the-record]`;
}

function receiptHash(payload: Omit<OffTheRecordReceipt, 'sha256_receipt'>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export interface OffTheRecordGateOptions {
  now?: () => number;
  utcMarkers?: boolean;
  onStateChange?: (state: OffTheRecordState) => void;
  onReceipt?: (receipt: OffTheRecordReceipt) => void;
  transcriptSink?: Pick<ConnectorTranscriptSink, 'publish'>;
  sessionId?: string;
}

export class OffTheRecordGate {
  private readonly now: () => number;
  private readonly utcMarkers: boolean;
  private readonly onStateChange?: (state: OffTheRecordState) => void;
  private readonly onReceipt?: (receipt: OffTheRecordReceipt) => void;
  private readonly transcriptSink?: Pick<ConnectorTranscriptSink, 'publish'>;
  private readonly sessionId: string;

  private active = false;
  private redactionId?: string;
  private startedAtMs?: number;
  private expiresAtMs?: number;
  private trigger?: OffTheRecordTrigger;
  private droppedAudioFrames = 0;
  private droppedRecordingChunks = 0;
  private droppedTelemetryFrames = 0;
  private readonly receipts: OffTheRecordReceipt[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private lastTombstonePublish: Promise<void> = Promise.resolve();

  constructor(opts: OffTheRecordGateOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.utcMarkers = opts.utcMarkers ?? true;
    this.onStateChange = opts.onStateChange;
    this.onReceipt = opts.onReceipt;
    this.transcriptSink = opts.transcriptSink;
    this.sessionId = opts.sessionId ?? 'discord';
  }

  private snapshotState(): OffTheRecordState {
    return {
      active: this.active,
      ...(this.active
        ? {
            redaction_id: this.redactionId,
            started_at_ms: this.startedAtMs,
            expires_at_ms: this.expiresAtMs,
            trigger: this.trigger,
          }
        : {}),
      receipts: [...this.receipts],
    };
  }

  isActive(): boolean {
    if (this.active && this.expiresAtMs !== undefined && this.now() >= this.expiresAtMs) {
      this.exit('timeout');
    }
    return this.active;
  }

  state(): OffTheRecordState {
    this.isActive();
    return this.snapshotState();
  }

  enter(opts: { trigger?: OffTheRecordTrigger; maxDurationMs?: number; redactionId?: string } = {}): OffTheRecordState {
    const started = this.now();
    const rawDuration = opts.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
    const boundedDuration = Math.min(MAX_DURATION_MS, Math.max(MIN_DURATION_MS, rawDuration));
    if (this.isActive()) {
      const extendedExpiry = started + boundedDuration;
      if (opts.maxDurationMs !== undefined && (this.expiresAtMs === undefined || extendedExpiry > this.expiresAtMs)) {
        this.expiresAtMs = extendedExpiry;
        this.clearTimer();
        const remainingMs = Math.max(1000, this.expiresAtMs - this.now());
        this.timer = setTimeout(() => {
          if (this.active) this.exit('timeout');
        }, remainingMs);
        this.timer.unref?.();
        const updated = this.snapshotState();
        try {
          this.onStateChange?.(updated);
        } catch {
          /* ignore */
        }
        return updated;
      }
      return this.snapshotState();
    }
    const suppliedId = typeof opts.redactionId === 'string' ? opts.redactionId.trim() : '';
    this.active = true;
    this.redactionId = suppliedId && suppliedId.length <= 128 ? suppliedId : randomUUID();
    this.startedAtMs = started;
    this.expiresAtMs = started + boundedDuration;
    this.trigger = opts.trigger ?? 'button';
    this.droppedAudioFrames = 0;
    this.droppedRecordingChunks = 0;
    this.droppedTelemetryFrames = 0;
    this.clearTimer();
    this.timer = setTimeout(() => {
      if (this.active) this.exit('timeout');
    }, boundedDuration);
    this.timer.unref?.();
    const nextState = this.snapshotState();
    try {
      this.onStateChange?.(nextState);
    } catch {
      /* ignore */
    }
    return nextState;
  }

  exit(resumeTrigger: OffTheRecordTrigger = 'button'): OffTheRecordReceipt | null {
    this.clearTimer();
    if (!this.active || !this.redactionId || this.startedAtMs === undefined) {
      this.active = false;
      return null;
    }
    const endMs = Math.max(this.startedAtMs, this.now());
    const marker = formatRedactionMarker(this.startedAtMs, endMs, this.utcMarkers);
    const body: Omit<OffTheRecordReceipt, 'sha256_receipt'> = {
      redaction_id: this.redactionId,
      start_ms: this.startedAtMs,
      end_ms: endMs,
      trigger: this.trigger ?? 'button',
      resume_trigger: resumeTrigger,
      marker,
      dropped_audio_frames: this.droppedAudioFrames,
      dropped_recording_chunks: this.droppedRecordingChunks,
      dropped_telemetry_frames: this.droppedTelemetryFrames,
    };
    const receipt: OffTheRecordReceipt = { ...body, sha256_receipt: receiptHash(body) };
    this.active = false;
    this.redactionId = undefined;
    this.startedAtMs = undefined;
    this.expiresAtMs = undefined;
    this.trigger = undefined;
    this.receipts.push(receipt);

    if (this.transcriptSink) {
      const seg: ConnectorTranscriptSegment = {
        segment_id: `${this.sessionId}:otr:${receipt.redaction_id}`,
        speaker: 'TINA Privacy',
        speaker_key: 'system:off-the-record',
        text: receipt.marker,
        start: receipt.start_ms / 1000,
        end: receipt.end_ms / 1000,
        completed: true,
        absolute_start_time: new Date(receipt.start_ms).toISOString(),
        absolute_end_time: new Date(receipt.end_ms).toISOString(),
        source: 'chat',
      };
      const publishTask = Promise.resolve(this.transcriptSink.publish(seg)).catch(() => {
        /* best-effort marker emit */
      });
      this.lastTombstonePublish = this.lastTombstonePublish.then(() => publishTask);
    }
    try {
      this.onReceipt?.(receipt);
    } catch {
      /* ignore */
    }
    try {
      this.onStateChange?.(this.snapshotState());
    } catch {
      /* ignore */
    }
    return receipt;
  }

  /** Await any in-flight OTR canonical tombstone publish (used during graceful session teardown). */
  async flush(): Promise<void> {
    await this.lastTombstonePublish.catch(() => {});
  }

  shouldDropAudio(pcm?: Float32Array): boolean {
    if (!this.isActive()) return false;
    this.droppedAudioFrames++;
    if (pcm && pcm.length > 0) pcm.fill(0);
    return true;
  }

  shouldDropRecordingChunk(bytes?: Uint8Array): boolean {
    if (!this.isActive()) return false;
    this.droppedRecordingChunks++;
    if (bytes && bytes.length > 0) bytes.fill(0);
    return true;
  }

  wrapLane(inner: LanePort): LanePort {
    const gate = this;
    return {
      feedAudio(channel, glowName, pcm, tsMs, participantId) {
        if (gate.shouldDropAudio(pcm)) return;
        inner.feedAudio(channel, glowName, pcm, tsMs, participantId);
      },
      requestEndpoint: inner.requestEndpoint
        ? (channel, endMs) => {
            if (!gate.isActive()) inner.requestEndpoint!(channel, endMs);
          }
        : undefined,
      discardBuffers: inner.discardBuffers ? () => inner.discardBuffers!() : undefined,
      async stop() {
        try {
          await inner.stop();
        } finally {
          gate.exit('teardown');
        }
      },
    };
  }

  wrapTranscriptSink<T extends ConnectorTranscriptSink>(inner: T): T {
    const gate = this;
    const isOwnTombstone = (segment: ConnectorTranscriptSegment): boolean =>
      segment.speaker_key === 'system:off-the-record' &&
      typeof segment.segment_id === 'string' &&
      segment.segment_id.startsWith(`${gate.sessionId}:otr:`);
    return {
      ...inner,
      async publish(segment: ConnectorTranscriptSegment): Promise<void> {
        if (!isOwnTombstone(segment)) {
          if (gate.isActive()) return;
          if (typeof segment.text === 'string' && detectOffTheRecordCommand(segment.text) !== null) {
            return;
          }
        }
        return inner.publish(segment);
      },
    };
  }

  wrapTranscribe<T extends (...args: any[]) => Promise<any>>(fn: T): T {
    const gate = this;
    const emptyResult = (language = '') => ({ text: '', language, duration: 0, segments: [] });
    return (async (...args: Parameters<T>): Promise<Awaited<ReturnType<T>>> => {
      if (gate.isActive()) {
        const first = args[0];
        if (first instanceof Float32Array && first.length > 0) first.fill(0);
        return emptyResult() as Awaited<ReturnType<T>>;
      }
      let res: Awaited<ReturnType<T>>;
      try {
        res = await fn(...args);
      } catch (err) {
        if (gate.isActive()) return emptyResult() as Awaited<ReturnType<T>>;
        throw err;
      }
      if (gate.isActive()) {
        const lang =
          res && typeof res === 'object' && typeof (res as { language?: unknown }).language === 'string'
            ? (res as { language: string }).language
            : '';
        return emptyResult(lang) as Awaited<ReturnType<T>>;
      }
      return res;
    }) as T;
  }

  wrapStreamingAudio<
    T extends {
      feed(stream: string, pcm: Float32Array, stamp: number): void;
      closeTurn(stream: string): void;
      close(): void;
      discard?: () => void;
      requestWindow?: (...args: any[]) => Promise<any>;
    },
  >(inner: T): T {
    const gate = this;
    const wrappedRequestWindow = inner.requestWindow
      ? async (...args: any[]) => {
          if (gate.isActive()) return undefined;
          const res = await inner.requestWindow!(...args);
          if (gate.isActive()) return undefined;
          return res;
        }
      : undefined;
    return {
      ...inner,
      feed(stream: string, pcm: Float32Array, stamp: number) {
        if (gate.shouldDropAudio(pcm)) return;
        inner.feed(stream, pcm, stamp);
      },
      closeTurn(stream: string) {
        if (gate.isActive()) return;
        inner.closeTurn(stream);
      },
      close() {
        inner.close();
      },
      ...(inner.discard ? { discard: () => inner.discard!() } : {}),
      ...(wrappedRequestWindow ? { requestWindow: wrappedRequestWindow } : {}),
    };
  }

  wrapLiveAsrStream<
    T extends {
      startTurn?(turn: string, originMs: number, language?: string): void;
      feed(turn: string, pcm: Float32Array, captureMs: number): void;
      closeTurn(turn: string): Promise<void> | void;
      onEvent(handler: (event: any) => void): () => void;
      discard(): void;
      close(): void;
    },
  >(inner: T): T {
    const gate = this;
    return {
      ...inner,
      ...(inner.startTurn
        ? {
            startTurn(turn: string, originMs: number, language?: string) {
              if (gate.isActive()) return;
              inner.startTurn!(turn, originMs, language);
            },
          }
        : {}),
      feed(turn: string, pcm: Float32Array, captureMs: number) {
        if (gate.shouldDropAudio(pcm)) return;
        inner.feed(turn, pcm, captureMs);
      },
      closeTurn(turn: string) {
        if (gate.isActive()) return Promise.resolve();
        return inner.closeTurn(turn);
      },
      onEvent(handler: (event: any) => void) {
        return inner.onEvent((ev) => {
          if (gate.isActive()) return;
          handler(ev);
        });
      },
      discard() {
        inner.discard();
      },
      close() {
        inner.close();
      },
    };
  }

  wrapRecordingSink(inner: DiscordRecordingSink): DiscordRecordingSink {
    const gate = this;
    return {
      started: inner.started ? (ms) => inner.started!(ms) : undefined,
      chunk: (key, seq, isFinal, format, bytes) => {
        if (isFinal) {
          if (bytes.length > 0 && gate.shouldDropRecordingChunk(bytes)) {
            inner.chunk(key, seq, true, format, new Uint8Array(0));
            return;
          }
          inner.chunk(key, seq, true, format, bytes);
          return;
        }
        if (gate.shouldDropRecordingChunk(bytes)) return;
        inner.chunk(key, seq, false, format, bytes);
      },
      close: (key) => inner.close(key),
    };
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
