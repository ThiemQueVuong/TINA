/**
 * @tina/discord-connector — the composition root.
 *
 * One long-lived process holds ONE Discord Gateway session (one bot token) and joins voice
 * channels on demand. Per-meeting containers cannot do this: a second Gateway connection with the
 * same token would evict the first. So the connector is a tiny kernel of its own — meeting-api
 * talks to it through `runtime.v1` (`POST/GET/DELETE /workloads`), exactly as it talks to Docker,
 * and each workload is an isolated `DiscordVoiceSession` with full feature parity alongside
 * Google Meet and Microsoft Teams:
 *   - True-streaming ASR (TinyASR `tinyasr-ws-v1`), LiveKit audio bridge (`LiveKitStt` + DTLN/NS),
 *     or direct HTTP Whisper (`TranscriptionClient`),
 *   - Per-chunk WAV audio recording (`recording.v1`),
 *   - Meeting Voice Assistant ("TINA ơi" / "Hey TINA") + TTS Opus playback into Discord voice,
 *   - Off-the-Record RAM firewall (Pillar 1 — voice + UI button, canonical UTC tombstone + SHA-256 receipt),
 *   - Participant CDN avatars & Text-in-Voice chat capture / `chat_send`,
 *   - Full `acts.v1` control bus & `sttFaults` terminal degradation reporting.
 */
import { pathToFileURL } from 'node:url';
import { Client, GatewayIntentBits } from 'discord.js';
import { loadConnectorConfig, type Invocation } from './config.js';
import {
  buildChatSegment,
  consoleLifecycleSink,
  createHttpLifecycleSink,
  createSessionEgress,
} from './egress.js';
import { createDiscordLane } from './pipeline.js';
import { createDiscordVoicePort } from './discord-voice.js';
import { createDiscordActs, redisSubscriberFrom } from './acts.js';
import { SessionManager, type SessionFactory } from './session-manager.js';
import { DiscordVoiceSession } from './session.js';
import { createWorkloadServer } from './server.js';
import { createSttFaultReporter, isExpectedTeardownAudioClosedFault } from './stt-faults.js';
import { TinyAsrStreamClient, asrScopeFromMeetingToken, probeStreamingCapabilities } from './tinyasr-stream.js';
import { LiveKitStt } from './livekit-stt.js';
import { NoiseSuppressor, createNativeNoiseWorker, livekitNoiseFactory } from './noise-suppression.js';
import { DiscordAudioRecorder, createDiscordRecordingSink } from './recording.js';
import { createDiscordAvatarReporter } from './participant-avatars.js';
import { createDiscordTtsPlayback, type SpeakController } from './tts-playback.js';
import { createSpeechHandler, createSpeechReporter } from './speech-status.js';
import { OffTheRecordGate, detectOffTheRecordCommand } from './off-the-record.js';
import {
  MeetingVoice,
  nativeCombinedVoiceWorkerForEnv,
  nativeTurnWorkerForEnv,
  resolveEchoWindowMsForEnv,
  resolveKwsWakeThreshold,
  voiceApi,
  voiceAsrReady,
  type OffTheRecordSyncPayload,
} from './meeting-voice.js';
import { livekitVadFactory } from './vad-shadow.js';
import type { Act } from './contracts.js';
import type { LanePort, LifecyclePort, VoiceSessionHandle } from './ports.js';

const SHUTDOWN_GRACE_MS = 25_000;

function log(message: string): void {
  console.log(`[discord] ${message}`);
}

/** The meeting id that keys the redis transcript/acts channels — same fallback chain as the bot,
 *  so both producers address the same meeting even when the numeric id is absent. */
function meetingChannelId(inv: Invocation, workloadId: string): string | number {
  return inv.meeting_id ?? inv.nativeMeetingId ?? inv.connectionId ?? workloadId;
}

