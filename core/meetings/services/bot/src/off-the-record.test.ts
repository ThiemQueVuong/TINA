import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  OffTheRecordGate,
  detectOffTheRecordCommand,
  formatRedactionMarker,
  type OffTheRecordReceipt,
  type OffTheRecordState,
} from './off-the-record.js';
import { voiceApi } from './meeting-voice.js';
import { wrapTranscribeWithTap, type CaptureSignalSink } from './telemetry.js';
import type { TranscriptSegment } from './contracts.js';
import type { BotPipeline } from './pipeline.js';
import type { BotRecordingSink } from './recording.js';
import type { TranscriptSink } from './ports.js';
import type { TeamsCaptionRecord } from './capture-bridge.js';

function makeSegment(id: string, text: string, extra: Partial<TranscriptSegment> = {}): TranscriptSegment {
  return {
    segment_id: id,
    speaker: 'Alice',
    speaker_key: 'ch-0:alice',
    text,
    start: 1700000000,
    end: 1700000002,
    completed: true,
    ...extra,
  };
}

test('detectOffTheRecordCommand recognizes VN and EN start commands and has no spoken-resume', () => {
  assert.equal(detectOffTheRecordCommand('TINA ơi, đoạn này off-the-record nhé')?.action, 'start');
  assert.equal(detectOffTheRecordCommand('TINA, đoạn này off-the-record')?.action, 'start');
  assert.equal(detectOffTheRecordCommand('TINA, tắt ghi đoạn này')?.action, 'start');
  assert.equal(detectOffTheRecordCommand('TINA, không ghi phần này')?.action, 'start');
  assert.equal(detectOffTheRecordCommand('Hey TINA, go off the record')?.action, 'start');
  assert.equal(detectOffTheRecordCommand('TINA, pause recording')?.action, 'start');

  // Exiting Off-the-Record is strictly out-of-band (UI button / API / watchdog), never spoken.
  assert.equal(detectOffTheRecordCommand('TINA ơi, ghi lại nhé'), null);
  assert.equal(detectOffTheRecordCommand('TINA, back on the record'), null);
  assert.equal(detectOffTheRecordCommand('Hey TINA, resume recording'), null);
  assert.equal(detectOffTheRecordCommand('Anh em nói về off-the-record trong luật báo chí'), null);
  assert.equal(detectOffTheRecordCommand(''), null);
});

