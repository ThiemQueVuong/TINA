/**
 * Discord audio recorder & recording.v1 chunked WAV uploader.
 *
 * Discord delivers per-user 16 kHz mono Float32 frames with monotonic epoch-ms timestamps.
 * This module mixes all active speakers onto a single 16 kHz mono s16le wall-clock timeline
 * anchored at `audioStartMs` (silence-filling pauses so transcript timestamps align 1:1 with
 * recording offsets for playback and post-meeting ASR refinement), slices canonical 44-byte
 * RIFF/WAVE chunks every `timesliceMs` (default 10 s), and uploads each chunk sequentially to
 * `POST /internal/recordings/upload` using the exact multipart contract `meeting-api` expects
 * (identical to `@tina/recording` without pulling Playwright into the browser-free Discord image).
 *
 * Off-the-Record safety: while OTR is active, `discardPending()` zeroes buffered PCM and
 * `feed()` is gated so zero OTR audio samples ever leave RAM or reach object storage.
 */
import type { Invocation } from './config.js';

export const RECORDING_SAMPLE_RATE = 16_000;
export const RECORDING_CHANNELS = 1;
const WAV_HEADER_BYTES = 44;
const DEFAULT_TIMESLICE_MS = 10_000;
/** Cap silent catch-up slices emitted in a single feed/flush call (~2 hours at 10s/slice). */
const MAX_SILENCE_SLICES_PER_STEP = 720;

export type RecordingFormat = 'wav' | 'webm';

export interface DiscordRecordingSink {
  started?(epochMs: number): void;
  chunk(key: string, seq: number, isFinal: boolean, format: RecordingFormat, bytes: Uint8Array): void;
  close(key: string): Promise<void>;
}

export type ChunkUploader = (
  seq: number,
  isFinal: boolean,
  format: RecordingFormat,
  bytes: Uint8Array,
  audioStartMs?: number,
  durationSeconds?: number,
) => void | Promise<void>;

/** Build a canonical 44-byte RIFF/WAVE header matching `recording-codec.ts` `buildWavMaster`. */
export function buildWavChunk(pcm16le: Buffer, sampleRate = RECORDING_SAMPLE_RATE, channels = RECORDING_CHANNELS): Buffer {
  const dataSize = pcm16le.length;
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  const blockAlign = channels * 2;
  const byteRate = sampleRate * blockAlign;
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcm16le]);
}

function defaultChunkUploader(
  inv: Invocation,
  log: (msg: string) => void,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): ChunkUploader {
  const url = inv.recordingUploadUrl;
  const meetingId = inv.meeting_id ?? 0;
  const sessionUid = inv.connectionId ?? '';
  const token = inv.internalSecret ?? inv.token ?? '';

  return async (seq, isFinal, format, bytes, audioStartMs, durationSeconds) => {
    if (!url) {
      throw new Error(`recording: no recordingUploadUrl for chunk ${seq}`);
    }
    const boundary = `----TinaDiscordRec${Date.now()}${seq}`;
    const metadata = JSON.stringify({
      meeting_id: meetingId,
      session_uid: sessionUid,
      media_type: 'audio',
      media_format: format,
      format,
      sample_rate: RECORDING_SAMPLE_RATE,
      channels: RECORDING_CHANNELS,
      duration_seconds: durationSeconds,
      file_size_bytes: bytes.length,
      audio_start_ms: audioStartMs,
      chunk_seq: seq,
      is_final: isFinal,
    });
    const parts: Buffer[] = [
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/json\r\n\r\n`),
      Buffer.from(metadata, 'utf8'),
      Buffer.from('\r\n'),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="chunk_seq"\r\n\r\n${seq}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="is_final"\r\n\r\n${isFinal ? 'true' : 'false'}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.${seq}.${format}"\r\nContent-Type: audio/${format}\r\n\r\n`),
      Buffer.from(bytes),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ];
    const body = Buffer.concat(parts);
    const maxRetries = 2;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
          },
          body,
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        return;
      } catch (err) {
        if (attempt === maxRetries) {
          log(`recording: chunk ${seq} (isFinal=${isFinal}) upload failed permanently: ${String(err)}`);
          throw err;
        }
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      }
    }
  };
}