function lifecycleFor(inv: Invocation): LifecyclePort {
  if (!inv.meetingApiCallbackUrl) return consoleLifecycleSink();
  return createHttpLifecycleSink({
    callbackUrl: inv.meetingApiCallbackUrl,
    internalSecret: inv.internalSecret,
  });
}

function isDisallowedIntentError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /disallowed\s+intent/i.test(msg) || /4014/.test(msg);
}

/** Log in to Discord Gateway. Requests `MessageContent` for text-in-voice chat unless explicitly
 *  disabled (`DISCORD_CHAT_ENABLED=0`), and degrades gracefully without `MessageContent` if the
 *  bot application hasn't enabled that privileged intent in the Discord Developer Portal. */
async function loginDiscordClient(token: string, env: NodeJS.ProcessEnv): Promise<Client> {
  const wantMessageContent = env.DISCORD_CHAT_ENABLED !== '0' && env.DISCORD_CHAT_ENABLED !== 'false';
  const baseIntents = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
  ];

  const attempt = async (intents: GatewayIntentBits[]): Promise<Client> => {
    const client = new Client({ intents });
    client.on('error', (e: Error) => log(`gateway error: ${e.message}`));
    client.on('shardError', (e: Error) => log(`shard error: ${e.message}`));
    try {
      await client.login(token);
      return client;
    } catch (e) {
      await client.destroy().catch(() => {});
      throw e;
    }
  };

  if (wantMessageContent) {
    try {
      return await attempt([...baseIntents, GatewayIntentBits.MessageContent]);
    } catch (e) {
      if (!isDisallowedIntentError(e)) throw e;
      log(
        'MessageContent privileged intent is not enabled for this bot application — ' +
        'retrying login without text-in-voice capture (voice transcription & TTS stay unaffected).',
      );
    }
  }
  return attempt(baseIntents);
}

export interface ConnectorHandle {
  /** Stop accepting workloads, leave every channel, release the Gateway. Resolves when clean. */
  shutdown(): Promise<void>;
}

/**
 * Build and start the connector. Split from `main` so a test or an embedding host can drive the
 * lifecycle without a process exit; `main` adds signals + exit codes.
 */