test('OffTheRecordGate defaults to UTC markers and cuts audio, recording, and all telemetry sidecars including captureCaption', () => {
  let clock = Date.UTC(2026, 11, 26, 14, 22, 0);
  const published: TranscriptSegment[] = [];
  const receipts: OffTheRecordReceipt[] = [];
  // Intentionally omit `utcMarkers` to verify UTC is the default matching meeting-api.
  const gate = new OffTheRecordGate({
    now: () => clock,
    sessionId: 'sess-1',
    transcriptSink: { publish: async (seg) => { published.push(seg); } },
    onReceipt: (r) => receipts.push(r),
  });

  const fedPcm: number[] = [];
  const rawPipeline: BotPipeline = {
    start: async () => {},
    stop: async () => {},
    feedAudio: (_ch, _g, pcm) => { fedPcm.push(pcm.length); },
    feedMixedAudio: (pcm) => { fedPcm.push(pcm.length); },
    recordHint: () => {},
  };
  const uploadedChunks: Array<{ seq: number; isFinal: boolean; len: number }> = [];
  const rawRecording: BotRecordingSink = {
    chunk: (_k, seq, isFinal, _fmt, bytes) => { uploadedChunks.push({ seq, isFinal, len: bytes.length }); },
    close: async () => {},
  };
  const tapedFrames: number[] = [];
  const tapedCaptions: TeamsCaptionRecord[] = [];
  const tapedCsrc: number[] = [];
  const tapedObs: string[] = [];
  const rawTelemetry: CaptureSignalSink = {
    captureFrame: (f) => { tapedFrames.push(f.seq ?? -1); },
    captureCaption: (c) => { tapedCaptions.push(c); },
    captureCsrc: (r) => { tapedCsrc.push(r.csrc); },
    captureObservation: (o) => { tapedObs.push(o.source); },
  };

  const pipeline = gate.wrapPipeline(rawPipeline);
  const recording = gate.wrapRecordingSink(rawRecording);
  const telemetry = gate.wrapTelemetrySink(rawTelemetry);

  const caption = (t: number, text: string): TeamsCaptionRecord => ({
    type: 'caption',
    t,
    platform: 'teams',
    name: 'Priya Nair',
    text,
    stable: true,
    lane: 'mixed',
  });

  // Before off-the-record: frames, captions, CSRC, and observations flow normally
  pipeline.feedMixedAudio(new Float32Array([0.5, -0.5]), clock);
  recording.chunk('k', 0, false, 'webm', new Uint8Array([1, 2, 3]));
  telemetry.captureFrame({ seq: 0, ts: clock, speakerIndex: 0, pcm: 'AAAA', pcm_len: 2, rms: 0.5, lane: 'mixed' });
  telemetry.captureCaption?.(caption(clock, 'public agenda item'));
  telemetry.captureCsrc?.({ type: 'csrc', t: clock, csrc: 101, active: true, lane: 'mixed' });
  telemetry.captureObservation?.({ type: 'observation', t: clock, source: 'teams-captions', lane: 'mixed', observation: { ok: true } });
  assert.equal(fedPcm.length, 1);
  assert.equal(uploadedChunks.length, 1);
  assert.equal(tapedFrames.length, 1);
  assert.equal(tapedCaptions.length, 1);
  assert.equal(tapedCsrc.length, 1);
  assert.equal(tapedObs.length, 1);

  // Enter off-the-record: ZERO frames/chunks/captions/tape lines pass; buffers zero-filled in RAM
  gate.enter({ trigger: 'voice' });
  const secretPcm = new Float32Array([0.8, -0.7, 0.4]);
  const secretChunk = new Uint8Array([9, 8, 7]);
  const secretFinalChunk = new Uint8Array([4, 5]);
  pipeline.feedMixedAudio(secretPcm, clock + 1000);
  recording.chunk('k', 1, false, 'webm', secretChunk);
  recording.chunk('k', 2, true, 'webm', secretFinalChunk);
  telemetry.captureFrame({ seq: 1, ts: clock + 1000, speakerIndex: 0, pcm: 'SECRET', pcm_len: 3, rms: 0.8, lane: 'mixed' });
  telemetry.captureCaption?.(caption(clock + 1000, 'secret executive compensation'));
  telemetry.captureCsrc?.({ type: 'csrc', t: clock + 1000, csrc: 202, active: true, lane: 'mixed' });
  telemetry.captureObservation?.({ type: 'observation', t: clock + 1000, source: 'teams-captions', lane: 'mixed', observation: { secret: true } });

  assert.equal(fedPcm.length, 1, 'audio must never reach STT pipeline while off-the-record');
  assert.equal(uploadedChunks.length, 2, 'non-final chunk dropped; non-empty final converted to empty completion marker');
  assert.deepEqual(uploadedChunks[1], { seq: 2, isFinal: true, len: 0 });
  assert.equal(tapedFrames.length, 1, 'captured-signal tape must stay silent while off-the-record');
  assert.equal(tapedCaptions.length, 1, 'Teams captions must be dropped in RAM while off-the-record');
  assert.equal(tapedCsrc.length, 1, 'CSRC records must be dropped while off-the-record');
  assert.equal(tapedObs.length, 1, 'observations must be dropped while off-the-record');
  assert.deepEqual([...secretPcm], [0, 0, 0], 'PCM buffer must be zeroed in RAM');
  assert.deepEqual([...secretChunk], [0, 0, 0], 'recording chunk buffer must be zeroed in RAM');
  assert.deepEqual([...secretFinalChunk], [0, 0], 'non-empty final chunk buffer must be zeroed in RAM');

  // Exit after 3 minutes -> transparent UTC receipt + single marker
  clock = Date.UTC(2026, 11, 26, 14, 25, 0);
  const receipt = gate.exit('button');
  assert.ok(receipt);
  assert.equal(receipt.marker, '[14:22–14:25 · Redacted off-the-record]');
  assert.equal(receipt.dropped_audio_frames, 1);
  assert.equal(receipt.dropped_recording_chunks, 2);
  assert.equal(receipt.dropped_telemetry_frames, 4);
  assert.match(receipt.sha256_receipt, /^[0-9a-f]{64}$/);
  assert.equal(receipts.length, 1);
  assert.equal(published.length, 1);
  assert.equal(published[0].text, formatRedactionMarker(Date.UTC(2026, 11, 26, 14, 22, 0), clock));

  // After exit: audio and Teams captions resume cleanly
  pipeline.feedMixedAudio(new Float32Array([0.2, 0.3]), clock + 1000);
  telemetry.captureCaption?.(caption(clock + 1000, 'back to public notes'));
  assert.equal(fedPcm.length, 2);
  assert.equal(tapedCaptions.length, 2);
  assert.equal(tapedCaptions[1].text, 'back to public notes');
});

