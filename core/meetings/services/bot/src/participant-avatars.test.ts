import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Invocation } from './config.js';
import {
  createParticipantAvatarReporter,
  validAvatarDataUrl,
  validGoogleAvatarUrl,
  validTeamsAvatarSourceUrl,
} from './participant-avatars.js';

const INV = {
  meetingApiCallbackUrl: 'http://meeting-api.internal/bots/internal/callback/lifecycle',
  internalSecret: 'secret-123',
  meeting_id: 114,
  connectionId: 'sess-114',
} as Invocation;

test('validGoogleAvatarUrl enforces https lh*.googleusercontent.com without creds or ports', () => {
  assert.equal(
    validGoogleAvatarUrl('https://lh3.googleusercontent.com/a/alice=s96-c'),
    'https://lh3.googleusercontent.com/a/alice=s96-c',
  );
  assert.equal(validGoogleAvatarUrl('http://lh3.googleusercontent.com/a/alice'), undefined);
  assert.equal(validGoogleAvatarUrl('https://lh3.googleusercontent.com.evil.test/a/alice'), undefined);
  assert.equal(validGoogleAvatarUrl('https://user:pass@lh3.googleusercontent.com/a/alice'), undefined);
  assert.equal(validGoogleAvatarUrl('https://lh3.googleusercontent.com:444/a/alice'), undefined);
  assert.equal(validGoogleAvatarUrl(''), undefined);
});

test('createParticipantAvatarReporter deduplicates, filters invalid URLs, and retries after non-2xx', async () => {
  const calls: Array<{ url: string; secret: string | null; body: any }> = [];
  let ok = false;
  const report = createParticipantAvatarReporter(INV, (async (url: any, init: any) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(url), secret: headers.get('x-internal-secret'), body: JSON.parse(String(init?.body)) });
    return new Response('{}', { status: ok ? 200 : 503 });
  }) as typeof fetch);

  const alice = 'https://lh3.googleusercontent.com/a/alice=s96-c';
  const bob = 'https://lh4.googleusercontent.com/a/bob=s96-c';

  // Non-Google URL is stripped; 503 does not mark as sent so next call retries.
  await report({ p1: alice, p2: 'https://evil.test/p2.png' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://meeting-api.internal/bots/internal/callback/participant-avatars');
  assert.equal(calls[0].secret, 'secret-123');
  assert.deepEqual(calls[0].body, { meeting_id: 114, session_uid: 'sess-114', avatars: { p1: alice } });

  ok = true;
  await report({ p1: alice });
  assert.equal(calls.length, 2);

  // Already sent unchanged → no duplicate POST.
  await report({ p1: alice });
  assert.equal(calls.length, 2);

  // Only the new participant is sent in delta.
  await report({ p1: alice, p2: bob });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].body.avatars, { p2: bob });
});

test('createParticipantAvatarReporter is a silent no-op without callback configuration', async () => {
  let called = false;
  const report = createParticipantAvatarReporter({} as Invocation, (async () => {
    called = true;
    return new Response('{}');
  }) as typeof fetch);
  await report({ p1: 'https://lh3.googleusercontent.com/a/alice=s96-c' });
  assert.equal(called, false);
});

test('Teams avatar data URLs & source URLs enforce magic bytes, size bounds, and Microsoft hosts', async () => {
  // Minimal valid 16-byte WebP header payload
  const webpBytes = Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  ]);
  const validWebp = `data:image/webp;base64,${webpBytes.toString('base64')}`;
  assert.equal(validAvatarDataUrl(validWebp), validWebp);
  assert.equal(validAvatarDataUrl(`data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`), undefined);
  assert.equal(validAvatarDataUrl(`data:image/png;base64,${webpBytes.toString('base64')}`), undefined);

  assert.equal(
    validTeamsAvatarSourceUrl('https://teams.microsoft.com/api/mt/part/amer-01/beta/users/photo'),
    'https://teams.microsoft.com/api/mt/part/amer-01/beta/users/photo',
  );
  assert.equal(validTeamsAvatarSourceUrl('https://evil.example/photo.png'), undefined);
  assert.equal(validTeamsAvatarSourceUrl('http://teams.microsoft.com/photo.png'), undefined);

  const calls: Array<any> = [];
  const teamsInv = { ...INV, platform: 'teams' } as Invocation;
  const report = createParticipantAvatarReporter(teamsInv, (async (_url: any, init: any) => {
    calls.push(JSON.parse(String(init?.body)));
    return new Response('{}', { status: 200 });
  }) as typeof fetch);

  await report({
    'name:le quang': validWebp,
    'bad-key': validWebp,
    'name:spoof': 'https://evil.example/a.png',
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].avatars, { 'name:le quang': validWebp });
});
