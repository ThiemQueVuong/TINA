"use client";
/** AsrFlywheelPanel — User-friendly Closed-Loop Domain ASR Flywheel controls.
 *  Lets users either add a `heard -> correct` fix directly or scan recent meetings
 *  for edited transcripts, verify each rule through the Replay Safety Gate, and sync
 *  approved fixes to Word List, Voice Q&A, Search, and VieGem KenLM. */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { platformDisplayLabel } from "./meetingId";
import { LucianSelectListbox, type SelectListboxOption } from "../web/lucian/LucianSelectListbox";
import { emitWebToast } from "../web/lucian/webToast";

export interface FlywheelEvalMetrics {
  eval_mode?: "paired_utterances" | "holdout_only";
  utterances_tested?: number;
  utterances_improved?: number;
  utterances_regressed?: number;
  holdouts_tested?: number;
  holdout_regressions?: number;
  regressions?: number;
  wer_before_pct?: number | null;
  wer_after_pct?: number | null;
  wer_delta_pct?: number | null;
  term_accuracy_before_pct?: number | null;
  term_accuracy_after_pct?: number | null;
  kenlm_tokens_added?: string[];
}

export interface FlywheelRule {
  id: string;
  heard: string;
  canonical: string;
  status: "candidate" | "promoted" | "rejected" | "rolled_back";
  occurrences: number;
  meeting_ids: number[];
  samples: Array<{
    meeting_id: number;
    segment_id: string;
    raw_text: string;
    corrected_text: string;
  }>;
  kenlm_tokens: string[];
  last_eval?: {
    passed?: boolean;
    block_reasons?: string[];
    metrics?: FlywheelEvalMetrics;
    sha256_receipt?: string;
  };
  promoted_at?: number | null;
}

interface FlywheelStatusResponse {
  version?: number;
  candidates?: FlywheelRule[];
  promoted?: FlywheelRule[];
  summary?: {
    promoted_count?: number;
    candidate_count?: number;
    kenlm_tokens?: string[];
    kenlm_token_count?: number;
    last_wer_before_pct?: number | null;
    last_wer_after_pct?: number | null;
    last_wer_delta_pct?: number | null;
    last_viegem_sync_at?: number | null;
    max_promoted_rules?: number;
  };
}

interface MeetingOptionRow {
  id: number;
  platform: string;
  title: string;
}

const SCAN_RECENT_VALUE = "__recent_5__";

function platformBadge(platform: string): { badge: string; gradient: string } {
  switch (platform) {
    case "teams":
      return { badge: "MT", gradient: "linear-gradient(140deg, #464eb8, #6264a7)" };
    case "google_meet":
      return { badge: "GM", gradient: "linear-gradient(140deg, #15803d, #22c55e)" };
    case "discord":
      return { badge: "DC", gradient: "linear-gradient(140deg, #4f46e5, #6366f1)" };
    case "zoom":
      return { badge: "ZM", gradient: "linear-gradient(140deg, #1d4ed8, #3b82f6)" };
    default:
      return { badge: "MT", gradient: "linear-gradient(140deg, #475569, #64748b)" };
  }
}

function formatWerDelta(metrics?: FlywheelEvalMetrics): string {
  if (!metrics) return "Pending safety check";
  const regressions = metrics.regressions ?? 0;
  if (typeof metrics.wer_before_pct === "number" && typeof metrics.wer_after_pct === "number") {
    const delta =
      typeof metrics.wer_delta_pct === "number"
        ? metrics.wer_delta_pct
        : Number((metrics.wer_after_pct - metrics.wer_before_pct).toFixed(2));
    const sign = delta > 0 ? "+" : "";
    return `WER ${metrics.wer_before_pct.toFixed(1)}% → ${metrics.wer_after_pct.toFixed(1)}% (${sign}${delta.toFixed(1)}%) · ${regressions} regression${regressions === 1 ? "" : "s"}`;
  }
  return `Checked ${metrics.holdouts_tested ?? 0} holdout sentences · ${regressions} regression${regressions === 1 ? "" : "s"}`;
}

function extractErrorMessage(body: unknown, fallback: string): string {
  if (!body || typeof body !== "object") return fallback;
  const obj = body as { detail?: unknown; error?: unknown };
  if (typeof obj.detail === "string" && obj.detail.trim()) return obj.detail;
  if (obj.detail && typeof obj.detail === "object") {
    const nested = obj.detail as { message?: string; block_reasons?: string[] };
    const reasons =
      Array.isArray(nested.block_reasons) && nested.block_reasons.length
        ? ` (${nested.block_reasons.join(", ")})`
        : "";
    if (nested.message) return `${nested.message}${reasons}`;
  }
  if (typeof obj.error === "string" && obj.error.trim()) return obj.error;
  return fallback;
}