export interface DiscordRecordingSinkOptions {
  inv: Invocation;
  uploadChunk?: ChunkUploader;
  fetchImpl?: typeof globalThis.fetch;
  log?: (msg: string) => void;
}

/** Per-chunk serialized uploader mirroring @tina/bot's createBotRecordingSink. */
export function createDiscordRecordingSink(opts: DiscordRecordingSinkOptions): DiscordRecordingSink {
  const log = opts.log ?? (() => {});
  const upload = opts.uploadChunk ?? defaultChunkUploader(opts.inv, log, opts.fetchImpl);

  let audioStartMs: number | undefined;
  let queue: Promise<void> = Promise.resolve();
  let anyChunk = false;
  let finalDelivered = false;
  let uploadFailures = 0;
  let closePromise: Promise<void> | null = null;
  let maxSeq = -1;
  let lastFormat: RecordingFormat = 'wav';
  let totalPcmBytes = 0;

  const enqueue = (seq: number, isFinal: boolean, format: RecordingFormat, bytes: Uint8Array): void => {
    anyChunk = true;
    if (seq > maxSeq) maxSeq = seq;
    lastFormat = format;
    if (format === 'wav' && bytes.length > WAV_HEADER_BYTES) {
      totalPcmBytes += bytes.length - WAV_HEADER_BYTES;
    }
    const dur =
      totalPcmBytes > 0
        ? totalPcmBytes / (RECORDING_SAMPLE_RATE * RECORDING_CHANNELS * 2)
        : audioStartMs
          ? Math.max(0, (Date.now() - audioStartMs) / 1000)
          : undefined;
    queue = queue
      .then(async () => {
        await upload(seq, isFinal, format, bytes, audioStartMs, dur);
        if (isFinal) finalDelivered = true;
      })
      .catch((e) => {
        uploadFailures++;
        if (isFinal) finalDelivered = false;
        log(`recording: chunk ${seq} (isFinal=${isFinal}) upload failed — continuing: ${String(e)}`);
      });
  };

  return {
    started: (epochMs) => {
      if (!anyChunk && Number.isFinite(epochMs) && epochMs > 0) audioStartMs = Math.round(epochMs);
    },
    chunk: (_key, seq, isFinal, format, bytes) => {
      enqueue(seq, isFinal, format, bytes);
    },
    close: (_key): Promise<void> => {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        if (!anyChunk) return;
        await queue;
        if (!finalDelivered) {
          enqueue(maxSeq + 1, true, lastFormat, new Uint8Array(0));
          await queue;
        }
        if (uploadFailures > 0) {
          throw new Error(`recording: ${uploadFailures} chunk upload(s) failed`);
        }
        if (!finalDelivered) throw new Error('recording: final completion marker was not delivered');
      })();
      return closePromise;
    },
  };
}

export interface DiscordAudioRecorderOptions {
  sink: DiscordRecordingSink;
  key: string;
  sampleRate?: number;
  timesliceMs?: number;
  /** Optional guard returning true while Off-the-Record is active (drops/zeroes incoming audio). */
  isOffTheRecord?: () => boolean;
  /** Optional clock override for deterministic unit tests. */
  now?: () => number;
}

/**
 * Mixes concurrent per-user 16 kHz mono Float32 streams onto one continuous timeline and flushes
 * canonical 44-byte RIFF/WAVE chunks to `DiscordRecordingSink`.
 *
 * Uses a sliding Float32 accumulation buffer indexed from `originMs`:
 *   - Overlapping speakers add cleanly and soft-clamp to `[-1, 1]` before s16le encoding.
 *   - When wall-clock time advances past `timesliceMs` (or buffered audio exceeds 2× timeslice),
 *     the completed prefix is encoded as a WAV chunk and handed to the sink immediately so a
 *     crash loses at most one slice.
 *   - During Off-the-Record, incoming frames are ignored and in-RAM samples inside the active
 *     mix window are zero-filled so zero redacted speech can ever be emitted.
 */
