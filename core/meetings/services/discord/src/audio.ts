/**
 * Discord voice PCM conditioning.
 *
 * Discord sends each speaker as Opus packets carrying **48 kHz stereo s16le** (a voice packet
 * is 20 ms = 960 frames). TINA's per-channel lane consumes **16 kHz mono Float32** (see
 * `@tina/gmeet-pipeline`: `SpeakerStreamManagerConfig.sampleRate` defaults to 16000).
 *
 * The gap is not a formatting detail:
 *   • decimating 48k → 16k by dropping two of every three samples folds everything above
 *     8 kHz back into the speech band (aliasing). A 12 kHz component would land at 4 kHz —
 *     inside the range Whisper transcribes — so the conversion needs an anti-alias filter,
 *     not `pcm[i*3]`.
 *   • stereo must be downmixed BEFORE filtering, or the filter runs twice for no benefit.
 *
 * This module is the whole conversion, as a streaming transform with no I/O and no Discord
 * dependency: `push()` may be called with any frame size, and the output is bit-identical
 * whether a stream arrives as one block or as 20 ms packets (see audio.test.ts).
 */

/** FIR taps. A 31-tap Hamming window puts the transition band around 5 kHz, so the 7 kHz
 *  cutoff still rejects the 8–16 kHz band that would alias into speech (a 13-tap filter
 *  passes 12 kHz at −14 dB — audible as a 4 kHz whistle in the transcript). The group delay
 *  is 15 input samples (0.31 ms); 31 MACs per output sample is ~0.5 MFLOP/s per speaker. */
const TAPS = 31;
/** Anti-alias cutoff. 16 kHz output has an 8 kHz Nyquist; 7 kHz keeps the transition band
 *  below it, so the 6–8 kHz aliasing skirt never reaches the STT band. */
const CUTOFF_HZ = 7_000;
const INPUT_RATE = 48_000;
const OUTPUT_RATE = 16_000;
/** 48k → 16k is exactly 3:1, so the resampler needs no fractional phase. */
const DECIMATION = INPUT_RATE / OUTPUT_RATE;
const HALF = (TAPS - 1) / 2;

/** Hamming-windowed sinc, normalized to unity DC gain. */
function buildLowpass(taps: number, cutoffHz: number, sampleRate: number): Float32Array {
  const h = new Float32Array(taps);
  const fc = cutoffHz / sampleRate; // cycles per input sample
  let sum = 0;
  for (let k = 0; k < taps; k++) {
    const m = k - (taps - 1) / 2;
    const sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m);
    const window = 0.54 - 0.46 * Math.cos((2 * Math.PI * k) / (taps - 1));
    h[k] = sinc * window;
    sum += h[k];
  }
  for (let k = 0; k < taps; k++) h[k] /= sum;
  return h;
}

const LOWPASS = buildLowpass(TAPS, CUTOFF_HZ, INPUT_RATE);

/** s16le → Float32 in [-1, 1]. The asymmetric divisor is deliberate: -32768 has no positive
 *  counterpart, and dividing both by 32768 would clip +1.0 for loud speakers. */
function s16ToFloat(v: number): number {
  return v < 0 ? v / 32768 : v / 32767;
}

/**
 * Streaming 48 kHz stereo s16le → 16 kHz mono Float32.
 *
 * One instance per speaker stream. `push` is synchronous and allocation-light: the adapter
 * calls it once per decoded Opus packet (~50/s/speaker).
 */
export class Pcm48kStereoTo16kMono {
  /** Mono samples not yet consumed by an emitted output sample, indexed absolutely. */
  private buffer: Float32Array = new Float32Array(4096);
  private length = 0;
  /** Absolute input index of `buffer[0]`. Starts negative: the filter's left context for the
   *  very first output sample is silence, not a read before the array (which would be NaN). */
  private base = -HALF;
  /** Absolute input index of the next output sample's centre. */
  private nextOut = 0;
  private emitted = 0;

  constructor(private readonly lowpass: Float32Array = LOWPASS) {
    // Pre-roll: HALF zeros of history so centre 0 has a complete window.
    this.length = HALF;
  }

  /** Number of 16 kHz output samples produced so far (one per 320 samples at steady state). */
  get outputSamples(): number {
    return this.emitted;
  }

