import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MeetingKnowledge, MeetingWikiSourceStatus } from '../MeetingKnowledge';

const openDoc = vi.fn();
vi.mock('../../ui-kit/docLinks', () => ({ useOpenEntity: () => openDoc, invalidateDocLinkCaches: vi.fn() }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); window.history.replaceState({}, '', '/'); });
const answer = { id: 'a'.repeat(32), question: 'Ai gửi demo?', claims: [{ text: 'Minh gửi demo.', source_ids: ['s0'] }],
  sources: [{ id: 's0', kind: 'transcript', quote: 'Minh sẽ gửi demo.', speaker_name: 'Lan', start_ms: 12000, segment_id: 'seg1', revision: 0, audio_available: true }],
  stale: false, saved_path: null, coverage: { selected: 1, available: 1, bounded: false } };
function mockServer(answers: unknown[] = []) {
  const state = { documents: [{ path: 'kg/entities/project/demo.md', title: 'Demo' }], segment_count: 1, answers };
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST' && _url.endsWith('/ask')) state.answers = [answer];
    return { ok: true, json: async () => structuredClone(state) };
  });
  vi.stubGlobal('fetch', fetch);
  return { fetch, state };
}
it('asks with this meeting only by default and saves only after explicit review', async () => {
  const { fetch } = mockServer();
  render(<MeetingKnowledge meetingId="42" />);
  await screen.findByText('Dùng Demo');
  fireEvent.change(screen.getByLabelText('Câu hỏi về cuộc họp'), { target: { value: 'Ai gửi demo?' } });
  fireEvent.click(screen.getByRole('button', { name: 'Hỏi TINA' }));
  await screen.findByText('Minh gửi demo.');
  const ask = fetch.mock.calls.find(([url]) => url.endsWith('/ask'))!;
  expect(JSON.parse(ask[1]!.body as string)).toEqual({ question: 'Ai gửi demo?', documents: [] });
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/apply'))).toBe(false);
  fireEvent.click(screen.getByText('Đề xuất cập nhật Wiki'));
  expect(screen.getByRole('region', { name: 'Duyệt bản nháp Wiki' })).toBeTruthy();
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/apply'))).toBe(false);
  fireEvent.click(screen.getByText('Xác nhận lưu vào Wiki'));
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith('/apply'))).toBe(true));
});
it('refreshes after revision and disables saving stale evidence', async () => {
  const { state } = mockServer([answer]);
  render(<MeetingKnowledge meetingId="42" />);
  await screen.findByText('Minh gửi demo.');
  state.answers = [{ ...answer, stale: true }];
  window.dispatchEvent(new CustomEvent('tina:transcript-corrected', { detail: { meetingId: '42' } }));
  await screen.findByText('Nguồn đã thay đổi — hãy hỏi lại trước khi dùng hoặc lưu.');
  expect((screen.getByText('Đề xuất cập nhật Wiki') as HTMLButtonElement).disabled).toBe(true);
});
it('fails closed when freshness cannot be checked and allows opening linked documents', async () => {
  const { fetch } = mockServer([answer]);
  render(<MeetingKnowledge meetingId="42" />);
  await screen.findByText('Dùng Demo');
  fireEvent.click(screen.getByText('Mở tài liệu'));
  expect(openDoc).toHaveBeenCalledWith({ path: 'kg/entities/project/demo.md' });
  fetch.mockRejectedValueOnce(new Error('offline'));
  window.dispatchEvent(new Event('focus'));
  await screen.findByText('offline');
  expect((screen.getByText('Đề xuất cập nhật Wiki') as HTMLButtonElement).disabled).toBe(true);
});

it('opens the exact source quote and saved segment audio after revalidation', async () => {
  mockServer([answer]);
  render(<MeetingKnowledge meetingId="42" />);
  const dialog = document.querySelector('dialog')!;
  dialog.showModal = () => { dialog.open = true; };
  await screen.findByText('Minh gửi demo.');
  fireEvent.click(screen.getByText('Lan · 0:12'));
  expect(await screen.findByText('Minh sẽ gửi demo.')).toBeTruthy();
  expect(screen.getByLabelText('Nghe đoạn audio gốc').getAttribute('src')).toBe('/api/transcripts/by-id/42/segments/seg1/audio');
});

