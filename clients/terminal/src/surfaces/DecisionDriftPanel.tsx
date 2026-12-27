"use client";
import { useCallback, useEffect, useRef, useState } from 'react';

export interface DecisionEvidence {
  meeting_id: number;
  platform: string;
  meeting_title?: string;
  segment_id?: string | null;
  speaker: string;
  start_ms: number;
  end_ms: number;
  quote: string;
  fingerprint: string;
  audio_url?: string | null;
}

export interface DecisionDriftAlert {
  alert_id: string;
  decision_id: string;
  decision_title: string;
  decision_path?: string | null;
  conflict_kind: 'schedule_shift' | 'budget_or_number_change' | 'owner_change' | 'polarity_reversal';
  confidence: number;
  summary: string;
  prior_value: string;
  current_value: string;
  prior_evidence: DecisionEvidence;
  current_evidence: DecisionEvidence;
  cross_platform: boolean;
  fingerprint?: string;
  original_audio_url?: string | null;
  current_audio_url?: string | null;
}

interface GitCommitEntry {
  sha: string;
  at: string;
  subject: string;
  diff: string;
}

const EMPTY_ALERTS: DecisionDriftAlert[] = [];

const conflictLabel: Record<DecisionDriftAlert['conflict_kind'], string> = {
  schedule_shift: 'Dời lịch / Deadline',
  budget_or_number_change: 'Thay đổi ngân sách / con số',
  owner_change: 'Đổi người phụ trách',
  polarity_reversal: 'Đảo ngược quyết định / công nghệ',
};

const platformLabel: Record<string, string> = {
  google_meet: 'Google Meet',
  teams: 'Microsoft Teams',
  discord: 'Discord',
  zoom: 'Zoom',
};

const btnStyle = {
  padding: '5px 10px',
  background: 'var(--panel2)',
  color: 'var(--t1)',
  border: '1px solid var(--line2)',
  borderRadius: 6,
  cursor: 'pointer',
  fontSize: 12,
} as const;

