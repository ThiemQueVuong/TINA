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
  decision_trust_tier?: 'human-reviewed' | 'machine-confirmed' | 'unverified';
  decision_stale?: boolean;
  decision_verified_before_last_change?: boolean;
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

const conflictLabelEn: Record<DecisionDriftAlert['conflict_kind'], string> = {
  schedule_shift: 'Schedule / Deadline shift',
  budget_or_number_change: 'Budget / Number change',
  owner_change: 'Owner change',
  polarity_reversal: 'Decision / Tech reversal',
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
const CANONICAL_DECISION_PATH_RE = /^kg\/entities\/decision\/[a-z0-9][a-z0-9_.-]*\.md$/i;
const RESERVED_DECISION_FILENAMES = new Set(['index.md', 'log.md']);

function buttonStyle(disabled: boolean) {
  return disabled
    ? { ...btnStyle, opacity: 0.6, cursor: 'not-allowed' as const }
    : btnStyle;
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function deriveUpdatedDecisionTitle(
  alert: DecisionDriftAlert,
  action: 'update_decision' | 'supersede_decision',
): string {
  const base = alert.decision_title.trim();
  const prior = alert.prior_value.trim();
  const curr = alert.current_value.trim();
  if (!curr) return base;
  if (prior) {
    const priorRe = new RegExp(escapeRegExp(prior), 'i');
    if (priorRe.test(base)) {
      return base.replace(priorRe, curr).slice(0, 240);
    }
  }
  if (action === 'supersede_decision' && !base.toLowerCase().includes(curr.toLowerCase())) {
    const root = base.split(/\s*(?:→|->)\s*/)[0]?.trim() || base;
    return `${root} → ${curr}`.slice(0, 240);
  }
  return base;
}

function audioUrlOf(explicit: string | null | undefined, fallback: string | null | undefined): string | null {
  const raw = explicit !== undefined ? explicit : fallback;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed && CANONICAL_SEGMENT_AUDIO_RE.test(trimmed) && !trimmed.includes('..') ? trimmed : null;
}

function safeDecisionPath(path: string | null | undefined): string | null {
  if (typeof path !== 'string') return null;
  const trimmed = path.trim();
  if (!trimmed || trimmed.includes('..') || !CANONICAL_DECISION_PATH_RE.test(trimmed)) return null;
  const baseName = trimmed.slice(trimmed.lastIndexOf('/') + 1).toLowerCase();
  if (RESERVED_DECISION_FILENAMES.has(baseName)) return null;
  return trimmed;
}

function decisionHubHref(path: string | null | undefined, slug?: string | null): string | null {
  const cleanPath = safeDecisionPath(path);
  if (!cleanPath) return null;
  const qs = new URLSearchParams({ nav: 'knowledge', doc: cleanPath });
  if (slug && slug.trim()) qs.set('ws', slug.trim());
  return `/?${qs.toString()}`;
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
  allowScanWhenEmpty = false,
  locale = 'vi',
  initialAlerts,
  onOpenDocument,
  onResolved,
}: {
  meetingId: string;
  slug?: string | null;
  segmentCount?: number;
  allowScanWhenEmpty?: boolean;
  locale?: 'vi' | 'en';
  initialAlerts?: DecisionDriftAlert[];
  onOpenDocument?: (path: string, slug?: string) => void;
  onResolved?: () => unknown;
}) {
  const isEn = locale === 'en';
  const cleanSlug = slug && slug.trim() ? slug.trim() : null;
  const incoming = Array.isArray(initialAlerts) ? initialAlerts : EMPTY_ALERTS;
  const incomingKey = incoming
    .map(
      a =>
        `${a.alert_id}:${a.decision_id}:${a.decision_path ?? ''}:${a.decision_trust_tier ?? ''}:${a.decision_stale ? 1 : 0}:${a.decision_verified_before_last_change ? 1 : 0}:${a.current_value}:${a.fingerprint ?? a.current_evidence?.fingerprint ?? ''}`,
    )
    .join('|');
  const [alerts, setAlerts] = useState<DecisionDriftAlert[]>(incoming);
  const [busy, setBusy] = useState(false);
  const [scanned, setScanned] = useState(false);
  const [resolvingIds, setResolvingIds] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState('');
  const [historyByDecision, setHistoryByDecision] = useState<Record<string, GitCommitEntry[]>>({});
  const [supersededLinks, setSupersededLinks] = useState<
    Array<{ oldId: string; replacementPath: string; title: string; newValue?: string; slug: string | null }>
  >([]);
  const [contestedLinks, setContestedLinks] = useState<
    Array<{ decisionId: string; path: string | null; title: string; slug: string | null }>
  >([]);
  const prevIncomingKey = useRef(incomingKey);
  const prevContextKey = useRef(`${meetingId}::${cleanSlug ?? ''}`);
  const requestEpochRef = useRef(0);
  const busyRef = useRef(false);
  const resolvingIdsRef = useRef<Set<string>>(new Set());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      requestEpochRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const contextKey = `${meetingId}::${cleanSlug ?? ''}`;
    if (prevContextKey.current !== contextKey) {
      prevContextKey.current = contextKey;
      prevIncomingKey.current = incomingKey;
      requestEpochRef.current += 1;
      busyRef.current = false;
      resolvingIdsRef.current = new Set();
      setAlerts(incoming);
      setBusy(false);
      setScanned(false);
      setResolvingIds(new Set());
      setError('');
      setHistoryByDecision({});
      setSupersededLinks([]);
      setContestedLinks([]);
      return;
    }
    if (incomingKey !== prevIncomingKey.current) {
      prevIncomingKey.current = incomingKey;
      setAlerts(incoming);
    }
  }, [cleanSlug, incoming, incomingKey, meetingId]);

  const slugQuery = cleanSlug ? `?slug=${encodeURIComponent(cleanSlug)}` : '';

  const openDecisionLink = useCallback(
    (e: React.MouseEvent<HTMLAnchorElement>, path: string | null, linkSlug: string | null) => {
      if (!onOpenDocument || !path) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      onOpenDocument(path, linkSlug ?? undefined);
    },
    [onOpenDocument],
  );

  const scan = useCallback(async () => {
    if (busyRef.current || resolvingIdsRef.current.size > 0) return;
    const epoch = requestEpochRef.current;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/workspace/meeting-knowledge/${encodeURIComponent(meetingId)}/detect-drift${slugQuery}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof data.detail === 'string' && data.detail.trim() ? data.detail : (isEn ? 'Could not check Decision Drift.' : 'Không kiểm tra được Decision Drift.'));
      if (!mounted.current || requestEpochRef.current !== epoch) return;
      setAlerts(Array.isArray(data.alerts) ? data.alerts : []);
      setScanned(true);
    } catch (e) {
      if (mounted.current && requestEpochRef.current === epoch) setError((e as Error).message);
    } finally {
      if (mounted.current && requestEpochRef.current === epoch) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }, [meetingId, slugQuery, isEn]);

  async function resolveAlert(
    alert: DecisionDriftAlert,
    action: 'update_decision' | 'keep_original' | 'mark_contested' | 'supersede_decision',
  ) {
    if (busyRef.current || resolvingIdsRef.current.size > 0) return;
    const epoch = requestEpochRef.current;
    const requestSlug = cleanSlug;
    const nextResolving = new Set(resolvingIdsRef.current);
    nextResolving.add(alert.alert_id);
    resolvingIdsRef.current = nextResolving;
    setResolvingIds(nextResolving);
    setError('');
    const alertFingerprint = alert.fingerprint ?? alert.current_evidence?.fingerprint;
    const derivedTitle =
      action === 'update_decision' || action === 'supersede_decision'
        ? deriveUpdatedDecisionTitle(alert, action)
        : alert.decision_title;
    const payload: Record<string, unknown> =
      action === 'update_decision' || action === 'supersede_decision'
        ? {
            action,
            new_title: derivedTitle,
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
          throw new Error(
            isPilotDisabled
              ? (isEn ? 'Updating the Git Decision Log requires Wiki workspace mode.' : 'Cập nhật Decision Log trong Git cần bật chế độ Wiki workspace.')
              : detail,
          );
        }
        throw new Error(typeof data.detail === 'string' && data.detail.trim() ? data.detail : (isEn ? 'Could not update Decision Log.' : 'Không cập nhật được Decision Log.'));
      }
      if (!mounted.current || requestEpochRef.current !== epoch) return;
      if (Array.isArray(data.history)) {
        setHistoryByDecision(prev => ({ ...prev, [alert.decision_id]: data.history }));
      }
      if (action === 'supersede_decision' && typeof data.replacement_path === 'string') {
        const repPath = data.replacement_path;
        const repTitle =
          typeof data.replacement_decision?.title === 'string' && data.replacement_decision.title.trim()
            ? data.replacement_decision.title.trim()
            : derivedTitle;
        const repValue =
          typeof data.replacement_decision?.value === 'string' && data.replacement_decision.value.trim()
            ? data.replacement_decision.value.trim()
            : alert.current_value;
        setSupersededLinks(prev => [
          { oldId: alert.decision_id, replacementPath: repPath, title: repTitle, newValue: repValue, slug: requestSlug },
          ...prev.filter(item => item.replacementPath !== repPath),
        ]);
      } else if (action === 'mark_contested') {
        const docPath =
          safeDecisionPath(typeof data.decision?.path === 'string' ? data.decision.path : alert.decision_path) ??
          safeDecisionPath(`kg/entities/decision/${alert.decision_id}.md`);
        setContestedLinks(prev => [
          { decisionId: alert.decision_id, path: docPath, title: alert.decision_title, slug: requestSlug },
          ...prev.filter(item => item.decisionId !== alert.decision_id),
        ]);
      }
      setAlerts(prev => prev.filter(item => item.alert_id !== alert.alert_id));
      await onResolved?.();
    } catch (e) {
      if (mounted.current && requestEpochRef.current === epoch) setError((e as Error).message);
    } finally {
      if (mounted.current && requestEpochRef.current === epoch) {
        const after = new Set(resolvingIdsRef.current);
        after.delete(alert.alert_id);
        resolvingIdsRef.current = after;
        setResolvingIds(after);
      }
    }
  }

  const anyResolving = resolvingIds.size > 0;
  const hasHistory = Object.keys(historyByDecision).length > 0;
  const canScan = segmentCount > 0 || allowScanWhenEmpty;
  if (
    alerts.length === 0 &&
    !canScan &&
    !error &&
    !hasHistory &&
    supersededLinks.length === 0 &&
    contestedLinks.length === 0
  ) {
    return null;
  }

  const externalLinkProps = onOpenDocument ? {} : { target: '_blank' as const, rel: 'noopener noreferrer' };

  return (
    <section aria-label={isEn ? 'Cross-platform Decision Drift' : 'Phát hiện vênh quyết định xuyên nền tảng'} style={{ margin: '10px 0', padding: 12, border: '1px solid var(--line2)', borderRadius: 10, background: 'var(--bg, var(--panel2))', display: 'grid', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div>
          <strong style={{ fontSize: 13 }}>Decision Drift Detector (Git Knowledge Graph)</strong>
          <div style={{ fontSize: 12, color: 'var(--t3)' }}>
            {isEn
              ? 'Compares meeting statements against decisions logged across Google Meet · MS Teams · Discord'
              : 'Đối chiếu tự động với quyết định đã chốt xuyên Google Meet · MS Teams · Discord'}
          </div>
        </div>
        {canScan && (
          <button
            type="button"
            style={buttonStyle(busy || anyResolving)}
            disabled={busy || anyResolving}
            aria-busy={busy}
            onClick={() => void scan()}
          >
            {busy ? (isEn ? 'Scanning…' : 'Đang quét…') : (isEn ? 'Scan for decision conflicts' : 'Quét lại mâu thuẫn quyết định')}
          </button>
        )}
      </div>
      {error && <p role="alert" style={{ margin: 0, color: 'var(--warn)', fontSize: 12 }}>{error}</p>}
      {!busy && scanned && alerts.length === 0 && !error && (
        <p role="status" style={{ margin: 0, fontSize: 12, color: 'var(--t3)' }}>
          {isEn
            ? 'No contradictions found against your Git Decision Ledger.'
            : 'Chưa phát hiện mâu thuẫn nào với Decision Log trong Git.'}
        </p>
      )}
      {alerts.map(alert => {
        const priorAudioUrl = audioUrlOf(alert.original_audio_url, alert.prior_evidence?.audio_url);
        const currentAudioUrl = audioUrlOf(alert.current_audio_url, alert.current_evidence?.audio_url);
        const cleanDocPath = safeDecisionPath(alert.decision_path);
        const docHref = decisionHubHref(cleanDocPath, cleanSlug);
        const isAlertResolving = resolvingIds.has(alert.alert_id);
        const actionsDisabled = busy || anyResolving;
        const needsReReview =
          alert.decision_trust_tier === 'unverified' && Boolean(alert.decision_verified_before_last_change);
        return (
          <article
            key={alert.alert_id}
            aria-label={isEn ? `Decision drift alert: ${alert.decision_title}` : `Cảnh báo vênh quyết định: ${alert.decision_title}`}
            style={{ padding: 10, border: '1px solid var(--line2)', borderRadius: 8, background: 'var(--panel)', display: 'grid', gap: 8 }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: 12, alignItems: 'center' }}>
              <strong>{(isEn ? conflictLabelEn : conflictLabel)[alert.conflict_kind]}</strong>
              {alert.decision_trust_tier === 'human-reviewed' && (
                <span
                  title={isEn ? 'Original decision verified by a human (OKF v0.3)' : 'Quyết định gốc đã được con người duyệt (OKF v0.3)'}
                  style={{ padding: '1px 6px', borderRadius: 999, border: '1px solid var(--accent)', color: 'var(--accent)', fontSize: 11, fontWeight: 600 }}
                >
                  Human-reviewed
                </span>
              )}
              {alert.decision_trust_tier === 'machine-confirmed' && (
                <span
                  title={isEn ? 'Original decision confirmed automatically (OKF v0.3)' : 'Quyết định gốc được xác nhận tự động (OKF v0.3)'}
                  style={{ padding: '1px 6px', borderRadius: 999, border: '1px solid var(--line2)', color: 'var(--t2)', fontSize: 11, fontWeight: 600 }}
                >
                  Machine-confirmed
                </span>
              )}
              {needsReReview && (
                <span
                  title={isEn ? 'Decision changed after last review (OKF v0.3)' : 'Quyết định đã thay đổi sau lần duyệt gần nhất (OKF v0.3)'}
                  style={{ padding: '1px 6px', borderRadius: 999, border: '1px solid var(--warn)', color: 'var(--warn)', fontSize: 11, fontWeight: 600 }}
                >
                  Needs re-review
                </span>
              )}
              {alert.decision_stale && (
                <span
                  title={isEn ? 'Original decision is past its review date (OKF stale_after)' : 'Quyết định gốc đã quá hạn rà soát (OKF stale_after)'}
                  style={{ padding: '1px 6px', borderRadius: 999, border: '1px solid var(--warn)', color: 'var(--warn)', fontSize: 11, fontWeight: 600 }}
                >
                  Stale
                </span>
              )}
              {alert.cross_platform && <span style={{ color: 'var(--accent)' }}>{isEn ? 'Cross-platform' : 'Xuyên nền tảng'}</span>}
              <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8, color: 'var(--t3)' }}>
                {docHref && (
                  <a
                    href={docHref}
                    title={isEn ? `Open source page: ${alert.decision_title}` : `Mở trang gốc: ${alert.decision_title}`}
                    {...externalLinkProps}
                    onClick={e => openDecisionLink(e, cleanDocPath, cleanSlug)}
                    style={{ color: 'var(--accent)', textDecoration: 'underline' }}
                  >
                    {isEn ? 'Open source page' : 'Mở trang gốc'}
                  </a>
                )}
                <span>{isEn ? `Confidence ${Math.round(alert.confidence * 100)}%` : `Độ tin cậy ${Math.round(alert.confidence * 100)}%`}</span>
              </span>
            </div>
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5 }}>{alert.summary}</p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 }}>
              <div style={{ padding: 8, border: '1px solid var(--line2)', borderRadius: 6, fontSize: 12 }}>
                <div style={{ color: 'var(--t3)', fontWeight: 600 }}>
                  {isEn ? 'Original decision' : 'Quyết định gốc'} · {platformLabel[alert.prior_evidence.platform] || alert.prior_evidence.platform} (#{alert.prior_evidence.meeting_id})
                </div>
                <blockquote style={{ margin: '4px 0', color: 'var(--t1)' }}>{alert.prior_evidence.quote}</blockquote>
                {priorAudioUrl && (
                  <audio controls preload="none" aria-label={isEn ? 'Play original 5s audio clip' : 'Nghe 5 giây gốc buổi trước'} src={priorAudioUrl} style={{ width: '100%' }} />
                )}
              </div>
              <div style={{ padding: 8, border: '1px solid var(--line2)', borderRadius: 6, fontSize: 12 }}>
                <div style={{ color: 'var(--t3)', fontWeight: 600 }}>
                  {isEn ? 'New statement' : 'Phát ngôn mới'} · {platformLabel[alert.current_evidence.platform] || alert.current_evidence.platform} (#{alert.current_evidence.meeting_id})
                </div>
                <blockquote style={{ margin: '4px 0', color: 'var(--t1)' }}>{alert.current_evidence.quote}</blockquote>
                {currentAudioUrl && (
                  <audio controls preload="none" aria-label={isEn ? 'Play new 5s audio clip' : 'Nghe 5 giây gốc buổi này'} src={currentAudioUrl} style={{ width: '100%' }} />
                )}
              </div>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <button type="button" style={buttonStyle(actionsDisabled)} disabled={actionsDisabled} aria-busy={isAlertResolving} onClick={() => void resolveAlert(alert, 'supersede_decision')}>
                {isEn ? 'Create replacement (Supersede)' : 'Tạo bản thay thế (Supersede)'}
              </button>
              <button type="button" style={buttonStyle(actionsDisabled)} disabled={actionsDisabled} aria-busy={isAlertResolving} onClick={() => void resolveAlert(alert, 'update_decision')}>
                {isEn ? 'Update Decision Log (Git Commit)' : 'Cập nhật Decision Log (Git Commit)'}
              </button>
              <button type="button" style={buttonStyle(actionsDisabled)} disabled={actionsDisabled} aria-busy={isAlertResolving} onClick={() => void resolveAlert(alert, 'mark_contested')}>
                {isEn ? 'Mark contested' : 'Đánh dấu tranh chấp'}
              </button>
              <button type="button" style={buttonStyle(actionsDisabled)} disabled={actionsDisabled} aria-busy={isAlertResolving} onClick={() => void resolveAlert(alert, 'keep_original')}>
                {isEn ? 'Keep original' : 'Giữ quyết định cũ'}
              </button>
            </div>
          </article>
        );
      })}
      {supersededLinks.map(item => {
        const cleanRepPath = safeDecisionPath(item.replacementPath);
        const repHref = decisionHubHref(cleanRepPath, item.slug);
        const showValueSuffix =
          Boolean(item.newValue) && !item.title.toLowerCase().includes((item.newValue || '').toLowerCase());
        return (
          <div key={item.replacementPath} role="status" style={{ padding: 8, border: '1px solid var(--line2)', borderRadius: 6, background: 'var(--panel)', fontSize: 12, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
            <span>
              {isEn ? 'Created replacement decision (OKF v0.3): ' : 'Đã tạo quyết định thay thế chuẩn OKF v0.3: '}
              <strong>{item.title}</strong>
              {showValueSuffix ? ` (${item.newValue})` : ''}
            </span>
            {repHref && (
              <a
                href={repHref}
                title={isEn ? `Open replacement: ${item.title}` : `Mở bản thay thế: ${item.title}`}
                {...externalLinkProps}
                onClick={e => openDecisionLink(e, cleanRepPath, item.slug)}
                style={{ color: 'var(--accent)', textDecoration: 'underline', fontWeight: 600 }}
              >
                {isEn ? 'Open replacement' : 'Mở bản thay thế'}
              </a>
            )}
          </div>
        );
      })}
      {contestedLinks.map(item => {
        const conHref = decisionHubHref(item.path, item.slug);
        return (
          <div key={item.decisionId} role="status" style={{ padding: 8, border: '1px solid var(--line2)', borderRadius: 6, background: 'var(--panel)', fontSize: 12, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
            <span>
              {isEn ? 'Marked contested: ' : 'Đã đánh dấu tranh chấp (Contested): '}
              <strong>{item.title}</strong>
            </span>
            {conHref && (
              <a
                href={conHref}
                title={isEn ? `Open contested decision: ${item.title}` : `Mở quyết định đang tranh chấp: ${item.title}`}
                {...externalLinkProps}
                onClick={e => openDecisionLink(e, item.path, item.slug)}
                style={{ color: 'var(--accent)', textDecoration: 'underline', fontWeight: 600 }}
              >
                {isEn ? 'Open page to review' : 'Mở trang để duyệt'}
              </a>
            )}
          </div>
        );
      })}
      {Object.entries(historyByDecision).map(([id, commits]) => (
        <details key={id} open style={{ fontSize: 12 }}>
          <summary style={{ cursor: 'pointer' }}>
            {isEn ? `Git diff history · ${id} (${commits.length} commit${commits.length === 1 ? '' : 's'})` : `Lịch sử Git diff · ${id} (${commits.length} commit)`}
          </summary>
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
