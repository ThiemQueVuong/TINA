/**
 * Off-the-Record RAM/Audio Capture Gate (Pillar 1 — Verifiable Privacy).
 *
 * When activated (by a 1-click Extension/Terminal button/API call or an explicit spoken start
 * command addressed to TINA, e.g. `"TINA, đoạn này off-the-record"`), this gate cuts audio &
 * metadata at the in-process RAM boundary BEFORE it can reach:
 *   1. ASR / transcription pipeline and `.stt.jsonl` tap (zero audio sent to STT, zero in-flight
 *      transcript rows emitted),
 *   2. MediaRecorder recording sink (zero audio bytes uploaded),
 *   3. CaptureSignalRecorder fixture tape & sidecars (zero PCM/hint/caption/csrc/observation
 *      lines written),
 *   4. TranscriptSink & in-meeting chat egress (zero segments emitted while active, and the
 *      spoken OTR start phrase itself is suppressed from the transcript).
 *
 * Entering Off-the-Record works via both voice and 1-click button/API, whereas exiting
 * Off-the-Record is strictly via UI button / API (`acts.v1 off_the_record`), the `maxDurationMs`
 * safety watchdog, or graceful teardown — NEVER via a spoken resume command, because 0 audio
 * frames are sent to STT while Off-the-Record is active so the RAM-cutoff privacy invariant
 * remains 100% honest.
 *
 * When exited (or auto-resumed by the safety watchdog), it emits ONE transparent canonical UTC
 * marker — `[HH:MM–HH:MM · Redacted off-the-record]` — plus a verifiable SHA-256 receipt
 * proving what was dropped without retaining a single sample of the redacted conversation.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { TranscriptSegment } from './contracts.js';
import type { BotPipeline } from './pipeline.js';
import type { BotRecordingSink } from './recording.js';
import type { TelemetrySink, TranscriptSink } from './ports.js';
import type { CaptionCapableSink, CsrcCapableSink, ObservationCapableSink } from './capture-bridge.js';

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

/**
 * Spoken Off-the-Record start command addressed to TINA.
 *
 * Deliberately start-only: there is NO spoken resume command because zero audio frames are sent
 * to STT while Off-the-Record is active (exiting happens strictly via UI button / API, the
 * `maxDurationMs` watchdog, or teardown).
 */
export interface OffTheRecordCommand {
  action: 'start';
  matched: string;
}

const DEFAULT_MAX_DURATION_MS = 5 * 60 * 1000;
const MIN_DURATION_MS = 10_000;
const MAX_DURATION_MS = 30 * 60 * 1000;

const START_RE =
  /^(?:hey\s+tina|hi\s+tina|tina(?:\s+ơi)?|ti\s*na(?:\s+ơi)?)\s*[,!:.…—–-]*\s*(?:(?:đoạn này|phần này|chỗ này|khúc này|bây giờ|từ giờ)\s+)?(?:off[\s-]*the[\s-]*record|tắt ghi(?: âm)?(?:\s+(?:đoạn|phần)\s+này)?|ngừng ghi(?:\s+(?:đoạn|phần)\s+này)?|không ghi(?:\s+(?:đoạn|phần)\s+này)?|go\s+off[\s-]*the[\s-]*record|pause\s+recording)\b/iu;

/**
 * Detect an explicit spoken Off-the-Record start command addressed to TINA.
 *
 * Only start commands exist in voice; resuming from Off-the-Record is strictly out-of-band
 * (UI button / API / `maxDurationMs` watchdog) so zero audio ever reaches STT during OTR.
 */
export function detectOffTheRecordCommand(text: string): OffTheRecordCommand | null {
  const cleaned = text.normalize('NFKC').trim();
  if (!cleaned || cleaned.length > 240) return null;
  const startMatch = START_RE.exec(cleaned);
  if (startMatch) return { action: 'start', matched: startMatch[0].trim() };
  return null;
}

/** Format an immutable transparent tombstone marker in UTC (default) or local HH:MM–HH:MM. */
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
  transcriptSink?: Pick<TranscriptSink, 'publish'>;
  sessionId?: string;
}

/**
 * In-process RAM firewall for Off-the-Record windows.
 *
 * When active, wrapped audio pipelines, STT closures, transcript sinks, recording sinks, and
 * capture-signal recorders drop incoming buffers and in-flight completions immediately in memory
 * without emitting PCM, chunks, hints, captions, transcripts, or tape lines.
 */
export class OffTheRecordGate {
  private readonly now: () => number;
  private readonly utcMarkers: boolean;
  private readonly onStateChange?: (state: OffTheRecordState) => void;
  private readonly onReceipt?: (receipt: OffTheRecordReceipt) => void;
  private readonly transcriptSink?: Pick<TranscriptSink, 'publish'>;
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

