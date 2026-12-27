"use client";
import { useEffect, useRef, useState } from 'react';
import { VoiceReplySources } from './VoiceReplySources';
import { ChatGPTPlanNotice, type ChatGPTPlanIssue } from './ChatGPTPlanNotice';
import { applyLiveTranscriptRedaction } from './meetingLive';
import { platformApiSlug } from './meetingId';

interface Policy {
  enabled: boolean;
  include_transcript: boolean;
  include_approved_actions?: boolean;
  shared_meeting_ids?: number[];
  documents: string[];
  private_documents?: string[];
  audience_mode?: 'internal' | 'external';
  whisper_enabled?: boolean;
  revision: number;
  wake_variants: string[];
  noise_suppression?: boolean;
  allow_general_knowledge?: boolean;
  allow_web_search?: boolean;
}
interface WhisperSource {
  kind: 'transcript' | 'document' | 'calculation' | 'meeting_state';
  quote: string;
  path?: string;
  paragraph?: number;
  segment_id?: string;
  speaker_name?: string;
  start_ms?: number;
  end_ms?: number;
  meeting_id?: number;
  withheld_reason?: string;
}
interface VoiceWhisper {
  audience_mode: 'internal' | 'external';
  note: string;
  withheld_count: number;
  withheld_sources: WhisperSource[];
  public_sources: WhisperSource[];
  leak_audit: { clean: boolean; checked_private_sources: number; firewall_blocked: boolean; blocked_reasons: string[] };
}
interface OffTheRecordReceipt {
  redaction_id: string;
  marker: string;
  mode?: string;
  sha256_receipt: string;
}
interface OffTheRecordState {
  active: boolean;
  started_at_ms?: number | null;
  expires_at_ms?: number | null;
  receipts: OffTheRecordReceipt[];
}
interface CaptureModeState {
  capture_mode: 'bot_free_desktop' | 'bot_free_extension' | 'live_voice_bot';
  voice_assistant_capable: boolean;
  handoff_watermark_ms?: number | null;
}
const button = { padding: '6px 10px', background: 'var(--panel2)', color: 'var(--t1)', border: '1px solid var(--line2)', borderRadius: 6, cursor: 'pointer' } as const;
interface Diagnostic {
  event_id: string; code: string; observed_at_ms: number; expires_at_ms: number;
  heard_prefix?: string | null; heard_at_ms?: number | null;
}
interface AudioChannel { channel: number; frames: number; last_frame_ms: number; rms: number; sample_clock: boolean;
  gap_samples: number; overlap_samples: number; clock_resets: number; asr_inflight: number; asr_errors: number;
  capture_lag_ms?: number | null; capture_age_ms?: number | null; roundtrip_ms?: number | null; queue_ms?: number | null; asr_at_ms?: number | null }