test('wrapTranscriptSink drops OTR segments and spoken trigger phrases while publishing UTC tombstone on exit', async () => {
  let clock = Date.UTC(2026, 11, 26, 9, 5, 0);
  const published: TranscriptSegment[] = [];
  const retracted: string[][] = [];
  let flushed = 0;

  const rawSink: TranscriptSink = {
    async publish(seg) { published.push(seg); },
    async retract(ids) { retracted.push(ids); },
    async flush() { flushed++; },
  };

  let gate!: OffTheRecordGate;
  const wrappedSinkRef: TranscriptSink = {
    publish: (seg) => gatedSink.publish(seg),
  };
  gate = new OffTheRecordGate({
    now: () => clock,
    sessionId: 'sess-tx',
    transcriptSink: wrappedSinkRef,
  });
  const gatedSink = gate.wrapTranscriptSink(rawSink);

  // Normal pre-OTR segment passes
  await gatedSink.publish(makeSegment('seg-1', 'Let us review Q4 milestones'));
  assert.equal(published.length, 1);

  // Spoken OTR command itself is dropped even before enter() flips active=true
  await gatedSink.publish(makeSegment('seg-trigger-vn', 'TINA ơi, đoạn này off-the-record nhé'));
  await gatedSink.publish(makeSegment('seg-trigger-en', 'Hey TINA, go off the record'));
  assert.equal(published.length, 1, 'spoken OTR trigger commands must never leak into transcript');

  // While OTR is active, in-flight audio/chat segments are dropped; retract & flush still forward
  gate.enter({ trigger: 'voice' });
  await gatedSink.publish(makeSegment('seg-secret-audio', 'private acquisition offer'));
  await gatedSink.publish(makeSegment('seg-secret-chat', 'private chat note', { source: 'chat' }));
  await gatedSink.retract?.(['seg-draft-old']);
  await gatedSink.flush?.();
  assert.equal(published.length, 1, 'in-flight segments must be dropped while OTR is active');
  assert.deepEqual(retracted, [['seg-draft-old']]);
  assert.equal(flushed, 1);

  // On exit, the gate publishes its canonical UTC tombstone even through wrappedSinkRef
  clock = Date.UTC(2026, 11, 26, 9, 12, 0);
  const receipt = gate.exit('button');
  await new Promise((r) => setImmediate(r));
  assert.ok(receipt);
  assert.equal(published.length, 2);
  assert.equal(published[1].speaker_key, 'system:off-the-record');
  assert.equal(published[1].text, '[09:05–09:12 · Redacted off-the-record]');

  // After exit, normal publishing resumes
  await gatedSink.publish(makeSegment('seg-after', 'Next topic: deployment schedule'));
  assert.equal(published.length, 3);
  assert.equal(published[2].text, 'Next topic: deployment schedule');
});