  constructor(opts: OffTheRecordGateOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.utcMarkers = opts.utcMarkers ?? true;
    this.onStateChange = opts.onStateChange;
    this.onReceipt = opts.onReceipt;
    this.transcriptSink = opts.transcriptSink;
    this.sessionId = opts.sessionId ?? 'session';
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
      // Allow explicit maxDurationMs extension while already active without resetting startedAtMs or counters.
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
          /* state observer must never break capture lifecycle */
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
      /* state observer must never break capture lifecycle */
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
      const seg: TranscriptSegment = {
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
      void Promise.resolve(this.transcriptSink.publish(seg)).catch(() => {
        /* best-effort marker emit; audio bytes were already dropped in RAM */
      });
    }
    try {
      this.onReceipt?.(receipt);
    } catch {
      /* receipt observer must never break capture lifecycle */
    }
    try {
      this.onStateChange?.(this.snapshotState());
    } catch {
      /* state observer must never break capture lifecycle */
    }
    return receipt;
  }

  /** Gate an incoming PCM buffer in RAM; returns true if the frame was dropped. */
  shouldDropAudio(pcm?: Float32Array): boolean {
    if (!this.isActive()) return false;
    this.droppedAudioFrames++;
    // Zero-fill caller's buffer view defensively so no residual audio samples linger in RAM.
    if (pcm && pcm.length > 0) pcm.fill(0);
    return true;
  }

  shouldDropRecordingChunk(bytes?: Uint8Array): boolean {
    if (!this.isActive()) return false;
    this.droppedRecordingChunks++;
    if (bytes && bytes.length > 0) bytes.fill(0);
    return true;
  }

  shouldDropTelemetry(): boolean {
    if (!this.isActive()) return false;
    this.droppedTelemetryFrames++;
    return true;
  }

  /** Wrap a BotPipeline so audio frames, hints, captions, and CSRC edges are dropped in RAM while active. */
  wrapPipeline(inner: BotPipeline): BotPipeline {
    const gate = this;
    return {
      start: () => inner.start(),
      stop: async () => {
        try {
          await inner.stop();
        } finally {
          gate.exit('teardown');
        }
      },
      requestEndpoint: inner.requestEndpoint ? (ch, endMs) => { if (!gate.isActive()) inner.requestEndpoint!(ch, endMs); } : undefined,
      activeParticipant: inner.activeParticipant ? () => (gate.isActive() ? undefined : inner.activeParticipant!()) : undefined,
      discardBuffers: inner.discardBuffers ? () => inner.discardBuffers!() : undefined,
      feedAudio: (ch, glow, pcm, tsMs, participantId, startSample) => {
        if (gate.shouldDropAudio(pcm)) return;
        inner.feedAudio(ch, glow, pcm, tsMs, participantId, startSample);
      },
      feedMixedAudio: (pcm, tsMs) => {
        if (gate.shouldDropAudio(pcm)) return;
        inner.feedMixedAudio(pcm, tsMs);
      },
      recordHint: (name, tMs, isEnd) => {
        if (gate.isActive()) return;
        inner.recordHint(name, tMs, isEnd);
      },
      recordTransportEvent: inner.recordTransportEvent
        ? (ev) => { if (!gate.isActive()) inner.recordTransportEvent!(ev); }
        : undefined,
      recordCaptionName: inner.recordCaptionName
        ? (name, tMs) => { if (!gate.isActive()) inner.recordCaptionName!(name, tMs); }
        : undefined,
      recordRosterName: inner.recordRosterName ? (name, tMs) => inner.recordRosterName!(name, tMs) : undefined,
      recordRosterCoverage: inner.recordRosterCoverage ? (named, p, tMs) => inner.recordRosterCoverage!(named, p, tMs) : undefined,
      get hintCounters() { return inner.hintCounters; },
    };
  }

