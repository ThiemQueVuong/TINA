/**
 * @tina/bot — the COMPOSITION ROOT (P7 worker entrypoint).
 *
 * The ONLY place wiring happens (Seemann): validate the invocation.v1 config from the env,
 * build the real adapters for every port, hand them to the pure orchestrator, run to a
 * terminal lifecycle.v1 state, and exit. The container boots here, works, emits, and dies.
 *
 * ┌─ INCREMENT 2a wired the LIVE redis/HTTP transports for the data/control plane:
 * │    • LifecycleSink  → HTTP POST to inv.meetingApiCallbackUrl (lifecycle.v1, retry/backoff)  ✅ LIVE
 * │    • TranscriptSink → redis stream + pub/sub (transcript.v1)                                ✅ LIVE
 * │    • ActsSource     → redis pub/sub on actsChannel(meetingId) (acts.v1)                     ✅ LIVE
 * ├─ INCREMENT 2b wires the browser join + capture + recording (THIS file):
 * │    • JoinDriver     → @tina/join.joinMeeting over a @tina/remote-browser page               ✅ WIRED (L4)
 * │    • Pipeline       → capture bridge → @tina/{gmeet,mixed}-pipeline → @tina/transcribe-whisper ✅ WIRED (L4 capture · L2/L3 lane)
 * │    • RecordingSink  → per-chunk upload to inv.recordingUploadUrl (master assembled server-side) ✅ WIRED (L4 upload · L3 sink)
 * │    • Speak          → acts.v1 `speak`/`speak_stop` → meeting-UI mic + VM TTS chain          ✅ WIRED (L4)
 * └─ The browser/capture/recording-upload/speak legs are BROWSER- or VM-resident → L4-gated
 *    (proven by the O6 VM run, not unit tests). The lane + assembler cores are L2/L3-proven.
 *
 * Robustness: if the browser cannot be launched (e.g. no display in a non-VM context), the
 * composition root falls back to NO browser session and the orchestrator drives to a clean
 * terminal `failed` (join_failure) rather than crashing the root — same disposability as the
 * lazy redis connect.
 */
import { createClient } from 'redis';
import { loadInvocation, InvocationError, speakerStreamConfigFromEnv, type Invocation } from './config.js';
import type { Act, LifecycleEvent, TranscriptSegment } from './contracts.js';
import { createOrchestrator } from './orchestrator.js';
import { createHttpLifecycleSink } from './adapters/lifecycle-http.js';
import { MeetingVoice, voiceApi, voiceAsrReady, nativeCombinedVoiceWorker, nativeTurnWorker, type OffTheRecordSyncPayload } from './meeting-voice.js';
import { NoiseSuppressor, livekitNoiseFactory } from './noise-suppression.js';
import { LiveKitStt } from './livekit-stt.js';
import { TinyAsrStreamClient, asrScopeFromMeetingToken, probeStreamingCapabilities } from './tinyasr-stream.js';
import { livekitVadFactory } from './vad-shadow.js';
import { createTtsPlayback } from './tts-playback.js';
import { createSpeechHandler, createSpeechReporter } from './speech-status.js';
import { createParticipantAvatarReporter } from './participant-avatars.js';
import { createRedisTranscriptSink, redisClientFrom } from './adapters/transcript-redis.js';
import { createRedisActsSource, redisActsClientFrom } from './adapters/acts-redis.js';
import { createBrowserJoinDriver } from './join-driver.js';
import { createJoinTracer, uploadJoinTrace, type JoinTracer } from './join-trace.js';
import { createBotPipeline, createLiveFaultReporter, createLivePipeline, createTranscribe, serr, warmAsrBackend, type BotPipeline } from './pipeline.js';
import { createBotRecordingSink } from './recording.js';
import { OffTheRecordGate, detectOffTheRecordCommand } from './off-the-record.js';
import { createCaptureSignalRecorder, startBotLogSidecar, wrapTranscribeWithTap, wrapTranscriptWithSnapshot, type CaptureSignalRecorder } from './telemetry.js';
import { uploadSignalTapes } from './signal-upload.js';
import { createSttFaultReporter, isExpectedTeardownAudioClosedFault } from './stt-faults.js';
import { launchBrowser, shouldPersistAuthSession, startCaptureBridge, startRecording, setRecordingMuted, restartMixedCapture, createSpeakController, type BrowserSession, type SpeakController } from './capture-bridge.js';
import { createRemoteAudioActivityTap, createSilenceAlonenessSource, resolveAloneSilenceWindowMs } from './aloneness.js';
import { installSignalHandlers } from './signals.js';
import type {
  JoinDriver,
  Pipeline,
  LifecycleSink,
  TranscriptSink,
  ActsSource,
  RecordingSink,
} from './ports.js';

/** A console-only lifecycle sink — used for self-host (no `meetingApiCallbackUrl`) and as the
 *  pre-config fallback. The live HTTP sink (createHttpLifecycleSink) replaces it when a
 *  callback URL is configured. */
function consoleLifecycleSink(): LifecycleSink {
  return { async emit(e: LifecycleEvent) { console.log(`[bot] lifecycle.v1 ${e.status}${e.completion_reason ? ` (${e.completion_reason})` : ''}${e.failure_stage ? ` @${e.failure_stage}` : ''}`); } };
}