const CANONICAL_SEGMENT_AUDIO_RE = /^\/api\/transcripts\/by-id\/[1-9]\d*\/segments\/[^?#\s/]+\/audio$/;

function audioUrlOf(explicit: string | null | undefined, fallback: string | null | undefined): string | null {
  const raw = explicit !== undefined ? explicit : fallback;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed && CANONICAL_SEGMENT_AUDIO_RE.test(trimmed) && !trimmed.includes('..') ? trimmed : null;
}

/**
 * Cross-Platform Contradiction & Decision Drift Panel (Pillar 2B).
 * Automatically surfaces drift alerts returned by GET /api/workspace/meeting-knowledge/{meetingId}
 * (zero extra requests on mount) and lets the user trigger an on-demand rescan or 1-click Git resolution.
 */
export function DecisionDriftPanel({
  meetingId,
  slug,
  segmentCount = 0,
  initialAlerts,
  onResolved,
}: {
  meetingId: string;
  slug?: string | null;
  segmentCount?: number;
  initialAlerts?: DecisionDriftAlert[];
  onResolved?: () => unknown;
}) {
  const incoming = Array.isArray(initialAlerts) ? initialAlerts : EMPTY_ALERTS;
  const incomingKey = incoming
    .map(a => `${a.alert_id}:${a.decision_id}:${a.current_value}:${a.fingerprint ?? a.current_evidence?.fingerprint ?? ''}`)
    .join('|');
  const [alerts, setAlerts] = useState<DecisionDriftAlert[]>(incoming);
  const [busy, setBusy] = useState(false);
  const [scanned, setScanned] = useState(false);
  const [resolving, setResolving] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [historyByDecision, setHistoryByDecision] = useState<Record<string, GitCommitEntry[]>>({});
  const prevIncomingKey = useRef(incomingKey);
  const prevMeetingId = useRef(meetingId);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (prevMeetingId.current !== meetingId) {
      prevMeetingId.current = meetingId;
      prevIncomingKey.current = incomingKey;
      setAlerts(incoming);
      setScanned(false);
      setResolving(null);
      setError('');
      setHistoryByDecision({});
      return;
    }
    if (incomingKey !== prevIncomingKey.current) {
      prevIncomingKey.current = incomingKey;
      setAlerts(incoming);
    }
  }, [incoming, incomingKey, meetingId]);

  const slugQuery = slug && slug.trim() ? `?slug=${encodeURIComponent(slug.trim())}` : '';

  const scan = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/workspace/meeting-knowledge/${encodeURIComponent(meetingId)}/detect-drift${slugQuery}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Không kiểm tra được Decision Drift.');
      if (!mounted.current) return;
      setAlerts(Array.isArray(data.alerts) ? data.alerts : []);
      setScanned(true);
    } catch (e) {
      if (mounted.current) setError((e as Error).message);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [meetingId, slugQuery]);

  async function resolveAlert(alert: DecisionDriftAlert, action: 'update_decision' | 'keep_original' | 'mark_contested') {
    setResolving(alert.alert_id);
    setError('');
    const alertFingerprint = alert.fingerprint ?? alert.current_evidence?.fingerprint;
    const payload: Record<string, unknown> = action === 'update_decision'
      ? {
          action,
          new_title: alert.decision_title,
          new_value: alert.current_value,
          current_evidence: alert.current_evidence,
          ...(alertFingerprint ? { alert_fingerprint: alertFingerprint } : {}),
        }
      : action === 'keep_original'
        ? {
            action,
            ...(alertFingerprint ? { alert_fingerprint: alertFingerprint } : {}),
          }
        : {
            action,
            current_evidence: alert.current_evidence,
            ...(alertFingerprint ? { alert_fingerprint: alertFingerprint } : {}),
          };
    try {
      const res = await fetch(`/api/workspace/decisions/${encodeURIComponent(alert.decision_id)}/resolve-drift${slugQuery}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 404) {
          const detail = typeof data.detail === 'string' ? data.detail : '';
          const isPilotDisabled = !detail || /agent endpoints are disabled/i.test(detail);
          throw new Error(isPilotDisabled ? 'Cập nhật Decision Log trong Git cần bật chế độ Wiki workspace.' : detail);
        }
        throw new Error(data.detail || 'Không cập nhật được Decision Log.');
      }
      if (!mounted.current) return;
      if (Array.isArray(data.history)) {
        setHistoryByDecision(prev => ({ ...prev, [alert.decision_id]: data.history }));
      }
      setAlerts(prev => prev.filter(item => item.alert_id !== alert.alert_id));
      await onResolved?.();
    } catch (e) {
      if (mounted.current) setError((e as Error).message);
    } finally {
      if (mounted.current) setResolving(null);
    }
  }

  const hasHistory = Object.keys(historyByDecision).length > 0;
  if (alerts.length === 0 && segmentCount <= 0 && !error && !hasHistory) {
    return null;
  }

  return (
    <section aria-label="Phát hiện vênh quyết định xuyên nền tảng" style={{ margin: '10px 0', padding: 12, border: '1px solid var(--line2)', borderRadius: 8, background: 'var(--panel2)', display: 'grid', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div>
          <strong style={{ fontSize: 13 }}>Decision Drift Detector (Git Knowledge Graph)</strong>
          <div style={{ fontSize: 12, color: 'var(--t3)' }}>Đối chiếu tự động với quyết định đã chốt xuyên Google Meet · MS Teams · Discord</div>
        </div>
        {segmentCount > 0 && (
          <button type="button" style={btnStyle} disabled={busy} onClick={() => void scan()}>
            {busy ? 'Đang quét…' : 'Quét lại mâu thuẫn quyết định'}
          </button>
        )}
      </div>
      {error && <p role="alert" style={{ margin: 0, color: 'var(--warn)', fontSize: 12 }}>{error}</p>}
      {!busy && scanned && alerts.length === 0 && !error && (
        <p role="status" style={{ margin: 0, fontSize: 12, color: 'var(--t3)' }}>Chưa phát hiện mâu thuẫn nào với Decision Log trong Git.</p>
      )}
      {alerts.map(alert => {
        const priorAudioUrl = audioUrlOf(alert.original_audio_url, alert.prior_evidence?.audio_url);
        const currentAudioUrl = audioUrlOf(alert.current_audio_url, alert.current_evidence?.audio_url);
        return (
          <article key={alert.alert_id} style={{ padding: 10, border: '1px solid var(--line2)', borderRadius: 6, background: 'var(--panel)', display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: 12, alignItems: 'center' }}>
              <strong>{conflictLabel[alert.conflict_kind]}</strong>
              {alert.cross_platform && <span style={{ color: 'var(--accent)' }}>Xuyên nền tảng</span>}
              <span style={{ marginLeft: 'auto', color: 'var(--t3)' }}>Độ tin cậy {Math.round(alert.confidence * 100)}%</span>
            </div>
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5 }}>{alert.summary}</p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 }}>
              <div style={{ padding: 8, border: '1px solid var(--line2)', borderRadius: 6, fontSize: 12 }}>
                <div style={{ color: 'var(--t3)', fontWeight: 600 }}>
                  Quyết định gốc · {platformLabel[alert.prior_evidence.platform] || alert.prior_evidence.platform} (#{alert.prior_evidence.meeting_id})
                </div>
                <blockquote style={{ margin: '4px 0', color: 'var(--t1)' }}>{alert.prior_evidence.quote}</blockquote>
                {priorAudioUrl && (
                  <audio controls preload="none" aria-label="Nghe 5 giây gốc buổi trước" src={priorAudioUrl} style={{ width: '100%' }} />
                )}
              </div>
              <div style={{ padding: 8, border: '1px solid var(--line2)', borderRadius: 6, fontSize: 12 }}>
                <div style={{ color: 'var(--t3)', fontWeight: 600 }}>
                  Phát ngôn mới · {platformLabel[alert.current_evidence.platform] || alert.current_evidence.platform} (#{alert.current_evidence.meeting_id})
                </div>
                <blockquote style={{ margin: '4px 0', color: 'var(--t1)' }}>{alert.current_evidence.quote}</blockquote>
                {currentAudioUrl && (
                  <audio controls preload="none" aria-label="Nghe 5 giây gốc buổi này" src={currentAudioUrl} style={{ width: '100%' }} />
                )}
              </div>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <button type="button" style={btnStyle} disabled={resolving === alert.alert_id} onClick={() => void resolveAlert(alert, 'update_decision')}>
                Cập nhật Decision Log (Git Commit)
              </button>
              <button type="button" style={btnStyle} disabled={resolving === alert.alert_id} onClick={() => void resolveAlert(alert, 'mark_contested')}>
                Đánh dấu tranh chấp
              </button>
              <button type="button" style={btnStyle} disabled={resolving === alert.alert_id} onClick={() => void resolveAlert(alert, 'keep_original')}>
                Giữ quyết định cũ
              </button>
            </div>
          </article>
        );
      })}
      {Object.entries(historyByDecision).map(([id, commits]) => (
        <details key={id} open style={{ fontSize: 12 }}>
          <summary style={{ cursor: 'pointer' }}>Lịch sử Git diff · {id} ({commits.length} commit)</summary>
          {commits.slice(0, 2).map(c => (
            <pre key={c.sha} style={{ margin: '6px 0', padding: 8, overflowX: 'auto', background: 'var(--panel)', borderRadius: 6, fontSize: 11 }}>
              {`${c.sha} · ${c.subject}\n${c.diff}`}
            </pre>
          ))}
        </details>
      ))}
    </section>
  );
}