test('wrapTranscribe + wrapTranscribeWithTap suppress in-flight STT completions and .stt.jsonl writes during OTR', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tina-otr-stt-'));
  const sessionPath = join(dir, 'sess.captured-signal.jsonl');
  const sttTapPath = join(dir, 'sess.stt.jsonl');

  try {
    const gate = new OffTheRecordGate({ sessionId: 'sess-stt' });
    let resolveInFlight!: (res: { text: string; language: string; duration: number; segments: unknown[] }) => void;
    let rejectInFlight!: (err: Error) => void;
    let calls = 0;

    const rawTranscribe = async (_pcm: Float32Array, _prompt?: string) => {
      calls++;
      if (calls === 1) {
        return { text: 'public opening line', language: 'en', duration: 1.5, segments: [{ text: 'public opening line' }] };
      }
      if (calls === 2) {
        return new Promise<{ text: string; language: string; duration: number; segments: unknown[] }>((resolve) => {
          resolveInFlight = resolve;
        });
      }
      if (calls === 3) {
        return new Promise<{ text: string; language: string; duration: number; segments: unknown[] }>((_resolve, reject) => {
          rejectInFlight = reject;
        });
      }
      return { text: 'resumed public discussion', language: 'en', duration: 1.1, segments: [{ text: 'resumed public discussion' }] };
    };

    const tapped = wrapTranscribeWithTap(rawTranscribe, sessionPath, () => {}, () => gate.isActive());
    const gatedTranscribe = gate.wrapTranscribe(tapped);

    // 1) Normal pre-OTR call succeeds and lands in .stt.jsonl
    const before = await gatedTranscribe(new Float32Array([0.1, 0.2]));
    assert.equal(before.text, 'public opening line');
    assert.equal(calls, 1);

    // 2) In-flight STT call when OTR activates mid-request
    const inFlightPromise = gatedTranscribe(new Float32Array([0.3, 0.4]));
    assert.equal(calls, 2);
    gate.enter({ trigger: 'voice' });
    resolveInFlight({ text: 'secret merger price 42M', language: 'en', duration: 2.3, segments: [{ text: 'secret merger price 42M' }] });
    const inFlightResult = await inFlightPromise;
    assert.equal(inFlightResult.text, '', 'in-flight STT text must be suppressed when OTR activates before resolution');
    assert.deepEqual(inFlightResult.segments, []);
    assert.equal(inFlightResult.duration, 0);

    // 3) New STT call attempted while OTR is active: zeroed PCM, underlying STT never invoked
    const activePcm = new Float32Array([0.9, -0.8, 0.7]);
    const blocked = await gatedTranscribe(activePcm);
    assert.equal(calls, 2, 'underlying STT must not be called while OTR is active');
    assert.deepEqual([...activePcm], [0, 0, 0], 'PCM buffer must be zeroed in RAM');
    assert.equal(blocked.text, '');

    // 4) Exit OTR, start another call, re-enter OTR while in flight and reject -> suppressed cleanly
    gate.exit('button');
    const inFlightErrPromise = gatedTranscribe(new Float32Array([0.2, 0.1]));
    assert.equal(calls, 3);
    gate.enter({ trigger: 'button' });
    rejectInFlight(new Error('transient whisper error'));
    const suppressedErrResult = await inFlightErrPromise;
    assert.equal(suppressedErrResult.text, '');

    // 5) Exit OTR -> STT and tap resume normally
    gate.exit('button');
    const after = await gatedTranscribe(new Float32Array([0.4, 0.5]));
    assert.equal(after.text, 'resumed public discussion');
    assert.equal(calls, 4);

    // Flush async appendFile writes and verify .stt.jsonl contains ZERO redacted text
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(existsSync(sttTapPath));
    const lines = readFileSync(sttTapPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2, `expected only pre-OTR and post-OTR lines, got ${JSON.stringify(lines)}`);
    assert.equal(lines[0].text, 'public opening line');
    assert.equal(lines[1].text, 'resumed public discussion');
    assert.ok(!JSON.stringify(lines).includes('secret merger price'));
    assert.ok(!JSON.stringify(lines).includes('transient whisper error'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('onStateChange + onReceipt fire with exact sync fields and wrapPipeline.stop() closes OTR cleanly after inner.stop()', async () => {
  let clock = Date.UTC(2026, 11, 26, 16, 0, 0);
  const states: OffTheRecordState[] = [];
  const receipts: OffTheRecordReceipt[] = [];
  const published: TranscriptSegment[] = [];

  const gate = new OffTheRecordGate({
    now: () => clock,
    sessionId: 'sess-sync',
    transcriptSink: { publish: async (seg) => { published.push(seg); } },
    onStateChange: (s) => states.push(s),
    onReceipt: (r) => receipts.push(r),
  });

  // Enter via voice trigger
  const entered = gate.enter({ trigger: 'voice', maxDurationMs: 120_000 });
  assert.equal(entered.active, true);
  assert.equal(states.length, 1);
  assert.equal(states[0].active, true);
  assert.equal(states[0].redaction_id, entered.redaction_id);
  assert.equal(states[0].started_at_ms, clock);
  assert.equal(states[0].expires_at_ms, clock + 120_000);
  assert.equal(states[0].trigger, 'voice');
  assert.deepEqual(states[0].receipts, []);

  // Re-entering while active is a no-op (no duplicate state event)
  gate.enter({ trigger: 'button' });
  assert.equal(states.length, 1);

  // Stop pipeline while OTR is still active: inner.stop() must still see active=true, then teardown exits
  let activeDuringInnerStop: boolean | undefined;
  const pipeline = gate.wrapPipeline({
    start: async () => {},
    stop: async () => {
      activeDuringInnerStop = gate.isActive();
    },
    feedAudio: () => {},
    feedMixedAudio: () => {},
    recordHint: () => {},
  });

  clock = Date.UTC(2026, 11, 26, 16, 1, 30);
  await pipeline.stop();

  assert.equal(activeDuringInnerStop, true, 'OTR must stay active while inner.stop() flushes buffers');
  assert.equal(gate.isActive(), false);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].redaction_id, entered.redaction_id);
  assert.equal(receipts[0].trigger, 'voice');
  assert.equal(receipts[0].resume_trigger, 'teardown');
  assert.equal(receipts[0].start_ms, Date.UTC(2026, 11, 26, 16, 0, 0));
  assert.equal(receipts[0].end_ms, Date.UTC(2026, 11, 26, 16, 1, 30));
  assert.equal(receipts[0].marker, '[16:00–16:01 · Redacted off-the-record]');

  assert.equal(states.length, 2);
  assert.equal(states[1].active, false);
  assert.equal(states[1].redaction_id, undefined);
  assert.equal(states[1].receipts.length, 1);
  assert.equal(states[1].receipts[0].sha256_receipt, receipts[0].sha256_receipt);
  assert.equal(published.length, 1);
  assert.equal(published[0].text, '[16:00–16:01 · Redacted off-the-record]');
});

test('voiceApi.reportOffTheRecord posts authenticated JSON to /off-the-record and is best-effort on faults', async () => {
  const requests: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  const api = voiceApi('http://core.test/bots/voice/42/sess-9', 'bot-secret-token', async (url, init) => {
    const headers = init?.headers as Record<string, string> | undefined;
    requests.push({
      url: String(url),
      method: init?.method ?? 'GET',
      auth: headers?.Authorization ?? null,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return Response.json({ accepted: true });
  });

  const receipt: OffTheRecordReceipt = {
    redaction_id: 'red-1',
    start_ms: 1700000000000,
    end_ms: 1700000060000,
    trigger: 'voice',
    resume_trigger: 'button',
    marker: '[22:13–22:14 · Redacted off-the-record]',
    dropped_audio_frames: 12,
    dropped_recording_chunks: 3,
    dropped_telemetry_frames: 15,
    sha256_receipt: 'a'.repeat(64),
  };

  await api.reportOffTheRecord!({
    active: true,
    redaction_id: 'red-1',
    started_at_ms: 1700000000000,
    expires_at_ms: 1700000300000,
    trigger: 'voice',
    receipt: null,
  });
  await api.reportOffTheRecord!({
    active: false,
    redaction_id: 'red-1',
    started_at_ms: 1700000000000,
    expires_at_ms: null,
    trigger: 'button',
    receipt,
  });

  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, 'http://core.test/bots/voice/42/sess-9/off-the-record');
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].auth, 'Bearer bot-secret-token');
  assert.deepEqual(requests[0].body, {
    active: true,
    redaction_id: 'red-1',
    started_at_ms: 1700000000000,
    expires_at_ms: 1700000300000,
    trigger: 'voice',
    receipt: null,
  });
  assert.deepEqual(requests[1].body, {
    active: false,
    redaction_id: 'red-1',
    started_at_ms: 1700000000000,
    expires_at_ms: null,
    trigger: 'button',
    receipt,
  });

  // Best-effort: HTTP 503 and network errors must never throw out of reportOffTheRecord
  const failingHttp = voiceApi('http://core.test/bots/voice/42/sess-9/', 'tok', async () => new Response('down', { status: 503 }));
  await assert.doesNotReject(() => failingHttp.reportOffTheRecord!({ active: true }));
  const failingNet = voiceApi('http://core.test/bots/voice/42/sess-9', 'tok', async () => { throw new Error('ECONNREFUSED'); });
  await assert.doesNotReject(() => failingNet.reportOffTheRecord!({ active: false }));
});

test('parseAct validates redaction_id on off_the_record and OffTheRecordGate preserves server redaction_id', async () => {
  const { parseAct } = await import('./contracts.js');
  const valid = parseAct({ action: 'off_the_record', active: true, redaction_id: 'srv-red-42', max_duration_ms: 60_000 });
  assert.ok(valid && valid.action === 'off_the_record' && valid.redaction_id === 'srv-red-42');
  assert.equal(parseAct({ action: 'off_the_record', active: true, redaction_id: '' }), null);
  assert.equal(parseAct({ action: 'off_the_record', active: true, redaction_id: 'x'.repeat(129) }), null);

  let clock = 1_700_000_000_000;
  const gate = new OffTheRecordGate({ now: () => clock });
  const entered = gate.enter({ trigger: 'button', redactionId: 'srv-red-42' });
  assert.equal(entered.redaction_id, 'srv-red-42');
  clock += 30_000;
  const receipt = gate.exit('button');
  assert.ok(receipt);
  assert.equal(receipt.redaction_id, 'srv-red-42');
});

test('OffTheRecordGate extends duration while active and preserves audio-free WebM EBML header on chunk 0 drop', () => {
  let clock = Date.UTC(2026, 11, 26, 10, 0, 0);
  const gate = new OffTheRecordGate({ now: () => clock, sessionId: 'sess-webm' });

  // 1. Entering while already active with a longer maxDurationMs extends expires_at_ms without resetting started_at_ms
  const s1 = gate.enter({ trigger: 'button', maxDurationMs: 60_000 });
  const initialStart = s1.started_at_ms!;
  assert.equal(s1.expires_at_ms, initialStart + 60_000);
  clock += 30_000;
  const s2 = gate.enter({ trigger: 'button', maxDurationMs: 120_000 });
  assert.equal(s2.started_at_ms, initialStart);
  assert.equal(s2.expires_at_ms, clock + 120_000);

  // 2. If chunk 0 (WebM EBML header + secret audio Cluster) arrives during OTR:
  //    - chunk 0 audio is zeroed in RAM and NOT uploaded,
  //    - ONLY the audio-free EBML header bytes strictly before Cluster 1F 43 B6 75 are prepended to post-OTR chunk 1!
  const uploaded: Array<{ seq: number; bytes: number[] }> = [];
  const rawRec: BotRecordingSink = {
    chunk: (_k, seq, _isFinal, _fmt, bytes) => { uploaded.push({ seq, bytes: [...bytes] }); },
    close: async () => {},
  };
  const rec = gate.wrapRecordingSink(rawRec);

  const ebmlHeader = [0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03];
  const secretCluster = [0x1f, 0x43, 0xb6, 0x75, 0xde, 0xad, 0xbe, 0xef];
  const chunk0 = new Uint8Array([...ebmlHeader, ...secretCluster]);
  rec.chunk('k', 0, false, 'webm', chunk0);
  assert.equal(uploaded.length, 0, 'OTR chunk 0 must never upload');
  assert.ok(chunk0.every((b) => b === 0), 'OTR chunk 0 buffer must be zeroed in RAM');

  // Exit OTR and emit post-OTR cluster-only chunk 1
  clock += 10_000;
  gate.exit('button');
  const postOtrCluster = new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0xaa, 0xbb]);
  rec.chunk('k', 1, false, 'webm', postOtrCluster);
  assert.equal(uploaded.length, 1);
  assert.deepEqual(uploaded[0].bytes, [...ebmlHeader, 0x1f, 0x43, 0xb6, 0x75, 0xaa, 0xbb]);
  // Verify NONE of the secret audio bytes (0xde, 0xad, 0xbe, 0xef) appear in the surviving chunk!
  assert.equal(uploaded[0].bytes.includes(0xde), false);
});

