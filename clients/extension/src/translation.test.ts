import assert from 'node:assert/strict';
import { watchTranslation, translationSegments, parseTranscriptLanguage, prioritizeSegmentIds, type TranslationGroup, type TranslationSnapshot } from './translation';
const gateway = 'http://127.0.0.1:18056';
const connection = { botGatewayUrl: gateway, account: { id: '7', email: 'fixture@example.test',
  key: 'a'.repeat(43), gateway, terminal: 'http://127.0.0.1:23000' } };
(globalThis as any).chrome = { runtime: { sendMessage: async () => ({ ok: true, token: 'tina-test-only' }) } };


const source = [{ segment_id: 'a', text: 'Mục tiêu', absolute_start_time: '2026-11-03T08:00:00Z', absolute_end_time: '2026-11-03T08:00:01Z' },
  { segment_id: 'b', text: 'là tối ưu mô hình.', absolute_start_time: '2026-11-03T08:00:01Z', absolute_end_time: '2026-11-03T08:00:02Z' }];
const phrase: TranslationGroup = { group_id: 'phrase:a', members: source.map(row => ({ segment_id: row.segment_id, source_text: row.text })),
  source_text: 'Mục tiêu là tối ưu mô hình.', translated_text: 'The goal is to optimize the model.', ready: true,
  speaker_id: 'nam', speaker_name: 'Nam', start_ms: Date.parse(source[0].absolute_start_time), end_ms: Date.parse(source[1].absolute_end_time) };
const projected = translationSegments(source, [phrase]);
assert.equal(projected.length, 1);
assert.equal(projected[0].text, phrase.source_text);
assert.equal(projected[0].translation?.text, phrase.translated_text);
assert.deepEqual(projected[0].translation?.sourceIds, ['a', 'b']);
assert.equal(projected[0].absolute_end_time, '2026-11-03T08:00:02.000Z');
assert.equal(translationSegments([source[0], { ...source[1], text: 'Đã sửa.' }], [phrase]).some(s => s.translation), false);
assert.equal(translationSegments(source, [{ ...phrase, ready: false, translated_text: null }])[0].translation?.ready, false);
assert.equal(translationSegments(source.map(s => ({ ...s, revision: 1 })), [
  { ...phrase, members: phrase.members.map(m => ({ ...m, revision: 0 })) },
]).some(s => s.translation), false);
assert.equal(translationSegments(source, [{ ...phrase, status: 'retrying', translated_text: null }])[0].translation?.status, 'retrying');

const calls: { url: string; init: RequestInit }[] = [];
const original = globalThis.fetch;
let completed = false;
globalThis.fetch = async (input, init = {}) => {
  calls.push({ url: String(input), init });
  if (init.method === 'POST') completed = true;
  return Response.json({ version: 'meeting-translation.v2', meeting_id: 6, status: completed ? 'complete' : 'pending', total: 1,
    completed: Number(completed), retry_after: 0, groups: [{ ...phrase, translated_text: completed ? phrase.translated_text : null }] });
};
try {
  let done!: () => void;
  const finished = new Promise<void>(resolve => { done = resolve; });
  const stop = watchTranslation(connection, 6,
    state => { if (state.completed) done(); }, () => assert.fail('Unexpected translation error'));
  await finished;
  stop();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, 'http://127.0.0.1:18056/agent/meeting-translations/6');
  assert.equal(calls[1].init.credentials, 'omit');
  assert.equal(calls[1].init.redirect, 'error');
  assert.equal((calls[1].init.headers as Record<string, string>)['Authorization'], 'Bearer tina-test-only');
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), { retry: false, segment_ids: [] });
  console.log('translation shared-cache client passed');
} finally { globalThis.fetch = original; }