  /**
   * Feed interleaved stereo s16 samples. Returns the newly available mono 16 kHz samples.
   * The return may be empty for a very short push (the filter needs future context), never
   * for a normal 960-frame voice packet after warm-up.
   */
  push(interleaved: Int16Array): Float32Array {
    if (interleaved.length < 2) return new Float32Array(0);
    const frames = interleaved.length >> 1;
    this.ensure(this.length + frames);
    for (let i = 0; i < frames; i++) {
      const l = interleaved[2 * i];
      const r = interleaved[2 * i + 1];
      // Downmix first: one filter pass over the signal we actually keep.
      this.buffer[this.length++] = (s16ToFloat(l) + s16ToFloat(r)) / 2;
    }

    const out: number[] = [];
    // Emit only centres whose full filter window is available (causal buffering: the
    // newest HALF samples are future context for the next call).
    while (this.nextOut + HALF < this.base + this.length) {
      const start = this.nextOut - HALF - this.base;
      let acc = 0;
      for (let k = 0; k < this.lowpass.length; k++) acc += this.lowpass[k] * this.buffer[start + k];
      out.push(acc);
      this.nextOut += DECIMATION;
      this.emitted++;
    }

    // Retain the left context of the next centre (not the samples already emitted past it).
    const keepFrom = Math.max(this.base, this.nextOut - HALF);
    const drop = keepFrom - this.base;
    if (drop > 0) {
      this.buffer.copyWithin(0, drop, this.length);
      this.length -= drop;
      this.base = keepFrom;
    }
    return out.length ? Float32Array.from(out) : new Float32Array(0);
  }

  /** Flush the filter's remaining tail. Call once when the speaker's stream ends, so the last
   *  few milliseconds are not lost; pads with silence rather than truncating a turn. */
  flush(): Float32Array {
    if (this.length === 0) return new Float32Array(0);
    // Pad HALF zeros so the next centre's window is complete, then emit what fits.
    this.ensure(this.length + HALF + 1);
    for (let i = 0; i < HALF; i++) this.buffer[this.length++] = 0;
    const out: number[] = [];
    while (this.nextOut + HALF < this.base + this.length) {
      const start = this.nextOut - HALF - this.base;
      let acc = 0;
      for (let k = 0; k < this.lowpass.length; k++) acc += this.lowpass[k] * this.buffer[start + k];
      out.push(acc);
      this.nextOut += DECIMATION;
      this.emitted++;
    }
    this.length = 0;
    this.base = this.nextOut;
    return out.length ? Float32Array.from(out) : new Float32Array(0);
  }

  private ensure(n: number): void {
    if (n <= this.buffer.length) return;
    let cap = this.buffer.length;
    while (cap < n) cap *= 2;
    const grown = new Float32Array(cap);
    grown.set(this.buffer.subarray(0, this.length));
    this.buffer = grown;
  }
}

/** Decode one Opus packet to interleaved stereo s16le. The decoder is injected so the
 *  conversion above stays free of the native/JS Opus dependency (and so tests can hand in
 *  pre-recorded PCM). */
export type OpusPacketDecoder = (packet: Uint8Array) => Int16Array;

/** The minimal surface of `opusscript` this service uses. */
export interface OpusDecoderLike {
  decode(packet: Uint8Array): Uint8Array | Buffer;
}

/** Adapt an opusscript-style decoder to `OpusPacketDecoder` (48 kHz stereo). */
export function opusPacketDecoder(decoder: OpusDecoderLike): OpusPacketDecoder {
  return (packet) => {
    const pcm = decoder.decode(packet);
    // Copy into an aligned Int16Array: Buffer slices are frequently offset by one byte and
    // `new Int16Array(buf.buffer, buf.byteOffset, n)` throws on misalignment.
    const out = new Int16Array(pcm.length >> 1);
    for (let i = 0; i < out.length; i++) out[i] = (pcm[2 * i] | (pcm[2 * i + 1] << 8)) << 16 >> 16;
    return out;
  };
}

// ── Outbound TTS conditioning: 24 kHz mono s16le → 48 kHz stereo s16le → 20 ms Opus frames ─────