interface AudioSnapshot { observed_at_ms: number; channels: AudioChannel[]; noise_suppression?:'off'|'starting'|'low'|'failed'|null }
interface Runtime { state: string; request_id?: string; session_active?: boolean; heartbeat_fresh?: boolean; diagnostic?: Diagnostic | null; audio?: AudioSnapshot | null }
const ms = (value?: number | null) => typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value)} ms` : '—';
interface VoiceReply { request_id: string; text: string; played_text?:string|null; state: string; created_at_ms: number;
  source_count?:number;answer_kind?:string;reason?:string;links?:Array<{url:string;title:string}>;whisper?:VoiceWhisper|null }
const replyLabel: Record<string, string> = { queued: 'Đang chuẩn bị đọc', started: 'Đang đọc', completed: 'Đã đọc', stopped: 'Đã dừng', failed: 'Phát thất bại', unconfirmed: 'Chưa xác nhận phát xong' };
const diagnosticLabel: Record<string, string> = {
  no_input: 'Chưa nhận thêm câu trả lời trong lượt chờ. Bot đã trở về chờ gọi tên.',
  dialogue_paused: 'Đã hỏi lại hai lần. Lượt hỏi tạm dừng; gọi TINA khi muốn tiếp tục.',
  waiting_asr: 'Bot đã nhận tiếng nói; đang chờ ASR trả text để nhận tên TINA.',
  tts_unavailable: 'TTS chưa sẵn sàng hoặc xác thực không thành công. Kiểm tra dịch vụ giọng nói.',
  sources_unavailable: 'Chưa đọc được nguồn meeting được chia sẻ. Kiểm tra tài liệu và dịch vụ Knowledge.',
  starting: 'Đang khởi động bộ nhận câu hỏi.', listening: 'Sẵn sàng nhận TINA, TINA ơi hoặc tin ơi.',
  name_not_matched: 'Đã nhận text ASR nhưng đầu câu chưa khớp tên TINA hoặc biến thể bạn duyệt.',
  name_unconfirmed: 'ASR đã thấy tên gọi; đang chờ kết quả tiếp theo xác nhận.',
  wake_confirmed: 'Đã nhận tên TINA.', waiting_speech_end: 'Đã nhận TINA; đang chờ bạn nói hết câu.',
  waiting_asr_tail: 'Bạn đã ngừng nói; đang chờ ASR trả đủ câu hỏi.',
  waiting_question: 'Đã nhận tên TINA; đang chờ phần câu hỏi hoặc ASR hoàn tất.',
  thinking: 'Đã nhận câu hỏi; đang tìm câu trả lời từ nguồn được chia sẻ.', speaking: 'Đang đọc câu trả lời.',
  waiting_quiet: 'Đang chờ khoảng yên để nghe lại.', stopped: 'Lượt hỏi đáp đã dừng.',
  completed: 'Đã đọc xong câu trả lời.', question_timeout: 'Chưa nhận đủ câu hỏi trong thời gian cho phép. Hãy gọi lại TINA kèm câu hỏi.',
  ambiguous_audio: 'Có người nói chồng nhau; lượt hỏi đã dừng. Hãy thử lại từng người một.',
  ambiguous_window: 'Các phần ASR chưa ghép được chắc chắn; hãy gọi lại kèm câu hỏi.',
  stale_asr: 'Một kết quả ASR cũ đã được bỏ qua để tránh trả lời lặp.',
  asr_unavailable: 'Backend ASR chưa sẵn sàng. Kiểm tra Settings → Transcription.',
  services_unavailable: 'Dịch vụ trả lời hoặc TTS chưa sẵn sàng. Kiểm tra nguồn, model và TTS.',
  worker_failed: 'Bộ nhận câu hỏi bị lỗi. Kiểm tra bot rồi lưu lại cấu hình để khởi động lại.',
  kws_unavailable: 'Wake-word chưa sẵn sàng. Hãy tạo bot mới sau khi kiểm tra model.',
  livekit_unavailable: 'LiveKit Agents chưa sẵn sàng hoặc bot cần image mới. Kiểm tra dịch vụ hoặc chọn lại TINA trong Settings.',
  interrupted: 'Đã dừng theo lời người gọi.',
  waiting_turn_end: 'Đang chờ bạn nói hết ý.',
  answer_failed: 'Chưa lấy được câu trả lời. Kiểm tra model và nguồn được chia sẻ rồi thử lại.',
  no_evidence: 'Không có đủ thông tin trong các nguồn được phép dùng để trả lời câu hỏi này.',
  playback_failed: 'Chưa phát được câu trả lời hoặc thao tác phát đã dừng. Kiểm tra mic/TTS của bot.',
  policy_changed: 'Cấu hình hoặc nguồn chia sẻ đã thay đổi; lượt cũ đã dừng.',
};
const empty: Policy = { enabled: false, include_transcript: false, documents: [], revision: 0, wake_variants: [], noise_suppression: false };
const stateLabel: Record<string, string> = { OFF: 'Đang tắt', LISTENING: 'Đang nghe TINA / TINA ơi / tin ơi',
  CAPTURING: 'Đang nghe câu hỏi', THINKING: 'Đang tìm câu trả lời', SPEAKING: 'Đang trả lời',
  QUIET: 'Chờ khoảng yên để nghe tiếp', ERROR: 'Đã dừng do lỗi — kiểm tra bot rồi lưu lại cấu hình' };

export function MeetingVoice({ meetingId, nativeId, platform = 'google_meet', repliesOnly = false, ended = false }: { meetingId: string; nativeId?: string; platform?: string; repliesOnly?: boolean; ended?: boolean }) {
  const [policy, setPolicy] = useState<Policy>(empty);
  const [runtime, setRuntime] = useState<Runtime>({ state: 'OFF' });
  const [sourceReply, setSourceReply] = useState<string | null>(null);
  const [replies, setReplies] = useState<VoiceReply[]>([]);
  const [chatgptPlanIssue, setChatgptPlanIssue] = useState<ChatGPTPlanIssue | null>(null);
  const [documents, setDocuments] = useState<Array<{ path: string; title: string }>>([]);
  const [available, setAvailable] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [variantInput, setVariantInput] = useState('');
  const [error, setError] = useState('');
  const [otr, setOtr] = useState<OffTheRecordState>({ active: false, receipts: [] });
  const [otrBusy, setOtrBusy] = useState(false);
  const [captureMode, setCaptureMode] = useState<CaptureModeState | null>(null);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [policyConflict, setPolicyConflict] = useState(false);
  const priorBotFreeRef = useRef<'bot_free_desktop' | 'bot_free_extension'>('bot_free_desktop');
  const dirty = useRef(false);
  const syncRevision = useRef(false);
  const latestServerPolicy = useRef<Policy | null>(null);
  const identity = useRef(meetingId); identity.current = meetingId;
  const endedRef = useRef(ended); endedRef.current = ended;
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const base = `/api/meetings/${encodeURIComponent(meetingId)}/voice-assistant`;
  useEffect(() => {
    const abort = new AbortController();
    let expiryTimer: ReturnType<typeof setTimeout>;
    const statusError = 'Không tải được trạng thái Voice assistant.';
    const stale = () => setRuntime(current => ({ ...current, heartbeat_fresh: false, diagnostic: null, audio: null }));
    setSourceReply(new URLSearchParams(window.location.search).get('voiceSource'));
    dirty.current = false; syncRevision.current = false; latestServerPolicy.current = null; setPolicyConflict(false); setLoaded(false); setPolicy(empty); setRuntime({ state: 'OFF' }); setReplies([]); setError(''); setDocuments([]);
    setChatgptPlanIssue(null);
    setOtr({ active: false, receipts: [] });
    setCaptureMode(null);
    let inFlight = false;
    async function refresh() {
      if (abort.signal.aborted || inFlight) return;
      inFlight = true;
      try {
        const r = await fetch(base, { cache: 'no-store', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]) });
        if (!r.ok) throw new Error('Không đọc được cấu hình Voice assistant.');
        const value = await r.json();
        if (abort.signal.aborted) return;
        setRuntime(value.runtime); setReplies(value.replies || []); setAvailable(value.available); setLoaded(true);
        setChatgptPlanIssue(value.chatgpt_plan_issue ?? null);
        if (value.off_the_record && typeof value.off_the_record === 'object') {
          const nextOtr = value.off_the_record as Partial<OffTheRecordState>;
          setOtr({
            active: Boolean(nextOtr.active),
            started_at_ms: typeof nextOtr.started_at_ms === 'number' ? nextOtr.started_at_ms : null,
            expires_at_ms: typeof nextOtr.expires_at_ms === 'number' ? nextOtr.expires_at_ms : null,
            receipts: Array.isArray(nextOtr.receipts) ? nextOtr.receipts : [],
          });
        }
        if (value.capture_mode && typeof value.capture_mode === 'object' && typeof value.capture_mode.capture_mode === 'string') {
          const nextMode = value.capture_mode as Partial<CaptureModeState> & { capture_mode: CaptureModeState['capture_mode'] };
          if (nextMode.capture_mode === 'bot_free_desktop' || nextMode.capture_mode === 'bot_free_extension') {
            priorBotFreeRef.current = nextMode.capture_mode;
          }
          setCaptureMode({
            capture_mode: nextMode.capture_mode,
            voice_assistant_capable: Boolean(nextMode.voice_assistant_capable),
            handoff_watermark_ms: typeof nextMode.handoff_watermark_ms === 'number' ? nextMode.handoff_watermark_ms : null,
          });
        }
        clearTimeout(expiryTimer);
        expiryTimer = setTimeout(stale, 15000);
        setError(current => current === statusError ? '' : current);
        const normalizedServerPolicy = { ...value.policy, wake_variants: value.policy.wake_variants || [] };
        latestServerPolicy.current = normalizedServerPolicy;
        if (!dirty.current) {
          syncRevision.current = false;
          setPolicy(normalizedServerPolicy);
          setVariantInput(normalizedServerPolicy.wake_variants.join(', '));
        } else if (syncRevision.current && typeof normalizedServerPolicy.revision === 'number') {
          syncRevision.current = false;
          setPolicy(cur => ({ ...cur, revision: normalizedServerPolicy.revision }));
        }
      } catch { if (!abort.signal.aborted) { stale(); setError(statusError); } }
      finally {
        inFlight = false;
        if (!abort.signal.aborted && !endedRef.current && !document.hidden) {
          clearTimeout(pollTimerRef.current);
          pollTimerRef.current = setTimeout(refresh, 3000);
        }
      }
    }
    const onVisibility = () => {
      if (abort.signal.aborted || endedRef.current) return;
      if (document.hidden) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = undefined;
      } else {
        clearTimeout(pollTimerRef.current);
        void refresh();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    void refresh();
    return () => {
      abort.abort();
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = undefined;
      clearTimeout(expiryTimer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [base, meetingId]);
  useEffect(() => {
    if (ended && pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = undefined;
    }
  }, [ended]);
  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    async function sources() {
      try {
        const r = await fetch(`/api/workspace/meeting-knowledge/${encodeURIComponent(meetingId)}`, { cache: 'no-store', signal: abort.signal });
        if (!r.ok) throw new Error();
        const value = await r.json();
        if (!abort.signal.aborted) setDocuments(value.documents);
      } catch { if (!abort.signal.aborted) setError('Chưa tải được các tài liệu đã liên kết với meeting.'); }
    }

    void sources();
    return () => abort.abort();
  }, [open, meetingId]);
  useEffect(() => {
    const detail = runtime.diagnostic;
    if (!detail) return;
    const timer = window.setTimeout(() => setRuntime(current => current.diagnostic?.event_id === detail.event_id
      ? { ...current, diagnostic: null } : current), Math.max(0, detail.expires_at_ms - Date.now()));
    return () => window.clearTimeout(timer);
  }, [runtime.diagnostic?.event_id, runtime.diagnostic?.expires_at_ms]);
  useEffect(() => {
    if (!runtime.audio) return;
    const observed = runtime.audio.observed_at_ms;
    const timer = window.setTimeout(() => setRuntime(current => current.audio?.observed_at_ms === observed ? {...current, audio:null} : current),
      Math.max(0, observed + 15000 - Date.now()));
    return () => window.clearTimeout(timer);
  }, [runtime.audio?.observed_at_ms]);
  function edit(patch: Partial<Policy>) { dirty.current = true; setPolicy(p => ({ ...p, ...patch })); }
  async function save() {
    const id = meetingId;
    setBusy(true); setPolicyConflict(false); setError('');
    try {
      const r = await fetch(base, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(policy) });
      const value = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (r.status === 409 && identity.current === id) setPolicyConflict(true);
        throw new Error(value.detail || 'Không lưu được cấu hình.');
      }
      if (identity.current !== id) return;
      dirty.current = false; syncRevision.current = false; setPolicyConflict(false);
      setPolicy({ ...value.policy, wake_variants: value.policy.wake_variants || [] }); setRuntime(value.runtime);
    } catch (e) { if (identity.current === id) setError((e as Error).message); }
    finally { if (identity.current === id) setBusy(false); }
  }
  function reloadLatestPolicy() {
    dirty.current = false;
    syncRevision.current = false;
    setPolicyConflict(false);
    setError('');
    if (latestServerPolicy.current) {
      setPolicy(latestServerPolicy.current);
      setVariantInput((latestServerPolicy.current.wake_variants || []).join(', '));
    }
  }
  async function toggleOffTheRecord(nextActive: boolean) {
    const id = meetingId;
    setOtrBusy(true); setError('');
    try {
      const r = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/off-the-record`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: nextActive, trigger: 'button' }),
      });
      const value = await r.json();
      if (!r.ok) throw new Error(value.detail || 'Không bật/tắt được Off-the-Record.');
      if (identity.current !== id) return;
      setOtr({
        active: Boolean(value.active),
        started_at_ms: typeof value.started_at_ms === 'number' ? value.started_at_ms : null,
        expires_at_ms: typeof value.expires_at_ms === 'number' ? value.expires_at_ms : null,
        receipts: Array.isArray(value.receipts) ? value.receipts : [],
      });
    } catch (e) { if (identity.current === id) setError((e as Error).message); }
    finally { if (identity.current === id) setOtrBusy(false); }
  }
  async function scrubLastMinute() {
    const id = meetingId;
    setOtrBusy(true); setError('');
    try {
      const r = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/off-the-record`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scrub_last_seconds: 60, trigger: 'button' }),
      });
      const value = await r.json();
      if (!r.ok) throw new Error(value.detail || 'Không xóa được 60 giây gần nhất.');
      if (identity.current !== id) return;
      setOtr(cur => ({ ...cur, receipts: Array.isArray(value.receipts) ? value.receipts : cur.receipts }));
      const scrubbedIds = Array.isArray(value.scrubbed_segments)
        ? value.scrubbed_segments.filter((s: unknown): s is string => typeof s === 'string' && s.length > 0)
        : [];
      const marker = typeof value.receipt?.marker === 'string' ? value.receipt.marker : '';
      if (scrubbedIds.length > 0 && marker) {
        applyLiveTranscriptRedaction(id, scrubbedIds, marker);
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('tina:transcript-corrected', { detail: { meetingId: id, redacted: true } }));
      }
    } catch (e) { if (identity.current === id) setError((e as Error).message); }
    finally { if (identity.current === id) setOtrBusy(false); }
  }
  async function summonOrDismissVoice() {
    const id = meetingId;
    setHandoffBusy(true); setError('');
    const isLive = captureMode?.capture_mode === 'live_voice_bot';
    if (!isLive && (captureMode?.capture_mode === 'bot_free_desktop' || captureMode?.capture_mode === 'bot_free_extension')) {
      priorBotFreeRef.current = captureMode.capture_mode;
    }
    try {
      const endpoint = isLive ? 'dismiss-voice' : 'summon-voice';
      const payload = isLive
        ? { return_mode: priorBotFreeRef.current }
        : { audience_mode: policy.audience_mode || 'internal', whisper_enabled: Boolean(policy.whisper_enabled) };
      const r = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/${endpoint}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      const value = await r.json();
      if (!r.ok) throw new Error(value.detail || 'Không chuyển được chế độ thu âm.');
      if (identity.current !== id) return;
      setCaptureMode({
        capture_mode: value.capture_mode,
        voice_assistant_capable: value.capture_mode === 'live_voice_bot',
        handoff_watermark_ms: typeof value.handoff_watermark_ms === 'number' ? value.handoff_watermark_ms : null,
      });
      if (!isLive) {
        syncRevision.current = true;
        setPolicyConflict(false);
      }
    } catch (e) { if (identity.current === id) setError((e as Error).message); }
    finally { if (identity.current === id) setHandoffBusy(false); }
  }
  async function stop() {
    if (!nativeId) return;
    const id = meetingId; setBusy(true); setError('');
    try {
      const botPlatform = platformApiSlug(platform);
      const r = await fetch(`/api/bots/${encodeURIComponent(botPlatform)}/${encodeURIComponent(nativeId)}/speak`, { method: 'DELETE' });
      if (!r.ok) throw new Error('Chưa dừng được câu trả lời; hãy kiểm tra bot.');
    } catch (e) { if (identity.current === id) setError((e as Error).message); }
    finally { if (identity.current === id) setBusy(false); }
  }
  const detail = runtime.diagnostic && runtime.diagnostic.expires_at_ms > Date.now() ? runtime.diagnostic : null;
  const audio = runtime.session_active !== false && runtime.heartbeat_fresh !== false && runtime.audio
    && Date.now() - runtime.audio.observed_at_ms < 15000 ? runtime.audio : null;
  const summary = !policy.enabled ? 'Đang tắt'
    : runtime.session_active === false ? 'Chưa có bot đang hoạt động'
      : runtime.heartbeat_fresh === false ? 'Chưa nhận trạng thái bot'
        : runtime.state === 'OFF' ? (detail?.code === 'starting' ? 'Đang khởi động voice' : 'Chưa sẵn sàng') : stateLabel[runtime.state] || runtime.state;
  return <>{!repliesOnly && <details onToggle={event => setOpen(event.currentTarget.open)} style={{ margin: '0 24px 10px', padding: '9px 12px', border: '1px solid var(--line2)', borderRadius: 8 }}>
    <summary style={{ cursor: 'pointer', fontSize: 13 }}>Voice assistant · {summary}{otr.active ? ' · Off-the-Record' : ''}</summary>
    <div style={{ display: 'grid', gridTemplateColumns:'minmax(0, 1fr)', minWidth:0, gap: 10, paddingTop: 12, maxWidth: 600, fontSize: 13 }}>
      <p style={{ margin: 0, color: 'var(--t3)', lineHeight: 1.5 }}>Tên gọi có sẵn: TINA, TINA ơi, tin ơi, ti na ơi, tiên na ơi, tinh anh ơi, tin anh ơi — ở đầu câu, không phân biệt hoa/thường. Meeting Google Meet và Microsoft Teams mới mặc định bật Voice assistant và lọc tạp âm, dùng transcript của chính meeting; bạn có thể tắt hoặc đổi nguồn bên dưới.</p>
      <details style={{minWidth:0}}>
        <summary style={{cursor:'pointer'}}>Audio theo kênh{audio ? ` · ${audio.channels.length}` : ''}</summary>
        {!audio?.channels.length ? <p role="status" style={{color:'var(--t3)'}}>Chưa có số đo audio mới. Cần bot mới có hỗ trợ chẩn đoán.</p> : <>
          <div style={{overflowX:'auto',marginTop:8}}><table aria-label="Chẩn đoán audio theo kênh" style={{width:'100%',borderCollapse:'collapse',fontSize:12,textAlign:'left'}}>
            <thead><tr>{['Kênh / tín hiệu','Frame','Thiếu / chồng mẫu','Capture → bot','Chờ worker','Tổng ASR'].map(label=><th key={label} scope="col" style={{padding:6,whiteSpace:'nowrap'}}>{label}</th>)}</tr></thead>
            <tbody>{audio.channels.map(row => {
              const fresh = Date.now() - row.last_frame_ms < 3000;
              const asrFresh = row.asr_at_ms != null && Date.now() - row.asr_at_ms < 15000;
              return <tr key={row.channel} style={{borderTop:'1px solid var(--line2)'}}>
                <th scope="row" style={{padding:6,fontWeight:500}}>#{row.channel} · {!fresh ? 'Chưa có frame mới' : row.rms >= .0001 ? 'Có âm thanh' : 'Yên'}
                  <div style={{fontSize:11,color:'var(--t3)'}}>{row.asr_inflight ? `${row.asr_inflight} lượt ASR đang chờ/xử lý` : 'ASR rảnh'} · {row.asr_errors} lỗi</div></th>
                <td style={{padding:6}}>{row.frames}</td>
                <td style={{padding:6}}>{row.sample_clock ? `${row.gap_samples} / ${row.overlap_samples}` : 'Không có sample clock'}
                  {row.clock_resets > 0 && <div>{row.clock_resets} lần clock về 0</div>}</td>
                <td style={{padding:6,whiteSpace:'nowrap'}}>{fresh ? ms(row.capture_lag_ms) : '—'}</td>
                <td style={{padding:6,whiteSpace:'nowrap'}}>{asrFresh ? ms(row.queue_ms) : '—'}</td>
                <td style={{padding:6,whiteSpace:'nowrap'}}>{asrFresh ? ms(row.roundtrip_ms) : '—'}
                  {asrFresh && <div style={{fontSize:11,color:'var(--t3)'}}>Đuôi audio → gửi: {ms(row.capture_age_ms)}</div>}</td>
              </tr>;
            })}</tbody>
          </table></div>
          <p style={{margin:'6px 0',fontSize:11,color:'var(--t3)'}}>Cập nhật khoảng 2–3 giây · chỉ chủ meeting xem. Có âm thanh không đồng nghĩa có lời nói. Thiếu/chồng là khoảng trống/chồng sample index quan sát được, chưa khẳng định mất gói mạng. Thời gian ASR là lượt gần nhất; “—” nghĩa chưa có số đo.</p>
        </>}
      </details>
      {loaded && !available && <p role="status" style={{ margin: 0 }}>Cần tạo bot mới có bật phát giọng nói sau khi dịch vụ TTS được cấu hình.</p>}
      {loaded && policy.enabled && <div role="status" aria-label="Chẩn đoán Voice assistant"
        style={{ padding: '10px 12px', background: 'var(--panel2)', border: '1px solid var(--line2)', borderRadius: 6, lineHeight: 1.5 }}>
        <div style={{ fontWeight: 600 }}>Hoạt động gần nhất</div>
        {detail ? <>
          <div>{diagnosticLabel[detail.code] || 'Đang cập nhật trạng thái hỏi đáp.'}</div>
          {detail.heard_prefix && <div style={{ marginTop: 5 }}>ASR vừa nghe (3 từ đầu): <q>{detail.heard_prefix}</q></div>}
          <div style={{ fontSize: 11, color: 'var(--t3)', marginTop: 5 }}>
            {new Date(detail.observed_at_ms).toLocaleTimeString('vi-VN')} · Chỉ chủ meeting xem · Tự ẩn sau 30 giây
          </div>
        </> : <div>{runtime.session_active === false ? 'Tạo hoặc tiếp tục bot để nhận trạng thái mới.'
          : runtime.heartbeat_fresh === false ? 'Chưa nhận được trạng thái mới từ bot; chẩn đoán cũ đã được ẩn.'
            : 'Chưa có chẩn đoán mới. Khi bạn nói, kết quả nhận tên và bước xử lý sẽ hiện ở đây.'}</div>}
      </div>}
      <label><input type="checkbox" checked={Boolean(policy.enabled)} disabled={!loaded || busy || (!available && !policy.enabled)} onChange={e => edit({ enabled: e.target.checked })} /> Bật Voice assistant cho meeting này</label>
      <label><input type="checkbox" checked={Boolean(policy.noise_suppression)} disabled={!loaded||busy||!available} onChange={e=>edit({noise_suppression:e.target.checked})}/> Lọc tạp âm</label>
      <div style={{fontSize:12,color:'var(--t3)',lineHeight:1.5}}>Mặc định bật cho meeting mới · CPU · cần bot mới sau cập nhật. Áp dụng cho cả ASR và VAD, giữ bản audio nhận về. Lọc có thể làm sai tên/phụ âm; chưa bật AGC, HPF hoặc AEC.
        <div role="status">Trạng thái lọc: {({off:'Tắt',starting:'Đang khởi động / chờ audio',low:'Đang lọc tạp âm',failed:'Bộ lọc lỗi — đang dùng audio gốc'} as Record<string,string>)[audio?.noise_suppression||'']||'Chưa có số đo từ bot'}</div>
      </div>
      <label style={{ display: 'grid', gap: 6 }}>Biến thể tên TINA mà ASR thường nhận được
        <input aria-label="Biến thể tên TINA" disabled={!loaded || busy} value={variantInput}
          placeholder="Ví dụ: ti na, ti na ơi" onChange={e => { setVariantInput(e.target.value); edit({ wake_variants: e.target.value.split(',').map(v => v.trim()).filter(Boolean) }); }} />
        <span style={{ color: 'var(--t3)', fontSize: 12 }}>Các tên mặc định ở trên đã có sẵn, không cần thêm hay lưu lại. Chỉ nhập biến thể khác nếu cần, phân cách bằng dấu phẩy rồi lưu. “Anh ơi” vẫn không được dùng.</span>
      </label>
      <fieldset disabled={!loaded || busy} style={{ border: '1px solid var(--line2)', borderRadius: 6, display: 'grid', gap: 8 }}>
        <legend>Tường lửa 2 kênh (Public Voice vs Private Whisper)</legend>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          Chế độ phòng họp
          <select aria-label="Chế độ phòng họp" value={policy.audience_mode ?? 'internal'} onChange={e => {
            const nextMode = e.target.value as 'internal' | 'external';
            edit({
              audience_mode: nextMode,
              ...(nextMode === 'external' ? { whisper_enabled: true } : policy.whisper_enabled !== undefined ? { whisper_enabled: policy.whisper_enabled } : {}),
            });
          }}>
            <option value="internal">Nội bộ (Internal)</option>
            <option value="external">Có khách / Đối tác — Tường lửa 2 kênh (External)</option>
          </select>
        </label>
        <label><input type="checkbox" checked={Boolean(policy.whisper_enabled)} onChange={e => edit({ whisper_enabled: e.target.checked })} /> Hiện thẻ nhắc kín (Private Whisper) cho riêng chủ phòng</label>
      </fieldset>
      <fieldset disabled={!loaded || busy} style={{ border: '1px solid var(--line2)', borderRadius: 6, display: 'grid', gap: 8 }}>
        <legend>Nguồn được phép đọc cho cả phòng (Public Voice)</legend>
        <label><input type="checkbox" checked={Boolean(policy.include_transcript)} onChange={e => edit({ include_transcript: e.target.checked })} /> Transcript của meeting này</label>
        <label><input type="checkbox" checked={Boolean(policy.include_approved_actions)} onChange={e => edit({ include_approved_actions: e.target.checked })} /> Task và quyết định đã duyệt của meeting này</label>
        {[...new Set([...documents.map(doc => doc.path), ...(policy.documents || [])])].map(path => <label key={path}><input type="checkbox" checked={(policy.documents || []).includes(path)} onChange={e => {
          const currentDocs = policy.documents || [];
          const nextDocs = e.target.checked
            ? (currentDocs.includes(path) ? currentDocs : [...currentDocs, path])
            : currentDocs.filter(p => p !== path);
          const patch: Partial<Policy> = { documents: nextDocs };
          if (e.target.checked && policy.private_documents !== undefined) {
            patch.private_documents = policy.private_documents.filter(p => p !== path);
          }
          edit(patch);
        }} /> {documents.find(doc => doc.path === path)?.title || `${path} (không còn liên kết)`}</label>)}
      </fieldset>
      <fieldset disabled={!loaded || busy} style={{ border: '1px solid var(--line2)', borderRadius: 6, display: 'grid', gap: 8 }}>
        <legend>Tài liệu nội bộ — Cấm đọc ra loa, chỉ hiện Private Whisper</legend>
        {[...new Set([...documents.map(doc => doc.path), ...(policy.private_documents || [])])].map(path => {
          const title = documents.find(doc => doc.path === path)?.title || path;
          return <label key={path}><input type="checkbox" checked={(policy.private_documents || []).includes(path)} onChange={e => {
            const currentPrivate = policy.private_documents || [];
            const nextPrivate = e.target.checked
              ? (currentPrivate.includes(path) ? currentPrivate : [...currentPrivate, path])
              : currentPrivate.filter(p => p !== path);
            edit({
              private_documents: nextPrivate,
              ...(e.target.checked ? { documents: (policy.documents || []).filter(p => p !== path) } : {}),
            });
          }} /> Riêng tư (chỉ Whisper): {title}</label>;
        })}
      </fieldset>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <button type="button" style={button} disabled={otrBusy || ended} onClick={() => void toggleOffTheRecord(!otr.active)}>
          {otr.active ? 'Đang Off-the-Record · Bấm để ghi lại' : 'Off-the-Record (Cắt ghi ở RAM)'}
        </button>
        <button type="button" style={button} disabled={otrBusy || ended} onClick={() => void scrubLastMinute()}>
          Xóa 60 giây vừa nói
        </button>
        {captureMode && !ended && <button type="button" style={button} disabled={handoffBusy} onClick={() => void summonOrDismissVoice()}>
          {captureMode.capture_mode === 'live_voice_bot' ? 'Về chế độ Bot-Free' : 'Summon Voice Bot (Giữ nguyên ngữ cảnh)'}
        </button>}
      </div>
      {Array.isArray(otr.receipts) && otr.receipts.length > 0 && <div role="status" style={{ fontSize: 12, color: 'var(--t3)' }}>
        Biên nhận xóa minh bạch: {otr.receipts.slice(-3).map(r => r.marker).join(' · ')}
      </div>}
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" style={button} disabled={!loaded || busy || (!dirty.current && runtime.state !== 'ERROR')} onClick={save}>Lưu cấu hình</button>
        {nativeId && policy.enabled && <button type="button" style={button} disabled={busy} onClick={stop}>Dừng câu trả lời</button>}
      </div>
      {error && <p role="alert" style={{ margin: 0, color: 'var(--warn)', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <span>{error}</span>
        {policyConflict && <button type="button" style={button} onClick={reloadLatestPolicy}>Tải lại cấu hình mới</button>}
      </p>}
    </div>
  </details>}
    {chatgptPlanIssue && <div style={{ margin: repliesOnly ? 0 : '0 24px 16px' }}><ChatGPTPlanNotice issue={chatgptPlanIssue} /></div>}
    {repliesOnly && error && <p role="alert" style={{ margin: '0 0 8px', color: 'var(--warn)', fontSize: 12 }}>Không tải được câu trả lời của TINA.</p>}
    {replies.length > 0 && <section aria-label="TINA trả lời" style={{ margin: repliesOnly ? 0 : '0 24px 16px', display: 'grid', gap: 8, maxHeight: repliesOnly ? undefined : '30vh', overflowY: repliesOnly ? 'visible' : 'auto', flexShrink: 0 }}>
      {[...replies].reverse().map(reply => <article key={reply.request_id} style={{ padding: 12, border: '1px solid var(--line2)', borderRadius: 8, background: 'var(--panel2)' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', fontSize: 12 }}>
          <strong>TINA trả lời</strong><span role="status" style={{ color: 'var(--t2)' }}>{replyLabel[reply.state] || 'Chưa xác nhận'}</span>
          {reply.answer_kind&&<span style={{color:'var(--t3)'}}>{reply.answer_kind==='web'?'Web':reply.answer_kind==='general'?'Kiến thức chung':reply.answer_kind==='assistant'?'Trợ lý':'Nguồn meeting'}</span>}
          <time dateTime={new Date(reply.created_at_ms).toISOString()} style={{ marginLeft: 'auto', color: 'var(--t3)' }}>{new Date(reply.created_at_ms).toLocaleTimeString('vi-VN')}</time>
        </div>
        <p style={{ margin: '8px 0 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 14, lineHeight: 1.6 }}>{reply.state==='stopped'&&reply.played_text!=null ? reply.played_text||'Chưa có câu nào được phát trọn vẹn.' : reply.text}</p>
        {!!reply.links?.length&&<div style={{display:'flex',gap:10,flexWrap:'wrap',marginTop:6}}>{reply.links.filter(link=>/^https?:\/\//i.test(link.url)).map(link=><a key={link.url} href={link.url} target="_blank" rel="noopener noreferrer" style={{color:'var(--accent)',fontSize:12}}>{link.title}</a>)}</div>}
        {reply.whisper && <aside aria-label="Private Whisper riêng tư" style={{ marginTop: 10, padding: 10, border: '1px dashed var(--accent)', borderRadius: 6, background: 'var(--panel)', fontSize: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontWeight: 600 }}>
            <span>Private Whisper (Chỉ riêng bạn thấy)</span>
            <span style={{ color: 'var(--t3)' }}>
              {reply.whisper.audience_mode === 'external' ? 'Tường lửa khách hàng' : 'Nội bộ'} · Giữ kín {reply.whisper.withheld_count} nguồn
              {reply.whisper.leak_audit?.clean ? ' · 0% Leak' : ' · Đã chặn rò rỉ'}
            </span>
          </div>
          <p style={{ margin: '6px 0 0', color: 'var(--t2)' }}>{reply.whisper.note}</p>
          {(reply.whisper.withheld_sources || []).map((src, idx) => <blockquote key={`${src.path || src.segment_id || idx}`} style={{ margin: '6px 0 0', paddingLeft: 8, borderLeft: '2px solid var(--accent)', color: 'var(--t2)' }}>
            <div style={{ fontSize: 11, color: 'var(--t3)' }}>{src.path || src.speaker_name || 'Nguồn nội bộ'}{src.withheld_reason ? ` · ${src.withheld_reason}` : ''}</div>
            <div>{src.quote}</div>
            {src.kind === 'transcript' && src.segment_id && src.meeting_id && <audio controls preload="none" style={{ marginTop: 4 }} src={`/api/transcripts/by-id/${encodeURIComponent(String(src.meeting_id))}/segments/${encodeURIComponent(src.segment_id)}/audio`} />}
          </blockquote>)}
        </aside>}
        {!!reply.source_count && <div style={{ marginTop: 8 }}>
          <button type="button" aria-expanded={sourceReply === reply.request_id}
            onClick={() => setSourceReply(sourceReply === reply.request_id ? null : reply.request_id)}
            style={{ ...button, fontSize: 12, padding: '4px 8px', color: 'var(--accent)' }}>
            {sourceReply === reply.request_id ? 'Ẩn nguồn' : `Nguồn · ${reply.source_count}`}
          </button>
          {sourceReply === reply.request_id && <VoiceReplySources key={`${meetingId}:${reply.request_id}`} base={base} requestId={reply.request_id} />}
        </div>}
        {['stopped', 'failed', 'unconfirmed'].includes(reply.state) && <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--t3)' }}>{reply.state==='stopped'&&reply.played_text!=null?'Chỉ hiển thị các câu đã phát trọn vẹn.':'TINA có thể chưa đọc hết nội dung này.'}</p>}
      </article>)}
    </section>}
  </>;
}
