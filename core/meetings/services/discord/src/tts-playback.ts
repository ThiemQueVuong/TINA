/**
 * Authenticated TTS PCM stream (24 kHz mono s16le) → 48 kHz stereo → 20 ms Opus packets →
 * Discord voice channel (`AudioPlayer` + `StreamType.Opus`).
 *
 * Implements the exact same `TtsPlayback` + `PreparedSpeech` + `SpeakController` contract as
 * `@tina/bot`, enabling lookahead sentence prefetch, waiting notices, instant `Stop` interruption,
 * and tracked `speech.v1` receipts with zero PulseAudio or ffmpeg dependency.
 *
 * Multi-session safe: reads TTS endpoint/token/prebuffer from the per-session `env` option rather
 * than mutating global process state.
 */
import http from 'node:http';
import https from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import OpusScript from 'opusscript';
import { Pcm24kMonoTo48kStereo, Pcm48kStereoToOpusFrames, type OpusEncoderLike } from './audio.js';
import type { VoiceAudioPlayback } from './ports.js';

const MAX_BYTES = 24_000 * 2 * 120; // 120s of 24 kHz mono s16le

export type PlaybackOutcome = 'completed' | 'failed' | 'stopped';

export interface SpeechTiming {
  requestedAtMs: number;
  firstPcmAtMs?: number;
  readyAtMs?: number;
  micUnmuteStartedAtMs?: number;
  micUnmutedAtMs?: number;
  sinkUnmuteStartedAtMs?: number;
  sinkUnmutedAtMs?: number;
  playbackAtMs?: number;
}

export type KeepOpenOption = boolean | (() => boolean);

export interface PreparedSpeech {
  ready: Promise<boolean>;
  readonly timing?: Readonly<SpeechTiming>;
  readonly failedBeforePlayback?: boolean;
  play(onStarted?: (timing?: Readonly<SpeechTiming>) => void, keepOpen?: KeepOpenOption): Promise<PlaybackOutcome>;
  cancel(): void;
}

export interface TtsPlayback {
  speak(
    text: string,
    voice?: string,
    onStarted?: (timing?: Readonly<SpeechTiming>) => void,
    timeoutMs?: number,
    keepOpen?: KeepOpenOption,
  ): Promise<PlaybackOutcome | void>;
  prepare?(text: string, voice?: string, timeoutMs?: number): PreparedSpeech;
  stop(): Promise<void> | void;
}

export interface SpeakController {
  speak(
    text: string,
    voice?: string,
    onStarted?: (timing?: Readonly<SpeechTiming>) => void,
    timeoutMs?: number,
    keepOpen?: KeepOpenOption,
  ): Promise<PlaybackOutcome | void>;
  prepare?(text: string, voice?: string, timeoutMs?: number): PreparedSpeech;
  stop(): Promise<void>;
}

export interface DiscordTtsPlaybackOptions {
  /** Per-session environment overrides (`TTS_SERVICE_URL`, `TTS_API_TOKEN`, `TINA_TTS_PREBUFFER_MS`, ...). */
  env?: Record<string, string | undefined>;
  prebufferMs?: number;
  leadSilenceMs?: number;
  tailSilenceMs?: number;
  profile?: () => string | undefined;
  meetingId?: number;
  requestTimeoutMs?: number;
  service?: (text: string) => { baseUrl: string; token: string; revision: number; requestId: string } | undefined;
  /** Play an object-mode stream of 20 ms raw Opus packets into the joined Discord voice channel. */
  playOpusStream: (opusPackets: Readable, onPlaying?: () => void) => VoiceAudioPlayback;
  /** Stop active voice playback immediately. */
  stopPlayback?: () => void;
  /** Injected Opus encoder factory for offline tests; defaults to OpusScript(48000, 2, AUDIO). */
  encoderFactory?: () => OpusEncoderLike;
}

function parseBoundedMs(raw: string | undefined, min: number, max: number, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const val = Number(raw);
  return Number.isFinite(val) && val >= min && val <= max ? val : fallback;
}