// Observe one complete polling tick without waiting for the three-second interval.
const partial: TranslationSnapshot = { version: 'meeting-translation.v2', meeting_id: 6,
  status: 'pending', total: 2, completed: 0, retry_after: 0, can_advance: true, groups: [
    { ...phrase, status: 'retrying', translated_text: null, retry_after: 15 },
    { ...phrase, group_id: 'phrase:new', status: 'pending', translated_text: null },
  ] };
for (const [state, retry, posts] of [
  [partial, false, 1],
  [{ ...partial, status: 'paused', retry_after: 300, can_advance: false,
     groups: [{ ...partial.groups[0], status: 'failed' }] }, false, 0],
  [{ ...partial, status: 'paused', retry_after: 300, can_advance: false,
     groups: [{ ...partial.groups[0], status: 'failed' }] }, true, 1],
  [{ ...partial, status: 'paused', retry_after: 60, can_advance: false, service_error: 'rate_limit' }, false, 0],
] as [TranslationSnapshot, boolean, number][]) {
  const requests: RequestInit[] = [];
  globalThis.fetch = async (_input, init = {}) => {
    requests.push(init);
    return Response.json(state);
  };
  const stop = watchTranslation(connection, 6,
    () => {}, () => assert.fail('Unexpected translation error'), retry);
  try {
    await new Promise(resolve => setTimeout(resolve, 0));
    const sent = requests.filter(r => r.method === 'POST');
    assert.equal(sent.length, posts);
    if (posts) assert.equal(JSON.parse(String(sent[0].body)).retry, retry);
  } finally { stop(); globalThis.fetch = original; }
}

// Verify continuous drain loop and reactive nudge on new finalized STT segments.
{
  let count = 0;
  globalThis.fetch = async (_input, init = {}) => {
    if (init.method === 'POST') count++;
    return Response.json({
      version: 'meeting-translation.v2', meeting_id: 6,
      status: count >= 2 ? 'complete' : 'pending',
      total: 2, completed: count, retry_after: 0, can_advance: count < 2,
      groups: [
        { ...phrase, status: count >= 1 ? 'complete' : 'pending', translated_text: count >= 1 ? phrase.translated_text : null },
        { ...phrase, group_id: 'phrase:b', status: count >= 2 ? 'complete' : 'pending', translated_text: count >= 2 ? 'Second.' : null },
      ],
    });
  };
  try {
    let done!: () => void;
    const finished = new Promise<void>(resolve => { done = resolve; });
    const stop = watchTranslation(connection, 6,
      state => { if (state.completed === 2) done(); }, () => assert.fail('Unexpected drain error'));
    stop.nudge();
    await finished;
    stop();
    assert.equal(count, 2);
  } finally { globalThis.fetch = original; }
}

// Verify language preference validation and live-tail priority slicing (>128 turns).
assert.equal(parseTranscriptLanguage('en'), 'en');
assert.equal(parseTranscriptLanguage('vi'), 'vi');
assert.equal(parseTranscriptLanguage('invalid'), 'bilingual');
const longMeeting = Array.from({ length: 150 }, (_, i) => ({ segment_id: `seg-${i}`, completed: true }));
longMeeting.push({ segment_id: 'draft-tail', completed: false });
const prioritized = prioritizeSegmentIds(longMeeting);
assert.equal(prioritized.length, 128);
assert.equal(prioritized[0], 'seg-22');
assert.equal(prioritized[127], 'seg-149');