/** Discord voice transmit expects 48 kHz stereo 20 ms Opus packets (960 frames × 2 ch × 2 B = 3840 B). */
export const DISCORD_OPUS_FRAME_SAMPLES = 960;
export const DISCORD_OPUS_FRAME_BYTES = DISCORD_OPUS_FRAME_SAMPLES * 2 * 2;

/**
 * Streaming 24 kHz mono s16le (TINA TTS service wire format) → 48 kHz stereo s16le (Discord).
 *
 * Exact 2:1 upsample with linear interpolation between consecutive 24 kHz samples (no staircase
 * clicks at chunk boundaries) and mono→stereo duplication. Handles arbitrary odd-byte chunk
 * boundaries from HTTP responses safely.
 */
export class Pcm24kMonoTo48kStereo {
  private pendingByte: number | null = null;
  private prevSample = 0;
  private hasPrev = false;

  push(chunk: Uint8Array): Buffer {
    if (chunk.length === 0) return Buffer.alloc(0);
    let data = chunk;
    if (this.pendingByte !== null) {
      const merged = Buffer.allocUnsafe(chunk.length + 1);
      merged[0] = this.pendingByte;
      merged.set(chunk, 1);
      this.pendingByte = null;
      data = merged;
    }
    if (data.length % 2 === 1) {
      this.pendingByte = data[data.length - 1];
      data = data.subarray(0, data.length - 1);
    }
    const sampleCount = data.length >> 1;
    if (sampleCount === 0) return Buffer.alloc(0);

    // Each 24 kHz mono sample produces 2 stereo frames = 4 int16 values = 8 bytes at 48 kHz stereo.
    const out = Buffer.allocUnsafe(sampleCount * 8);
    let offset = 0;
    for (let i = 0; i < sampleCount; i++) {
      const cur = ((data[2 * i] | (data[2 * i + 1] << 8)) << 16) >> 16;
      const mid = this.hasPrev ? Math.round((this.prevSample + cur) / 2) : cur;
      this.prevSample = cur;
      this.hasPrev = true;
      // Frame 0: interpolated midpoint (L, R)
      out.writeInt16LE(mid, offset);
      out.writeInt16LE(mid, offset + 2);
      // Frame 1: exact current sample (L, R)
      out.writeInt16LE(cur, offset + 4);
      out.writeInt16LE(cur, offset + 6);
      offset += 8;
    }
    return out;
  }

  reset(): void {
    this.pendingByte = null;
    this.prevSample = 0;
    this.hasPrev = false;
  }
}

export interface OpusEncoderLike {
  encode(pcm: Buffer, frameSize: number): Buffer;
  delete?(): void;
}

/**
 * Slices arbitrary 48 kHz stereo s16le PCM buffers into exact 20 ms (3840-byte) frames and encodes
 * each frame into an Opus packet suitable for `@discordjs/voice` `StreamType.Opus`.
 */
export class Pcm48kStereoToOpusFrames {
  private remainder: Buffer = Buffer.alloc(0);

  constructor(private readonly encoder: OpusEncoderLike) {}

  push(pcm48kStereo: Buffer): Buffer[] {
    if (pcm48kStereo.length === 0) return [];
    const buf = this.remainder.length > 0 ? Buffer.concat([this.remainder, pcm48kStereo]) : pcm48kStereo;
    const packets: Buffer[] = [];
    let offset = 0;
    while (offset + DISCORD_OPUS_FRAME_BYTES <= buf.length) {
      const frame = buf.subarray(offset, offset + DISCORD_OPUS_FRAME_BYTES);
      packets.push(this.encoder.encode(frame, DISCORD_OPUS_FRAME_SAMPLES));
      offset += DISCORD_OPUS_FRAME_BYTES;
    }
    this.remainder = offset < buf.length ? Buffer.from(buf.subarray(offset)) : Buffer.alloc(0);
    return packets;
  }

  /** Zero-pad any partial final frame (< 20 ms) and encode it so the utterance tail is not clipped. */
  flush(): Buffer[] {
    if (this.remainder.length === 0) return [];
    const padded = Buffer.alloc(DISCORD_OPUS_FRAME_BYTES);
    this.remainder.copy(padded, 0);
    this.remainder = Buffer.alloc(0);
    return [this.encoder.encode(padded, DISCORD_OPUS_FRAME_SAMPLES)];
  }
}