export function createDiscordTtsPlayback(
  log: (m: string) => void = () => {},
  options: DiscordTtsPlaybackOptions,
): SpeakController {
  const env = options.env ?? process.env;
  const configuredPrebuffer = options.prebufferMs ?? parseBoundedMs(env.TINA_TTS_PREBUFFER_MS, 80, 1000, 150);
  const prebuffer = (24_000 * 2 * (Number.isFinite(configuredPrebuffer) && configuredPrebuffer >= 80 && configuredPrebuffer <= 1000 ? configuredPrebuffer : 150)) / 1000;
  const leadSilenceMs = options.leadSilenceMs ?? parseBoundedMs(env.TINA_TTS_LEAD_SILENCE_MS, 0, 500, 60);
  const tailSilenceMs = options.tailSilenceMs ?? parseBoundedMs(env.TINA_TTS_TAIL_SILENCE_MS, 0, 1000, 120);
  const leadSilenceBytes24k = Math.round((24_000 * leadSilenceMs) / 1000) * 2;
  const tailSilenceBytes24k = Math.round((24_000 * tailSilenceMs) / 1000) * 2;
  const highWaterMark = Math.max(24_000, Math.ceil(prebuffer) + 4800);
  const encoderFactory = options.encoderFactory ?? (() => new OpusScript(48_000, 2, OpusScript.Application.AUDIO));

  const handles = new Map<PreparedSpeech, () => Promise<void>>();
  let active: PreparedSpeech | undefined;

  function prepare(text: string, voice = 'auto', timeoutMs?: number): PreparedSpeech {
    const timing: SpeechTiming = { requestedAtMs: Date.now() };
    const buffer = new PassThrough({ highWaterMark });
    let request: ClientRequest | undefined;
    let response: IncomingMessage | undefined;
    let opusStream: Readable | undefined;
    let playbackHandle: VoiceAudioPlayback | undefined;
    let encoder: OpusEncoderLike | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let ended = false;
    let resEnded = false;
    let bytes = 0;
    let playing = false;
    let failedBeforePlayback = false;
    let readyResolve!: (ready: boolean) => void;
    let doneResolve!: (outcome: PlaybackOutcome) => void;
    const ready = new Promise<boolean>((resolve) => {
      readyResolve = resolve;
    });
    const done = new Promise<PlaybackOutcome>((resolve) => {
      doneResolve = resolve;
    });

    const freeEncoder = (): void => {
      const enc = encoder;
      encoder = undefined;
      try {
        enc?.delete?.();
      } catch {
        /* ignore WASM teardown errors */
      }
    };

    const finish = (outcome: PlaybackOutcome): Promise<void> => {
      if (settled) return done.then(() => {});
      failedBeforePlayback = outcome === 'failed' && !playing;
      settled = true;
      clearTimeout(timer);
      handles.delete(handle);
      readyResolve(false);
      request?.destroy();
      response?.destroy();
      buffer.destroy();
      try {
        opusStream?.destroy();
      } catch {
        /* ignore */
      }
      try {
        if (outcome !== 'completed') playbackHandle?.stop();
      } catch {
        /* ignore */
      }
      freeEncoder();
      if (active === handle) active = undefined;
      doneResolve(outcome);
      return Promise.resolve();
    };

    const handle: PreparedSpeech = {
      ready,
      get timing() {
        return { ...timing };
      },
      get failedBeforePlayback() {
        return failedBeforePlayback;
      },
      cancel: () => {
        void finish('stopped');
      },
      async play(onStarted, keepOpen = false) {
        await ready;
        if (settled) return done;
        if (playing) return done;
        if (active && active !== handle) {
          await finish('failed');
          return done;
        }
        playing = true;
        active = handle;
        const now = Date.now();
        timing.micUnmuteStartedAtMs = now;
        timing.micUnmutedAtMs = now;
        timing.sinkUnmuteStartedAtMs = now;
        timing.sinkUnmutedAtMs = now;

        const first = buffer.read() as Buffer | null;
        if (!first) {
          await finish('failed');
          return done;
        }
        const streamDone = buffer.readableEnded || (resEnded && buffer.readableLength === 0 && buffer.writableLength === 0);
        if (streamDone) ended = true;

        let resampler: Pcm24kMonoTo48kStereo;
        let framer: Pcm48kStereoToOpusFrames;
        try {
          encoder = encoderFactory();
          resampler = new Pcm24kMonoTo48kStereo();
          framer = new Pcm48kStereoToOpusFrames(encoder);
        } catch {
          await finish('failed');
          return done;
        }

        const outStream = new Readable({
          objectMode: true,
          read() {
            /* push-driven from HTTP TTS stream */
          },
        });
        opusStream = outStream;

        let startedNotified = false;
        const notifyStarted = (): void => {
          if (settled || startedNotified) return;
          startedNotified = true;
          timing.playbackAtMs = Date.now();
          try {
            onStarted?.({ ...timing });
          } catch {
            void finish('failed');
          }
        };

        const pushPcm24k = (chunk: Buffer): boolean => {
          if (settled) return false;
          try {
            const stereo48k = resampler.push(chunk);
            const packets = framer.push(stereo48k);
            for (const pkt of packets) {
              outStream.push(pkt);
            }
            return true;
          } catch {
            void finish('failed');
            return false;
          }
        };

        const closeOutStream = (): void => {
          if (settled) return;
          try {
            const keep = (typeof keepOpen === 'function' ? keepOpen() : keepOpen) && handles.size > 1;
            if (!keep && tailSilenceBytes24k > 0) {
              pushPcm24k(Buffer.alloc(tailSilenceBytes24k));
            }
            const tailPackets = framer.flush();
            for (const pkt of tailPackets) {
              outStream.push(pkt);
            }
            outStream.push(null);
          } catch {
            void finish('failed');
          }
        };

        try {
          playbackHandle = options.playOpusStream(outStream, notifyStarted);
        } catch {
          await finish('failed');
          return done;
        }

        void playbackHandle.done.then(
          (playerOutcome) => {
            if (settled) return;
            if (playerOutcome === 'completed' && ended && bytes > 0 && bytes % 2 === 0) {
              void finish('completed');
            } else if (playerOutcome === 'stopped') {
              void finish('stopped');
            } else {
              void finish('failed');
            }
          },
          () => {
            if (!settled) void finish('failed');
          },
        );

        buffer.removeAllListeners('readable');
        if (leadSilenceBytes24k > 0 && !pushPcm24k(Buffer.alloc(leadSilenceBytes24k))) return done;
        if (!pushPcm24k(first)) return done;

        if (streamDone) {
          closeOutStream();
        } else {
          buffer.on('data', (chunk: Buffer) => {
            pushPcm24k(chunk);
          });
          buffer.once('end', () => {
            ended = true;
            closeOutStream();
          });
        }
        return done;
      },
    };

    buffer.on('error', () => {
      void finish('failed');
    });
    if (handles.size >= 2) {
      void finish('failed');
      return handle;
    }
    handles.set(handle, () => finish('stopped'));

    const service = options.service?.(text);
    const base = service?.baseUrl ?? env.TTS_SERVICE_URL?.trim();
    let url: URL;
    try {
      if (!base) throw new Error();
      url = new URL(base.replace(/\/$/, '') + '/v1/audio/speech');
    } catch {
      void finish('failed');
      return handle;
    }

    const data = JSON.stringify({
      model: 'tts-1',
      input: text,
      voice,
      response_format: 'pcm',
      ...(options.profile?.() ? { profile: options.profile() } : {}),
      ...(Number.isSafeInteger(options.meetingId) && options.meetingId! > 0 ? { meeting_id: options.meetingId } : {}),
    });
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(data)),
    };
    if (service) {
      headers.Authorization = `Bearer ${service.token}`;
      headers['X-Voice-Revision'] = String(service.revision);
      headers['X-Voice-Request-Id'] = service.requestId;
    } else if (env.TTS_API_TOKEN?.trim()) {
      headers['X-API-Key'] = env.TTS_API_TOKEN.trim();
    }

    try {
      request = (url.protocol === 'https:' ? https : http).request(
        {
          hostname: url.hostname,
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: url.pathname + url.search,
          method: 'POST',
          headers,
        },
        (res) => {
          response = res;
          if (settled) {
            res.destroy();
            return;
          }
          if (
            res.statusCode !== 200 ||
            (res.headers['x-audio-sample-rate'] && res.headers['x-audio-sample-rate'] !== '24000') ||
            (res.headers['x-audio-channels'] && res.headers['x-audio-channels'] !== '1')
          ) {
            log(`[tts] service status ${res.statusCode}`);
            void finish('failed');
            return;
          }
          res.on('aborted', () => {
            void finish('failed');
          });
          res.on('error', () => {
            void finish('failed');
          });
          res.on('data', (chunk: Buffer) => {
            if (chunk.length && timing.firstPcmAtMs === undefined) timing.firstPcmAtMs = Date.now();
            bytes += chunk.length;
            if (bytes > MAX_BYTES) void finish('failed');
          });
          const buffered = () => {
            timing.readyAtMs ??= Date.now();
            readyResolve(true);
          };
          buffer.on('readable', () => {
            if (buffer.readableLength >= prebuffer) buffered();
          });
          res.on('end', () => {
            resEnded = true;
          });
          res.pipe(buffer);
          buffer.on('finish', () => {
            ended = true;
            if (!bytes || bytes % 2) void finish('failed');
            else buffered();
          });
        },
      );
      request.on('error', () => {
        void finish('failed');
      });
      timer = setTimeout(() => {
        void finish('failed');
      }, Math.min(options.requestTimeoutMs ?? 150_000, timeoutMs ?? 150_000));
      timer.unref?.();
      request.end(data);
    } catch {
      void finish('failed');
    }

    return handle;
  }

  const stop = async (): Promise<void> => {
    const cancellations: Promise<void>[] = [];
    for (const [, cancel] of [...handles]) {
      cancellations.push(cancel());
    }
    try {
      options.stopPlayback?.();
    } catch {
      /* best effort */
    }
    await Promise.all(cancellations);
  };

  return {
    prepare,
    stop,
    async speak(text, voice, onStarted, timeoutMs, keepOpen) {
      if (handles.size) await stop();
      return prepare(text, voice, timeoutMs).play(onStarted, keepOpen);
    },
  };
}