// Verify live partial ASR (`live:*`) draft pairing: exact match, smooth growing prefix, and strict rejection after finalize.
{
  const livePartialGroup: TranslationGroup = {
    group_id: 'live:p1',
    members: [{ segment_id: 'p1', source_text: 'Hôm nay chúng ta', revision: 0 }],
    source_text: 'Hôm nay chúng ta',
    translated_text: 'Today we',
    ready: false,
    status: 'waiting',
    speaker_id: 'nam',
    speaker_name: 'Nam',
    start_ms: Date.parse('2026-11-03T08:00:05Z'),
    end_ms: Date.parse('2026-11-03T08:00:06Z'),
  };
  const exactPartial = [{ segment_id: 'p1', text: 'Hôm nay chúng ta', completed: false, speaker_id: 'nam', absolute_start_time: '2026-11-03T08:00:05Z' }];
  const exactProjected = translationSegments(exactPartial, [livePartialGroup]);
  assert.equal(exactProjected[0].segment_id, 'p1');
  assert.equal(exactProjected[0].translation?.text, 'Today we');
  assert.equal(exactProjected[0].translation?.ready, false);

  const growingPartial = [{ segment_id: 'p1', text: 'Hôm nay chúng ta sẽ triển khai', completed: false, speaker_id: 'nam', absolute_start_time: '2026-11-03T08:00:05Z' }];
  const growingProjected = translationSegments(growingPartial, [livePartialGroup]);
  assert.equal(growingProjected[0].text, 'Hôm nay chúng ta sẽ triển khai');
  assert.equal(growingProjected[0].translation?.text, 'Today we');

  // Unflushed Redis finalized segment (`completed: true`) matches `live:*` on exact text,
  // rejects mismatching text, and yields immediately once a durable canonical `phrase:*` arrives.
  const finalizedMismatch = [{ segment_id: 'p1', text: 'Hôm nay chúng ta sẽ triển khai.', completed: true, speaker_id: 'nam', absolute_start_time: '2026-11-03T08:00:05Z' }];
  assert.equal(translationSegments(finalizedMismatch, [livePartialGroup])[0].translation, undefined);

  const finalizedExact = [{ segment_id: 'p1', text: 'Hôm nay chúng ta', completed: true, speaker_id: 'nam', absolute_start_time: '2026-11-03T08:00:05Z' }];
  const unflushedProjected = translationSegments(finalizedExact, [livePartialGroup]);
  assert.equal(unflushedProjected[0].translation?.text, 'Today we');
  assert.equal(unflushedProjected[0].translation?.ready, false);

  const durableGroup: TranslationGroup = {
    ...livePartialGroup,
    group_id: 'phrase:p1',
    translated_text: 'Today we (final)',
    ready: true,
    status: 'complete',
  };
  const superseded = translationSegments(finalizedExact, [livePartialGroup, durableGroup]);
  assert.equal(superseded[0].segment_id, 'phrase:p1');
  assert.equal(superseded[0].translation?.text, 'Today we (final)');
  assert.equal(superseded[0].translation?.ready, true);
}