/** A no-op JoinDriver used ONLY when the browser fails to launch — it reports a join failure so
 *  the orchestrator drives to a clean terminal `failed`(join_failure) instead of the root crashing. */
function noBrowserJoinDriver(reason: string): JoinDriver {
  return {
    async join() { console.error(`[bot] no browser session: ${reason}`); return { outcome: 'error', reason: `no browser session: ${reason}` }; },
    onRemoval() { return () => { /* */ }; },
    async leave() { /* */ },
    async withdraw() { /* no browser — nothing to withdraw */ },
  };
}

/** An offline Pipeline used when there is no browser to capture from (browser-launch failure):
 *  it satisfies the port so the orchestrator can teardown cleanly; it never captures. */
function noBrowserPipeline(): Pipeline {
  return { async start() { /* */ }, async stop() { /* */ } };
}

/** The meeting id that keys the redis transcript/acts channels (0.11 control-plane convention:
 *  the numeric `meeting_id`). Falls back to the platform native id / connection id when the
 *  numeric id is absent (e.g. self-host paths), so the channels are always well-formed. */
function meetingChannelId(inv: Invocation): string | number {
  return inv.meeting_id ?? inv.nativeMeetingId ?? inv.connectionId ?? 'session';
}

/**
 * Derive the hard active-phase cap (ms) from invocation.v1 `automaticLeave`.
 *
 *  `orchestrator.run({ maxActiveMs })` is a HARD ceiling on the active phase that resolves to
 *  `completed(max_bot_time_exceeded)` — a backstop so a bot can never live forever (the granular
 *  silence timeout that maps to left_alone is driven by the injected AlonenessSource). This is a
 *  GENEROUS backstop (default 4h, override with BOT_MAX_ACTIVE_MS in ms). We floor it at the largest
 *  configured lifecycle timeout + 60s so it cannot undercut a more specific lifecycle verdict. */
const DEFAULT_MAX_ACTIVE_MS = 4 * 60 * 60 * 1000; // 4 hours
function deriveMaxActiveMs(inv: Invocation, everyoneLeftMs: number, env: NodeJS.ProcessEnv = process.env): number {
  const al = inv.automaticLeave ?? {};
  const noOneJoined = al.noOneJoinedTimeout ?? 600_000;
  const waitingRoom = al.waitingRoomTimeout ?? 300_000;
  const MARGIN_MS = 60_000; // give the granular timeouts room to fire first
  const floor = Math.max(everyoneLeftMs, noOneJoined, waitingRoom) + MARGIN_MS;
  const override = Number(env.BOT_MAX_ACTIVE_MS);
  const cap = Number.isFinite(override) && override > 0 ? override : DEFAULT_MAX_ACTIVE_MS;
  return Math.max(cap, floor);
}

/**
 * Tee an ActsSource so EVERY act reaches both the orchestrator (its single `handle`, which owns
 * `leave`) AND the bot's voice handler (speak / speak_stop), from ONE underlying subscription.
 * The orchestrator stays the pure core (it never imports the SpeakController); the voice path is
 * wired here at the composition root. The orchestrator's `subscribe(handler)` registers its
 * handler; we fan the live source's messages to it plus `voice`.
 */
function teeActs(source: ActsSource, voice: (act: Act) => void | Promise<void>): ActsSource {
  return {
    subscribe(handler) {
      return source.subscribe((act) => {
        void Promise.resolve(handler(act)).catch((e) => console.error(`[bot] acts: orchestrator handler rejected: ${String(e)}`));
        void Promise.resolve(voice(act)).catch((e) => console.error(`[bot] acts: voice handler rejected: ${String(e)}`));
      });
    },
  };
}

/** The bot's voice-act handler: route acts.v1 speak / speak_stop to the SpeakController. The
 *  other voice acts (chat/screen/avatar) are out of this increment's scope. */
/**
 * Probe the SECONDARY control-plane channel (redis) for the reachability gate (#530). A fresh,
 * short-lived connection with a bounded connect timeout and NO reconnection — a single yes/no on
 * whether redis answers a PING. Never throws: any fault resolves to `false` (unreachable). Uses a
 * throwaway client (not the lazy transcript/acts clients) so the probe can't disturb their state.
 */