it('checks source freshness when a saved Wiki page opens', async () => {
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ stale: true }) }));
  vi.stubGlobal('fetch', fetch);
  render(<MeetingWikiSourceStatus path={`wiki/meetings/42/${'a'.repeat(32)}.md`} slug="workspace-1" />);
  expect(await screen.findByText(/Nguồn đã thay đổi — hãy kiểm tra lại/)).toBeTruthy();
  expect(fetch.mock.calls.length).toBe(1);
});

it('loads a Wiki-linked answer outside the recent history and keeps stale sources blocked', async () => {
  window.history.replaceState({}, '', `/meetings/42?answer=${answer.id}`);
  const scrollToAnswer = vi.fn(function (this: HTMLElement) {
    expect(this.closest('details')?.open).toBe(true);
  });
  const findElement = document.getElementById.bind(document);
  vi.spyOn(document, 'getElementById').mockImplementation(id => {
    const element = findElement(id);
    if (element && id === `meeting-answer-${answer.id}`) element.scrollIntoView = scrollToAnswer;
    return element;
  });
  const fetch = vi.fn(async (url: string) => ({ ok: true, json: async () => url.endsWith(`/answers/${answer.id}`)
    ? { ...answer, stale: true } : { documents: [], segment_count: 1, answers: [] } }));
  vi.stubGlobal('fetch', fetch);
  render(<MeetingKnowledge meetingId="42" />);
  await screen.findByText('Minh gửi demo.');
  await waitFor(() => expect(scrollToAnswer).toHaveBeenCalled());
  expect(fetch).toHaveBeenCalledWith(`/api/workspace/meeting-knowledge/42/answers/${answer.id}`, { cache: 'no-store' });
  expect((screen.getByText('Đề xuất cập nhật Wiki') as HTMLButtonElement).disabled).toBe(true);
});

it('asks across explicitly selected meetings', async () => {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => ({ ok: true, json: async () => url.startsWith('/api/meetings?')
    ? { meetings: [{ id: 43, title: 'Budget review' }] }
    : { documents: [], segment_count: 1, answers: [] } }));
  vi.stubGlobal('fetch', fetch);
  render(<MeetingKnowledge meetingId="42" />);
  await screen.findByText('Hỏi cùng các cuộc họp khác (0/4)');
  fireEvent.click(screen.getByText('Hỏi cùng các cuộc họp khác (0/4)'));
  fireEvent.click(screen.getByRole('button', { name: 'Chọn thêm cuộc họp' }));
  fireEvent.click(await screen.findByLabelText('Budget review'));
  fireEvent.change(screen.getByLabelText('Câu hỏi về cuộc họp'), { target: { value: 'Budget changed?' } });
  fireEvent.click(screen.getByRole('button', { name: 'Hỏi TINA' }));
  await waitFor(() => {
    const call = fetch.mock.calls.find(([url]) => url.endsWith('/ask'));
    expect(call && JSON.parse(call[1]!.body as string)).toEqual({ question: 'Budget changed?', documents: [], meeting_ids: [43] });
  });
});