  /**
   * Wrap a TranscriptSink so:
   *   1. Any publish arriving while Off-the-Record is active is dropped (except the gate's own
   *      `exit()` tombstone marker, which also fires right after `this.active = false`).
   *   2. Any segment whose text matches a spoken Off-the-Record command is dropped so the
   *      trigger phrase itself ("TINA, đoạn này off-the-record") does not leak into the transcript.
   */
  wrapTranscriptSink<T extends TranscriptSink>(inner: T): T {
    const gate = this;
    const isOwnTombstone = (segment: TranscriptSegment): boolean =>
      segment.speaker_key === 'system:off-the-record'
      && typeof segment.segment_id === 'string'
      && segment.segment_id.startsWith(`${gate.sessionId}:otr:`);
    return {
      ...inner,
      async publish(segment: TranscriptSegment): Promise<void> {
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

  /**
   * Wrap an STT transcribe closure so:
   *   - Calls while Off-the-Record is active zero any Float32Array PCM buffer and return an
   *     empty transcription immediately without calling `fn`.
   *   - In-flight STT calls that settle after Off-the-Record activates are suppressed to an
   *     empty transcription so zero redacted text reaches `.stt.jsonl` or downstream lanes.
   */
  wrapTranscribe<T extends (...args: any[]) => Promise<any>>(fn: T): T {
    const gate = this;
    const emptyResult = (language = '') => ({
      text: '',
      language,
      duration: 0,
      segments: [],
    });
    const wrapped = (async (...args: Parameters<T>): Promise<Awaited<ReturnType<T>>> => {
      if (gate.isActive()) {
        const first = args[0];
        if (first instanceof Float32Array && first.length > 0) {
          first.fill(0);
        }
        return emptyResult() as Awaited<ReturnType<T>>;
      }
      let res: Awaited<ReturnType<T>>;
      try {
        res = await fn(...args);
      } catch (err) {
        if (gate.isActive()) {
          return emptyResult() as Awaited<ReturnType<T>>;
        }
        throw err;
      }
      if (gate.isActive()) {
        const lang = res && typeof res === 'object' && typeof (res as { language?: unknown }).language === 'string'
          ? (res as { language: string }).language
          : '';
        return emptyResult(lang) as Awaited<ReturnType<T>>;
      }
      return res;
    }) as T;
    return wrapped;
  }

  /**
   * Wrap a live streaming STT bridge (e.g. LiveKitStt) so PCM frames, turn closes, and window
   * requests are dropped/zeroed while Off-the-Record is active.
   */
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

  /**
   * Wrap a true-streaming ASR client (e.g. TinyAsrStreamClient) so PCM frames, turn starts/ends,
   * AND inbound partial/commit/eou/final events are dropped/zeroed while Off-the-Record is active.
   */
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

  /**
   * Wrap a BotRecordingSink so MediaRecorder chunks produced during off-the-record are zeroed and
   * dropped. If WebM chunk 0 (carrying the EBML/Info/Tracks init header before the first Cluster
   * `1F 43 B6 75`) is dropped while OTR is active, retain ONLY the audio-free container header
   * bytes strictly before the first Cluster and prepend them to the first post-OTR chunk so the
   * resulting WebM remains playable while 0 bytes of OTR audio ever leave RAM.
   */
  wrapRecordingSink(inner: BotRecordingSink): BotRecordingSink {
    const gate = this;
    const isWebmEbml = (b: Uint8Array): boolean =>
      b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
    const extractAudioFreeWebmHeader = (b: Uint8Array): Uint8Array | null => {
      if (!isWebmEbml(b)) return null;
      for (let i = 4; i <= b.length - 4; i++) {
        if (b[i] === 0x1f && b[i + 1] === 0x43 && b[i + 2] === 0xb6 && b[i + 3] === 0x75) {
          return i > 4 ? b.slice(0, i) : null;
        }
      }
      return null;
    };
    let webmHeaderDelivered = false;
    let pendingWebmHeader: Uint8Array | null = null;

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
        if (gate.isActive()) {
          if (format === 'webm' && !webmHeaderDelivered && !pendingWebmHeader) {
            pendingWebmHeader = extractAudioFreeWebmHeader(bytes);
          }
          gate.shouldDropRecordingChunk(bytes);
          return;
        }
        let outbound = bytes;
        if (format === 'webm') {
          if (isWebmEbml(outbound)) {
            webmHeaderDelivered = true;
            pendingWebmHeader = null;
          } else if (!webmHeaderDelivered && pendingWebmHeader && outbound.length > 0) {
            const merged = new Uint8Array(pendingWebmHeader.length + outbound.length);
            merged.set(pendingWebmHeader, 0);
            merged.set(outbound, pendingWebmHeader.length);
            outbound = merged;
            webmHeaderDelivered = true;
            pendingWebmHeader = null;
          }
        }
        inner.chunk(key, seq, isFinal, format, outbound);
      },
      close: (key) => {
        pendingWebmHeader = null;
        return inner.close(key);
      },
    };
  }

  /** Wrap a TelemetrySink / CaptureSignalSink so ZERO tape or sidecar lines are written while off-the-record. */
  wrapTelemetrySink<T extends TelemetrySink & CaptionCapableSink & CsrcCapableSink & ObservationCapableSink>(inner: T): T {
    const gate = this;
    return {
      ...inner,
      captureFrame: (frame) => {
        if (gate.shouldDropTelemetry()) return;
        inner.captureFrame(frame);
      },
      ...(inner.captureHint
        ? { captureHint: (hint) => { if (!gate.shouldDropTelemetry()) inner.captureHint!(hint); } }
        : {}),
      ...(inner.captureCaption
        ? { captureCaption: (caption) => { if (!gate.shouldDropTelemetry()) inner.captureCaption!(caption); } }
        : {}),
      ...(inner.captureCsrc
        ? { captureCsrc: (rec) => { if (!gate.shouldDropTelemetry()) inner.captureCsrc!(rec); } }
        : {}),
      ...(inner.captureObservation
        ? { captureObservation: (rec) => { if (!gate.shouldDropTelemetry()) inner.captureObservation!(rec); } }
        : {}),
    };
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