async function pingRedis(redisUrl: string, timeoutMs = 3000): Promise<boolean> {
  const client = createClient({ url: redisUrl, socket: { connectTimeout: timeoutMs, reconnectStrategy: false } });
  client.on('error', () => { /* swallow — the probe's verdict is the return value, not a throw */ });
  try {
    await client.connect();
    const pong = await client.ping();
    return pong === 'PONG';
  } catch {
    return false;
  } finally {
    await client.disconnect().catch(() => { /* best-effort */ });
  }
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  // ── validate config (P14: fail fast) ──
  let inv: Invocation;
  try {
    inv = loadInvocation(env);
  } catch (e) {
    if (e instanceof InvocationError) {
      // No valid connection_id to attribute the failure to → emit a best-effort terminal
      // event and exit non-zero. We have no validated callbackUrl yet, so this goes to the
      // console sink. (The live HTTP sink would POST validation_error once a URL is known.)
      console.error(`[bot] FATAL ${e.message}`);
      consoleLifecycleSink().emit({ connection_id: env.TINA_CONNECTION_ID ?? '', status: 'failed', failure_stage: 'requested', completion_reason: 'validation_error', reason: e.message, exit_code: 1 }).catch(() => {});
      return 1;
    }
    throw e;
  }

  // ── build the LIVE transports → the pure orchestrator ──
  const meetingId = meetingChannelId(inv);

  // lifecycle.v1: HTTP POST to meeting-api when a callback URL is configured; console-only for
  // self-host (no callback). The HTTP sink retries/backs off and never throws out of emit.
  const lifecycle: LifecycleSink = inv.meetingApiCallbackUrl
    ? createHttpLifecycleSink({ callbackUrl: inv.meetingApiCallbackUrl, internalSecret: inv.internalSecret })
    : consoleLifecycleSink();

  // transcript.v1 + acts.v1: redis. Connect LAZILY — constructing the clients does NOT dial
  // redis, so an unreachable broker doesn't crash the composition root; the first publish/
  // subscribe surfaces the error and the orchestrator drives to a clean terminal `failed`.
  const transcriptClient = redisClientFrom(inv.redisUrl);
  const actsClient = redisActsClientFrom(inv.redisUrl);
  const liveTranscript = createRedisTranscriptSink({
    client: transcriptClient,
    meetingId,
    nativeMeetingId: inv.nativeMeetingId,
    sessionUid: inv.connectionId,
    // Teams is the current blast radius. Its CSRC lanes need the same complete per-speaker pending
    // snapshot the Dashboard already consumes for GMeet-style live rendering. Leave every sibling
    // platform on the existing wire until this is proven on STAGE and deliberately imported back.
    liveEnvelope: inv.platform === 'teams' ? 'speaker-snapshot' : 'segment',
    onQueuePressure: (stats) => console.warn(`[bot] transcript-egress-pressure: ${JSON.stringify(stats)}`),
  });
  const liveActs = createRedisActsSource({ client: actsClient, meetingId });

  // ── 2b: launch the browser + wire join / capture / recording / speak (L4-gated). ──
  // Browser-launch failure must NOT crash the root: fall back to the no-browser drivers so the
  // orchestrator still emits a clean terminal failed(join_failure).
  let session: BrowserSession | null = null;
  let joinTracer: JoinTracer | null = null;
  let join: JoinDriver;
  let pipeline: Pipeline;
  let botPipeline: BotPipeline | null = null;
  let acts: ActsSource = liveActs;
  const rawRecording = inv.recordingEnabled ? createBotRecordingSink({ inv, log: (m) => console.log(`[bot] ${m}`) }) : undefined;
  // O-TEL-1: persist the raw captured-signal.v1 stream for offline replay. Off ⇒ the tap is a
  // single undefined-check and the capture path is byte-for-byte unchanged. TINA_CAPTURE_SIGNAL=1
  // enables it without a control plane (the local hot-loop path).
  const signalRecorder: CaptureSignalRecorder | null =
    (inv.captureSignalEnabled ?? env.TINA_CAPTURE_SIGNAL === '1')
      ? createCaptureSignalRecorder(inv)
      : null;
  if (signalRecorder) console.log(`[bot] capture-signal recording → ${signalRecorder.path}`);
  const botLog = signalRecorder ? startBotLogSidecar(signalRecorder.botlogPath) : null;
  const snapshot = signalRecorder ? wrapTranscriptWithSnapshot<TranscriptSegment, TranscriptSink>(liveTranscript, signalRecorder.transcriptPath) : null;
  const transcript: TranscriptSink = snapshot ?? liveTranscript;
  const api = env.TINA_VOICE_URL && env.TINA_VOICE_TOKEN ? voiceApi(env.TINA_VOICE_URL, env.TINA_VOICE_TOKEN) : undefined;
  const otrApi = api ?? (env.TINA_OTR_URL && env.TINA_OTR_TOKEN ? voiceApi(env.TINA_OTR_URL, env.TINA_OTR_TOKEN) : undefined);
  let lastOtrSync: Promise<void> = Promise.resolve();
  const syncOffTheRecord = (payload: OffTheRecordSyncPayload): void => {
    const report = otrApi?.reportOffTheRecord;
    if (!report) return;
    lastOtrSync = lastOtrSync
      .then(() => report(payload))
      .catch(() => { /* best-effort sync; RAM gate and local tombstone remain authoritative */ });
  };
  let shuttingDown = false;
  let recordingLive = false;
  let recordingDeferredForOtr = false;
  let deferredStopRecording: (() => Promise<void>) | undefined;
  let deferredStartRecording: (() => Promise<void>) | undefined;
  let onOtrEnterAudioCleanup: (() => void) | undefined;
  // Pillar 1: Off-the-Record RAM gate wraps transcript, STT, recording, telemetry tape, and audio
  // pipeline so zero PCM frames, chunks, captions, or tape lines persist while active; emits one
  // transparent UTC marker on exit and best-effort syncs live state + receipts to meeting-api.
  const offTheRecord = new OffTheRecordGate({
    transcriptSink: transcript,
    sessionId: inv.connectionId ?? String(meetingId),
    onStateChange: (state) => {
      if (state.active) {
        onOtrEnterAudioCleanup?.();
      }
      if (session?.page && rawRecording) {
        if (state.active) {
          if (recordingLive) void setRecordingMuted(session.page, true);
        } else if (!shuttingDown) {
          if (recordingDeferredForOtr && !recordingLive && deferredStartRecording) {
            recordingDeferredForOtr = false;
            void deferredStartRecording().catch((e) =>
              console.error(`[bot] deferred post-OTR recording start failed: ${String(e)}`),
            );
          } else if (recordingLive) {
            void setRecordingMuted(session.page, false);
          }
        }
      }
      if (state.active) {
        syncOffTheRecord({
          active: true,
          redaction_id: state.redaction_id ?? null,
          started_at_ms: state.started_at_ms ?? null,
          expires_at_ms: state.expires_at_ms ?? null,
          trigger: state.trigger ?? null,
          receipt: null,
        });
      }
    },
    onReceipt: (receipt) => {
      console.log(`[bot] off-the-record: ${receipt.marker} (dropped_audio=${receipt.dropped_audio_frames}, dropped_rec=${receipt.dropped_recording_chunks}, dropped_tape=${receipt.dropped_telemetry_frames})`);
      syncOffTheRecord({
        active: false,
        redaction_id: receipt.redaction_id,
        started_at_ms: receipt.start_ms,
        expires_at_ms: null,
        trigger: receipt.resume_trigger,
        receipt,
      });
    },
  });
  const gatedTranscript = offTheRecord.wrapTranscriptSink(transcript);
  const recording = rawRecording ? offTheRecord.wrapRecordingSink(rawRecording) : undefined;
  const gatedSignalSink = signalRecorder ? offTheRecord.wrapTelemetrySink(signalRecorder.sink) : undefined;
  // Counts STT failures across the meeting so the terminal lifecycle event can carry WHY a
  // transcript is short or empty, instead of leaving it indistinguishable from a silent room.
  const sttFaults = createSttFaultReporter();
  const liveFaults = createLiveFaultReporter();
  const speakerStreamConfig = speakerStreamConfigFromEnv(env);
  const remoteAudioActivity = createRemoteAudioActivityTap();
  const aloneSilenceWindowMs = resolveAloneSilenceWindowMs(inv.automaticLeave?.everyoneLeftTimeout, env);
  // #1192: the guard's one repair attempt, resolved late — the aloneness monitor is built before
  // the browser exists, and the restart needs the live page. Unset until the session launches
  // (and after a launch failure), in which case the guard just holds and keeps checking.
  let restartCapture: (() => void) | undefined;
  const aloneness = createSilenceAlonenessSource({
    activity: remoteAudioActivity,
    windowMs: aloneSilenceWindowMs,
    onCaptureFault: () => restartCapture?.(),
  });
  console.log(`[bot] aloneness: silence adapter + deaf-capture guard enabled (window_ms=${aloneSilenceWindowMs})`);
  if (speakerStreamConfig) console.log(`[bot] speaker-stream tuning enabled: ${JSON.stringify(speakerStreamConfig)}`);

  // Install signal handling before authenticated profile restore. That restore can involve external
  // object storage, so it must be cancellable even before the orchestrator exists.
  const restoreAbort = new AbortController();
  let stopOrchestrator: ((reason: 'stopped') => void) | null = null;
  let stopRequestedDuringBoot = false;
  const releaseSignals = installSignalHandlers({
    stop: (reason) => {
      if (stopOrchestrator) stopOrchestrator(reason);
      else {
        stopRequestedDuringBoot = true;
        restoreAbort.abort(new Error('termination requested during bot startup'));
      }
    },
  });

  try {
    session = await launchBrowser(inv, { signal: restoreAbort.signal });  // L4 (O6/VM)
    joinTracer = createJoinTracer(session.context, inv, { env });
    join = createBrowserJoinDriver(session.page, inv, Date.now, { tracer: joinTracer });
    const speak = createSpeakController(session.page, inv, log => createTtsPlayback(log,
      {meetingId:inv.meeting_id,service:text=>api?.speechService?.(text),profile:()=>api?.speechProfile?.()}));
    const reporter = createSpeechReporter(inv);
    const speechHandler = createSpeechHandler(speak, reporter);
    const reportParticipantAvatars =
      inv.platform === 'google_meet' || inv.platform === 'teams'
        ? createParticipantAvatarReporter(inv)
        : undefined;
    const remoteNoise=env.TINA_AUDIO_BRIDGE_URL&&env.TINA_AUDIO_BRIDGE_TOKEN
      ?new NoiseSuppressor(livekitNoiseFactory(env.TINA_AUDIO_BRIDGE_URL,env.TINA_AUDIO_BRIDGE_TOKEN)):undefined;
    // Probe backend capabilities: true-streaming backends (e.g. TinyASR) stream PCM directly over WS
    // and bypass audio-window re-transcription; windowed OpenAI-compatible backends stay unchanged.
    const streamingCap = inv.platform === 'google_meet' || inv.platform === 'zoom' || inv.platform === 'teams'
      ? await probeStreamingCapabilities(inv, env)
      : { streaming: false };
    const asrScope = asrScopeFromMeetingToken(inv.token);
    const rawLiveAsrStream = streamingCap.streaming && streamingCap.wsUrl && streamingCap.mode
      ? new TinyAsrStreamClient({
          url: streamingCap.wsUrl,
          token: streamingCap.token || '',
          mode: streamingCap.mode,
          language: inv.language ?? 'auto',
          scope: asrScope,
        })
      : undefined;
    const liveAsrStream = rawLiveAsrStream ? offTheRecord.wrapLiveAsrStream(rawLiveAsrStream) : undefined;
    if (liveAsrStream) {
      console.log(`[bot] asr-streaming: enabled (${streamingCap.mode} tinyasr-ws-v1)`);
    }
    const rawSttStream = !liveAsrStream && env.TINA_AUDIO_BRIDGE_URL && env.TINA_AUDIO_BRIDGE_TOKEN
      ? new LiveKitStt(env.TINA_AUDIO_BRIDGE_URL, env.TINA_AUDIO_BRIDGE_TOKEN)
      : undefined;
    const sttStream=rawSttStream?offTheRecord.wrapStreamingAudio(rawSttStream):undefined;
    const rawTranscribe=createTranscribe(inv,{windowRequest:sttStream?.requestWindow});
    const tappedTranscribe=signalRecorder
      ? wrapTranscribeWithTap(rawTranscribe, signalRecorder.path, undefined, () => offTheRecord.isActive())
      : rawTranscribe;
    const transcribe = offTheRecord.wrapTranscribe(tappedTranscribe);
    const voice = (inv.platform === 'google_meet' || inv.platform === 'teams') && inv.voiceAgentEnabled && env.TINA_VOICE_URL && env.TINA_VOICE_TOKEN
      ? new MeetingVoice(api!, speak, reporter, nativeCombinedVoiceWorker, undefined, () => voiceAsrReady(inv),
          (channel, endMs) => botPipeline?.requestEndpoint?.(channel, endMs), 'combined',
          env.TINA_VOICE_TURN_SHADOW==='1'?nativeTurnWorker:undefined,remoteNoise,
          env.TINA_LIVEKIT_VAD_SHADOW==='1'&&env.TINA_AUDIO_BRIDGE_URL&&env.TINA_AUDIO_BRIDGE_TOKEN
            ?livekitVadFactory(env.TINA_AUDIO_BRIDGE_URL,env.TINA_AUDIO_BRIDGE_TOKEN):undefined,
          env.TINA_VOICE_TURN_SHADOW==='1' && env.TINA_VOICE_TURN_CONTROL==='1',
          inv.platform === 'teams')
      : undefined;
    if (!voice) remoteNoise?.setEnabled(true);
    const interruptActiveSpeech = (): Promise<void> =>
      Promise.resolve(
        voice ? voice.external({ action: 'speak_stop' }, speechHandler) : speechHandler({ action: 'speak_stop' }),
      ).catch((e) => console.error(`[bot] off-the-record speak_stop rejected: ${String(e)}`));
    const rawBotPipeline = createBotPipeline(inv, gatedTranscript, {
      onHypothesis: (value) => {
        const otrCmd = detectOffTheRecordCommand(value.text);
        if (otrCmd) {
          offTheRecord.enter({ trigger: 'voice' });
          void interruptActiveSpeech();
          return;
        }
        if (offTheRecord.isActive()) return;
        voice?.hypothesis(value);
      },
      onAsrDiagnostic: voice ? event => voice.asrDiagnostic(event) : undefined,
      // When recording, tee every STT round-trip to <session>.stt.jsonl (gated by offTheRecord).
      transcribe,
      stream:sttStream,
      liveStream: liveAsrStream,
      config: speakerStreamConfig,
      // Every STT fault is counted and carried out on the terminal lifecycle event (see
      // sttFaults). Logging it here as well keeps the raw line for anyone tailing the container.
      onError: (e) => {
        if (isExpectedTeardownAudioClosedFault(e, shuttingDown)) {
          console.log('[bot] teardown STT flush skipped (audio session already closed: HTTP 409)');
          return;
        }
        sttFaults.record(e);
        console.error(`[bot] pipeline fault: ${String(e)}`);
      },
      // The lane's own observations — today, WHICH TURN SPINE it is running on and why that
      // changed. A transcript carries no trace of that, so without this line a stored fixture
      // cannot say whether it is scoring the transport anchor or the fallback that replaced it.
      onObservation: (source, obs, tMs) => {
        if (offTheRecord.isActive()) return;
        try {
          gatedSignalSink?.captureObservation?.({
            type: 'observation', t: tMs ?? Date.now(), source, lane: 'mixed', observation: obs,
          });
        } catch { /* an observation must never disturb the meeting */ }
      },
    });
    botPipeline = offTheRecord.wrapPipeline(rawBotPipeline);
    onOtrEnterAudioCleanup = () => {
      remoteNoise?.discardPending();
      voice?.discardPending();
      rawLiveAsrStream?.discard();
      rawSttStream?.discard();
      rawBotPipeline.discardBuffers?.();
    };
    // Defer the page-side capture start to pipeline.start(): the orchestrator calls it AFTER
    // admission (orchestrator.ts:125), on the LIVE meeting page — where addInitScript has injected
    // window.TinaBrowserUtils and the participant <audio> elements exist. Starting it at launch ran
    // the page.evaluate on the BLANK pre-navigation page (no TinaBrowserUtils, no audio), and the
    // subsequent goto to the meeting URL destroyed that context — so capture never attached. (L4.)
    const sess = session, bp = botPipeline, rec = recording;
    restartCapture = () => {
      void restartMixedCapture(sess.page)
        .then((requested) => console.log(`[bot] capture restart ${requested ? 'requested' : 'not applicable (no mixed rescan)'}`))
        .catch((e) => console.error(`[bot] capture restart failed: ${String(e)}`));
    };
    // In-meeting chat (jitsi/teams lane) → a transcript.v1 `chat` segment: the sender is the
    // speaker, the wall clock is the timing (epoch seconds, like the audio lanes), and
    // `completed` is immediate — a chat line has no draft phase.
    const SYSTEM_CHAT_NOTICE_RE = new RegExp(
      [
        '^.{1,120}\\s+(?:was|were|has\\s+been|have\\s+been)\\s+(?:invited|added|removed|admitted)\\s+(?:to|from)\\s+the\\s+(?:meeting|chat|call)\\.?$',
        '^.{1,120}\\s+(?:has\\s+)?(?:joined|left)\\s+the\\s+(?:meeting|chat|call)\\.?$',
        '^.{1,120}\\s+(?:added|removed|invited)\\s+.{1,120}\\s+(?:to|from)\\s+the\\s+(?:meeting|chat|call)\\.?$',
        '^.{1,120}\\s+(?:started|stopped)\\s+(?:recording|transcription|transcribing)(?:\\s+and\\s+(?:recording|transcription|transcribing))?\\.?$',
        '^(?:recording|transcription|transcript)(?:\\s+and\\s+(?:recording|transcription|transcript))?\\s+(?:has|have|is)?\\s*(?:started|stopped|saved|ready)\\b.*$',
        '^meeting\\s+(?:started|ended)(?:\\s*[:\\-–]\\s*.{1,40})?\\.?$',
        '^.{1,120}\\s+(?:changed|renamed)\\s+the\\s+(?:meeting|chat)\\s+(?:name|title)\\b.*$',
        '^.{1,120}\\s+(?:is|are)\\s+waiting\\s+in\\s+the\\s+lobby\\.?$',
        '^.{1,120}\\s+đã\\s+(?:được\\s+(?:mời|thêm)|bị\\s+xóa|tham\\s+gia|rời\\s+khỏi|rời)\\s+(?:vào\\s+|khỏi\\s+)?(?:cuộc\\s+họp|cuộc\\s+trò\\s+chuyện|cuộc\\s+gọi)\\.?$',
        '^.{1,120}\\s+đã\\s+(?:thêm|xóa|mời)\\s+.{1,120}\\s+(?:vào|khỏi)\\s+(?:cuộc\\s+họp|cuộc\\s+trò\\s+chuyện|cuộc\\s+gọi)\\.?$',
        '^.{1,120}\\s+đã\\s+(?:bắt\\s+đầu|dừng)\\s+(?:ghi|bản\\s+ghi|chép\\s+lời|phiên\\s+âm).*$',
        '^(?:bản\\s+ghi|quá\\s+trình\\s+ghi(?:\\s+và\\s+chép\\s+lời)?|bản\\s+chép\\s+lời)\\s+đã\\s+(?:bắt\\s+đầu|dừng|sẵn\\s+sàng).*$',
        '^đã\\s+(?:bắt\\s+đầu|dừng)\\s+(?:ghi|chép\\s+lời).*$',
        '^.{1,120}\\s+đang\\s+chờ\\s+trong\\s+phòng\\s+đợi\\.?$',
        '^.{1,120}\\s+đã\\s+đổi\\s+tên\\s+(?:cuộc\\s+họp|cuộc\\s+trò\\s+chuyện)\\b.*$',
        '^cuộc\\s+họp\\s+đã\\s+(?:bắt\\s+đầu|kết\\s+thúc)(?:\\s*[:\\-–]\\s*.{1,40})?\\.?$',
      ].join('|'),
      'i',
    );
    let chatSeq = 0;
    const publishChat = (sender: string, text: string): void => {
      if (offTheRecord.isActive()) return;
      const cleanSender = sender.trim();
      const cleanText = text.replace(/\s+/g, ' ').trim();
      if (!cleanText) return;
      if (
        cleanText.length <= 220 &&
        (!cleanSender || /^(?:unknown|unknown user|system)$/i.test(cleanSender)) &&
        SYSTEM_CHAT_NOTICE_RE.test(cleanText)
      ) {
        console.log(`[bot] chat skipped system notice: ${cleanText.slice(0, 80)}`);
        return;
      }
      const nowMs = Date.now();
      void gatedTranscript.publish({
        segment_id: `${inv.connectionId ?? 'session'}:chat:${nowMs}:${chatSeq++}`,
        speaker: cleanSender || 'Unknown',
        speaker_key: `chat:${cleanSender || 'Unknown'}`,
        text: cleanText,
        start: nowMs / 1000,
        end: nowMs / 1000,
        completed: true,
        source: 'chat',
        absolute_start_time: new Date(nowMs).toISOString(),
        absolute_end_time: new Date(nowMs).toISOString(),
      }).catch((e) => console.error(`[bot] chat publish rejected: ${String(e)}`));
    };
    // #593: a post-admission subsystem failure must NEVER self-evict. createLivePipeline wraps the
    // page-side capture + recording attach + the engine start so pipeline.start() ALWAYS RESOLVES;
    // each failure surfaces LOUD via onFault (console with a full-fidelity serr(e)) instead of
    // throwing into the orchestrator's leave-on-fail backstop (which would hang the bot up).
    let asrWarmupFired = false;
    pipeline = createLivePipeline({
      startCapture: () => startCaptureBridge(sess.page, inv, bp, gatedSignalSink, publishChat, remoteAudioActivity,
        voice ? (channel, pcm, stamp, participant, startSample) => {
          if (offTheRecord.isActive()) return;
          voice.feed(channel, pcm, stamp, participant, startSample);
        } : undefined,
        remoteNoise
          ? (frame, deliver) => {
              if (offTheRecord.shouldDropAudio(frame.pcm)) return;
              remoteNoise.feed(frame, deliver);
            }
          : voice
            ? (frame, deliver) => {
                if (offTheRecord.shouldDropAudio(frame.pcm)) return;
                voice.processAudio(frame, deliver);
              }
            : undefined,
        reportParticipantAvatars ? (avatars) => { void reportParticipantAvatars(avatars); } : undefined),   // on the live meeting page
      startRecording: rec ? async () => {
        const launchRecorder = async (): Promise<void> => {
          const stop = await startRecording(sess.page, inv, rec);
          if (shuttingDown) {
            await stop().catch(() => { /* teardown raced deferred start */ });
            return;
          }
          recordingLive = true;
          deferredStopRecording = stop;
          if (offTheRecord.isActive()) {
            await setRecordingMuted(sess.page, true);
          }
        };
        deferredStartRecording = launchRecorder;
        if (offTheRecord.isActive()) {
          // Defer MediaRecorder start until OTR exits so WebM chunk 0 never captures OTR audio.
          recordingDeferredForOtr = true;
        } else {
          await launchRecorder();
        }
        return async () => {
          recordingDeferredForOtr = false;
          recordingLive = false;
          const stop = deferredStopRecording;
          deferredStopRecording = undefined;
          if (stop) await stop();
        };
      } : undefined,          // MediaRecorder → recording.v1
      engine: {
        start: () => {
          if (!asrWarmupFired) {
            asrWarmupFired = true;
            void warmAsrBackend(inv);
          }
          return bp.start();
        },
        stop: async () => {
          try {
            if (voice) await voice.stop();
            else await remoteNoise?.close();
          } finally {
            await bp.stop();
          }
        },
      },
      onFault: (stage, e) => {
        liveFaults.record(stage);
        console.error(`[bot] live-pipeline: ${stage} failed (non-fatal, bot stays seated): ${serr(e)}`);
      },
      onRetriesExhausted: (attempts, maxAttempts) => {
        console.error(`[bot] pipeline-health: ${JSON.stringify({
          event: 'pipeline_degraded',
          stage: 'engine-start',
          state: 'retry_exhausted',
          attempts,
          max_attempts: maxAttempts,
        })}`);
      },
      onStopDuringEngineStart: () => {
        console.warn('[bot] pipeline-shutdown: in-flight engine startup will be stopped when it settles');
      },
    });
    // Voice + Off-the-Record: tee acts so `off_the_record` flips the RAM gate immediately,
    // interrupts any active voice turn / TTS playback on entry, and routes `speak`/`speak_stop`
    // to the SpeakController.
    acts = teeActs(liveActs, act => {
      if (act.action === 'off_the_record') {
        if (act.active) {
          offTheRecord.enter({ trigger: 'button', maxDurationMs: act.max_duration_ms, redactionId: act.redaction_id });
          return interruptActiveSpeech();
        }
        offTheRecord.exit('button');
        return;
      }
      if (act.action === 'voice_wake' && offTheRecord.isActive()) {
        return;
      }
      return voice ? voice.external(act, speechHandler) : speechHandler(act);
    });
    const transcriptPipeline = pipeline;
    pipeline = {
      async start() {
        await transcriptPipeline.start();
        // Voice readiness is independent; the transcript starts before any voice preflight.
        void voice?.start().catch(() => console.error('[bot] meeting-voice startup failed'));
      },
      async stop() {
        shuttingDown = true;
        voice?.disarm();
        try { await speak.stop(); }
        finally { await transcriptPipeline.stop(); }
      },
    };
  } catch (e) {
    console.error(`[bot] browser launch/capture wiring failed — falling back to clean terminal failed: ${String(e)}`);
    join = noBrowserJoinDriver(String(e));
    pipeline = noBrowserPipeline();
    acts = liveActs;
  }

  // Reachability gate (#530): only meaningful under a control plane (a callback URL is set). When
  // present, the orchestrator makes the first `joining` emit load-bearing and, if the callback is
  // unreachable, probes redis before refusing to join. Self-host (no callback) has no gate.
  const reachability = inv.meetingApiCallbackUrl
    ? { probeSecondary: () => pingRedis(inv.redisUrl) }
    : undefined;

  const orchestrator = createOrchestrator(inv, {
    lifecycle,
    join,
    pipeline,
    acts,
    aloneness,
    recording: recording as RecordingSink | undefined,
    reachability,
    degraded: () => {
      const stt = sttFaults.report();
      const pipelineFaults = liveFaults.report();
      if (!stt && !pipelineFaults) return undefined;
      const reasons = [stt?.reason, pipelineFaults?.reason]
        .filter((reason): reason is string => typeof reason === 'string');
      return {
        ...(stt ?? {}),
        ...(pipelineFaults ?? {}),
        ...(reasons.length > 0 ? { reason: reasons.join('; ') } : {}),
      };
    },
  });
  stopOrchestrator = (reason) => {
    shuttingDown = true;
    orchestrator.stop(reason);
  };
  if (stopRequestedDuringBoot) {
    shuttingDown = true;
    orchestrator.stop('stopped');
  }

  // Disposability (P7): a termination signal ends the active phase gracefully (leave → flush →
  // terminal callback → exit 0) so the container never hangs after `active` — BOUNDED by the
  // force-exit watchdog in signals.ts (<25s, inside the runtime's SIGTERM→SIGKILL stop grace) so
  // a wedged teardown can never ride a `docker stop` all the way to a silent 137 (the incident's
  // exit code on BOTH orphaned bots). Wire before run(); release the listeners after.
  let runResult: { status: string; completionReason?: string } | undefined;
  try {
    const result = await orchestrator.run({ maxActiveMs: deriveMaxActiveMs(inv, aloneSilenceWindowMs, env) });
    runResult = result;
    return result.exitCode;
  } finally {
    releaseSignals();
    // Tear down the pipeline (capture bridge + recording + engine) + browser (best-effort — a
    // teardown failure must not change the exit code). The orchestrator already stopped the pipeline
    // on a normal end; createLivePipeline.stop() is idempotent, and this also covers an early-exit
    // path that skipped the orchestrator's teardown. (#593)
    await pipeline.stop().catch(() => { /* best-effort */ });
    if (offTheRecord.isActive()) {
      offTheRecord.exit('teardown');
    }
    await lastOtrSync.catch(() => { /* best-effort */ });
    await liveTranscript.flush().catch((e) => console.error(`[bot] transcript egress flush failed: ${String(e)}`));
    const egressStats = liveTranscript.egressStats();
    if (egressStats.coalescedDrafts > 0 || egressStats.rejectedOperations > 0) {
      console.warn(`[bot] transcript-egress-summary: ${JSON.stringify(egressStats)}`);
    }
    await signalRecorder?.close().catch(() => { /* best-effort */ });
    // Join-failure Playwright trace: discard if still active (e.g. unexpected early abort), and
    // upload any saved + sanitized `join-trace.zip` BEFORE stopping botLog so the upload receipt
    // lands in botlog.txt as well as container stdout. Runs independently of captureSignalEnabled.
    if (joinTracer) {
      await joinTracer.finish('discard', { outcome: 'teardown' }).catch(() => { /* best-effort */ });
      await uploadJoinTrace(joinTracer.savedTrace(), { inv, env }).catch(() => { /* best-effort */ });
    }
    // The two teardown sidecars, written BEFORE the upload reads the directory. Both are
    // best-effort by construction: a diagnostic that can change how a meeting ended is worse than
    // no diagnostic. The log tap is released first so the snapshot's own line lands in the file.
    await snapshot?.writeSnapshot().catch(() => { /* best-effort */ });
    botLog?.stop();
    // O-TEL-1: ship the tape AFTER close() (the file is flushed and finalized there) and BEFORE the
    // process exits, because the container's disk dies with it. Best-effort by construction —
    // uploadSignalTapes never throws and never rejects, so nothing here can revise the exit code the
    // orchestrator already returned. Runs inside the 30s SIGTERM grace: one attempt, streamed, with
    // its own timeout, so a slow object store cannot ride the grace all the way to a SIGKILL.
    await uploadSignalTapes(signalRecorder, { inv });
    if (session) {
      await session.close({ persistSession: shouldPersistAuthSession(runResult) }).catch(() => { /* best-effort */ });
    }
    // Quit the redis connections on teardown (best-effort — a quit failure must not change the
    // exit code; they may never have connected if redis was unreachable).
    await transcriptClient.quit().catch(() => { /* best-effort */ });
    await actsClient.quit().catch(() => { /* best-effort */ });
  }
}

// Worker entrypoint: boot, work, emit, die (P7).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((code) => process.exit(code)).catch((e) => { console.error(e); process.exit(1); });
}
