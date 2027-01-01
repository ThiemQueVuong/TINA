import assert from 'node:assert/strict';
import type { LiveAsrEvent, LiveAsrStream } from '@tina/gmeet-pipeline';
import type { TranscriptSegment } from './contracts.js';
import { OffTheRecordGate } from './off-the-record.js';
import { createBotPipeline } from './pipeline.js';
import { createSttFaultReporter, isExpectedTeardownAudioClosedFault } from './stt-faults.js';
import {
  TinyAsrStreamClient,
  encodeTinyAsrAudioFrame,
  probeStreamingCapabilities,
} from './tinyasr-stream.js';

class FakeWebSocket extends EventTarget {
  bufferedAmount = 0;
  sent: Array<string | Uint8Array> = [];
  closed = false;
  constructor(
    public readonly url: string,
    public readonly protocols: string[],
  ) {
    super();
  }
  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
  }
  receive(payload: unknown): void {
    const ev = new Event('message') as Event & { data: string };
    (ev as any).data = JSON.stringify(payload);
    this.dispatchEvent(ev);
  }
}

async function testBinaryEncoding() {
  const pcm = new Float32Array([0, 0.5, -0.5, 1.0]);
  const frame = encodeTinyAsrAudioFrame('ch-0:1', pcm, 1_700_000_000_123);
  const buf = Buffer.from(frame);
  assert.equal(buf[0], 1); // version
  assert.equal(buf[1], 0); // pcm16le
  assert.equal(buf.readBigUInt64LE(2), 1_700_000_000_123n);
  assert.equal(buf[10], 6);
  assert.equal(buf.subarray(11, 17).toString('utf8'), 'ch-0:1');
  assert.equal(buf.length, 17 + 8);
}