test('NoiseSuppressor.discardPending and OffTheRecordGate.wrapStreamingAudio drop & zero in-flight audio on OTR entry', async () => {
  const { NoiseSuppressor } = await import('./noise-suppression.js');

  let workerCloseCount = 0;
  let workerSpawnCount = 0;
  let emitWorkerEvent: ((v: { ready?: boolean; seq?: number; audio?: string }) => void) | undefined;
  const ns = new NoiseSuppressor((onEvent) => {
    workerSpawnCount++;
    emitWorkerEvent = onEvent;
    return {
      send: () => true,
      close: () => { workerCloseCount++; },
    };
  });
  ns.setEnabled(true);

  const delivered: Float32Array[] = [];
  const inFlightPcm = new Float32Array([0.75, -0.5, 0.25, -0.125]);
  ns.feed({ channel: 1, pcm: inFlightPcm, stamp: 1000 }, (pcm) => delivered.push(pcm));
  assert.equal(workerSpawnCount, 1);

  // Entering OTR calls discardPending(): worker closes, in-flight PCM is zero-filled, ZERO frames delivered!
  ns.discardPending();
  assert.equal(workerCloseCount, 1);
  assert.equal(delivered.length, 0);
  assert.ok(inFlightPcm.every((v) => v === 0), 'in-flight NoiseSuppressor PCM must be zero-filled on OTR');

  // Stale worker reply after discardPending() is ignored (generation mismatch)
  emitWorkerEvent?.({ seq: 1, audio: Buffer.from(new Float32Array([1, 1, 1, 1]).buffer).toString('base64') });
  assert.equal(delivered.length, 0);

  // After OTR exits, next feed() lazily spawns a fresh worker cleanly
  ns.feed({ channel: 1, pcm: new Float32Array([0.1, 0.2]), stamp: 2000 }, (pcm) => delivered.push(pcm));
  assert.equal(workerSpawnCount, 2);
  await ns.close();

  // wrapStreamingAudio drops & zero-fills PCM and suppresses closeTurn/requestWindow during OTR
  const gate = new OffTheRecordGate();
  const fed: number[] = [];
  let closedTurns = 0;
  let windowCalls = 0;
  let discards = 0;
  const rawStream = {
    feed: (_stream: string, pcm: Float32Array) => { fed.push(pcm.length); },
    closeTurn: () => { closedTurns++; },
    close: () => {},
    discard: () => { discards++; },
    requestWindow: async () => { windowCalls++; return new Response('ok'); },
  };
  const wrapped = gate.wrapStreamingAudio(rawStream);

  gate.enter({ trigger: 'button' });
  wrapped.discard?.();
  const secretPcm = new Float32Array([0.9, -0.8, 0.7]);
  wrapped.feed('ch1', secretPcm, 1000);
  wrapped.closeTurn('ch1');
  const winRes = await wrapped.requestWindow?.({} as any);
  assert.equal(discards, 1);
  assert.equal(fed.length, 0);
  assert.equal(closedTurns, 0);
  assert.equal(windowCalls, 0);
  assert.equal(winRes, undefined);
  assert.ok(secretPcm.every((v) => v === 0), 'streaming STT PCM must be zeroed during OTR');

  gate.exit('button');
  wrapped.feed('ch1', new Float32Array([0.2, 0.3]), 2000);
  wrapped.closeTurn('ch1');
  const afterWin = await wrapped.requestWindow?.({} as any);
  assert.equal(fed.length, 1);
  assert.equal(closedTurns, 1);
  assert.equal(windowCalls, 1);
  assert.ok(afterWin instanceof Response);
});