const inputStyle = {
  width: "100%",
  minWidth: 0,
  minHeight: 36,
  boxSizing: "border-box",
  padding: "7px 11px",
  borderRadius: 9,
  border: "1px solid var(--line2)",
  background: "var(--bg)",
  color: "var(--t1)",
  fontSize: 13,
} as const;

const pillStyle = {
  padding: "4px 10px",
  borderRadius: 999,
  border: "1px solid var(--line)",
  background: "var(--bg)",
  color: "var(--t1)",
  fontSize: 12,
} as const;

export function AsrFlywheelPanel() {
  const [candidates, setCandidates] = useState<FlywheelRule[]>([]);
  const [promoted, setPromoted] = useState<FlywheelRule[]>([]);
  const [summary, setSummary] = useState<FlywheelStatusResponse["summary"]>({});
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  // Quick-add manual mishearing rule state
  const [heardDraft, setHeardDraft] = useState("");
  const [canonicalDraft, setCanonicalDraft] = useState("");
  const [addingManual, setAddingManual] = useState(false);

  // Recent meetings scan state
  const [meetings, setMeetings] = useState<MeetingOptionRow[]>([]);
  const [scanTarget, setScanTarget] = useState<string>(SCAN_RECENT_VALUE);
  const [scanning, setScanning] = useState(false);

  const mounted = useRef(true);
  const loadSeq = useRef(0);

  const loadStatus = useCallback(async () => {
    const ticket = ++loadSeq.current;
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/asr-flywheel/status", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as FlywheelStatusResponse;
      if (!mounted.current || loadSeq.current !== ticket) return;
      setCandidates(Array.isArray(data.candidates) ? data.candidates : []);
      setPromoted(Array.isArray(data.promoted) ? data.promoted : []);
      setSummary(data.summary ?? {});
    } catch {
      if (mounted.current && loadSeq.current === ticket) {
        setError("Could not load ASR Flywheel status right now.");
      }
    } finally {
      if (mounted.current && loadSeq.current === ticket) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const abort = new AbortController();
    void loadStatus();

    void fetch("/api/meetings?limit=15", { cache: "no-store", signal: abort.signal })
      .then(async (res) => {
        if (!res.ok) return { meetings: [] };
        return (await res.json()) as { meetings?: Array<Record<string, unknown>> };
      })
      .then((data) => {
        if (!mounted.current || abort.signal.aborted) return;
        const rows: MeetingOptionRow[] = (Array.isArray(data.meetings) ? data.meetings : [])
          .filter((m) => Number.isFinite(Number(m.id)) && Number(m.id) > 0)
          .map((m) => {
            const rawData = (m.data && typeof m.data === "object" ? m.data : {}) as Record<string, unknown>;
            const meta = (rawData.metadata && typeof rawData.metadata === "object" ? rawData.metadata : {}) as Record<string, unknown>;
            const title =
              (typeof meta.title === "string" && meta.title.trim()) ||
              (typeof rawData.title === "string" && rawData.title.trim()) ||
              (typeof m.title === "string" && m.title.trim()) ||
              (typeof m.native_meeting_id === "string" && m.native_meeting_id.trim()) ||
              `Meeting #${m.id}`;
            return {
              id: Number(m.id),
              platform: typeof m.platform === "string" ? m.platform : "unknown",
              title,
            };
          });
        setMeetings(rows);
      })
      .catch(() => {
        /* meetings dropdown is optional */
      });

    const onUpdated = () => {
      void loadStatus();
    };
    window.addEventListener("tina:asr-flywheel-updated", onUpdated);
    return () => {
      mounted.current = false;
      abort.abort();
      window.removeEventListener("tina:asr-flywheel-updated", onUpdated);
    };
  }, [loadStatus]);

  const scanOptions = useMemo<ReadonlyArray<SelectListboxOption<string>>>(() => {
    if (meetings.length === 0) return [];
    const recentCount = Math.min(5, meetings.length);
    return [
      {
        value: SCAN_RECENT_VALUE,
        label: `Last ${recentCount} meeting${recentCount === 1 ? "" : "s"} (auto)`,
        description: "Scan your most recent meetings for transcript edits",
        badge: String(recentCount),
        badgeGradient: "linear-gradient(140deg, #176b5b, #2fa388)",
      },
      ...meetings.map((m) => {
        const { badge, gradient } = platformBadge(m.platform);
        return {
          value: String(m.id),
          label: m.title,
          description: `#${m.id} · ${platformDisplayLabel(m.platform)}`,
          badge,
          badgeGradient: gradient,
        };
      }),
    ];
  }, [meetings]);

  const passingCandidates = useMemo(
    () => candidates.filter((rule) => rule.last_eval?.passed !== false),
    [candidates],
  );

  function notifyGlossarySync() {
    window.dispatchEvent(new CustomEvent("tina:glossary-updated"));
  }

  async function handleQuickAdd(e: FormEvent) {
    e.preventDefault();
    const heard = heardDraft.trim();
    const canonical = canonicalDraft.trim();
    if (heard.length < 2 || canonical.length < 2) {
      setError("Enter both the misheard phrase and the correct term (at least 2 characters each).");
      return;
    }
    if (heard.toLowerCase() === canonical.toLowerCase()) {
      setError("The misheard phrase and correct term must be different.");
      return;
    }
    setAddingManual(true);
    setError("");
    setStatus("");
    try {
      const res = await fetch("/api/asr-flywheel/promote", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ heard, canonical }),
        cache: "no-store",
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(extractErrorMessage(body, `Safety check blocked this rule (HTTP ${res.status})`));
      }
      if (!mounted.current) return;
      setHeardDraft("");
      setCanonicalDraft("");
      const metrics = (body as { evaluation?: { metrics?: FlywheelEvalMetrics } }).evaluation?.metrics;
      const msg = `Activated "${heard} → ${canonical}" (${formatWerDelta(metrics)}).`;
      setStatus(msg);
      emitWebToast(`ASR fix activated: ${heard} → ${canonical}`);
      notifyGlossarySync();
      await loadStatus();
    } catch (err) {
      if (mounted.current) {
        setError(err instanceof Error ? err.message : "Safety check blocked this fix.");
      }
    } finally {
      if (mounted.current) setAddingManual(false);
    }
  }

  async function handleScanMeetings() {
    if (meetings.length === 0 || scanning) return;
    setScanning(true);
    setError("");
    setStatus("");
    try {
      const payload =
        scanTarget === SCAN_RECENT_VALUE
          ? { meeting_ids: meetings.slice(0, 5).map((m) => m.id) }
          : { meeting_id: Number(scanTarget) };
      const res = await fetch("/api/asr-flywheel/harvest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        cache: "no-store",
      });
      const body = (await res.json().catch(() => ({}))) as {
        candidates?: unknown[];
        inspected_edits?: number;
        meeting_ids?: number[];
        detail?: unknown;
      };
      if (!res.ok) {
        throw new Error(extractErrorMessage(body, `Could not scan meetings (HTTP ${res.status})`));
      }
      if (!mounted.current) return;
      const foundCount = Array.isArray(body.candidates) ? body.candidates.length : 0;
      const scannedCount = Array.isArray(body.meeting_ids) ? body.meeting_ids.length : 1;
      if (foundCount > 0) {
        setStatus(
          `Scanned ${scannedCount} meeting${scannedCount === 1 ? "" : "s"} · found ${foundCount} suggestion${foundCount === 1 ? "" : "s"} ready for review.`,
        );
        emitWebToast(`Found ${foundCount} ASR fix suggestion${foundCount === 1 ? "" : "s"}`);
      } else {
        setStatus(
          `Scanned ${scannedCount} meeting${scannedCount === 1 ? "" : "s"} — no new transcript edits found yet. Edit any misheard word in a meeting's Transcript Review, or add a fix directly above.`,
        );
      }
      await loadStatus();
    } catch (err) {
      if (mounted.current) {
        setError(err instanceof Error ? err.message : "Could not scan meetings right now.");
      }
    } finally {
      if (mounted.current) setScanning(false);
    }
  }

  async function promoteRules(rules: FlywheelRule[]) {
    if (rules.length === 0) return;
    const isBulk = rules.length > 1;
    setBusyId(isBulk ? "__all__" : rules[0].id);
    setError("");
    setStatus("");
    const MAX_PROMOTE_BATCH = 32;
    let activatedCount = 0;
    let lastMetrics: FlywheelEvalMetrics | undefined;
    try {
      for (let i = 0; i < rules.length; i += MAX_PROMOTE_BATCH) {
        const batch = rules.slice(i, i + MAX_PROMOTE_BATCH);
        const res = await fetch("/api/asr-flywheel/promote", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rule_ids: batch.map((r) => r.id) }),
          cache: "no-store",
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(extractErrorMessage(body, `Could not activate rule (HTTP ${res.status})`));
        }
        activatedCount += batch.length;
        lastMetrics = (body as { evaluation?: { metrics?: FlywheelEvalMetrics } }).evaluation?.metrics;
      }
      if (!mounted.current) return;
      setStatus(
        isBulk
          ? `Approved & activated ${activatedCount} safe rules (${formatWerDelta(lastMetrics)}).`
          : `Verified & activated "${rules[0].heard} → ${rules[0].canonical}" (${formatWerDelta(lastMetrics)}).`,
      );
      emitWebToast(
        isBulk ? `Activated ${activatedCount} ASR rules` : `Activated "${rules[0].heard} → ${rules[0].canonical}"`,
      );
      notifyGlossarySync();
      await loadStatus();
    } catch (err) {
      if (activatedCount > 0) {
        notifyGlossarySync();
        await loadStatus();
      }
      if (mounted.current) {
        setError(err instanceof Error ? err.message : "Safety check blocked this rule.");
      }
    } finally {
      if (mounted.current) setBusyId(null);
    }
  }

  async function rejectRule(rule: FlywheelRule) {
    setBusyId(rule.id);
    setError("");
    setStatus("");
    try {
      const res = await fetch(`/api/asr-flywheel/rules/${encodeURIComponent(rule.id)}/reject`, {
        method: "POST",
        cache: "no-store",
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(extractErrorMessage(body, `Could not dismiss suggestion (HTTP ${res.status})`));
      }
      if (!mounted.current) return;
      setStatus(`Dismissed suggestion "${rule.heard} → ${rule.canonical}".`);
      await loadStatus();
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : "Could not dismiss suggestion.");
    } finally {
      if (mounted.current) setBusyId(null);
    }
  }

  async function rollbackRule(rule: FlywheelRule) {
    setBusyId(rule.id);
    setError("");
    setStatus("");
    try {
      const res = await fetch(`/api/asr-flywheel/rules/${encodeURIComponent(rule.id)}/rollback`, {
        method: "POST",
        cache: "no-store",
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(extractErrorMessage(body, `Could not revert rule (HTTP ${res.status})`));
      }
      if (!mounted.current) return;
      setStatus(`Reverted "${rule.heard} → ${rule.canonical}" and synced back to Word List & VieGem.`);
      emitWebToast(`Reverted "${rule.heard} → ${rule.canonical}"`);
      notifyGlossarySync();
      await loadStatus();
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : "Could not revert rule.");
    } finally {
      if (mounted.current) setBusyId(null);
    }
  }

  const promotedCount = summary?.promoted_count ?? promoted.length;
  const kenlmCount = summary?.kenlm_token_count ?? 0;
  const lastDelta = summary?.last_wer_delta_pct;
  const anyBusy = busyId !== null || addingManual || scanning;

  return (
    <section
      className="tina-web-settings-card"
      aria-labelledby="asr-flywheel-heading"
      style={{ display: "grid", gap: 16 }}
    >
      <div className="tina-web-settings-card-head" style={{ marginBottom: 0 }}>
        <div>
          <h3 id="asr-flywheel-heading">ASR Flywheel (Auto-Learn Speech Fixes)</h3>
          <p>
            Teach TINA phrases that get misheard in meetings. Every fix passes an automatic safety check before syncing to Word List, Voice Q&amp;A, Search, and VieGem ASR.
          </p>
        </div>
        <button
          type="button"
          className="tina-web-btn-ghost"
          disabled={loading || anyBusy}
          onClick={() => void loadStatus()}
        >
          Refresh
        </button>
      </div>

      {/* Simple 3-step visual flow */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
          gap: 8,
          fontSize: 12,
        }}
      >
        {[
          { step: "1", title: "Add or scan", desc: "Type a misheard word below or scan recent meetings." },
          { step: "2", title: "Auto safety check", desc: "Replay Gate checks normal sentences for regressions." },
          { step: "3", title: "Synced everywhere", desc: "Auto-updates Word List, Voice Q&A & VieGem." },
        ].map((item) => (
          <div
            key={item.step}
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              padding: "9px 11px",
              borderRadius: 10,
              border: "1px solid var(--line)",
              background: "var(--bg)",
            }}
          >
            <span
              style={{
                width: 20,
                height: 20,
                borderRadius: 999,
                background: "color-mix(in srgb, var(--accent) 18%, transparent)",
                color: "var(--accent)",
                fontWeight: 700,
                fontSize: 11,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              {item.step}
            </span>
            <div>
              <div style={{ fontWeight: 600, color: "var(--t1)" }}>{item.title}</div>
              <div style={{ color: "var(--t3)", marginTop: 2, lineHeight: 1.4 }}>{item.desc}</div>
            </div>
          </div>
        ))}
      </div>

      {/* Quick-add manual mishearing rule */}
      <form
        onSubmit={(e) => void handleQuickAdd(e)}
        style={{
          display: "grid",
          gap: 8,
          padding: "12px 14px",
          borderRadius: 10,
          border: "1px solid var(--line)",
          background: "var(--bg)",
        }}
      >
        <div style={{ fontSize: 13, fontWeight: 600, color: "var(--t1)" }}>
          Quick fix: teach a misheard phrase
        </div>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(130px, 1fr) auto minmax(130px, 1fr) auto",
            gap: 8,
            alignItems: "center",
          }}
        >
          <input
            type="text"
            aria-label="Misheard phrase"
            value={heardDraft}
            maxLength={48}
            disabled={anyBusy}
            placeholder="Misheard (e.g. kê tám ét)"
            onChange={(e) => setHeardDraft(e.target.value)}
            style={inputStyle}
          />
          <span aria-hidden="true" style={{ color: "var(--t3)", fontWeight: 600 }}>
            →
          </span>
          <input
            type="text"
            aria-label="Correct term"
            value={canonicalDraft}
            maxLength={48}
            disabled={anyBusy}
            placeholder="Correct (e.g. K8s)"
            onChange={(e) => setCanonicalDraft(e.target.value)}
            style={inputStyle}
          />
          <button
            type="submit"
            className="tina-web-btn-primary"
            disabled={anyBusy || heardDraft.trim().length < 2 || canonicalDraft.trim().length < 2}
          >
            {addingManual ? "Checking…" : "Test & Activate"}
          </button>
        </div>
      </form>

      {/* 1-click scan recent meetings */}
      {scanOptions.length > 0 && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
            padding: "12px 14px",
            borderRadius: 10,
            border: "1px solid var(--line)",
            background: "var(--bg)",
          }}
        >
          <div style={{ minWidth: 180, flex: "1 1 200px" }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--t1)" }}>
              Learn from edited transcripts
            </div>
            <div style={{ fontSize: 12, color: "var(--t3)", marginTop: 2 }}>
              Automatically find repeated corrections from your meetings.
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <div style={{ width: 250, maxWidth: "100%" }}>
              <LucianSelectListbox
                ariaLabel="Meetings to scan for ASR fixes"
                options={scanOptions}
                value={scanTarget}
                disabled={anyBusy}
                onChange={setScanTarget}
              />
            </div>
            <button
              type="button"
              className="tina-web-btn-ghost"
              disabled={anyBusy}
              onClick={() => void handleScanMeetings()}
            >
              {scanning ? "Scanning…" : "Scan meetings"}
            </button>
          </div>
        </div>
      )}

      {/* Compact status metrics */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        <span style={pillStyle}>
          Active rules: <strong>{promotedCount}</strong>
        </span>
        <span style={pillStyle}>
          Waiting review: <strong>{candidates.length}</strong>
        </span>
        <span style={pillStyle}>
          VieGem boost tokens: <strong>{kenlmCount}</strong>
        </span>
        {typeof lastDelta === "number" && (
          <span
            style={{
              ...pillStyle,
              background: "var(--greenbg)",
              color: "var(--green)",
            }}
          >
            Last WER change: <strong>{lastDelta > 0 ? `+${lastDelta.toFixed(1)}%` : `${lastDelta.toFixed(1)}%`}</strong>
          </span>
        )}
      </div>

      {error && (
        <div role="alert" className="tina-web-alert danger">
          {error}
        </div>
      )}

      {status && (
        <p role="status" className="tina-web-alert success" style={{ margin: 0 }}>
          {status}
        </p>
      )}

      {loading && (
        <p role="status" style={{ margin: 0, fontSize: 13, color: "var(--t2)" }}>
          Loading ASR Flywheel…
        </p>
      )}

      {!loading && candidates.length === 0 && promoted.length === 0 && (
        <p style={{ margin: 0, fontSize: 13, color: "var(--t3)", lineHeight: 1.5 }}>
          No learned speech rules yet. Add a quick <code>misheard → correct</code> pair above, or click <strong>Scan meetings</strong> after editing any transcript.
        </p>
      )}

      {candidates.length > 0 && (
        <div style={{ display: "grid", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 13 }}>Suggestions awaiting review ({candidates.length})</strong>
            {passingCandidates.length >= 2 && (
              <button
                type="button"
                className="tina-web-btn-primary"
                disabled={anyBusy}
                onClick={() => void promoteRules(passingCandidates)}
              >
                {busyId === "__all__" ? "Activating…" : `Approve all safe (${passingCandidates.length})`}
              </button>
            )}
          </div>
          {candidates.map((rule) => {
            const passed = rule.last_eval?.passed !== false;
            const busy = busyId === rule.id || busyId === "__all__";
            return (
              <div
                key={rule.id}
                style={{
                  display: "grid",
                  gap: 6,
                  padding: "11px 13px",
                  border: "1px solid var(--line)",
                  borderRadius: 10,
                  background: "var(--bg)",
                  fontSize: 13,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <code style={{ padding: "2px 6px", borderRadius: 6, background: "var(--panel)", border: "1px solid var(--line)" }}>
                      {rule.heard}
                    </code>
                    <span aria-hidden="true" style={{ color: "var(--t3)" }}>→</span>
                    <strong>{rule.canonical}</strong>
                    <span style={{ fontSize: 12, color: "var(--t3)" }}>
                      ({rule.occurrences}× · {rule.meeting_ids.length || 1} meeting{(rule.meeting_ids.length || 1) === 1 ? "" : "s"})
                    </span>
                  </div>
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      padding: "2px 8px",
                      borderRadius: 999,
                      background: passed ? "var(--greenbg)" : "var(--dangerbg)",
                      color: passed ? "var(--green)" : "var(--danger)",
                    }}
                  >
                    {passed ? "Safe to activate" : "Blocked by safety check"}
                  </span>
                </div>
                <div style={{ fontSize: 12, color: "var(--t2)" }}>
                  {formatWerDelta(rule.last_eval?.metrics)}
                  {rule.kenlm_tokens.length > 0 && ` · VieGem tokens: ${rule.kenlm_tokens.join(", ")}`}
                </div>
                {rule.samples[0] && (
                  <div style={{ fontSize: 12, color: "var(--t3)" }}>
                    Example: &ldquo;{rule.samples[0].raw_text}&rdquo; → &ldquo;{rule.samples[0].corrected_text}&rdquo;
                  </div>
                )}
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 2 }}>
                  <button
                    type="button"
                    className="tina-web-btn-primary"
                    disabled={anyBusy || !passed}
                    onClick={() => void promoteRules([rule])}
                  >
                    {busy ? "Activating…" : "Approve & Activate"}
                  </button>
                  <button
                    type="button"
                    className="tina-web-btn-ghost"
                    disabled={anyBusy}
                    onClick={() => void rejectRule(rule)}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {promoted.length > 0 && (
        <div style={{ display: "grid", gap: 8 }}>
          <strong style={{ fontSize: 13 }}>Active speech rules ({promoted.length})</strong>
          {promoted.map((rule) => {
            const busy = busyId === rule.id;
            const receipt = rule.last_eval?.sha256_receipt;
            return (
              <div
                key={rule.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  flexWrap: "wrap",
                  padding: "9px 13px",
                  border: "1px solid var(--line)",
                  borderRadius: 10,
                  background: "var(--bg)",
                  fontSize: 13,
                }}
              >
                <div style={{ display: "grid", gap: 2 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <code style={{ padding: "1px 6px", borderRadius: 6, background: "var(--panel)", border: "1px solid var(--line)" }}>
                      {rule.heard}
                    </code>
                    <span aria-hidden="true" style={{ color: "var(--t3)" }}>→</span>
                    <strong>{rule.canonical}</strong>
                    {rule.kenlm_tokens.length > 0 && (
                      <span style={{ fontSize: 11, color: "var(--t3)" }}>
                        VieGem: {rule.kenlm_tokens.join(", ")}
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 11, color: "var(--t3)" }}>
                    {formatWerDelta(rule.last_eval?.metrics)}
                    {receipt ? ` · SHA-256 ${receipt.slice(0, 12)}` : ""}
                  </div>
                </div>
                <button
                  type="button"
                  className="tina-web-btn-ghost"
                  disabled={anyBusy}
                  onClick={() => void rollbackRule(rule)}
                >
                  {busy ? "Reverting…" : "Undo"}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