it('reviews facts on Terminal without changing transcript evidence', async () => {
  const fact = { id: 'a', type: 'action_item', text: 'Send demo', evidence: [{ segment_id: 's1', quote: 'Please send demo', speaker_name: 'Lan', start_ms: 0 }] };
  const item = { fact, fingerprint: 'f'.repeat(64), review: null as unknown, stale: false };
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') item.review = { revision: 1, text: 'Send demo tomorrow', status: 'approved' };
    return { ok: true, json: async () => init?.method === 'POST' ? item.review : { documents: [], segment_count: 1, answers: [], facts: [item] } };
  });
  vi.stubGlobal('fetch', fetch);
  render(<MeetingKnowledge meetingId="42" />);
  await screen.findByText('Quyết định và công việc cần duyệt (1)');
  fireEvent.click(screen.getByText('Quyết định và công việc cần duyệt (1)'));
  const proposal = screen.getByLabelText('Nội dung đề xuất') as HTMLTextAreaElement;
  fireEvent.change(proposal, { target: { value: 'Send demo tomorrow' } });
  await waitFor(() => expect(proposal.value).toBe('Send demo tomorrow'));
  fireEvent.click(screen.getByRole('button', { name: /^Duyệt$/ }));
  await screen.findByText('Công việc · Đã duyệt');
  expect(fact.evidence[0].quote).toBe('Please send demo');
  const call = fetch.mock.calls.find(([, init]) => init?.method === 'POST')!;
  expect(JSON.parse(call[1]!.body as string)).toMatchObject({ expected_revision: 0, expected_fingerprint: item.fingerprint, text: 'Send demo tomorrow', status: 'approved' });
});

it('retains provenance checking when a Wiki file has been moved', async () => {
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ stale: true }) }));
  vi.stubGlobal('fetch', fetch);
  render(<MeetingWikiSourceStatus path="notes/moved.md" content={`---\nmeeting_id: 42\nmeeting_answer_id: ${answer.id}\n---\nBody`} />);
  await screen.findByText(/Nguồn đã thay đổi — hãy kiểm tra lại/);
  expect(fetch).toHaveBeenCalledWith(`/api/workspace/meeting-knowledge/42/answers/${answer.id}`, {
    cache: 'no-store', signal: expect.any(AbortSignal),
  });
});

it('automatically renders drift_alerts from GET meeting-knowledge without auto-POSTing and updates decision cleanly', async () => {
  const driftAlert = {
    alert_id: 'alert-1',
    decision_id: 'dec-release-api-v2',
    decision_title: 'Release API v2 vào thứ Sáu',
    conflict_kind: 'schedule_shift' as const,
    confidence: 0.92,
    summary: 'Ở Google Meet đã chốt thứ Sáu, nhưng ở Microsoft Teams vừa nhắc tới thứ Ba.',
    prior_value: 'thứ Sáu',
    current_value: 'thứ Ba',
    fingerprint: 'e'.repeat(64),
    original_audio_url: '/api/transcripts/by-id/101/segments/seg-101/audio',
    current_audio_url: null,
    prior_evidence: {
      meeting_id: 101,
      platform: 'google_meet',
      segment_id: 'seg-101',
      speaker: 'Nam',
      start_ms: 1000,
      end_ms: 6000,
      quote: 'Chốt release API v2 vào thứ Sáu.',
      fingerprint: 'a'.repeat(64),
      audio_url: '/api/transcripts/by-id/101/segments/seg-101/audio',
    },
    current_evidence: {
      meeting_id: 42,
      platform: 'teams',
      segment_id: 'seg-42',
      speaker: 'Anh A',
      start_ms: 95000,
      end_ms: 100000,
      quote: 'Hôm nay mình dời release API v2 sang thứ Ba.',
      fingerprint: 'b'.repeat(64),
      audio_url: '',
    },
    cross_platform: true,
  };
  let resolved = false;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/resolve-drift') && init?.method === 'POST') {
      resolved = true;
      return {
        ok: true,
        json: async () => ({
          resolved: true,
          action: 'update_decision',
          history: [{ sha: 'abc1234', at: '2026-12-26T02:00:00Z', subject: 'decision(teams#42): update_decision', diff: '-thứ Sáu\n+thứ Ba' }],
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        documents: [],
        segment_count: 2,
        answers: [],
        drift_alerts: resolved ? [] : [driftAlert],
      }),
    };
  });
  vi.stubGlobal('fetch', fetch);
  render(<MeetingKnowledge meetingId="42" />);

  expect(await screen.findByText(driftAlert.summary)).toBeTruthy();
  expect(screen.getByText('Xuyên nền tảng')).toBeTruthy();
  expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  expect(screen.getByLabelText('Nghe 5 giây gốc buổi trước').getAttribute('src')).toBe('/api/transcripts/by-id/101/segments/seg-101/audio');
  expect(screen.queryByLabelText('Nghe 5 giây gốc buổi này')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Cập nhật Decision Log (Git Commit)' }));
  await waitFor(() => expect(screen.queryByText(driftAlert.summary)).toBeNull());

  const resolveCall = fetch.mock.calls.find(([url]) => String(url).endsWith('/api/workspace/decisions/dec-release-api-v2/resolve-drift'))!;
  const body = JSON.parse(resolveCall[1]!.body as string);
  expect(body).toEqual({
    action: 'update_decision',
    new_title: 'Release API v2 vào thứ Sáu',
    new_value: 'thứ Ba',
    current_evidence: driftAlert.current_evidence,
    alert_fingerprint: 'e'.repeat(64),
  });
  expect(body.new_title).not.toContain('→');
  expect(screen.getByText(/Lịch sử Git diff · dec-release-api-v2/)).toBeTruthy();
  expect(fetch.mock.calls.filter(([url, init]) => String(url).endsWith('/api/workspace/meeting-knowledge/42') && !init?.method).length).toBeGreaterThanOrEqual(2);
});