test('SpeakerStreamManager.clearBuffers and MeetingVoice.discardPending zero buffered PCM on OTR entry', async () => {
  const { SpeakerStreamManager } = await import('@tina/gmeet-pipeline');
  const { MeetingVoice } = await import('./meeting-voice.js');
  const { NoiseSuppressor } = await import('./noise-suppression.js');

  const mgr = new SpeakerStreamManager({ minAudioDuration: 1, submitInterval: 60 });
  const confirmed: string[] = [];
  mgr.onSegmentConfirmed = (_id, _name, text) => { confirmed.push(text); };
  mgr.addSpeaker('spk-1', 'Alice');
  const secret = new Float32Array(16000).fill(0.5);
  mgr.feedAudio('spk-1', secret, Date.now());
  // Discard all buffered PCM immediately on OTR entry (zero-fills chunks and bumps generation)
  mgr.clearBuffers();
  // Even if an earlier in-flight ASR result arrives after clearBuffers(), generation mismatch rejects it
  mgr.handleTranscriptionResult('spk-1', 'Secret post-trigger speech');
  assert.equal(confirmed.length, 0);
  mgr.removeAll();

  // MeetingVoice.discardPending() delegates to its internal NoiseSuppressor (CPU default path)
  let closed = 0;
  const ns = new NoiseSuppressor(() => ({ send: () => true, close: () => { closed++; } }));
  ns.setEnabled(true);
  const voice = new MeetingVoice(
    { config: async () => ({ enabled: false, ready: false, revision: 0 }), answer: async () => ({ text: '' }), state: async () => {} },
    { speak: async () => 'completed', stop: async () => {} },
    { report: async () => {} },
    undefined,
    () => {},
    async () => true,
    () => {},
    undefined,
    undefined,
    ns,
  );
  const pcm = new Float32Array([0.6, -0.4, 0.3, -0.2]);
  voice.processAudio({ channel: 0, pcm, stamp: 1000 }, () => {});
  voice.discardPending();
  assert.equal(closed, 1);
  assert.ok(pcm.every((v) => v === 0));
  await voice.stop();
});