export class DiscordAudioRecorder {
  private readonly sampleRate: number;
  private readonly sliceSamples: number;
  private readonly zeroSliceWav: Buffer;
  private readonly isOtr: () => boolean;
  private readonly now: () => number;
  private originMs?: number;
  /** True once at least one non-OTR audio frame has been recorded (prevents phantom silent recordings). */
  private hasAudio = false;
  /** Absolute sample index (relative to originMs) of `mixBuf[0]`. */
  private baseSample = 0;
  /** Highest written sample index (relative to originMs), exclusive. */
  private highSample = 0;
  private mixBuf: Float32Array = new Float32Array(0);
  private seq = 0;
  private stopped = false;
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly opts: DiscordAudioRecorderOptions) {
    this.sampleRate = opts.sampleRate ?? RECORDING_SAMPLE_RATE;
    const sliceMs = Math.max(1000, opts.timesliceMs ?? DEFAULT_TIMESLICE_MS);
    this.sliceSamples = Math.round((this.sampleRate * sliceMs) / 1000);
    // Pre-allocated canonical silent WAV slice: preserves exact 1:1 audio_start_ms timeline across
    // long pauses and post-OTR windows with zero per-slice heap allocation.
    this.zeroSliceWav = buildWavChunk(Buffer.alloc(this.sliceSamples * 2), this.sampleRate, RECORDING_CHANNELS);
    this.isOtr = opts.isOffTheRecord ?? (() => false);
    this.now = opts.now ?? (() => Date.now());
  }

  start(epochMs?: number): void {
    if (this.stopped || this.timer) return;
    const sliceMs = Math.round((this.sliceSamples / this.sampleRate) * 1000);
    if (epochMs !== undefined && Number.isFinite(epochMs) && epochMs > 0) {
      this.ensureOrigin(epochMs);
    }
    this.timer = setInterval(() => this.flushReady(), Math.max(500, Math.min(2000, sliceMs / 2)));
    this.timer.unref?.();
  }

  private ensureOrigin(tsMs: number): void {
    if (this.originMs !== undefined) return;
    this.originMs = Math.round(tsMs);
    this.opts.sink.started?.(this.originMs);
  }

  private emitZeroSlices(sliceCount: number): void {
    const count = Math.min(MAX_SILENCE_SLICES_PER_STEP, Math.max(0, sliceCount));
    for (let i = 0; i < count; i++) {
      this.opts.sink.chunk(this.opts.key, this.seq++, false, 'wav', this.zeroSliceWav);
      this.baseSample += this.sliceSamples;
      if (this.baseSample > this.highSample) this.highSample = this.baseSample;
    }
  }

  feed(pcm: Float32Array, tsMs: number): void {
    if (this.stopped || !pcm.length || !Number.isFinite(tsMs)) return;
    if (this.isOtr()) return;
    this.ensureOrigin(tsMs);
    this.hasAudio = true;
    const relStart = Math.round(((tsMs - this.originMs!) * this.sampleRate) / 1000);
    // Clamp late packets that fall before the already-flushed prefix; advance cleanly across
    // silence pauses (and post-OTR gaps) using pre-allocated zero slices so recording offsets stay
    // locked 1:1 to `audio_start_ms` without allocating huge PCM buffers.
    let startSample = Math.max(this.baseSample, relStart);
    const cushion = Math.min(Math.round(this.sampleRate * 0.5), Math.floor(this.sliceSamples / 2));
    if (startSample - this.baseSample >= this.sliceSamples + cushion) {
      // Flush any buffered slices containing speech before emitting pure-silence slices.
      const bufferedWhole = Math.floor(Math.max(0, this.highSample - this.baseSample) / this.sliceSamples);
      if (bufferedWhole > 0) {
        this.flushSamples(bufferedWhole * this.sliceSamples);
      }
      if (this.highSample > this.baseSample && startSample >= this.baseSample + this.sliceSamples) {
        this.flushSamples(this.sliceSamples);
      }
      const remainingGapSlices = Math.floor((startSample - this.baseSample) / this.sliceSamples);
      if (remainingGapSlices > 0) {
        this.emitZeroSlices(remainingGapSlices);
      }
      startSample = Math.max(this.baseSample, startSample);
      // If a pathological synthetic jump exceeded MAX_SILENCE_SLICES_PER_STEP, clamp local offset safely.
      if (startSample - this.baseSample > this.sliceSamples * 4) {
        this.baseSample = startSample;
        this.highSample = startSample;
      }
    }
    const localStart = startSample - this.baseSample;
    const localEnd = localStart + pcm.length;
    this.ensureCapacity(localEnd);
    for (let i = 0; i < pcm.length; i++) {
      const v = pcm[i];
      if (!Number.isFinite(v)) continue;
      this.mixBuf[localStart + i] += v;
    }
    const absEnd = startSample + pcm.length;
    if (absEnd > this.highSample) this.highSample = absEnd;

    // Flush completed slices once we have at least 1.5 slices buffered (0.5 slice jitter cushion
    // lets concurrent speakers' packets arrive before finalizing that time range).
    while (this.highSample - this.baseSample >= this.sliceSamples + cushion) {
      this.flushSamples(this.sliceSamples);
    }
  }

  /** Zero-fill any un-flushed in-RAM mix buffer immediately (Off-the-Record entry).
   *  Preserves `baseSample` so post-OTR silence catch-up keeps the WAV timeline aligned with
   *  `audio_start_ms` while ensuring zero OTR/un-flushed audio bytes remain in RAM. */
  discardPending(): void {
    if (this.mixBuf.length > 0) this.mixBuf.fill(0);
    this.highSample = this.baseSample;
  }

  /** Flush slices whose wall-clock time has elapsed past the jitter cushion (including silence). */
  flushReady(): void {
    if (this.stopped || this.originMs === undefined || !this.hasAudio || this.isOtr()) return;
    const nowSample = Math.round(((this.now() - this.originMs) * this.sampleRate) / 1000);
    const cushion = Math.round(this.sampleRate * 0.5);
    const targetSample = nowSample - cushion;
    const available = targetSample - this.baseSample;
    if (available < this.sliceSamples) return;

    const totalWholeSlices = Math.floor(available / this.sliceSamples);
    const speechEndSlices = Math.ceil(Math.max(0, this.highSample - this.baseSample) / this.sliceSamples);
    const mixSlices = Math.min(totalWholeSlices, speechEndSlices);
    for (let i = 0; i < mixSlices; i++) {
      this.flushSamples(this.sliceSamples);
    }
    const silenceSlices = totalWholeSlices - mixSlices;
    if (silenceSlices > 0) {
      this.emitZeroSlices(silenceSlices);
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.originMs !== undefined && !this.isOtr()) {
      const remaining = this.highSample - this.baseSample;
      if (remaining > 0) {
        this.flushSamples(remaining);
      }
    } else if (this.mixBuf.length > 0) {
      this.mixBuf.fill(0);
    }
    await this.opts.sink.close(this.opts.key);
  }

  private ensureCapacity(required: number): void {
    if (required <= this.mixBuf.length) return;
    let cap = Math.max(this.sliceSamples * 2, this.mixBuf.length || 4096);
    while (cap < required) cap *= 2;
    const next = new Float32Array(cap);
    if (this.mixBuf.length > 0) next.set(this.mixBuf);
    this.mixBuf = next;
  }

  private flushSamples(count: number): void {
    if (count <= 0) return;
    const pcm16 = Buffer.allocUnsafe(count * 2);
    for (let i = 0; i < count; i++) {
      const sample = Math.max(-1, Math.min(1, this.mixBuf[i]));
      pcm16.writeInt16LE(sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767), i * 2);
    }
    const wav = buildWavChunk(pcm16, this.sampleRate, RECORDING_CHANNELS);
    // Shift remaining un-flushed samples down and zero the vacated tail in RAM.
    const remaining = Math.max(0, this.highSample - (this.baseSample + count));
    if (remaining > 0) {
      this.mixBuf.copyWithin(0, count, count + remaining);
      this.mixBuf.fill(0, remaining, count + remaining);
    } else {
      this.mixBuf.fill(0, 0, Math.min(this.mixBuf.length, count));
    }
    this.baseSample += count;
    if (this.baseSample > this.highSample) this.highSample = this.baseSample;
    this.opts.sink.chunk(this.opts.key, this.seq++, false, 'wav', wav);
  }
}