it('runs on-demand detect-drift on click and persists keep_original dismissal with alert_fingerprint', async () => {
  const driftAlert = {
    alert_id: 'alert-2',
    decision_id: 'dec-budget',
    decision_title: 'Ngân sách cloud 50 triệu',
    conflict_kind: 'budget_or_number_change' as const,
    confidence: 0.88,
    summary: 'Ngân sách thay đổi từ 50 triệu lên 80 triệu.',
    prior_value: '50 triệu',
    current_value: '80 triệu',
    fingerprint: 'c'.repeat(64),
    prior_evidence: {
      meeting_id: 101,
      platform: 'google_meet',
      segment_id: 'seg-101',
      speaker: 'Lan',
      start_ms: 0,
      end_ms: 5000,
      quote: 'Chốt ngân sách 50 triệu.',
      fingerprint: 'd'.repeat(64),
      audio_url: '',
    },
    current_evidence: {
      meeting_id: 42,
      platform: 'discord',
      segment_id: 'seg-42',
      speaker: 'Minh',
      start_ms: 5000,
      end_ms: 10000,
      quote: 'Tăng ngân sách cloud lên 80 triệu.',
      fingerprint: 'c'.repeat(64),
      audio_url: '',
    },
    cross_platform: true,
  };
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/detect-drift') && init?.method === 'POST') {
      return { ok: true, json: async () => ({ alerts: [driftAlert] }) };
    }
    if (url.endsWith('/resolve-drift') && init?.method === 'POST') {
      return { ok: true, json: async () => ({ resolved: true, action: 'keep_original' }) };
    }
    return { ok: true, json: async () => ({ documents: [], segment_count: 1, answers: [], drift_alerts: [] }) };
  });
  vi.stubGlobal('fetch', fetch);
  render(<MeetingKnowledge meetingId="42" />);

  const scanButton = await screen.findByRole('button', { name: 'Quét lại mâu thuẫn quyết định' });
  expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/detect-drift'))).toBe(false);

  fireEvent.click(scanButton);
  expect(await screen.findByText(driftAlert.summary)).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Giữ quyết định cũ' }));
  await waitFor(() => expect(screen.queryByText(driftAlert.summary)).toBeNull());
  const keepCall = fetch.mock.calls.find(([url]) => String(url).endsWith('/api/workspace/decisions/dec-budget/resolve-drift'))!;
  expect(JSON.parse(keepCall[1]!.body as string)).toEqual({
    action: 'keep_original',
    alert_fingerprint: 'c'.repeat(64),
  });
});