async function testProbeCapabilities() {
  const bridgeRes = await probeStreamingCapabilities(
    { transcribeEnabled: true, transcriptionServiceUrl: 'http://ignored:8000', transcriptionServiceToken: 'tok' },
    { TINA_AUDIO_BRIDGE_URL: 'http://livekit:8088/audio/1/s1', TINA_AUDIO_BRIDGE_TOKEN: 'cap-tok' },
    {
      fetchImpl: (async (url: string | URL, init?: RequestInit) => {
        assert.equal(String(url), 'http://livekit:8088/audio/1/s1/capabilities');
        assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer cap-tok');
        return new Response(
          JSON.stringify({
            streaming: true,
            streaming_protocol: 'tinyasr-ws-v1',
            streaming_path: '/tinyasr',
            languages: ['vi', 'en'],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    },
  );
  assert.equal(bridgeRes.streaming, true);
  assert.equal(bridgeRes.mode, 'bridge');
  assert.equal(bridgeRes.wsUrl, 'ws://livekit:8088/audio/1/s1/tinyasr');

  const directRes = await probeStreamingCapabilities(
    { transcribeEnabled: true, transcriptionServiceUrl: 'http://tinyasr:8000/v1/audio/transcriptions', transcriptionServiceToken: 'secret' },
    {},
    {
      fetchImpl: (async (url: string | URL) => {
        assert.equal(String(url), 'http://tinyasr:8000/capabilities');
        return new Response(
          JSON.stringify({ streaming: true, streaming_protocol: 'tinyasr-ws-v1', streaming_path: '/v1/audio/stream' }),
          { status: 200 },
        );
      }) as typeof fetch,
    },
  );
  assert.equal(directRes.streaming, true);
  assert.equal(directRes.mode, 'direct');
  assert.equal(directRes.wsUrl, 'ws://tinyasr:8000/v1/audio/stream');

  // P1-1: Known TinyASR model in bridge mode activates immediately without pre-admission /capabilities fetch (which would 503 while joining).
  let bridgeFetchCalled = 0;
  const knownBridge = await probeStreamingCapabilities(
    {
      transcribeEnabled: true,
      transcriptionServiceUrl: 'http://ignored:8000',
      transcriptionServiceToken: 'tok',
      transcriptionModel: 'TelegramMessenger/TinyASR',
    },
    { TINA_AUDIO_BRIDGE_URL: 'http://livekit:8088/audio/1/s1', TINA_AUDIO_BRIDGE_TOKEN: 'cap-tok' },
    {
      fetchImpl: (async () => {
        bridgeFetchCalled++;
        return new Response('Audio session is not ready', { status: 503 });
      }) as typeof fetch,
    },
  );
  assert.equal(bridgeFetchCalled, 0);
  assert.equal(knownBridge.streaming, true);
  assert.equal(knownBridge.mode, 'bridge');
  assert.equal(knownBridge.wsUrl, 'ws://livekit:8088/audio/1/s1/tinyasr');

  // Non-streaming OpenAI-compatible STT returns streaming: false -> cleanly stays on windowed pipeline
  const windowedRes = await probeStreamingCapabilities(
    { transcribeEnabled: true, transcriptionServiceUrl: 'http://stt:8000', transcriptionServiceToken: 'secret' },
    {},
    {
      fetchImpl: (async () => new Response(JSON.stringify({ streaming: false, model: 'whisper-1' }), { status: 200 })) as typeof fetch,
    },
  );
  assert.equal(windowedRes.streaming, false);
}

async function testClientStreamingAndOtrDiscard() {
  let socket!: FakeWebSocket;
  const client = new TinyAsrStreamClient({
    url: 'ws://tinyasr:8000/v1/audio/stream',
    token: 'my-secret-token',
    mode: 'direct',
    language: 'vi',
    log: () => {},
    webSocketFactory: (url, protocols) => {
      socket = new FakeWebSocket(url, protocols);
      return socket as unknown as WebSocket;
    },
  });

  const events: LiveAsrEvent[] = [];
  client.onEvent((ev) => events.push(ev));

  client.startTurn('ch-0:1', 1_700_000_000_000);
  client.feed('ch-0:1', new Float32Array(320).fill(0.1), 1_700_000_000_000);
  assert.deepEqual(socket.protocols, ['tinyasr-ws-v1', 'bearer.my-secret-token']);
  assert.equal(socket.sent.length, 0); // queued until ready

  socket.receive({ type: 'ready', protocol: 'tinyasr-ws-v1' });
  // config + start + binary frame flushed
  assert.equal(socket.sent.length, 3);
  assert.deepEqual(JSON.parse(socket.sent[0] as string), { type: 'config', language: 'vi' });
  assert.equal(JSON.parse(socket.sent[1] as string).type, 'start');
  assert.ok(socket.sent[2] instanceof Uint8Array);

  socket.receive({
    type: 'partial',
    stream: 'ch-0:1',
    language: 'vi',
    text: 'Xin chào',
    words: [{ word: 'Xin', start: 0.1, end: 0.3, start_ms: 1_700_000_000_100, end_ms: 1_700_000_000_300 }],
    origin_ms: 1_700_000_000_000,
    end_ms: 1_700_000_000_300,
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'partial');

  const closePromise = client.closeTurn('ch-0:1');
  assert.deepEqual(JSON.parse(socket.sent[3] as string), { type: 'end', stream: 'ch-0:1' });
  socket.receive({
    type: 'final',
    stream: 'ch-0:1',
    language: 'vi',
    text: 'Xin chào mọi người.',
    words: [{ word: 'Xin', start: 0.1, end: 0.3, start_ms: 1_700_000_000_100, end_ms: 1_700_000_000_300 }],
    origin_ms: 1_700_000_000_000,
    end_ms: 1_700_000_000_900,
    replaced: true,
  });
  await closePromise;
  assert.equal(events[1].type, 'final');

  // Discard sends remote discard frame immediately
  client.discard();
  assert.deepEqual(JSON.parse(socket.sent[4] as string), { type: 'discard', stream: '*' });

  // P2-2: Unexpected socket drop emits an error event so sttFaults records outages loudly.
  socket.dispatchEvent(new Event('close'));
  assert.equal(events.some((e) => e.type === 'error' && e.code === 'connection_failed'), true);
  client.close();
}

async function testGmeetAndTeamsTrueStreamingBypassesHttpWindowing() {
  class MockLiveStream implements LiveAsrStream {
    readonly fed: Array<{ turn: string; samples: number; tsMs: number }> = [];
    readonly closedTurns: string[] = [];
    discarded = 0;
    private readonly handlers = new Set<(ev: LiveAsrEvent) => void>();
    onEvent(handler: (ev: LiveAsrEvent) => void): () => void {
      this.handlers.add(handler);
      return () => {
        this.handlers.delete(handler);
      };
    }
    emit(ev: LiveAsrEvent): void {
      for (const h of this.handlers) h(ev);
    }
    startTurn(): void {}
    feed(turn: string, pcm: Float32Array, captureMs: number): void {
      this.fed.push({ turn, samples: pcm.length, tsMs: captureMs });
    }
    closeTurn(turn: string): Promise<void> {
      this.closedTurns.push(turn);
      queueMicrotask(() => {
        this.emit({
          type: 'final',
          stream: turn,
          language: 'vi',
          text: 'Chốt sprint backlog hôm nay.',
          words: [
            { word: 'Chốt', start: 0.05, end: 0.25, start_ms: 1_700_000_000_050, end_ms: 1_700_000_000_250 },
            { word: 'sprint', start: 0.28, end: 0.55, start_ms: 1_700_000_000_280, end_ms: 1_700_000_000_550 },
          ],
          origin_ms: 1_700_000_000_000,
          end_ms: 1_700_000_000_550,
          replaced: true,
        });
      });
      return Promise.resolve();
    }
    discard(): void {
      this.discarded++;
    }
    close(): void {}
  }

  // 1) Google Meet true streaming: 0 HTTP transcribe() calls, real words[] on final, EOU -> voice hypothesis
  const gmeetLive = new MockLiveStream();
  let httpCalls = 0;
  const gmeetPublished: TranscriptSegment[] = [];
  const hypotheses: Array<{ text: string; final: boolean }> = [];
  const gmeetPipeline = createBotPipeline(
    { platform: 'google_meet', meeting_id: 1, connectionId: 'c1' } as any,
    { publish: async (seg) => { gmeetPublished.push(seg); } },
    {
      transcribe: async () => {
        httpCalls++;
        return { text: 'SHOULD NOT RUN', language: 'vi', duration: 0, segments: [] };
      },
      liveStream: gmeetLive,
      onHypothesis: (h) => hypotheses.push({ text: h.text, final: h.final }),
    },
  );
  const voicePcm = new Float32Array(1600).fill(0.15);
  gmeetPipeline.feedAudio(0, 'Quang', voicePcm, 1_700_000_000_000);
  assert.equal(gmeetLive.fed.length, 1);
  assert.equal(gmeetLive.fed[0].turn, 'ch-0:1');
  gmeetLive.emit({
    type: 'partial',
    stream: 'ch-0:1',
    language: 'vi',
    text: 'Chốt sprint',
    origin_ms: 1_700_000_000_000,
    end_ms: 1_700_000_000_300,
  });
  gmeetLive.emit({
    type: 'eou',
    stream: 'ch-0:1',
    language: 'vi',
    at: 0.4,
    at_ms: 1_700_000_000_400,
    p: 0.94,
  });
  await gmeetPipeline.stop();
  assert.equal(httpCalls, 0);
  assert.ok(hypotheses.some((h) => h.text === 'Chốt sprint' && h.final === true));
  const finalSeg = gmeetPublished.find((s) => s.completed === true);
  assert.ok(finalSeg);
  assert.equal(finalSeg.speaker, 'Quang');
  assert.equal(finalSeg.text, 'Chốt sprint backlog hôm nay.');
  assert.equal(finalSeg.words?.length, 2);

  // 2) Teams CSRC true streaming + Off-the-Record zero-leak gate
  const teamsRawLive = new MockLiveStream();
  const otr = new OffTheRecordGate({ sessionId: 's-otr' });
  const teamsLive = otr.wrapLiveAsrStream(teamsRawLive);
  const teamsPublished: TranscriptSegment[] = [];
  const teamsPipeline = otr.wrapPipeline(
    createBotPipeline(
      { platform: 'teams', meeting_id: 2, connectionId: 'c2' } as any,
      otr.wrapTranscriptSink({ publish: async (seg) => { teamsPublished.push(seg); } }),
      {
        transcribe: async () => {
          httpCalls++;
          return { text: 'SHOULD NOT RUN', language: 'vi', duration: 0, segments: [] };
        },
        liveStream: teamsLive,
      },
    ),
  );
  teamsPipeline.recordTransportEvent?.({ csrc: 42, active: true, tMs: 1_700_000_000_000 });
  teamsPipeline.recordHint('Lan', 1_700_000_000_000);
  teamsPipeline.feedMixedAudio(new Float32Array(1600).fill(0.15), 1_700_000_000_000);
  assert.equal(teamsRawLive.fed.length, 1);
  assert.equal(teamsRawLive.fed[0].turn, 'csrc-42:1');

  // Enter OTR -> discardBuffers must call discard(), new PCM must be zeroed & never reach liveStream, inbound events dropped
  otr.enter({ trigger: 'button' });
  teamsPipeline.discardBuffers?.();
  assert.equal(teamsRawLive.discarded, 1);
  const secretPcm = new Float32Array(320).fill(0.5);
  teamsPipeline.feedMixedAudio(secretPcm, 1_700_000_000_500);
  assert.equal(secretPcm.every((v) => v === 0), true);
  assert.equal(teamsRawLive.fed.length, 1); // unchanged
  teamsRawLive.emit({
    type: 'partial',
    stream: 'csrc-42:1',
    text: 'SECRET SALARY',
    origin_ms: 1_700_000_000_000,
    end_ms: 1_700_000_000_600,
  });
  assert.equal(teamsPublished.some((s) => s.text.includes('SECRET')), false);
  // Post-OTR resume must ignore delayed pre-OTR events for discarded turns
  otr.exit('button');
  teamsRawLive.emit({
    type: 'final',
    stream: 'csrc-42:1',
    text: 'STALE PRE-OTR SECRET',
    origin_ms: 1_700_000_000_000,
    end_ms: 1_700_000_000_700,
  });
  assert.equal(teamsPublished.some((s) => s.text.includes('STALE PRE-OTR')), false);
  assert.equal(httpCalls, 0);
  await teamsPipeline.stop();

  // 3) P1-2: Unvoiced frames between 1000ms and 1500ms must NOT rewind 200ms duplicate audio into liveStream
  const silenceTailLive = new MockLiveStream();
  const tailPipeline = createBotPipeline(
    { platform: 'google_meet', meeting_id: 3, connectionId: 'c3' } as any,
    { publish: async () => {} },
    { liveStream: silenceTailLive },
  );
  const t0 = 1_700_001_000_000;
  tailPipeline.feedAudio(0, 'Quang', new Float32Array(1600).fill(0.15), t0);
  // Silent frames at +1100ms and +1300ms (past ONSET_GAP=1000ms, below 1500ms close threshold)
  tailPipeline.feedAudio(0, 'Quang', new Float32Array(1600).fill(0), t0 + 1100);
  tailPipeline.feedAudio(0, 'Quang', new Float32Array(1600).fill(0), t0 + 1300);
  assert.equal(silenceTailLive.fed.length, 3);
  assert.equal(silenceTailLive.fed[1].samples, 1600);
  assert.equal(silenceTailLive.fed[2].samples, 1600);
  await tailPipeline.stop();

  // 4) P1-3: Teams CSRC turn auto-finalizes when CSRC stops and mixed audio advances > 1500ms (without waiting for stop())
  const idleTeamsLive = new MockLiveStream();
  const idleTeamsPublished: TranscriptSegment[] = [];
  const idleTeamsPipeline = createBotPipeline(
    { platform: 'teams', meeting_id: 4, connectionId: 'c4' } as any,
    { publish: async (seg) => { idleTeamsPublished.push(seg); } },
    { liveStream: idleTeamsLive },
  );
  const tt0 = 1_700_002_000_000;
  idleTeamsPipeline.recordTransportEvent?.({ csrc: 99, active: true, tMs: tt0 });
  idleTeamsPipeline.recordHint('Minh', tt0);
  idleTeamsPipeline.feedMixedAudio(new Float32Array(1600).fill(0.15), tt0);
  idleTeamsPipeline.recordTransportEvent?.({ csrc: 99, active: false, tMs: tt0 + 200 });
  // Advance mixed audio past 1500ms idle threshold -> turn auto-closes and emits final before stop()
  idleTeamsPipeline.feedMixedAudio(new Float32Array(1600).fill(0), tt0 + 2000);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(idleTeamsLive.closedTurns, ['csrc-99:1']);
  assert.equal(idleTeamsPublished.some((s) => s.completed === true && s.text.includes('Chốt sprint')), true);
  await idleTeamsPipeline.stop();

  // 5) Round-2 P1-A + P1-B + P1-C + P2-B: mid-turn WS drop promotes draft (never wipes),
  //    sttFaults records error loudly, 300s final rotates cleanly to ch-0:2, and start < end always.
  let wsCount = 0;
  let activeSock!: FakeWebSocket;
  const realClient = new TinyAsrStreamClient({
    url: 'ws://tinyasr:8000/v1/audio/stream',
    token: 'tok',
    mode: 'direct',
    log: () => {},
    webSocketFactory: (url, protocols) => {
      wsCount++;
      activeSock = new FakeWebSocket(url, protocols);
      return activeSock as unknown as WebSocket;
    },
  });
  const faults = createSttFaultReporter(() => {});
  const dropPublished: TranscriptSegment[] = [];
  const dropPipeline = createBotPipeline(
    { platform: 'google_meet', meeting_id: 5, connectionId: 'c5' } as any,
    { publish: async (seg) => { dropPublished.push(seg); } },
    { liveStream: realClient, onError: (e) => faults.record(e) },
  );
  const tDrop = 1_700_003_000_000;
  dropPipeline.feedAudio(0, 'Quang', new Float32Array(1600).fill(0.15), tDrop);
  activeSock.receive({ type: 'ready', protocol: 'tinyasr-ws-v1' });
  activeSock.receive({
    type: 'partial',
    stream: 'ch-0:1',
    language: 'vi',
    text: 'Giữ nguyên câu này khi rớt mạng.',
    origin_ms: tDrop,
    end_ms: tDrop, // exact equality tests P2-B start < end clamp
  });
  // Mid-turn WS drop -> sttFaults MUST record connection_failed (P1-B)
  activeSock.dispatchEvent(new Event('close'));
  assert.equal(faults.total(), 1);
  assert.equal(faults.report()?.reason, 'stt_degraded: connection_failed×1');
  // Stopping / closing turn must NOT open a second socket or retract draft — must promote lastText!
  await dropPipeline.stop();
  assert.equal(wsCount, 1);
  const promoted = dropPublished.find((s) => s.completed === true);
  assert.ok(promoted);
  assert.equal(promoted.text, 'Giữ nguyên câu này khi rớt mạng.');
  assert.ok(promoted.end > promoted.start);

  // P1-C: Server auto-final (e.g. 300s turn_limit) clears channel so next frame opens ch-0:2 cleanly
  const rotateLive = new MockLiveStream();
  const rotatePipeline = createBotPipeline(
    { platform: 'google_meet', meeting_id: 6, connectionId: 'c6' } as any,
    { publish: async () => {} },
    { liveStream: rotateLive },
  );
  const tRot = 1_700_004_000_000;
  rotatePipeline.feedAudio(0, 'Quang', new Float32Array(1600).fill(0.15), tRot);
  assert.equal(rotateLive.fed[0].turn, 'ch-0:1');
  rotateLive.emit({
    type: 'final',
    stream: 'ch-0:1',
    language: 'vi',
    text: 'Đoạn một xong ở mốc 300s.',
    origin_ms: tRot,
    end_ms: tRot + 1000,
  });
  rotatePipeline.feedAudio(0, 'Quang', new Float32Array(1600).fill(0.15), tRot + 1100);
  assert.equal(rotateLive.fed[1].turn, 'ch-0:2');
  // P2-4: turn_limit rotation signal must NOT pollute sttFaults
  const rotFaults = createSttFaultReporter(() => {});
  const rotErrPipeline = createBotPipeline(
    { platform: 'google_meet', meeting_id: 7, connectionId: 'c7' } as any,
    { publish: async () => {} },
    { liveStream: rotateLive, onError: (e) => rotFaults.record(e) },
  );
  rotateLive.emit({ type: 'error', stream: 'ch-0:2', code: 'turn_limit', detail: 'max duration' });
  assert.equal(rotFaults.total(), 0);
  await rotErrPipeline.stop();
  await rotatePipeline.stop();

  // 6) Round-3 P1-1: Teams CSRC monotonic turn key prevents Turn 1 releaseTurn from killing Turn 2!
  const multiTurnTeamsLive = new MockLiveStream();
  const multiTurnPublished: TranscriptSegment[] = [];
  const multiTurnPipeline = createBotPipeline(
    { platform: 'teams', meeting_id: 8, connectionId: 'c8' } as any,
    { publish: async (seg) => { multiTurnPublished.push(seg); } },
    { liveStream: multiTurnTeamsLive },
  );
  const tm0 = 1_700_005_000_000;
  multiTurnPipeline.recordTransportEvent?.({ csrc: 77, active: true, tMs: tm0 });
  multiTurnPipeline.recordHint('An', tm0);
  multiTurnPipeline.feedMixedAudio(new Float32Array(1600).fill(0.15), tm0);
  assert.equal(multiTurnTeamsLive.fed[0].turn, 'csrc-77:1');
  multiTurnPipeline.recordTransportEvent?.({ csrc: 77, active: false, tMs: tm0 + 200 });
  // Trigger idle close on Turn 1 (deletes tracks[77])
  multiTurnPipeline.feedMixedAudio(new Float32Array(1600).fill(0), tm0 + 2000);
  // Immediately start Turn 2 on SAME CSRC 77 BEFORE Turn 1 closeTurn microtask settles
  multiTurnPipeline.recordTransportEvent?.({ csrc: 77, active: true, tMs: tm0 + 2100 });
  multiTurnPipeline.feedMixedAudio(new Float32Array(1600).fill(0.15), tm0 + 2100);
  assert.equal(multiTurnTeamsLive.fed[1].turn, 'csrc-77:2');
  await new Promise((r) => setTimeout(r, 20));
  // Turn 2 must still publish cleanly after Turn 1's releaseTurn ran
  multiTurnTeamsLive.emit({
    type: 'partial',
    stream: 'csrc-77:2',
    language: 'vi',
    text: 'Lượt hai vẫn sống nguyên.',
    origin_ms: tm0 + 2100,
    end_ms: tm0 + 2600,
  });
  assert.equal(multiTurnPublished.some((s) => s.text === 'Lượt hai vẫn sống nguyên.'), true);
  await multiTurnPipeline.stop();

  // 7) Round-3 P1-2 + P2-2: Mid-turn WS drop promotes pre-drop draft immediately so continued speech
  //    opens ch-0:2 cleanly on reconnect, and WS close 1008 carries status=409 for clean teardown suppression.
  const sockets: FakeWebSocket[] = [];
  const reconnectClient = new TinyAsrStreamClient({
    url: 'ws://tinyasr:8000/v1/audio/stream',
    token: 'tok',
    mode: 'direct',
    log: () => {},
    webSocketFactory: (url, protocols) => {
      const s = new FakeWebSocket(url, protocols);
      sockets.push(s);
      return s as unknown as WebSocket;
    },
  });
  const teardownFaults: unknown[] = [];
  const reconnPublished: TranscriptSegment[] = [];
  const reconnPipeline = createBotPipeline(
    { platform: 'google_meet', meeting_id: 9, connectionId: 'c9' } as any,
    { publish: async (seg) => { reconnPublished.push(seg); } },
    { liveStream: reconnectClient, onError: (e) => teardownFaults.push(e) },
  );
  const tr0 = 1_700_006_000_000;
  reconnPipeline.feedAudio(0, 'Quang', new Float32Array(1600).fill(0.15), tr0);
  sockets[0].receive({ type: 'ready', protocol: 'tinyasr-ws-v1' });
  sockets[0].receive({
    type: 'partial',
    stream: 'ch-0:1',
    language: 'vi',
    text: 'Phần trước khi rớt mạng.',
    origin_ms: tr0,
    end_ms: tr0 + 500,
  });
  // Simulate LiveKit permit revoke close (code 1008) mid-turn
  const closeEv = new Event('close') as Event & { code: number };
  closeEv.code = 1008;
  sockets[0].dispatchEvent(closeEv);
  // Pre-drop draft MUST be promoted immediately AND chan cleared so next frame rotates to ch-0:2
  const firstConfirmed = reconnPublished.find((s) => s.completed === true && s.text === 'Phần trước khi rớt mạng.');
  assert.ok(firstConfirmed);
  assert.equal(isExpectedTeardownAudioClosedFault(teardownFaults[0], true), true);
  assert.equal(isExpectedTeardownAudioClosedFault(teardownFaults[0], false), false);
  // Continued speech right after drop must mint ch-0:2 (not overwrite ch-0:1)
  reconnPipeline.feedAudio(0, 'Quang', new Float32Array(1600).fill(0.15), tr0 + 600);
  // Clear backoff via close & verify no overwrite occurred
  assert.equal(reconnPublished.filter((s) => s.segment_id === firstConfirmed.segment_id && s.text === '').length, 0);
  await reconnPipeline.stop();

  // 8) Round-4 P2-1: WS drop while closeTurn() is in-flight waiting for `final` promotes immediately
  //    (0ms, never stalling 4000ms on waitForLiveFinal timeout).
  let inFlightSock!: FakeWebSocket;
  const inFlightClient = new TinyAsrStreamClient({
    url: 'ws://tinyasr:8000/v1/audio/stream',
    token: 'tok',
    mode: 'direct',
    log: () => {},
    webSocketFactory: (url, protocols) => {
      inFlightSock = new FakeWebSocket(url, protocols);
      return inFlightSock as unknown as WebSocket;
    },
  });
  const inFlightPublished: TranscriptSegment[] = [];
  const inFlightPipeline = createBotPipeline(
    { platform: 'google_meet', meeting_id: 10, connectionId: 'c10' } as any,
    { publish: async (seg) => { inFlightPublished.push(seg); } },
    { liveStream: inFlightClient },
  );
  const tif = 1_700_007_000_000;
  inFlightPipeline.feedAudio(0, 'Quang', new Float32Array(1600).fill(0.15), tif);
  inFlightSock.receive({ type: 'ready', protocol: 'tinyasr-ws-v1' });
  inFlightSock.receive({
    type: 'partial',
    stream: 'ch-0:1',
    language: 'vi',
    text: 'Đang chờ final thì rớt socket.',
    origin_ms: tif,
    end_ms: tif + 400,
  });
  const stopStarted = Date.now();
  const stopPromise = inFlightPipeline.stop();
  // Drop socket while `end` is in-flight before `final` arrives
  inFlightSock.dispatchEvent(new Event('close'));
  await stopPromise;
  assert.ok(Date.now() - stopStarted < 500, 'stop() must resolve immediately instead of waiting 4s');
  assert.equal(
    inFlightPublished.some((s) => s.completed === true && s.text === 'Đang chờ final thì rớt socket.'),
    true,
  );

  // 9) P1-1 (GMeet): requestEndpoint must NOT fabricate endMs over a stale truncated partial;
  //    instead it flushes closeTurn() immediately and delivers the complete final covering endMs.
  const epLive = new MockLiveStream();
  epLive.closeTurn = async (turn) => {
    epLive.closedTurns.push(turn);
    epLive.emit({
      type: 'final',
      stream: turn,
      language: 'vi',
      text: 'Tina ơi, tổng hợp cuộc họp này cho tôi.',
      origin_ms: 1_700_008_000_000,
      end_ms: 1_700_008_002_350, // 150ms before VAD silence end (2500ms)
    });
  };
  const epHyps: Array<{ text: string; final: boolean; endMs: number }> = [];
  const epPipeline = createBotPipeline(
    { platform: 'google_meet', meeting_id: 11, connectionId: 'c11' } as any,
    { publish: async () => {} },
    {
      liveStream: epLive,
      onHypothesis: (h) => epHyps.push({ text: h.text, final: h.final, endMs: h.endMs }),
    },
  );
  const tep = 1_700_008_000_000;
  for (const offset of [0, 500, 1000, 1500, 2000, 2400]) {
    epPipeline.feedAudio(0, 'Quang', new Float32Array(1600).fill(0.15), tep + offset);
  }
  // Partial lags behind VAD endMs=tep+2500 (only covers through +1800ms, missing tail words)
  epLive.emit({
    type: 'partial',
    stream: 'ch-0:1',
    language: 'vi',
    text: 'Tina ơi, tổng hợp cuộc họp',
    origin_ms: tep,
    end_ms: tep + 1800,
  });
  epPipeline.requestEndpoint?.(0, tep + 2500);
  // Must have flushed closeTurn instead of fabricating final=true on the truncated partial
  assert.deepEqual(epLive.closedTurns, ['ch-0:1']);
  assert.equal(epHyps.some((h) => h.final && h.text === 'Tina ơi, tổng hợp cuộc họp'), false);
  const fullFinalHyp = epHyps.find((h) => h.final && h.text === 'Tina ơi, tổng hợp cuộc họp này cho tôi.');
  assert.ok(fullFinalHyp, 'final hypothesis must carry complete untruncated question');
  assert.ok(fullFinalHyp.endMs >= tep + 2500, 'final hypothesis must cover VAD endpointMs');
  await epPipeline.stop();

  // 10) P1-3 (GMeet): Continuous monologue >= 18s skips commit split while speech is >350ms ahead,
  //     soft-splits once speech head is within <=350ms, and ch-0:2 skips 200ms onset rewind (no word dup).
  const splitLive = new MockLiveStream();
  const splitPublished: TranscriptSegment[] = [];
  const splitPipeline = createBotPipeline(
    { platform: 'google_meet', meeting_id: 12, connectionId: 'c12' } as any,
    { publish: async (seg) => { splitPublished.push(seg); } },
    { liveStream: splitLive },
  );
  const tsp = 1_700_009_000_000;
  // Feed continuous audio up to +19.5s (sample-contiguous frames)
  for (let off = 0; off <= 19_500; off += 500) {
    splitPipeline.feedAudio(0, 'Quang', new Float32Array(1600).fill(0.15), tsp + off);
  }
  // Commit lags 1.1s behind stream head (+18.5s vs +19.6s) -> must NOT chop mid-next-sentence!
  splitLive.emit({
    type: 'commit',
    stream: 'ch-0:1',
    language: 'vi',
    text: 'Câu cũ kết thúc sớm hơn đầu audio một giây.',
    origin_ms: tsp,
    end_ms: tsp + 18_500,
  });
  assert.deepEqual(splitLive.closedTurns, []);
  // Commit within <=350ms of stream head (+19.5s vs +19.6s) -> soft-splits cleanly
  splitLive.emit({
    type: 'commit',
    stream: 'ch-0:1',
    language: 'vi',
    text: 'Đoạn độc thoại kéo dài mười chín giây đã kết thúc một câu hoàn chỉnh.',
    origin_ms: tsp,
    end_ms: tsp + 19_500,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(splitLive.closedTurns, ['ch-0:1']);
  assert.equal(splitPublished.some((s) => s.completed === true && s.speaker_key === 'ch-0:1'), true);
  // Next continuous audio frame rotates to ch-0:2 WITHOUT 200ms rewind (1600 samples, not 4800!)
  splitPipeline.feedAudio(0, 'Quang', new Float32Array(1600).fill(0.15), tsp + 19_600);
  const postSplitFrame = splitLive.fed[splitLive.fed.length - 1];
  assert.equal(postSplitFrame.turn, 'ch-0:2');
  assert.equal(postSplitFrame.samples, 1600);
  await splitPipeline.stop();

  // 10b) Round-2 P1-2: Partial arriving after requestEndpoint (with prior eouEmitted=true) must
  //      NOT suppress the final=true voice hypothesis covering endpointMs.
  const raceLive = new MockLiveStream();
  let releaseRaceFinal!: () => void;
  raceLive.closeTurn = (turn) => {
    raceLive.closedTurns.push(turn);
    return new Promise<void>((resolve) => {
      releaseRaceFinal = () => {
        raceLive.emit({
          type: 'final',
          stream: turn,
          language: 'vi',
          text: 'Tina ơi tóm tắt',
          origin_ms: 1_700_009_500_000,
          end_ms: 1_700_009_502_000,
        });
        resolve();
      };
    });
  };
  const raceHyps: Array<{ text: string; final: boolean; endMs: number }> = [];
  const racePipeline = createBotPipeline(
    { platform: 'google_meet', meeting_id: 14, connectionId: 'c14' } as any,
    { publish: async () => {} },
    { liveStream: raceLive, onHypothesis: (h) => raceHyps.push({ text: h.text, final: h.final, endMs: h.endMs }) },
  );
  const trc = 1_700_009_500_000;
  for (const off of [0, 500, 1000, 1500, 2000]) {
    racePipeline.feedAudio(0, 'Quang', new Float32Array(1600).fill(0.15), trc + off);
  }
  raceLive.emit({ type: 'partial', stream: 'ch-0:1', language: 'vi', text: 'Tina ơi tóm tắt', origin_ms: trc, end_ms: trc + 1800 });
  raceLive.emit({ type: 'eou', stream: 'ch-0:1', language: 'vi', at: 1.8, at_ms: trc + 1800, p: 0.9 });
  racePipeline.requestEndpoint?.(0, trc + 2100);
  // In-flight partial arrives before final and pushes lastEndMs >= 2100 (final: false)
  raceLive.emit({ type: 'partial', stream: 'ch-0:1', language: 'vi', text: 'Tina ơi tóm tắt', origin_ms: trc, end_ms: trc + 2100 });
  releaseRaceFinal();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(raceHyps.some((h) => h.final && h.endMs >= trc + 2100), true);
  await racePipeline.stop();

  // 11) P1-1 + P1-3 (Teams CSRC): requestEndpoint flushes short/lagging live turn without truncating,
  //     and >= 18s monologue soft-splits on sentence-ending commit to csrc-55:2.
  const tSplitLive = new MockLiveStream();
  const tHyps: Array<{ text: string; final: boolean; endMs: number }> = [];
  const tSplitPipeline = createBotPipeline(
    { platform: 'teams', meeting_id: 13, connectionId: 'c13' } as any,
    { publish: async () => {} },
    {
      liveStream: tSplitLive,
      onHypothesis: (h) => tHyps.push({ text: h.text, final: h.final, endMs: h.endMs }),
    },
  );
  const ttm = 1_700_010_000_000;
  tSplitPipeline.recordTransportEvent?.({ csrc: 55, active: true, tMs: ttm });
  tSplitPipeline.recordHint('An', ttm);
  tSplitPipeline.feedMixedAudio(new Float32Array(1600).fill(0.15), ttm);
  tSplitPipeline.feedMixedAudio(new Float32Array(1600).fill(0.15), ttm + 500);
  tSplitPipeline.feedMixedAudio(new Float32Array(1600).fill(0.15), ttm + 1000);
  // Short turn with no partial yet (still in LID wait) -> requestEndpoint must flush closeTurn immediately
  tSplitPipeline.requestEndpoint?.(0, ttm + 1100);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(tSplitLive.closedTurns, ['csrc-55:1']);
  assert.equal(tHyps.some((h) => h.final && h.endMs >= ttm + 1100), true);
  // Next speech opens csrc-55:2 and soft-splits at >= 18s on sentence-ending commit
  tSplitPipeline.feedMixedAudio(new Float32Array(1600).fill(0.15), ttm + 1500);
  tSplitLive.emit({
    type: 'commit',
    stream: 'csrc-55:2',
    language: 'vi',
    text: 'Câu dài trên Teams đã vượt ngưỡng mười tám giây.',
    origin_ms: ttm + 1500,
    end_ms: ttm + 20_000,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(tSplitLive.closedTurns, ['csrc-55:1', 'csrc-55:2']);
  await tSplitPipeline.stop();
}

async function testTenantScopeFromMeetingTokenAndFrames(): Promise<void> {
  const { asrScopeFromMeetingToken } = await import('./tinyasr-stream.js');
  const { createHash } = await import('node:crypto');
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ meeting_id: 10, user_id: 42 })).toString('base64url');
  const token = `${header}.${payload}.sig`;
  const expected = `u-${createHash('sha256').update('42', 'utf8').digest('hex').slice(0, 16)}`;
  assert.equal(asrScopeFromMeetingToken(token), expected);
  assert.equal(asrScopeFromMeetingToken('not-a-jwt'), undefined);
  assert.equal(asrScopeFromMeetingToken(undefined), undefined);

  const fakeWs = new FakeWebSocket('ws://tinyasr:8000/v1/audio/stream', ['tinyasr-ws-v1']);
  const client = new TinyAsrStreamClient({
    url: 'ws://tinyasr:8000/v1/audio/stream',
    token: 'tok',
    mode: 'direct',
    language: 'auto',
    scope: expected,
    webSocketFactory: () => fakeWs as unknown as WebSocket,
  });
  client.startTurn('ch-0:1', 1_700_000_000_000);
  fakeWs.receive({ type: 'ready' });
  await new Promise((r) => setTimeout(r, 5));
  const parsed = fakeWs.sent.filter((s): s is string => typeof s === 'string').map((s) => JSON.parse(s));
  assert.equal(parsed.some((m) => m.type === 'config' && m.scope === expected), true);
  assert.equal(parsed.some((m) => m.type === 'start' && m.stream === 'ch-0:1' && m.scope === expected), true);
  client.close();
}

await testBinaryEncoding();
await testProbeCapabilities();
await testClientStreamingAndOtrDiscard();
await testGmeetAndTeamsTrueStreamingBypassesHttpWindowing();
await testTenantScopeFromMeetingTokenAndFrames();
console.log('tinyasr-stream tests passed');