// Verify SSE push mode: Bearer auth header (no query token), transcript wake-up, immediate POST without GET poll, clean stop on done.
{
  const enc = new TextEncoder();
  const seenUrls: string[] = [];
  const streamStates: boolean[] = [];
  let wakes = 0;
  let postCount = 0;
  let streamAuth = '';
  let finished!: () => void;
  const donePromise = new Promise<void>(resolve => { finished = resolve; });
  const initialSnap: TranslationSnapshot = {
    version: 'meeting-translation.v2', meeting_id: 6, status: 'pending',
    total: 1, completed: 0, retry_after: 0, can_advance: true,
    groups: [{ ...phrase, status: 'pending', translated_text: null }],
  };
  const finalSnap: TranslationSnapshot = {
    version: 'meeting-translation.v2', meeting_id: 6, status: 'complete',
    total: 1, completed: 1, retry_after: 0, can_advance: false,
    groups: [{ ...phrase, status: 'complete', translated_text: phrase.translated_text }],
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    seenUrls.push(`${init.method || 'GET'} ${url}`);
    if (url.endsWith('/stream')) {
      streamAuth = (init.headers as Record<string, string>)['Authorization'] || '';
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(': keepalive\r'));
          controller.enqueue(enc.encode('\n\r'));
          controller.enqueue(enc.encode(`\ndata: ${JSON.stringify({ type: 'transcript' })}\r\n\r\n`));
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'translation', snapshot: initialSnap })}\n\n`));
          setTimeout(() => {
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'done', reason: 'terminal' })}\n\n`));
            controller.close();
          }, 25);
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (init.method === 'POST') {
      postCount++;
      return Response.json(finalSnap);
    }
    return Response.json(finalSnap);
  };
  const scheduledDelays: number[] = [];
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if (typeof ms === 'number' && ms >= 300) scheduledDelays.push(ms);
    return origSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout;
  try {
    let handle!: ReturnType<typeof watchTranslation>;
    handle = watchTranslation(
      connection, 6,
      state => {
        // Redundant nudge immediately after SSE translation push must NOT trigger a GET poll.
        if (state.completed === 0) handle.nudge();
        if (state.completed === 1) finished();
      },
      () => assert.fail('Unexpected SSE error'),
      false, () => [],
      {
        stream: true,
        onTranscriptWake: () => { wakes++; },
        onStreamState: connected => { streamStates.push(connected); },
      },
    );
    await donePromise;
    await new Promise(resolve => origSetTimeout(resolve, 40));
    handle();
    assert.equal(streamAuth, 'Bearer tina-test-only');
    assert.ok(seenUrls.every(u => !u.includes('tina-test-only')), 'Bearer token must never enter URL');
    assert.equal(wakes, 1);
    assert.equal(postCount, 1);
    assert.ok(streamStates.includes(true));
    assert.equal(seenUrls.filter(u => u === 'GET http://127.0.0.1:18056/agent/meeting-translations/6').length, 0, 'SSE + immediate nudge should advance directly without GET poll');
    assert.equal(scheduledDelays.includes(10000), false, 'terminal done event on already-complete meeting must stop background polling cleanly');
  } finally { globalThis.setTimeout = origSetTimeout; globalThis.fetch = original; }
}