export async function startConnector(env: NodeJS.ProcessEnv = process.env): Promise<ConnectorHandle> {
  const config = loadConnectorConfig(env);
  const client = await loginDiscordClient(config.token, env);
  log(`gateway ready as ${client.user?.tag ?? 'unknown'} (${client.guilds.cache.size} guild(s))`);

  const voicePort = createDiscordVoicePort({ client });

  const createSession: SessionFactory = (spec, onTerminal) => {
    const invocation = spec.invocation;
    const sessionEnv: NodeJS.ProcessEnv = { ...env, ...(spec.workloadEnv ?? {}) };
    const lifecycle = lifecycleFor(invocation);
    const egress = createSessionEgress({
      redisUrl: invocation.redisUrl,
      meetingId: meetingChannelId(invocation, spec.workloadId),
      nativeMeetingId: invocation.nativeMeetingId,
      sessionUid: invocation.connectionId,
      lifecycle,
    });

    const sttFaults = createSttFaultReporter((m) => log(`${spec.workloadId} ${m}`));
    let shuttingDown = false;
    let stopRequested = false;
    const probeAbort = new AbortController();
    let voiceHandle: VoiceSessionHandle | undefined;

    // ── Voice API + Off-the-Record RAM Firewall (Pillar 1) ─────────────────────────────
    const api = sessionEnv.TINA_VOICE_URL && sessionEnv.TINA_VOICE_TOKEN
      ? voiceApi(sessionEnv.TINA_VOICE_URL, sessionEnv.TINA_VOICE_TOKEN)
      : undefined;
    const otrApi = !api && sessionEnv.TINA_OTR_URL && sessionEnv.TINA_OTR_TOKEN
      ? voiceApi(sessionEnv.TINA_OTR_URL, sessionEnv.TINA_OTR_TOKEN)
      : undefined;
    const otrReporter = api ?? otrApi;
    let lastOtrSync: Promise<void> = Promise.resolve();
    const syncOffTheRecord = (payload: OffTheRecordSyncPayload): void => {
      if (!otrReporter?.reportOffTheRecord) return;
      lastOtrSync = lastOtrSync
        .catch(() => {})
        .then(() => otrReporter.reportOffTheRecord!(payload))
        .catch(() => {});
    };

    let onOtrEnterCleanup: (() => void) | undefined;
    const offTheRecord = new OffTheRecordGate({
      transcriptSink: egress.transcripts,
      sessionId: invocation.connectionId ?? spec.workloadId,
      onStateChange: (state) => {
        if (state.active) {
          onOtrEnterCleanup?.();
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
        log(
          `${spec.workloadId} off-the-record: ${receipt.marker} ` +
          `(dropped_audio=${receipt.dropped_audio_frames}, dropped_rec=${receipt.dropped_recording_chunks})`,
        );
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
    const gatedTranscripts = offTheRecord.wrapTranscriptSink(egress.transcripts);

    // ── Recording (WAV chunked upload to /internal/recordings/upload) ──────────────────
    const rawRecSink = invocation.recordingEnabled && invocation.recordingUploadUrl
      ? createDiscordRecordingSink({
          inv: invocation,
          log: (m) => log(`${spec.workloadId} ${m}`),
        })
      : undefined;
    const gatedRecSink = rawRecSink ? offTheRecord.wrapRecordingSink(rawRecSink) : undefined;
    const recorder = gatedRecSink
      ? new DiscordAudioRecorder({
          sink: gatedRecSink,
          key: invocation.connectionId ?? spec.workloadId,
          isOffTheRecord: () => offTheRecord.isActive(),
        })
      : undefined;

    // ── Participant Avatars ────────────────────────────────────────────────────────────
    const reportAvatars = createDiscordAvatarReporter(invocation);

    // ── TTS Playback + Speech Status ──────────────────────────────────────────────────
    const speak: SpeakController = createDiscordTtsPlayback(
      (m) => log(`${spec.workloadId} ${m}`),
      {
        env: sessionEnv,
        meetingId: invocation.meeting_id,
        service: (text) => api?.speechService?.(text),
        profile: () => api?.speechProfile?.(),
        playOpusStream: (opusPackets, onPlaying) => {
          if (!voiceHandle?.playOpusStream) {
            return { done: Promise.resolve('failed'), stop() {} };
          }
          return voiceHandle.playOpusStream(opusPackets, onPlaying);
        },
        stopPlayback: () => voiceHandle?.stopPlayback?.(),
      },
    );
    const speechReporter = createSpeechReporter(invocation);
    const speechHandler = createSpeechHandler(speak, speechReporter);

    // ── Noise Suppression (LiveKit bridge when configured) ────────────────────────────
    const remoteNoise = sessionEnv.TINA_AUDIO_BRIDGE_URL && sessionEnv.TINA_AUDIO_BRIDGE_TOKEN
      ? new NoiseSuppressor(livekitNoiseFactory(sessionEnv.TINA_AUDIO_BRIDGE_URL, sessionEnv.TINA_AUDIO_BRIDGE_TOKEN))
      : undefined;

    // ── Meeting Voice Assistant ("TINA ơi" / "Hey TINA") ──────────────────────────────
    let activeLane: LanePort | undefined;
    const voiceNoise = remoteNoise ?? new NoiseSuppressor(createNativeNoiseWorker(sessionEnv));
    const voice = invocation.voiceAgentEnabled && api
      ? new MeetingVoice(
          api,
          speak,
          speechReporter,
          nativeCombinedVoiceWorkerForEnv(sessionEnv),
          undefined,
          () => voiceAsrReady(invocation),
          (channel, endMs) => activeLane?.requestEndpoint?.(channel, endMs),
          'combined',
          sessionEnv.TINA_VOICE_TURN_SHADOW === '1' ? nativeTurnWorkerForEnv(sessionEnv) : undefined,
          voiceNoise,
          sessionEnv.TINA_LIVEKIT_VAD_SHADOW === '1' && sessionEnv.TINA_AUDIO_BRIDGE_URL && sessionEnv.TINA_AUDIO_BRIDGE_TOKEN
            ? livekitVadFactory(sessionEnv.TINA_AUDIO_BRIDGE_URL, sessionEnv.TINA_AUDIO_BRIDGE_TOKEN)
            : undefined,
          sessionEnv.TINA_VOICE_TURN_SHADOW === '1' && sessionEnv.TINA_VOICE_TURN_CONTROL === '1',
          false,
          resolveEchoWindowMsForEnv(sessionEnv),
          resolveKwsWakeThreshold(sessionEnv),
        )
      : undefined;
    if (!voice) remoteNoise?.setEnabled(true);

    const interruptActiveSpeech = (): Promise<void> =>
      Promise.resolve(
        voice ? voice.external({ action: 'speak_stop' }, speechHandler) : speechHandler({ action: 'speak_stop' }),
      ).catch((e) => log(`${spec.workloadId} speak_stop rejected: ${String(e)}`));

    // ── ASR Lane (lazy probe for TinyASR true-streaming before first join settles) ────
    let rawLiveAsrStream: TinyAsrStreamClient | undefined;
    let rawSttStream: LiveKitStt | undefined;
    let rawLane: LanePort | undefined;
    let laneReadyPromise: Promise<void> | undefined;

    const initLane = async (): Promise<void> => {
      if (activeLane || stopRequested) return;
      const streamingCap = await probeStreamingCapabilities(invocation, sessionEnv, {
        signal: probeAbort.signal,
      });
      if (stopRequested || shuttingDown) return;
      const asrScope = asrScopeFromMeetingToken(invocation.token);
      rawLiveAsrStream = streamingCap.streaming && streamingCap.wsUrl && streamingCap.mode
        ? new TinyAsrStreamClient({
            url: streamingCap.wsUrl,
            token: streamingCap.token || '',
            mode: streamingCap.mode,
            language: invocation.language ?? 'auto',
            scope: asrScope,
          })
        : undefined;
      const liveAsrStream = rawLiveAsrStream ? offTheRecord.wrapLiveAsrStream(rawLiveAsrStream) : undefined;
      if (liveAsrStream) {
        log(`${spec.workloadId} asr-streaming: enabled (${streamingCap.mode} tinyasr-ws-v1)`);
      }
      rawSttStream = !liveAsrStream && sessionEnv.TINA_AUDIO_BRIDGE_URL && sessionEnv.TINA_AUDIO_BRIDGE_TOKEN
        ? new LiveKitStt(sessionEnv.TINA_AUDIO_BRIDGE_URL, sessionEnv.TINA_AUDIO_BRIDGE_TOKEN)
        : undefined;
      const sttStream = rawSttStream ? offTheRecord.wrapStreamingAudio(rawSttStream) : undefined;

      rawLane = createDiscordLane({
        invocation,
        transcripts: gatedTranscripts,
        wrapTranscribe: (fn) => offTheRecord.wrapTranscribe(fn),
        liveStream: liveAsrStream,
        stream: sttStream,
        env: sessionEnv,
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
        onAsrDiagnostic: voice ? (event) => voice.asrDiagnostic(event) : undefined,
        onError: (e) => {
          if (isExpectedTeardownAudioClosedFault(e, shuttingDown)) {
            log(`${spec.workloadId} teardown STT flush skipped (audio session already closed: HTTP 409)`);
            return;
          }
          sttFaults.record(e);
          log(`lane fault in ${spec.workloadId}: ${String(e)}`);
        },
      });
      activeLane = offTheRecord.wrapLane(rawLane);
    };

    const proxyLane: LanePort = {
      feedAudio(channel, glowName, pcm, tsMs, participantId) {
        activeLane?.feedAudio(channel, glowName, pcm, tsMs, participantId);
      },
      requestEndpoint(channel, endMs) {
        activeLane?.requestEndpoint?.(channel, endMs);
      },
      discardBuffers() {
        activeLane?.discardBuffers?.();
      },
      async stop() {
        if (laneReadyPromise) await laneReadyPromise.catch(() => {});
        if (activeLane) await activeLane.stop();
        else offTheRecord.exit('teardown');
      },
    };

    onOtrEnterCleanup = () => {
      remoteNoise?.discardPending();
      voice?.discardPending();
      recorder?.discardPending();
      rawLiveAsrStream?.discard();
      rawSttStream?.discard();
      rawLane?.discardBuffers?.();
    };

    let session!: DiscordVoiceSession;
    const handleAct = async (act: Act): Promise<void> => {
      if (act.action === 'leave') {
        void session.stop('stopped', 'leave command from control plane');
        return;
      }
      if (act.action === 'off_the_record') {
        if (act.active) {
          offTheRecord.enter({
            trigger: 'button',
            redactionId: act.redaction_id,
            maxDurationMs: act.max_duration_ms,
          });
          await interruptActiveSpeech();
        } else {
          offTheRecord.exit('button');
        }
        return;
      }
      if (act.action === 'chat_send') {
        if (voiceHandle?.sendChatMessage) {
          await voiceHandle.sendChatMessage(act.text);
        }
        return;
      }
      if (['speak', 'speak_stop', 'speech_speak', 'speech_stop', 'voice_wake'].includes(act.action)) {
        if (offTheRecord.isActive() && (act.action === 'speak' || act.action === 'speech_speak' || act.action === 'voice_wake')) {
          if (act.action === 'speech_speak') {
            await speechReporter(act.command_id, 'stopped').catch(() => {});
          }
          return;
        }
        if (voice) {
          await voice.external(act, speechHandler);
        } else {
          await speechHandler(act);
        }
      }
    };

    const acts = createDiscordActs({
      client: redisSubscriberFrom(invocation.redisUrl),
      meetingId: meetingChannelId(invocation, spec.workloadId),
      onAct: handleAct,
      log: (m) => log(`${spec.workloadId} ${m}`),
    });

    session = new DiscordVoiceSession(
      {
        voice: voicePort,
        lane: proxyLane,
        lifecycle,
        allowSpeak: Boolean(invocation.voiceAgentEnabled || sessionEnv.TTS_SERVICE_URL?.trim()),
        deliverAudio: (frame) => {
          if (offTheRecord.shouldDropAudio(frame.pcm)) return;
          recorder?.feed(frame.pcm, frame.tsMs);
          const deliverClean = (cleanPcm: Float32Array): void => {
            if (offTheRecord.shouldDropAudio(cleanPcm)) return;
            proxyLane.feedAudio(frame.channel, frame.name, cleanPcm, frame.tsMs, frame.userId);
            if (voice && !offTheRecord.isActive()) {
              voice.feed(frame.channel, cleanPcm, frame.tsMs, frame.userId, frame.startSample);
            }
          };
          if (remoteNoise) {
            remoteNoise.feed(
              { channel: frame.channel, pcm: frame.pcm, stamp: frame.tsMs, participant: frame.userId, startSample: frame.startSample },
              deliverClean,
            );
          } else if (voice) {
            voice.processAudio(
              { channel: frame.channel, pcm: frame.pcm, stamp: frame.tsMs, participant: frame.userId, startSample: frame.startSample },
              deliverClean,
            );
          } else {
            deliverClean(frame.pcm);
          }
        },
        onVoiceHandle: (handle) => {
          voiceHandle = handle;
        },
        onActive: () => {
          recorder?.start(Date.now());
          voice?.start();
        },
        onStopping: () => {
          shuttingDown = true;
          voice?.disarm();
        },
        onAvatars: (avatars) => {
          void reportAvatars(avatars);
        },
        onChatMessage: (message) => {
          if (offTheRecord.isActive()) return;
          const seg = buildChatSegment({
            messageId: message.messageId,
            speaker: message.displayName,
            participantId: message.userId,
            text: message.text,
            timestampMs: message.timestampMs,
          });
          void gatedTranscripts.publish(seg).catch((e) => log(`${spec.workloadId} chat publish failed: ${String(e)}`));
        },
        degraded: () => sttFaults.report(),
        maxChannels: config.maxChannels,
        disconnectGraceMs: config.disconnectGraceMs,
        laneStopTimeoutMs: config.laneStopTimeoutMs,
        onTerminal,
        log: (m) => log(`${spec.workloadId} ${m}`),
        close: async () => {
          stopRequested = true;
          probeAbort.abort();
          await acts.close();
          if (voice) {
            await voice.stop().catch((e) => log(`${spec.workloadId} voice stop failed: ${String(e)}`));
          } else {
            await speak.stop().catch(() => {});
            await remoteNoise?.close().catch(() => {});
          }
          if (recorder) {
            await recorder.stop().catch((e) => log(`${spec.workloadId} recording close failed: ${String(e)}`));
          }
          if (offTheRecord.isActive()) {
            offTheRecord.exit('teardown');
          }
          await offTheRecord.flush();
          await lastOtrSync.catch(() => {});
          await egress.close();
        },
      },
      spec,
    );

    return {
      start: async () => {
        acts.start();
        laneReadyPromise = initLane().catch((e) => {
          log(`${spec.workloadId} lane init fault (continuing with fallback teardown): ${String(e)}`);
        });
        await laneReadyPromise;
        await session.start();
      },
      stop: async (reason) => {
        stopRequested = true;
        probeAbort.abort();
        if (laneReadyPromise) await laneReadyPromise.catch(() => {});
        await session.stop(reason);
      },
    };
  };

  const manager = new SessionManager({
    maxSessions: config.maxSessions,
    retentionMs: config.retentionMs,
    createSession,
    log,
  });
  const server = createWorkloadServer({
    manager,
    guildAllowlist: config.guildAllowlist,
    log,
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (e) {
    await client.destroy().catch(() => {});
    throw e;
  }
  log(`runtime.v1 workload server listening on ${config.host}:${config.port} (max ${config.maxSessions} session(s))`);

  let shuttingDown: Promise<void> | undefined;
  return {
    shutdown() {
      shuttingDown ??= (async () => {
        log('shutting down');
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await manager.shutdown();
        await client.destroy();
        log('stopped');
      })();
      return shuttingDown;
    },
  };
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let handle: ConnectorHandle;
  try {
    handle = await startConnector(env);
  } catch (e) {
    console.error(`[discord] FATAL ${(e as Error)?.stack ?? String(e)}`);
    return 1;
  }

  return new Promise<number>((resolve) => {
    let stopping = false;
    const onSignal = (signal: NodeJS.Signals): void => {
      if (stopping) return;
      stopping = true;
      log(`${signal} — graceful shutdown (watchdog ${SHUTDOWN_GRACE_MS}ms)`);
      const watchdog = setTimeout(() => {
        console.error(`[discord] shutdown did not complete within ${SHUTDOWN_GRACE_MS}ms — exit 1`);
        process.exit(1);
      }, SHUTDOWN_GRACE_MS);
      watchdog.unref?.();
      void handle.shutdown().then(
        () => resolve(0),
        (e: unknown) => {
          console.error(`[discord] shutdown failed: ${(e as Error)?.stack ?? String(e)}`);
          resolve(1);
        },
      );
    };
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then((code) => process.exit(code))
    .catch((e: unknown) => {
      console.error(e);
      process.exit(1);
    });
}
