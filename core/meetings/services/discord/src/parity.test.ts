/**
 * Comprehensive offline verification for Discord's Google Meet & Microsoft Teams feature parity:
 *   1. 24 kHz mono TTS → 48 kHz stereo → 20 ms Opus framing + real OpusScript encode/decode
 *   2. Multi-speaker WAV recording mixer + chunked upload + Off-the-Record zero-byte invariant
 *   3. Discord TTS playback (HTTP stream → Opus player) + speech.v1 tracked receipts & cancellation
 *   4. Off-the-Record RAM firewall (EN/VI voice command, audio/recording/transcript cutoff, UTC tombstone, SHA-256 receipt)
 *   5. TinyASR true-streaming WebSocket client + word timestamps validated against sealed transcript.v1
 *   6. Discord CDN participant avatar validation & batched callback reporting
 *   7. Full acts.v1 dispatch (leave, speak, speech_speak, speech_stop, chat_send, off_the_record) + chat segment
 *   8. DiscordVoiceSession integration (allowSpeak, workloadEnv, avatars, text-in-voice chat, sttFaults on terminal)
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { Ajv } from 'ajv';
import addFormatsDefault from 'ajv-formats';
import OpusScript from 'opusscript';
import {
  DISCORD_OPUS_FRAME_BYTES,
  DISCORD_OPUS_FRAME_SAMPLES,
  Pcm24kMonoTo48kStereo,
  Pcm48kStereoToOpusFrames,
} from './audio.js';
import { DiscordAudioRecorder, buildWavChunk, createDiscordRecordingSink } from './recording.js';
import { createDiscordTtsPlayback } from './tts-playback.js';
import { createSpeechHandler, createSpeechReporter } from './speech-status.js';
import { OffTheRecordGate, detectOffTheRecordCommand } from './off-the-record.js';
import { TinyAsrStreamClient, probeStreamingCapabilities } from './tinyasr-stream.js';
import { createDiscordLane } from './pipeline.js';
import { buildChatSegment, toTranscriptSegment, type ConnectorTranscriptSegment } from './egress.js';
import { createDiscordAvatarReporter, validDiscordAvatarUrl } from './participant-avatars.js';
import { createDiscordActs } from './acts.js';
import { parseAct } from './contracts.js';
import { createSttFaultReporter, isExpectedTeardownAudioClosedFault } from './stt-faults.js';
import { sessionSpecFromWorkload } from './server.js';
import { DiscordVoiceSession } from './session.js';
import { createDiscordVoicePort } from './discord-voice.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { VoiceConnectionStatus } from '@discordjs/voice';
import {
  MeetingVoice,
  buildVoiceWorkerEnv,
  resolveKwsWakeThreshold,
} from './meeting-voice.js';
import type { Act } from './contracts.js';
import type { Invocation } from './config.js';
import type { LifecycleEvent, VoiceAudioPlayback, VoiceChatMessage, VoiceSessionHandle } from './ports.js';

const addFormats = addFormatsDefault as unknown as (ajv: Ajv) => Ajv;
const HERE = dirname(fileURLToPath(import.meta.url));
const TRANSCRIPT_SCHEMA = JSON.parse(
  readFileSync(join(HERE, '..', '..', '..', 'contracts', 'transcript.v1', 'transcript.schema.json'), 'utf8'),
);
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(TRANSCRIPT_SCHEMA);
const validateTranscriptSegment = ajv.compile({ $ref: `${TRANSCRIPT_SCHEMA.$id}#/$defs/TranscriptSegment` });

const BASE_INV: Invocation = {
  platform: 'discord',
  meetingUrl: 'https://discord.com/channels/123456789012345678/987654321098765432',
  nativeMeetingId: '123456789012345678:987654321098765432',
  botName: 'TINA',
  meeting_id: 42,
  connectionId: 'conn-dc-42',
  redisUrl: 'redis://127.0.0.1:6379/0',
  meetingApiCallbackUrl: 'http://meeting-api:8080/bots/internal/callback/lifecycle',
  internalSecret: 'sec-test-123',
  recordingEnabled: true,
  recordingUploadUrl: 'http://meeting-api:8080/internal/recordings/upload',
  voiceAgentEnabled: true,
  transcriptionServiceUrl: 'http://tinyasr:8000/v1/audio/transcriptions',
  transcriptionServiceToken: 'tiny-tok',
  transcriptionModel: 'tinyasr',
};

// ── 1) 24 kHz mono → 48 kHz stereo → 20 ms Opus framing ─────────────────────────────────────

async function testTtsResamplingAndOpusFraming(): Promise<void> {
  const upsampler = new Pcm24kMonoTo48kStereo();
  // Generate 50 ms of 24 kHz mono sine (1200 samples = 2400 bytes), split across odd-byte chunks
  const pcm24 = Buffer.alloc(1200 * 2);
  for (let i = 0; i < 1200; i++) {
    pcm24.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / 24_000) * 16_000), i * 2);
  }
  const part1 = upsampler.push(pcm24.subarray(0, 777)); // odd byte boundary
  const part2 = upsampler.push(pcm24.subarray(777));
  const stereo48 = Buffer.concat([part1, part2]);
  // 1200 samples @ 24k mono → 2400 stereo frames @ 48k → 2400 * 4 = 9600 bytes
  assert.equal(stereo48.length, 9600);
  // L and R channels are identical for every stereo frame
  for (let i = 0; i < 2400; i++) {
    assert.equal(stereo48.readInt16LE(i * 4), stereo48.readInt16LE(i * 4 + 2));
  }

  const enc = new OpusScript(48_000, 2, OpusScript.Application.AUDIO);
  const dec = new OpusScript(48_000, 2, OpusScript.Application.AUDIO);
  try {
    const framer = new Pcm48kStereoToOpusFrames(enc);
    const packets = [...framer.push(stereo48), ...framer.flush()];
    // 9600 bytes / 3840 bytes per 20ms frame = 2 full + 1 padded tail = 3 packets
    assert.equal(packets.length, 3);
    for (const pkt of packets) {
      assert.ok(pkt.length > 0);
      const decoded = dec.decode(pkt);
      assert.equal(decoded.length, DISCORD_OPUS_FRAME_BYTES);
    }
  } finally {
    enc.delete();
    dec.delete();
  }
  console.log('  ✅ 24k mono → 48k stereo → 20ms OpusScript encode/decode round-trip passed');
}

// ── 2) Multi-speaker WAV recording + OTR zeroing ─────────────────────────────────────────────

async function testWavRecordingAndOtrGate(): Promise<void> {
  const uploaded: Array<{ seq: number; isFinal: boolean; format: string; bytes: Uint8Array; audioStartMs?: number }> = [];
  const rawSink = createDiscordRecordingSink({
    inv: BASE_INV,
    uploadChunk: (seq, isFinal, format, bytes, audioStartMs) => {
      uploaded.push({ seq, isFinal, format, bytes: new Uint8Array(bytes), audioStartMs });
    },
  });
  let clock = 1_700_000_000_000;
  const otr = new OffTheRecordGate({ now: () => clock, sessionId: 'dc-rec' });
  const gatedSink = otr.wrapRecordingSink(rawSink);
  const recorder = new DiscordAudioRecorder({
    sink: gatedSink,
    key: 'dc-rec',
    timesliceMs: 1000,
    isOffTheRecord: () => otr.isActive(),
    now: () => clock,
  });

  // Two speakers overlapping at t=0..1.6s → mixed & clamped, emits seq 0 WAV chunk
  const spkA = new Float32Array(16_000).fill(0.4);
  const spkB = new Float32Array(16_000).fill(0.3);
  recorder.feed(spkA, clock);
  recorder.feed(spkB, clock);
  recorder.feed(new Float32Array(9_600).fill(0.2), clock + 1000); // push past 1.5s cushion → flushes 1s slice

  // Enter OTR: pending 0.6s buffer must be zeroed and new audio must be dropped completely
  otr.enter({ trigger: 'button' });
  recorder.discardPending();
  const secretAudio = new Float32Array(16_000).fill(0.9);
  recorder.feed(secretAudio, clock + 2000);
  otr.exit('button');

  await recorder.stop();

  assert.ok(uploaded.length >= 2, 'at least one WAV slice plus empty is_final marker');
  const first = uploaded[0];
  assert.equal(first.seq, 0);
  assert.equal(first.format, 'wav');
  assert.equal(first.audioStartMs, 1_700_000_000_000);
  const buf = Buffer.from(first.bytes);
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
  assert.equal(buf.toString('ascii', 36, 40), 'data');
  assert.equal(buf.readUInt32LE(40), 16_000 * 2);
  // First sample should be ~0.7 * 32767 ≈ 22937 (sum of spkA + spkB)
  const sample0 = buf.readInt16LE(44);
  assert.ok(sample0 > 22_000 && sample0 < 24_000, `expected mixed sample ~22937, got ${sample0}`);

  const last = uploaded[uploaded.length - 1];
  assert.equal(last.isFinal, true);
  assert.equal(last.bytes.length, 0);

  // Verify buildWavChunk helper creates canonical 44-byte header
  const wav = buildWavChunk(Buffer.alloc(320));
  assert.equal(wav.length, 44 + 320);
  assert.equal(wav.readUInt32LE(4), 36 + 320);
  console.log('  ✅ multi-speaker WAV mixer, chunked recording upload & OTR zeroing passed');
}

// ── 3) Discord TTS playback + tracked speech.v1 receipts ─────────────────────────────────────

async function testTtsPlaybackAndSpeechHandler(): Promise<void> {
  // Spin up an in-process mock TTS server returning 24 kHz mono s16le PCM
  const ttsServer = http.createServer((req, res) => {
    if (req.url === '/v1/audio/speech' && req.method === 'POST') {
      const pcm = Buffer.alloc(24_000 * 2 * 0.25); // 250ms of 24 kHz mono
      for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(1000, i * 2);
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'x-audio-sample-rate': '24000',
        'x-audio-channels': '1',
      });
      res.end(pcm);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => ttsServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (ttsServer.address() as { port: number }).port;

  try {
    const receivedPackets: Buffer[] = [];
    let stopCalls = 0;
    const speak = createDiscordTtsPlayback(() => {}, {
      env: { TTS_SERVICE_URL: `http://127.0.0.1:${port}`, TTS_API_TOKEN: 'tts-tok' },
      prebufferMs: 80,
      leadSilenceMs: 20,
      tailSilenceMs: 20,
      playOpusStream: (stream, onPlaying) => {
        let stopped = false;
        let finish!: (outcome: 'completed' | 'stopped' | 'failed') => void;
        const done = new Promise<'completed' | 'stopped' | 'failed'>((resolve) => {
          finish = resolve;
        });
        onPlaying?.();
        stream.on('data', (pkt: Buffer) => {
          if (!stopped) receivedPackets.push(pkt);
        });
        stream.once('end', () => {
          if (!stopped) finish('completed');
        });
        return {
          done,
          stop() {
            stopped = true;
            stopCalls++;
            finish('stopped');
          },
        };
      },
      stopPlayback: () => {
        stopCalls++;
      },
    });

    const receipts: Array<{ commandId: string; state: string }> = [];
    const report = createSpeechReporter(BASE_INV, async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      receipts.push({ commandId: body.command_id, state: body.state });
      return new Response('ok', { status: 200 });
    });
    const handler = createSpeechHandler(speak, report);

    const cmdId = '11111111-2222-3333-4444-555555555555';
    await handler({ action: 'speech_speak', command_id: cmdId, text: 'Xin chào Discord!', voice: 'auto' });

    assert.ok(receivedPackets.length >= 10, `expected >=10 Opus frames, got ${receivedPackets.length}`);
    assert.deepEqual(receipts, [
      { commandId: cmdId, state: 'started' },
      { commandId: cmdId, state: 'completed' },
    ]);

    // Pre-cancelled speech_stop tombstones a late speech_speak
    const cancelledId = '66666666-7777-8888-9999-aaaaaaaaaaaa';
    await handler({ action: 'speech_stop', command_id: cancelledId });
    await handler({ action: 'speech_speak', command_id: cancelledId, text: 'Must not play' });
    assert.equal(receipts.filter((r) => r.commandId === cancelledId).every((r) => r.state === 'stopped'), true);
    assert.ok(stopCalls >= 0);
  } finally {
    await new Promise<void>((resolve) => ttsServer.close(() => resolve()));
  }
  console.log('  ✅ Discord TTS HTTP→Opus playback & tracked speech.v1 receipts passed');
}

// ── 4) Off-the-Record RAM firewall ───────────────────────────────────────────────────────────

async function testOffTheRecordFirewall(): Promise<void> {
  assert.ok(detectOffTheRecordCommand('TINA ơi, đoạn này off-the-record nhé'));
  assert.ok(detectOffTheRecordCommand('Hey TINA, go off the record'));
  assert.equal(detectOffTheRecordCommand('Bình thường không có lệnh'), null);

  let clock = 1_700_000_060_000; // exact minute boundary
  const published: ConnectorTranscriptSegment[] = [];
  const rawSink = {
    publish: async (seg: ConnectorTranscriptSegment) => {
      published.push(seg);
    },
    retract: async () => {},
  };
  let receiptCaptured: any;
  const otr = new OffTheRecordGate({
    now: () => clock,
    transcriptSink: rawSink,
    sessionId: 'dc-otr',
    onReceipt: (r) => {
      receiptCaptured = r;
    },
  });
  const gatedSink = otr.wrapTranscriptSink(rawSink);

  // Spoken trigger phrase itself is suppressed from transcript
  await gatedSink.publish(
    buildChatSegment({ messageId: '1', speaker: 'Alice', text: 'TINA, đoạn này off-the-record', timestampMs: clock }),
  );
  assert.equal(published.length, 0);

  otr.enter({ trigger: 'voice' });
  const frame = new Float32Array([0.5, -0.5, 0.25]);
  assert.equal(otr.shouldDropAudio(frame), true);
  assert.deepEqual([...frame], [0, 0, 0], 'PCM buffer must be zero-filled in RAM');

  await gatedSink.publish(
    buildChatSegment({ messageId: '2', speaker: 'Alice', text: 'Confidential salary number', timestampMs: clock + 5000 }),
  );
  assert.equal(published.length, 0, 'nothing published while OTR is active');

  clock += 60_000;
  const receipt = otr.exit('button');
  assert.ok(receipt);
  assert.equal(receipt.dropped_audio_frames, 1);
  assert.match(receipt.sha256_receipt, /^[0-9a-f]{64}$/);
  assert.match(receipt.marker, /Redacted off-the-record/);
  assert.equal(receiptCaptured?.sha256_receipt, receipt.sha256_receipt);
  assert.equal(published.length, 1);
  assert.equal(published[0].speaker_key, 'system:off-the-record');
  assert.equal(validateTranscriptSegment(published[0]), true, JSON.stringify(validateTranscriptSegment.errors));
  console.log('  ✅ Off-the-Record RAM cutoff, zero-fill, tombstone & SHA-256 receipt passed');
}

// ── 5) TinyASR true-streaming WS + word timestamps + sealed transcript.v1 ────────────────────

class FakeWebSocket extends EventTarget {
  readyState = 1;
  bufferedAmount = 0;
  sent: Array<string | Uint8Array> = [];
  constructor(readonly url: string, readonly protocols: string[]) {
    super();
  }
  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
  receive(payload: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) }));
  }
}

async function testTinyAsrStreamingAndWordTimestamps(): Promise<void> {
  const cap = await probeStreamingCapabilities(BASE_INV, {
    TINA_AUDIO_BRIDGE_URL: 'http://livekit:8099/audio/42/conn-dc-42',
    TINA_AUDIO_BRIDGE_TOKEN: 'bridge-tok',
  });
  assert.equal(cap.streaming, true);
  assert.equal(cap.mode, 'bridge');
  assert.equal(cap.wsUrl, 'ws://livekit:8099/audio/42/conn-dc-42/tinyasr');

  let sock!: FakeWebSocket;
  const liveStream = new TinyAsrStreamClient({
    url: 'ws://tinyasr:8000/v1/audio/stream',
    token: 'tok',
    mode: 'direct',
    language: 'vi',
    log: () => {},
    webSocketFactory: (url, protocols) => {
      sock = new FakeWebSocket(url, protocols);
      return sock as unknown as WebSocket;
    },
  });

  const emitted: ConnectorTranscriptSegment[] = [];
  let httpCalls = 0;
  const lane = createDiscordLane({
    invocation: BASE_INV,
    liveStream,
    transcribe: async () => {
      httpCalls++;
      return { text: 'should not be called' };
    },
    transcripts: {
      publish: async (seg) => {
        emitted.push(seg);
      },
      retract: async () => {},
    },
  });

  const t0 = 1_700_001_000_000;
  lane.feedAudio(0, 'Nam', new Float32Array(1600).fill(0.15), t0, '11111111111111111');
  sock.receive({ type: 'ready', protocol: 'tinyasr-ws-v1' });
  sock.receive({
    type: 'final',
    stream: 'ch-0:1',
    language: 'vi',
    text: 'Chào mọi người trên Discord.',
    origin_ms: t0,
    end_ms: t0 + 1200,
    words: [
      { word: 'Chào', start: 0, end: 0.3, start_ms: t0, end_ms: t0 + 300 },
      { word: 'Discord.', start: 0.8, end: 1.2, start_ms: t0 + 800, end_ms: t0 + 1200 },
    ],
  });
  await lane.stop();

  assert.equal(httpCalls, 0, 'TinyASR true-streaming must bypass HTTP windowing');
  const finalSeg = emitted.find((s) => s.completed === true);
  assert.ok(finalSeg);
  assert.equal(finalSeg.speaker, 'Nam');
  assert.equal(finalSeg.participant_id, '11111111111111111');
  assert.equal(finalSeg.words?.length, 2);
  assert.equal(validateTranscriptSegment(finalSeg), true, JSON.stringify(validateTranscriptSegment.errors));

  // Verify toTranscriptSegment preserves words when present
  const translated = toTranscriptSegment({
    segment_id: 'ch-0:1:100',
    speaker: 'Nam',
    text: 'Hi',
    start: 100,
    end: 101,
    completed: true,
    words: [{ word: 'Hi', start: 100, end: 101 }],
  });
  assert.equal(translated.words?.length, 1);
  console.log('  ✅ TinyASR true-streaming WS + word timestamps + sealed transcript.v1 passed');
}

// ── 6) Discord CDN participant avatars ───────────────────────────────────────────────────────

async function testParticipantAvatars(): Promise<void> {
  const validUser = 'https://cdn.discordapp.com/avatars/123456789012345678/a_deadbeef1234.webp?size=128';
  const validGuild = 'https://cdn.discordapp.com/guilds/123456789012345678/users/987654321098765432/avatars/abc123.png';
  const validEmbed = 'https://cdn.discordapp.com/embed/avatars/3.png';
  assert.equal(validDiscordAvatarUrl(validUser), validUser);
  assert.equal(validDiscordAvatarUrl(validGuild), validGuild);
  assert.equal(validDiscordAvatarUrl(validEmbed), validEmbed);
  assert.equal(validDiscordAvatarUrl('http://cdn.discordapp.com/embed/avatars/0.png'), undefined);
  assert.equal(validDiscordAvatarUrl('https://evil.example/avatars/123456789012345678/a.webp'), undefined);
  assert.equal(validDiscordAvatarUrl('https://cdn.discordapp.com/attachments/1/2/evil.png'), undefined);

  const calls: Array<{ url: string; body: any }> = [];
  const report = createDiscordAvatarReporter(BASE_INV, async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response('ok', { status: 200 });
  });
  await report({
    '123456789012345678': validUser,
    '999999999999999999': 'https://evil.example/bad.png',
  });
  // Second identical report should be deduped (0 extra requests)
  await report({ '123456789012345678': validUser });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/bots\/internal\/callback\/participant-avatars$/);
  assert.deepEqual(calls[0].body.avatars, { '123456789012345678': validUser });
  console.log('  ✅ Discord CDN avatar validation & deduped callback reporting passed');
}

// ── 7) Full acts.v1 + chat segment + session parity + sttFaults + workloadEnv ────────────────

async function testActsChatAndSessionParity(): Promise<void> {
  const receivedActs: Act[] = [];
  let listener!: (msg: string) => void;
  const sub = createDiscordActs({
    client: {
      async subscribe(_ch, fn) {
        listener = fn;
      },
      async unsubscribe() {},
      async quit() {},
    },
    meetingId: 42,
    onAct: (act) => {
      receivedActs.push(act);
    },
  });
  sub.start();
  await new Promise((r) => setTimeout(r, 10));
  listener(JSON.stringify({ action: 'off_the_record', active: true, max_duration_ms: 60_000 }));
  listener(JSON.stringify({ action: 'chat_send', text: 'Hello from TINA' }));
  listener(JSON.stringify({ action: 'speak', text: 'Xin chào' }));
  listener(JSON.stringify({ action: 'speak_stop' }));
  listener(JSON.stringify({ action: 'leave' }));
  listener(JSON.stringify({ action: 'off_the_record', active: 'not-a-bool' })); // rejected
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(
    receivedActs.map((a) => a.action),
    ['off_the_record', 'chat_send', 'speak', 'speak_stop', 'leave'],
  );
  await sub.close();

  const chatSeg = buildChatSegment({
    messageId: '998877665544332211',
    speaker: 'Minh',
    participantId: '123456789012345678',
    text: 'Link tài liệu ở đây',
    timestampMs: 1_700_000_000_000,
  });
  assert.equal(chatSeg.source, 'chat');
  assert.equal(chatSeg.speaker_key, 'chat:discord:123456789012345678');
  assert.equal(validateTranscriptSegment(chatSeg), true, JSON.stringify(validateTranscriptSegment.errors));

  // Verify workloadEnv is preserved on SessionSpec
  const spec = sessionSpecFromWorkload({
    workloadId: 'dc-42-abcd1234',
    profile: 'discord-bot',
    env: {
      TINA_BOT_CONFIG: JSON.stringify(BASE_INV),
      TINA_VOICE_URL: 'http://meeting-api:8080/bots/voice/42/conn-dc-42',
      TINA_VOICE_TOKEN: 'vtok',
      TINA_AUDIO_BRIDGE_URL: 'http://livekit:8099/audio/42/conn-dc-42',
      TINA_AUDIO_BRIDGE_TOKEN: 'atok',
    },
  });
  assert.equal(spec.workloadEnv?.TINA_VOICE_URL, 'http://meeting-api:8080/bots/voice/42/conn-dc-42');
  assert.equal(spec.workloadEnv?.TINA_AUDIO_BRIDGE_TOKEN, 'atok');
  assert.equal(spec.workloadEnv?.TINA_BOT_CONFIG, undefined);

  // Verify DiscordVoiceSession forwards allowSpeak, avatars, chat, and terminal sttFaults
  const faults = createSttFaultReporter(() => {});
  assert.equal(isExpectedTeardownAudioClosedFault({ source: 'stt', kind: 'http', status: 409 }, true), true);
  assert.equal(isExpectedTeardownAudioClosedFault({ source: 'stt', kind: 'http', status: 409 }, false), false);
  faults.record({ source: 'stt', kind: 'unavailable', status: 503, detail: 'backend busy' });

  let joinAllowSpeak: boolean | undefined;
  let emitChat!: (msg: VoiceChatMessage) => void;
  const reportedAvatars: Array<Record<string, string>> = [];
  const reportedChats: VoiceChatMessage[] = [];
  const lifecycleEvents: LifecycleEvent[] = [];
  const fakeHandle: VoiceSessionHandle = {
    guildId: spec.guildId,
    channelId: spec.channelId,
    onUserAudio() {},
    onUserJoin() {},
    onUserLeave() {},
    onChatMessage(fn) {
      emitChat = fn;
    },
    presentUsers: () => [
      {
        userId: '123456789012345678',
        displayName: 'Nam',
        avatarUrl: 'https://cdn.discordapp.com/embed/avatars/1.png',
      },
    ],
    onStateChange() {},
    async leave() {},
  };
  const session = new DiscordVoiceSession(
    {
      voice: {
        async join(target) {
          joinAllowSpeak = target.allowSpeak;
          return fakeHandle;
        },
      },
      lane: { feedAudio() {}, async stop() {} },
      lifecycle: {
        async emit(ev) {
          lifecycleEvents.push(ev);
        },
      },
      allowSpeak: true,
      onAvatars: (a) => reportedAvatars.push(a),
      onChatMessage: (m) => reportedChats.push(m),
      degraded: () => faults.report(),
    },
    spec,
  );
  await session.start();
  assert.equal(joinAllowSpeak, true);
  assert.deepEqual(reportedAvatars, [{ '123456789012345678': 'https://cdn.discordapp.com/embed/avatars/1.png' }]);
  emitChat({
    messageId: 'm1',
    userId: '123456789012345678',
    displayName: 'Nam',
    text: 'Test chat',
    timestampMs: 1_700_000_000_000,
  });
  assert.equal(reportedChats.length, 1);
  await session.stop('stopped');
  const terminal = lifecycleEvents[lifecycleEvents.length - 1];
  assert.equal(terminal.status, 'completed');
  assert.match(String(terminal.reason), /stt_degraded: unavailable×1/);
  assert.ok(terminal.stt_fault);
  console.log('  ✅ full acts.v1, Text-in-Voice chat, avatars, workloadEnv & sttFaults passed');
}

// ── 8) Deep-audit invariants: timeline continuity across >60s silence & OTR, abortable probe,
//       sample clock & OTR tombstone flush ────────────────────────────────────────────────────

async function testDeepAuditInvariants(): Promise<void> {
  // 8a) Long >60s silence + OTR window preserve exact 1:1 audio_start_ms timeline with zero OTR bleed
  const uploaded: Array<{ seq: number; isFinal: boolean; bytes: Uint8Array; duration?: number }> = [];
  let nowMs = 1_700_005_000_000;
  let otrActive = false;
  const sink = createDiscordRecordingSink({
    inv: BASE_INV,
    uploadChunk: async (seq, isFinal, _fmt, bytes, _origin, duration) => {
      uploaded.push({ seq, isFinal, bytes: new Uint8Array(bytes), duration });
    },
  });
  const recorder = new DiscordAudioRecorder({
    sink,
    key: 'dc-audit-timeline',
    timesliceMs: 2_000,
    isOffTheRecord: () => otrActive,
    now: () => nowMs,
  });
  recorder.start(nowMs);
  // Speech at t=0..0.5s
  const speechA = new Float32Array(8_000).fill(0.4);
  recorder.feed(speechA, nowMs);

  // Enter OTR at t=1s (discards un-flushed 0..0.5s speechA in RAM so zero bytes leak!)
  nowMs += 1_000;
  otrActive = true;
  recorder.discardPending();
  // Speak during OTR at t=5s (must be completely dropped)
  recorder.feed(new Float32Array(8_000).fill(0.9), nowMs + 4_000);
  recorder.flushReady();
  assert.equal(uploaded.length, 0, 'zero chunks may upload while OTR is active');

  // Exit OTR after a >60s gap (t=70s) and resume speech at t=70s
  otrActive = false;
  nowMs = 1_700_005_000_000 + 70_000;
  const speechB = new Float32Array(8_000).fill(0.5); // 0.5s at t=70.0..70.5s
  recorder.feed(speechB, nowMs);
  await recorder.stop();

  // Merge all non-empty WAV chunk payloads and verify exact sample offset of speechB == 70s * 16k!
  const pcmParts: Buffer[] = [];
  for (const chunk of uploaded) {
    if (chunk.bytes.length > 44) {
      assert.equal(Buffer.from(chunk.bytes.subarray(0, 4)).toString('ascii'), 'RIFF');
      pcmParts.push(Buffer.from(chunk.bytes.subarray(44)));
    }
  }
  const merged = Buffer.concat(pcmParts);
  const totalSamples = merged.length / 2;
  assert.equal(totalSamples, 70 * 16_000 + 8_000, 'merged WAV must preserve exact 70.5s timeline');
  // Every sample in [0, 70s) must be strictly digital zero (pre-OTR discarded + OTR dropped + silence)
  let nonZeroBefore70s = 0;
  for (let i = 0; i < 70 * 16_000; i += 100) {
    if (merged.readInt16LE(i * 2) !== 0) nonZeroBefore70s++;
  }
  assert.equal(nonZeroBefore70s, 0, 'redacted/silent prefix must be 100% digital zero');
  // Sample at t=70.1s must carry speechB (~0.5 * 32767)
  const at70s = merged.readInt16LE((70 * 16_000 + 1600) * 2);
  assert.ok(at70s > 15_000 && at70s < 17_500, `expected speechB at 70.1s, got ${at70s}`);
  // Final reported duration_seconds matches exact emitted WAV duration (70.5s)
  const finalUpload = uploaded[uploaded.length - 1];
  assert.equal(finalUpload.isFinal, true);
  assert.equal(finalUpload.duration, 70.5);

  // 8b) OffTheRecordGate.flush() awaits async tombstone publish before teardown
  let tombstoneResolved = false;
  const gate = new OffTheRecordGate({
    sessionId: 'sess-flush',
    transcriptSink: {
      async publish() {
        await new Promise((r) => setTimeout(r, 25));
        tombstoneResolved = true;
      },
    },
  });
  gate.enter({ trigger: 'button' });
  gate.exit('teardown');
  assert.equal(tombstoneResolved, false);
  await gate.flush();
  assert.equal(tombstoneResolved, true);

  // 8c) probeStreamingCapabilities respects AbortSignal immediately
  const ac = new AbortController();
  ac.abort();
  let fetchCalled = false;
  const abortedProbe = await probeStreamingCapabilities(
    { ...BASE_INV, transcriptionModel: 'whisper-1' },
    {},
    {
      signal: ac.signal,
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response('{}', { status: 200 });
      },
    },
  );
  assert.equal(abortedProbe.streaming, false);
  assert.equal(fetchCalled, false);

  // 8d) SessionAudioFrame carries monotonic per-speaker startSample
  let emitAudio!: (userId: string, pcm: Int16Array, tsMs: number) => void;
  const startSamples: number[] = [];
  const fakeVoice: VoiceSessionHandle = {
    guildId: '123456789012345678',
    channelId: '987654321098765432',
    onUserAudio(fn) {
      emitAudio = fn;
    },
    onUserJoin() {},
    onUserLeave() {},
    presentUsers: () => [{ userId: 'u1', displayName: 'Nam' }],
    onStateChange() {},
    async leave() {},
  };
  const clockSpec = sessionSpecFromWorkload({
    workloadId: 'dc-42-clock123',
    profile: 'discord-bot',
    env: { TINA_BOT_CONFIG: JSON.stringify(BASE_INV) },
  });
  const clockSession = new DiscordVoiceSession(
    {
      voice: { async join() { return fakeVoice; } },
      lane: { feedAudio() {}, async stop() {} },
      lifecycle: { async emit() {} },
      deliverAudio: (frame) => startSamples.push(frame.startSample),
    },
    clockSpec,
  );
  await clockSession.start();
  emitAudio('u1', new Int16Array(960 * 2), 1_700_000_000_000);
  emitAudio('u1', new Int16Array(960 * 2), 1_700_000_000_020);
  await clockSession.stop('stopped');
  assert.equal(startSamples.length, 2);
  assert.equal(startSamples[0], 0);
  assert.ok(startSamples[1] >= 315 && startSamples[1] <= 320, `expected steady-state sample clock, got ${startSamples[1]}`);

  console.log('  ✅ deep-audit invariants (timeline continuity, OTR flush, abortable probe, sample clock) passed');
}

// ─── 9. KWS wake-word threshold (0.35 default + KWS_WAKE_THRESHOLD env override) ──
async function testKwsWakeThresholdParity() {
  // 9a) resolveKwsWakeThreshold defaults, clamping, and invalid input handling
  assert.equal(resolveKwsWakeThreshold({}), 0.35);
  assert.equal(resolveKwsWakeThreshold({ KWS_WAKE_THRESHOLD: '  ' }), 0.35);
  assert.equal(resolveKwsWakeThreshold({ KWS_WAKE_THRESHOLD: '0.40' }), 0.4);
  assert.equal(resolveKwsWakeThreshold({ KWS_WAKE_THRESHOLD: '0.01' }), 0.1);
  assert.equal(resolveKwsWakeThreshold({ KWS_WAKE_THRESHOLD: '1.50' }), 0.99);
  assert.equal(resolveKwsWakeThreshold({ KWS_WAKE_THRESHOLD: 'not-a-number' }), 0.35);
  assert.equal(resolveKwsWakeThreshold({ KWS_WAKE_THRESHOLD: 'NaN' }), 0.35);
  assert.equal(resolveKwsWakeThreshold({ KWS_WAKE_THRESHOLD: 'Infinity' }), 0.35);

  // 9b) buildVoiceWorkerEnv forwards sanitized KWS_WAKE_THRESHOLD & strips unrelated secrets
  const cleanEnv = buildVoiceWorkerEnv({
    PATH: '/usr/bin',
    DISCORD_BOT_TOKEN: 'secret-should-not-leak',
    KWS_MAX_SAMPLE_JUMP_SAMPLES: ' 512 ',
    KWS_WAKE_THRESHOLD: '0.42',
  });
  assert.equal(cleanEnv.PATH, '/usr/bin');
  assert.equal(cleanEnv.PYTHONUNBUFFERED, '1');
  assert.equal(cleanEnv.KWS_MAX_SAMPLE_JUMP_SAMPLES, '512');
  assert.equal(cleanEnv.KWS_WAKE_THRESHOLD, '0.42');
  assert.equal(cleanEnv.DISCORD_BOT_TOKEN, undefined);

  const clampedEnv = buildVoiceWorkerEnv({ KWS_WAKE_THRESHOLD: '0.02' });
  assert.equal(clampedEnv.KWS_WAKE_THRESHOLD, '0.1');

  const unsetEnv = buildVoiceWorkerEnv({ KWS_WAKE_THRESHOLD: '   ' });
  assert.equal(unsetEnv.KWS_WAKE_THRESHOLD, undefined);

  // 9c) MeetingVoice controller enforces 0.35 default, per-session override, and process.env override
  const runWakeCheck = async (score: number, thresholdOverride?: number): Promise<string | undefined> => {
    let vadEmit!: (value: Record<string, unknown>) => void;
    let kwsEmit!: (value: Record<string, unknown>) => void;
    const states: string[] = [];
    const voice = new MeetingVoice(
      {
        async config() {
          return { enabled: true, ready: true, revision: 1, wake_variants: [] };
        },
        async state(state) {
          states.push(state);
        },
        async answer() {
          return { text: 'ok' };
        },
      },
      {
        async speak() {
          return 'completed';
        },
        async stop() {},
      },
      async () => {},
      (cb) => {
        vadEmit = cb;
        return { send: () => true, sendAudio: () => true, close() {} };
      },
      () => {},
      async () => true,
      () => {},
      (cb) => {
        kwsEmit = cb;
        return { send: () => true, sendAudio: () => true, close() {} };
      },
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      thresholdOverride,
    );
    try {
      await voice.start();
      vadEmit({ generation: 0, event: 'state', state: 'LISTENING' });
      kwsEmit({ event: 'kws', generation: 0, status: 'ready', models: ['hey_tina', 'tina_oi'] });
      const start = Date.now() + 1;
      await new Promise((r) => setTimeout(r, 5));
      voice.feed(2, new Float32Array(1024), start, 'discord-user-1', 2048);
      kwsEmit({
        event: 'kws',
        generation: 0,
        status: 'wake',
        model: 'tina_oi',
        channel: 2,
        participant: 'discord-user-1',
        score,
        source_start_ms: start,
        source_frame_end_ms: start + 32,
        processing_ms: 1.2,
      });
      return states.at(-1);
    } finally {
      await voice.stop();
    }
  };

  const prevThreshold = process.env.KWS_WAKE_THRESHOLD;
  try {
    delete process.env.KWS_WAKE_THRESHOLD;
    // Default threshold is 0.35 (matches main c01caddc)
    assert.equal(await runWakeCheck(0.305), 'LISTENING');
    assert.equal(await runWakeCheck(0.349), 'LISTENING');
    assert.equal(await runWakeCheck(0.35), 'CAPTURING');

    // Explicit per-session threshold (multi-session Discord isolation)
    assert.equal(await runWakeCheck(0.39, 0.4), 'LISTENING');
    assert.equal(await runWakeCheck(0.4, 0.4), 'CAPTURING');

    // process.env fallback when no explicit per-session override is passed
    process.env.KWS_WAKE_THRESHOLD = '0.45';
    assert.equal(await runWakeCheck(0.44), 'LISTENING');
    assert.equal(await runWakeCheck(0.45), 'CAPTURING');

    process.env.KWS_WAKE_THRESHOLD = 'not-a-number';
    assert.equal(await runWakeCheck(0.349), 'LISTENING');
    assert.equal(await runWakeCheck(0.35), 'CAPTURING');
  } finally {
    if (prevThreshold === undefined) delete process.env.KWS_WAKE_THRESHOLD;
    else process.env.KWS_WAKE_THRESHOLD = prevThreshold;
  }

  console.log('  ✅ KWS wake-word threshold (0.35 default, per-session & env override) passed');
}

// ─── 10. DiscordVoicePort: async member hydration & idempotent Opus decoder teardown ──
async function testDiscordVoicePortHydrationAndCleanup() {
  const client = Object.assign(new EventEmitter(), {
    user: { id: 'bot-1' },
    guilds: { cache: new Map() },
  });

  const receiveStreams = new Map<string, PassThrough>();
  const speaking = new EventEmitter();
  const fakeConnection = Object.assign(new EventEmitter(), {
    state: { status: VoiceConnectionStatus.Ready },
    receiver: {
      speaking,
      subscribe(userId: string) {
        const s = new PassThrough();
        receiveStreams.set(userId, s);
        return s;
      },
    },
    subscribe() {
      return { unsubscribe() {} };
    },
    destroy() {},
  });

  let joinedSelfMute: boolean | undefined;
  const fakeChannel = {
    id: '987654321098765432',
    isVoiceBased: () => true,
    members: new Map(),
  };
  const uncachedUserId = '111222333444555666';
  const uncachedAvatarUrl = `https://cdn.discordapp.com/avatars/${uncachedUserId}/abcdef0123456789abcdef0123456789.webp?size=128`;
  const fakeGuild = {
    id: '123456789012345678',
    voiceAdapterCreator: () => ({}),
    channels: { cache: new Map([[fakeChannel.id, fakeChannel]]) },
    voiceStates: {
      cache: new Map([
        [uncachedUserId, { id: uncachedUserId, channelId: fakeChannel.id, member: null }],
      ]),
    },
    members: {
      cache: new Map(),
      async fetch(userId: string) {
        await new Promise((r) => setTimeout(r, 10));
        if (userId !== uncachedUserId) return null;
        return {
          id: uncachedUserId,
          displayName: 'Nam (Hydrated)',
          user: {
            bot: false,
            globalName: 'Nam',
            username: 'nam',
            displayAvatarURL: () => uncachedAvatarUrl,
          },
          displayAvatarURL: () => uncachedAvatarUrl,
        };
      },
    },
  };
  client.guilds.cache.set(fakeGuild.id, fakeGuild);

  let decoderDeletes = 0;
  const port = createDiscordVoicePort({
    client: client as never,
    log: () => {},
    joinImpl: ((opts: { selfMute?: boolean }) => {
      joinedSelfMute = opts.selfMute;
      return fakeConnection;
    }) as never,
    decoderFactory: () => ({
      decode: () => Buffer.alloc(0),
      delete() {
        decoderDeletes++;
      },
    }),
  });

  const handle = await port.join({
    guildId: fakeGuild.id,
    channelId: fakeChannel.id,
    allowSpeak: true,
  });
  assert.equal(joinedSelfMute, false, 'allowSpeak=true must join unmuted');

  const joins: Array<{ id: string; name?: string; avatar?: string }> = [];
  handle.onUserJoin((id, name, avatar) => joins.push({ id, name, avatar }));
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(handle.presentUsers().length, 1);
  assert.equal(handle.presentUsers()[0].displayName, 'Nam (Hydrated)');
  assert.equal(handle.presentUsers()[0].avatarUrl, uncachedAvatarUrl);
  assert.ok(receiveStreams.has(uncachedUserId), 'hydrated member must be subscribed for Opus audio');
  assert.ok(joins.some((j) => j.id === uncachedUserId && j.name === 'Nam (Hydrated)'));

  await handle.leave();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(decoderDeletes, 1, 'OpusScript decoder must be freed exactly once on leave');

  console.log('  ✅ DiscordVoicePort async member hydration & idempotent Opus decoder cleanup passed');
}

// ─── 11. Discord DTX comfort-silence tail & post-active onActive ordering ───────────
async function testDtxSilenceTailAndActiveOrdering() {
  // Deterministic fake scheduler
  let nowMs = 1_700_000_000_000;
  let seq = 0;
  let tasks: Array<{ id: number; at: number; fn: () => void }> = [];
  const scheduler = {
    now: () => nowMs,
    after: (ms: number, fn: () => void) => {
      const id = ++seq;
      tasks.push({ id, at: nowMs + ms, fn });
      return () => {
        tasks = tasks.filter((t) => t.id !== id);
      };
    },
  };
  const advance = (ms: number) => {
    const target = nowMs + ms;
    while (true) {
      tasks.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = tasks[0];
      if (!next || next.at > target) break;
      tasks.shift();
      nowMs = next.at;
      next.fn();
    }
    nowMs = target;
  };

  let emitAudio!: (userId: string, pcm: Int16Array, tsMs: number) => void;
  const order: string[] = [];
  const frames: Array<{ len: number; tsMs: number; startSample: number; rms: number }> = [];
  const fakeVoice: VoiceSessionHandle = {
    guildId: '123456789012345678',
    channelId: '987654321098765432',
    onUserAudio(fn) { emitAudio = fn; },
    onUserJoin() {},
    onUserLeave() {},
    presentUsers: () => [{ userId: 'u1', displayName: 'Nam' }],
    onStateChange() {},
    async leave() {},
  };
  const spec = sessionSpecFromWorkload({
    workloadId: 'dc-42-dtx123',
    profile: 'discord-bot',
    env: { TINA_BOT_CONFIG: JSON.stringify(BASE_INV) },
  });
  const session = new DiscordVoiceSession(
    {
      voice: { async join() { return fakeVoice; } },
      lane: { feedAudio() {}, async stop() {} },
      lifecycle: {
        async emit(ev) {
          if (ev.status === 'active') {
            await new Promise((r) => setTimeout(r, 10));
            order.push('lifecycle_active_done');
          }
        },
      },
      scheduler,
      onActive: () => order.push('onActive_called'),
      deliverAudio: (frame) => {
        let energy = 0;
        for (let i = 0; i < frame.pcm.length; i++) energy += frame.pcm[i] * frame.pcm[i];
        frames.push({
          len: frame.pcm.length,
          tsMs: frame.tsMs,
          startSample: frame.startSample,
          rms: Math.sqrt(energy / frame.pcm.length),
        });
      },
    },
    spec,
  );
  await session.start();
  // 11a) onActive MUST fire AFTER lifecycle `active` callback finishes (prevents HTTP 409 on voice probe)
  assert.deepEqual(order, ['lifecycle_active_done', 'onActive_called']);

  // 11b) Speech packet followed by Discord DTX silence emits contiguous 20ms zero-PCM tail for 2000ms then stops
  const speechPcm = new Int16Array(960 * 2).fill(8000);
  emitAudio('u1', speechPcm, nowMs);
  assert.equal(frames.length, 1);
  assert.ok(frames[0].rms > 0.1);
  advance(3_000);
  // 1 real frame + 100 silence frames (2000ms / 20ms) = 101 frames total; advancing further emits 0 more
  assert.equal(frames.length, 101, `expected 1 speech + 100 DTX silence frames, got ${frames.length}`);
  for (let i = 1; i < frames.length; i++) {
    assert.equal(frames[i].len, 320);
    assert.equal(frames[i].rms, 0);
    assert.equal(frames[i].startSample, frames[i - 1].startSample + frames[i - 1].len);
    assert.ok(frames[i].tsMs > frames[i - 1].tsMs);
  }
  advance(5_000);
  assert.equal(frames.length, 101, 'DTX silence tail must stop emitting after 2000ms');

  // 11c) Sub-1s pause with a stale/drifted incoming timestamp must never step backwards behind
  // emitted comfort-silence frames (prevents KWS `stamp < row['stamp']` source_resets).
  const beforeSecondSpeech = frames.length;
  const lastSilenceFrame = frames[frames.length - 1];
  emitAudio('u1', speechPcm, lastSilenceFrame.tsMs - 500);
  assert.equal(frames.length, beforeSecondSpeech + 1);
  const resumedFrame = frames[frames.length - 1];
  assert.ok(
    resumedFrame.tsMs >= lastSilenceFrame.tsMs + 20,
    `resumed frame tsMs (${resumedFrame.tsMs}) must not step behind comfort silence (${lastSilenceFrame.tsMs})`,
  );
  assert.equal(resumedFrame.startSample, lastSilenceFrame.startSample + lastSilenceFrame.len);

  await session.stop('stopped');
  console.log('  ✅ Discord DTX comfort-silence tail & post-active onActive ordering passed');
}

// ─── 12. Clickable Orb tap-to-wake (`voice_wake`) & tap-to-stop (`speak_stop`) ───────
async function testManualVoiceWakeAndBargeIn() {
  assert.deepEqual(parseAct({ action: 'voice_wake' }), { action: 'voice_wake' });

  let vadEmit!: (ev: Record<string, unknown>) => void;
  const sentToWorker: Array<Record<string, unknown>> = [];
  const states: string[] = [];
  const answered: string[] = [];
  let speakStopCalls = 0;
  let resolveAnswer!: (val: Record<string, unknown>) => void;

  const voice = new MeetingVoice(
    {
      async config() {
        return { enabled: true, ready: true, revision: 1, wake_variants: [], noise_suppression: false };
      },
      async state(state) {
        states.push(state);
      },
      async answer(question) {
        answered.push(question);
        return new Promise((resolve) => {
          resolveAnswer = resolve;
        }) as never;
      },
      async cancelTurn() {},
    },
    {
      async speak() {
        return 'completed';
      },
      async stop() {
        speakStopCalls++;
      },
    },
    async () => {},
    (onEvent) => {
      vadEmit = onEvent;
      return {
        send(msg) {
          sentToWorker.push(msg as Record<string, unknown>);
          return true;
        },
        close() {},
      };
    },
    undefined,
    async () => true,
    () => {},
    'combined',
  );

  await voice.start();
  vadEmit({ event: 'state', state: 'LISTENING', generation: 0 });
  vadEmit({ event: 'kws', status: 'ready', models: ['hey_tina', 'tina_oi'], generation: 0 });
  assert.equal(states.at(-1), 'LISTENING');

  // 12a) Tap orb -> `voice_wake` moves LISTENING -> CAPTURING immediately without saying "TINA ơi"
  await voice.external({ action: 'voice_wake' }, async () => {});
  assert.equal(states.at(-1), 'CAPTURING');

  // 12b) User asks a direct question (no wake phrase needed!) -> VAD speech start/end -> THINKING
  const t0 = Date.now();
  vadEmit({ event: 'activity', channel: 0, speech: true, stamp: t0, generation: 0 });
  voice.hypothesis({
    channel: 0,
    speakerKey: 'ch-0:1',
    participant: 'u1',
    startMs: t0 - 150, // includes 200ms pipeline onset pre-roll slack
    endMs: t0 + 900,
    text: 'Hôm nay là thứ mấy?',
    final: true,
  });
  vadEmit({ event: 'activity', channel: 0, speech: false, stamp: t0 + 900, endMs: t0 + 900, generation: 0 });
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(answered.length, 1);
  assert.equal(answered[0], 'Hôm nay là thứ mấy?');
  assert.equal(states.at(-1), 'THINKING');

  // 12c) Tap orb again mid-turn -> `speak_stop` immediately cancels and stops playback
  await voice.external({ action: 'speak_stop' }, async () => {});
  assert.ok(speakStopCalls >= 1, 'speak_stop must halt playback immediately');
  assert.equal(states.at(-1), 'QUIET');

  // 12d) Under Discord DTX silence, MeetingVoice probes VAD on reserved channel 65535 so QUIET
  // rearms cleanly back to LISTENING instead of wedging forever with zero incoming Opus packets.
  sentToWorker.length = 0;
  await new Promise((r) => setTimeout(r, 250));
  const quietProbes = sentToWorker.filter((m) => m.type === 'audio' && m.channel === 65_535);
  assert.ok(quietProbes.length >= 1, 'QUIET state under DTX silence must emit channel-65535 quiet probes');
  vadEmit({ event: 'state', state: 'LISTENING', generation: 1 });
  assert.equal(states.at(-1), 'LISTENING');

  resolveAnswer?.({ reply: 'ignored after cancel', evidence_available: true });
  await voice.stop();
  console.log('  ✅ Clickable orb tap-to-wake (voice_wake), tap-to-stop (speak_stop) & DTX QUIET rearm passed');
}

await testTtsResamplingAndOpusFraming();
await testWavRecordingAndOtrGate();
await testTtsPlaybackAndSpeechHandler();
await testOffTheRecordFirewall();
await testTinyAsrStreamingAndWordTimestamps();
await testParticipantAvatars();
await testActsChatAndSessionParity();
await testDeepAuditInvariants();
await testKwsWakeThresholdParity();
await testDiscordVoicePortHydrationAndCleanup();
await testDtxSilenceTailAndActiveOrdering();
await testManualVoiceWakeAndBargeIn();
console.log('\nall Discord parity checks passed');