// P0-9: POST /agent/meeting-translations/{id} refreshes expired Bearer JWT once on 401, and permanent 401/403/404 stops polling.
{
  const accessCalls: Array<{ rejected?: string }> = [];
  let tokenVersion = 1;
  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async (msg: { rejected?: string }) => {
        accessCalls.push({ rejected: msg?.rejected });
        if (msg?.rejected === 'jwt-v1') tokenVersion = 2;
        return { ok: true, token: `jwt-v${tokenVersion}` };
      },
    },
  };
  let postAttempts = 0;
  let completed401 = false;
  globalThis.fetch = async (_input, init = {}) => {
    const auth = (init.headers as Record<string, string>)['Authorization'];
    if (init.method === 'POST') {
      postAttempts++;
      if (auth === 'Bearer jwt-v1') return new Response('{}', { status: 401 });
      assert.equal(auth, 'Bearer jwt-v2');
      completed401 = true;
    }
    return Response.json({
      version: 'meeting-translation.v2', meeting_id: 6,
      status: completed401 ? 'complete' : 'pending',
      total: 1, completed: Number(completed401), retry_after: 0, can_advance: !completed401,
      groups: [{ ...phrase, status: completed401 ? 'complete' : 'pending', translated_text: completed401 ? phrase.translated_text : null }],
    });
  };
  try {
    let done!: () => void;
    const finished = new Promise<void>(resolve => { done = resolve; });
    const stop = watchTranslation(
      connection, 6,
      state => { if (state.completed === 1) done(); },
      () => assert.fail('401 on POST should refresh JWT transparently without error'),
    );
    await finished;
    stop();
    assert.equal(postAttempts, 2);
    assert.ok(accessCalls.some(c => c.rejected === 'jwt-v1'), 'POST 401 must trigger JWT refresh with rejected token');
  } finally {
    globalThis.fetch = original;
    (globalThis as any).chrome = { runtime: { sendMessage: async () => ({ ok: true, token: 'tina-test-only' }) } };
  }

  // Permanent 403/404 must stop watchTranslation cleanly without rescheduling timers.
  let fetchCount = 0;
  let errorCount = 0;
  const scheduledAfter403: number[] = [];
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if (typeof ms === 'number' && ms >= 300) scheduledAfter403.push(ms);
    return origSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout;
  globalThis.fetch = async () => {
    fetchCount++;
    return new Response('{}', { status: 403 });
  };
  try {
    const stop = watchTranslation(connection, 6, () => {}, () => { errorCount++; });
    await new Promise(resolve => origSetTimeout(resolve, 30));
    stop.nudge();
    await new Promise(resolve => origSetTimeout(resolve, 20));
    stop();
    assert.equal(fetchCount, 1);
    assert.equal(errorCount, 1);
    assert.deepEqual(scheduledAfter403, [], 'permanent 403 must not schedule retry poll timers');
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.fetch = original;
  }

  // P1-9: Multi-segment canonical group must NOT match when one member is missing/retracted.
  const multiGroup: TranslationGroup = {
    group_id: 'phrase:m1',
    members: [
      { segment_id: 'm1', source_text: 'Phần một' },
      { segment_id: 'm2', source_text: 'phần hai.' },
    ],
    source_text: 'Phần một phần hai.',
    translated_text: 'Part one part two.',
    ready: true,
    status: 'complete',
    speaker_id: 'p1',
    speaker_name: 'Lan',
    start_ms: 0,
    end_ms: 2000,
  };
  const partialProjected = translationSegments(
    [{ segment_id: 'm1', text: 'Phần một', speaker: 'Lan', absolute_start_time: '2026-01-01T00:00:00Z', completed: true }],
    [multiGroup],
  );
  assert.equal(partialProjected.length, 1);
  assert.equal(partialProjected[0].text, 'Phần một');
  assert.equal(partialProjected[0].translation, undefined);

  // P1-1: Genuinely overlapping GET(running) resolving AFTER authoritative POST(paused, service_error)
  // must NOT overwrite paused/service_error or regress finalized translations.
  let resolvePostAuth!: (res: Response) => void;
  let resolveOverlapGet: ((res: Response) => void) | undefined;
  let getIdx = 0;
  const snapshotsSeen: TranslationSnapshot[] = [];
  globalThis.fetch = (_input, init = {}) => {
    const method = init.method ?? 'GET';
    if (method === 'GET') {
      getIdx++;
      if (getIdx === 1) {
        return Promise.resolve(Response.json({
          version: 'meeting-translation.v2', meeting_id: 6, status: 'pending',
          total: 1, completed: 0, retry_after: 0, can_advance: true,
          groups: [{ ...phrase, status: 'pending', translated_text: null }],
        }));
      }
      return new Promise<Response>(resolve => { resolveOverlapGet = resolve; });
    }
    return new Promise<Response>(resolve => { resolvePostAuth = resolve; });
  };
  try {
    const stop = watchTranslation(connection, 6, snap => { snapshotsSeen.push(snap); }, () => {});
    await new Promise(resolve => setTimeout(resolve, 25));
    // Trigger an overlapping GET while POST is in flight
    stop.nudge();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(resolveOverlapGet, 'overlapping GET must start while POST is in flight');
    // Authoritative POST completes with paused + service_error='auth'
    resolvePostAuth(Response.json({
      version: 'meeting-translation.v2', meeting_id: 6, status: 'paused',
      total: 1, completed: 0, retry_after: 30, can_advance: false, service_error: 'auth',
      groups: [{ ...phrase, status: 'failed', translated_text: null }],
    }));
    await new Promise(resolve => setTimeout(resolve, 25));
    // Slower non-authoritative GET(running) arrives after POST -> must not clobber paused/service_error
    resolveOverlapGet!(Response.json({
      version: 'meeting-translation.v2', meeting_id: 6, status: 'running',
      total: 1, completed: 0, retry_after: 0, can_advance: false,
      groups: [{ ...phrase, status: 'running', translated_text: null }],
    }));
    await new Promise(resolve => setTimeout(resolve, 25));
    stop();
    const lastSeen = snapshotsSeen[snapshotsSeen.length - 1];
    assert.ok(lastSeen && lastSeen.status === 'paused' && lastSeen.service_error === 'auth');
  } finally {
    globalThis.fetch = original;
  }

  // P2-5: Terminal done on an INCOMPLETE (paused) meeting keeps slow 10s poll instead of reverting to 350ms.
  {
    const enc = new TextEncoder();
    const pausedSnap: TranslationSnapshot = {
      version: 'meeting-translation.v2', meeting_id: 6, status: 'paused',
      total: 1, completed: 0, retry_after: 30, can_advance: false,
      groups: [{ ...phrase, status: 'retrying', translated_text: null, retry_after: 30 }],
    };
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/stream')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'translation', snapshot: pausedSnap })}\n\n`));
            setTimeout(() => {
              controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'done', reason: 'terminal' })}\n\n`));
              controller.close();
            }, 15);
          },
        });
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return Response.json(pausedSnap);
    };
    const delays: number[] = [];
    const origST = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
      if (typeof ms === 'number' && ms >= 300) delays.push(ms);
      return origST(fn, ms, ...args);
    }) as typeof setTimeout;
    try {
      const stop = watchTranslation(connection, 6, () => {}, () => {}, false, () => [], { stream: true });
      await new Promise(resolve => origST(resolve, 45));
      stop();
      assert.equal(delays.at(-1), 10000, 'incomplete terminal meeting must keep 10s slow retry poll');
    } finally {
      globalThis.setTimeout = origST;
      globalThis.fetch = original;
    }
  }

  // R2 P1-10: Authoritative POST resolving AFTER an intermediate GET(running, can_advance=false)
  // must preserve POST's post-lease status/service_error and completed group (not drop it as stale).
  {
    let resolvePost!: (res: Response) => void;
    let resolveSecondGet!: (res: Response) => void;
    let getIdx = 0;
    const seen: TranslationSnapshot[] = [];
    globalThis.fetch = (_input, init = {}) => {
      const method = init.method || 'GET';
      if (method === 'GET') {
        getIdx += 1;
        if (getIdx === 1) {
          return Promise.resolve(Response.json({
            version: 'meeting-translation.v2', meeting_id: 6, status: 'pending',
            total: 1, completed: 0, retry_after: 0, can_advance: true,
            groups: [{ ...phrase, status: 'pending', translated_text: null }],
          }));
        }
        return new Promise<Response>(resolve => { resolveSecondGet = resolve; });
      }
      return new Promise<Response>(resolve => { resolvePost = resolve; });
    };
    try {
      const stop = watchTranslation(connection, 6, snap => { seen.push(snap); }, () => {});
      await new Promise(resolve => setTimeout(resolve, 20));
      stop.nudge();
      await new Promise(resolve => setTimeout(resolve, 20));
      // Intermediate GET arrives FIRST with running + can_advance=false.
      resolveSecondGet(Response.json({
        version: 'meeting-translation.v2', meeting_id: 6, status: 'running',
        total: 1, completed: 0, retry_after: 0, can_advance: false,
        groups: [{ ...phrase, status: 'running', translated_text: null }],
      }));
      await new Promise(resolve => setTimeout(resolve, 15));
      // Authoritative POST arrives SECOND with paused + service_error='auth'.
      resolvePost(Response.json({
        version: 'meeting-translation.v2', meeting_id: 6, status: 'paused',
        total: 1, completed: 0, retry_after: 0, can_advance: false, service_error: 'auth',
        groups: [{ ...phrase, status: 'failed', translated_text: null }],
      }));
      await new Promise(resolve => setTimeout(resolve, 20));
      stop();
      const latest = seen.at(-1);
      assert.equal(latest?.status, 'paused');
      assert.equal(latest?.service_error, 'auth');
    } finally {
      globalThis.fetch = original;
    }
  }
}
console.log('translation isolated retries and revision checks passed');
