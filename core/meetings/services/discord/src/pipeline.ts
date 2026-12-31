/**
 * The Discord transcript lane.
 *
 * Discord's audio topology is the friendliest TINA has: **one Opus stream per user**. That is
 * exactly the gmeet lane's premise (a channel per participant, the name bound at capture), so
 * no diarization and no mixed-lane namer are involved. The connector gives each Discord user a
 * stable channel index, display name, and snowflake participant_id.
 *
 * Supports all three ASR transports identically to Google Meet and Microsoft Teams:
 *   1. True-streaming WebSocket (`liveStream`: TinyASR `tinyasr-ws-v1`, bridge or direct),
 *   2. LiveKit audio-bridge windowed WS (`stream`: `LiveKitStt`) with HTTP fallback, and
 *   3. Direct HTTP stt.v1 (`@tina/transcribe-whisper` `TranscriptionClient`).
 */
import {
  createGmeetPipeline,
  type AsrDiagnostic,
  type GmeetPipeline,
  type LiveAsrStream,
  type SpeakerStreamManagerConfig,
  type VoiceHypothesis,
} from '@tina/gmeet-pipeline';
import { TranscriptionClient, type TranscriptionTiming, type TranscriptionWindowRequest } from '@tina/transcribe-whisper';
import { asrScopeFromMeetingToken } from './tinyasr-stream.js';
import type { LanePort } from './ports.js';
import type { ConnectorTranscriptSink } from './egress.js';
import { laneSinkAdapter } from './egress.js';

/** The invocation fields the lane needs (a structural subset of invocation.v1). */
export interface LaneInvocation {
  token?: string;
  language?: string | null;
  transcribeEnabled?: boolean;
  transcriptionServiceUrl?: string;
  transcriptionServiceToken?: string;
  transcriptionModel?: string | null;
}

export interface StreamingAudioPort {
  feed(stream: string, pcm: Float32Array, stamp: number): void;
  closeTurn(stream: string): void;
  close(): void;
  requestWindow?: TranscriptionWindowRequest;
}

export type DiscordTranscribeFn = (
  pcm: Float32Array,
  prompt?: string,
  timing?: TranscriptionTiming,
) => Promise<{ text: string; language?: string; duration?: number; segments?: unknown[]; queue_ms?: number }>;

export interface DiscordLaneOptions {
  invocation: LaneInvocation;
  transcripts: ConnectorTranscriptSink;
  /** Injected transcription round-trip (tests); default: the shared stt.v1 client. */
  transcribe?: DiscordTranscribeFn;
  /** Optional wrapper around the transcribe closure (e.g. OffTheRecordGate.wrapTranscribe). */
  wrapTranscribe?: (fn: DiscordTranscribeFn) => DiscordTranscribeFn;
  /** True-streaming ASR backend (TinyASR `tinyasr-ws-v1`). Bypasses HTTP windowing when present. */
  liveStream?: LiveAsrStream;
  /** LiveKit audio-bridge windowed stream (`LiveKitStt`). */
  stream?: StreamingAudioPort;
  /** Voice assistant hypothesis observer (for wake/follow-up and voice OTR command detection). */
  onHypothesis?: (value: VoiceHypothesis) => void;
  /** Per-request ASR latency/error diagnostic observer for MeetingVoice. */
  onAsrDiagnostic?: (event: AsrDiagnostic) => void;
  config?: SpeakerStreamManagerConfig;
  env?: NodeJS.ProcessEnv;
  onError?: (e: unknown) => void;
}

/** Read the same speaker-stream knobs the browser bot reads, so Discord turns gate identically. */
export function speakerConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SpeakerStreamManagerConfig {
  const num = (name: string): number | undefined => {
    const raw = env[name];
    if (raw === undefined || raw === '') return undefined;
    const v = Number(raw);
    return Number.isFinite(v) ? v : undefined;
  };
  return {
    minAudioDuration: num('BOT_SPEAKER_MIN_AUDIO_SEC'),
    submitInterval: num('BOT_SPEAKER_SUBMIT_INTERVAL_SEC'),
    confirmThreshold: num('BOT_SPEAKER_CONFIRM_THRESHOLD'),
    maxBufferDuration: num('BOT_SPEAKER_MAX_BUFFER_SEC'),
    idleTimeoutSec: num('BOT_SPEAKER_IDLE_TIMEOUT_SEC'),
  };
}

function shouldSendAsrScope(serviceUrl: string, model?: string): boolean {
  if (model && /tinyasr/i.test(model)) return true;
  try {
    const parsed = new URL(serviceUrl);
    const host = parsed.hostname.toLowerCase();
    // Only send tenant X-TINA-ASR-Scope to internal/self-hosted/TinyASR endpoints (never leak to third-party custom STT APIs).
    if (
      host === 'localhost'
      || host === '127.0.0.1'
      || host === '::1'
      || host === '[::1]'
      || host === 'tinyasr'
      || host === 'livekit-agent'
      || host === 'host.docker.internal'
      || !host.includes('.')
      || host.endsWith('.internal')
      || host.endsWith('.local')
      || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(host)
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/** The real stt.v1 round-trip, closed over the invocation's language and optional LiveKit window bridge. */
function transcribeFrom(inv: LaneInvocation, windowRequest?: TranscriptionWindowRequest): DiscordTranscribeFn {
  if (inv.transcribeEnabled === false || !inv.transcriptionServiceUrl) {
    return async () => ({ text: '', language: inv.language ?? 'en', duration: 0, segments: [] });
  }
  const model = inv.transcriptionModel ?? undefined;
  const asrScope = shouldSendAsrScope(inv.transcriptionServiceUrl, model)
    ? asrScopeFromMeetingToken(inv.token)
    : undefined;
  const client = new TranscriptionClient({
    source: 'meeting-bot',
    serviceUrl: inv.transcriptionServiceUrl,
    apiToken: inv.transcriptionServiceToken,
    model,
    asrScope,
    ...(windowRequest ? { windowRequest } : {}),
  });
  const language = inv.language ?? undefined;
  return (pcm: Float32Array, prompt?: string, timing?: TranscriptionTiming) =>
    client.transcribe(pcm, language, prompt, timing);
}

/**
 * Build the lane. `feedAudio(channel, name, pcm, tsMs, participantId)` is the entry:
 * channel indices are pooled by the session and identity rides `name` + `participantId`,
 * rotating turns cleanly without leaking attribution across speakers.
 */
export function createDiscordLane(opts: DiscordLaneOptions): LanePort {
  const rawTranscribe = opts.transcribe ?? transcribeFrom(opts.invocation, opts.stream?.requestWindow);
  const transcribe = opts.wrapTranscribe ? opts.wrapTranscribe(rawTranscribe) : rawTranscribe;
  const sink = laneSinkAdapter(opts.transcripts);
  const onError = opts.onError ?? ((e: unknown) => console.error(`[discord] lane: ${String(e)}`));
  const lane: GmeetPipeline = createGmeetPipeline({
    transcribe: (pcm, prompt, timing) => transcribe(pcm, prompt, timing) as never,
    liveStream: opts.liveStream,
    onStreamAudio: opts.stream ? opts.stream.feed.bind(opts.stream) : undefined,
    onStreamClosed: opts.stream ? opts.stream.closeTurn.bind(opts.stream) : undefined,
    onHypothesis: opts.onHypothesis,
    onAsrDiagnostic: opts.onAsrDiagnostic,
    sink: sink as never,
    config: opts.config ?? speakerConfigFromEnv(opts.env),
    onError,
    unknownLabel: 'Speaker',
    // 1 s of per-channel silence ends a turn; Discord packets are continuous, so this is what
    // makes a speaker's pause visible to the lane without ending their channel.
    onsetGapMs: 1000,
  });
  return {
    feedAudio(channel, glowName, pcm, tsMs, participantId) {
      lane.feedAudio(channel, glowName, pcm, tsMs, participantId ?? null);
    },
    requestEndpoint(channel, endMs) {
      lane.requestEndpoint(channel, endMs);
    },
    discardBuffers() {
      lane.discardBuffers?.();
    },
    async stop() {
      try {
        await lane.dispose();
      } finally {
        opts.liveStream?.close();
        opts.stream?.close();
      }
    },
  };
}
