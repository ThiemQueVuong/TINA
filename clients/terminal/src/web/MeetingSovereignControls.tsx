"use client";
/** Production Web UI controls for Pillar 1 (Dual-Channel Firewall, Private Whisper, Off-the-Record)
 *  and Pillar 2A (3-in-1 Bot-Free <-> Live Voice Bot Handoff).
 *
 *  Zero extra fetches on mount: reads live policy, off_the_record, and capture_mode directly from
 *  the `voiceSnapshot` already polled by `MeetingDetailView`. Linked workspace documents are fetched
 *  lazily only when the user expands the Dual-Channel Firewall settings disclosure. */
import { useCallback, useEffect, useRef, useState } from "react";
import { applyLiveTranscriptRedaction } from "../surfaces/meetingLive";
import styles from "./meetingDetail.module.css";

export interface WhisperSource {
  kind: "transcript" | "document" | "calculation" | "meeting_state";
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

export interface VoiceWhisper {
  audience_mode: "internal" | "external";
  note: string;
  withheld_count: number;
  withheld_sources: WhisperSource[];
  public_sources: WhisperSource[];
  leak_audit: {
    clean: boolean;
    checked_private_sources: number;
    firewall_blocked: boolean;
    blocked_reasons: string[];
  };
}

interface OffTheRecordReceipt {
  redaction_id: string;
  marker: string;
  mode?: string;
  sha256_receipt?: string;
}

interface VoicePolicySnapshot {
  enabled?: boolean;
  include_transcript?: boolean;
  include_approved_actions?: boolean;
  shared_meeting_ids?: number[];
  documents?: string[];
  private_documents?: string[];
  audience_mode?: "internal" | "external";
  whisper_enabled?: boolean;
  revision?: number;
  wake_variants?: string[];
  noise_suppression?: boolean;
  allow_general_knowledge?: boolean;
  allow_web_search?: boolean;
  [key: string]: unknown;
}

interface VoiceSnapshotShape {
  available?: boolean;
  policy?: VoicePolicySnapshot;
  off_the_record?: {
    active?: boolean;
    started_at_ms?: number | null;
    expires_at_ms?: number | null;
    receipts?: OffTheRecordReceipt[];
  };
  capture_mode?: {
    capture_mode?: "bot_free_desktop" | "bot_free_extension" | "live_voice_bot";
    voice_assistant_capable?: boolean;
    handoff_watermark_ms?: number | null;
  };
}

const CANONICAL_SEGMENT_AUDIO_RE = /^\/api\/transcripts\/by-id\/[1-9]\d*\/segments\/[^?#\s/]+\/audio$/;

function safeSegmentAudioUrl(meetingId?: number, segmentId?: string): string | null {
  if (!meetingId || meetingId <= 0 || !segmentId) return null;
  const url = `/api/transcripts/by-id/${encodeURIComponent(String(meetingId))}/segments/${encodeURIComponent(segmentId)}/audio`;
  return CANONICAL_SEGMENT_AUDIO_RE.test(url) ? url : null;
}

export function MeetingVoiceWhisperCard({ whisper }: { whisper: VoiceWhisper }) {
  const isExternal = whisper.audience_mode === "external";
  const leakClean = whisper.leak_audit?.clean !== false;
  return (
    <aside
      aria-label="Private Whisper riêng tư"
      style={{
        marginTop: 8,
        padding: "8px 10px",
        border: "1px dashed var(--accent, #c49b38)",
        borderLeft: "3px solid var(--accent, #c49b38)",
        borderRadius: 8,
        background: "color-mix(in srgb, var(--accent, #c49b38) 8%, var(--bg-surface, transparent))",
        fontSize: 12,
        display: "grid",
        gap: 6,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", fontWeight: 600 }}>
        <span>Private Whisper (Chỉ riêng bạn thấy)</span>
        <span style={{ fontSize: 11, color: "var(--text-muted, var(--t3))" }}>
          {isExternal ? "Tường lửa khách hàng" : "Nội bộ"} · Giữ kín {whisper.withheld_count} nguồn ·{" "}
          {leakClean ? "0% Leak" : "Đã chặn rò rỉ"}
        </span>
      </div>
      <p style={{ margin: 0, lineHeight: 1.45, color: "var(--text-secondary, var(--t2))" }}>{whisper.note}</p>
      {(whisper.withheld_sources || []).slice(0, 4).map((src, idx) => {
        const clipUrl = src.kind === "transcript" ? safeSegmentAudioUrl(src.meeting_id, src.segment_id) : null;
        return (
          <blockquote
            key={`${src.path || src.segment_id || idx}`}
            style={{
              margin: 0,
              padding: "5px 8px",
              borderLeft: "2px solid var(--accent, #c49b38)",
              borderRadius: "0 6px 6px 0",
              background: "color-mix(in srgb, var(--bg-surface, #fff) 75%, transparent)",
              color: "var(--text-secondary, var(--t2))",
              display: "grid",
              gap: 4,
            }}
          >
            <div style={{ fontSize: 11, color: "var(--text-muted, var(--t3))" }}>
              {src.path || src.speaker_name || "Nguồn nội bộ"}
              {src.withheld_reason ? ` · ${src.withheld_reason}` : ""}
            </div>
            <div>{src.quote}</div>
            {clipUrl && <audio controls preload="none" src={clipUrl} style={{ width: "100%", height: 28 }} />}
          </blockquote>
        );
      })}
    </aside>
  );
}

export function MeetingSovereignControls({
  meetingId,
  voiceSnapshot,
  isLive,
  isVoiceCapablePlatform,
  meetingsOnly = false,
  onVoiceMutated,
}: {
  meetingId: string;
  voiceSnapshot: unknown;
  isLive: boolean;
  isVoiceCapablePlatform: boolean;
  meetingsOnly?: boolean;
  onVoiceMutated?: () => void;
}) {
  const snap = voiceSnapshot && typeof voiceSnapshot === "object" ? (voiceSnapshot as VoiceSnapshotShape) : null;
  const serverOtrActive = Boolean(snap?.off_the_record?.active);
  const serverReceipts = Array.isArray(snap?.off_the_record?.receipts) ? snap!.off_the_record!.receipts! : [];
  const serverCaptureMode = snap?.capture_mode?.capture_mode;
  const serverPolicy = snap?.policy;

  const [otrActive, setOtrActive] = useState(serverOtrActive);
  const [receipts, setReceipts] = useState<OffTheRecordReceipt[]>(serverReceipts);
  const [captureMode, setCaptureMode] = useState<string | undefined>(serverCaptureMode);
  const [otrBusy, setOtrBusy] = useState(false);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [firewallOpen, setFirewallOpen] = useState(false);
  const [docs, setDocs] = useState<Array<{ path: string; title: string }>>([]);
  const [docsLoaded, setDocsLoaded] = useState(false);
  const [draftPolicy, setDraftPolicy] = useState<VoicePolicySnapshot | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyConflict, setPolicyConflict] = useState(false);
  const [error, setError] = useState("");
  const dirtyRef = useRef(false);
  const syncRevisionRef = useRef(false);
  const priorBotFreeRef = useRef<"bot_free_desktop" | "bot_free_extension">(
    serverCaptureMode === "bot_free_extension" ? "bot_free_extension" : "bot_free_desktop",
  );
  const prevMeetingIdRef = useRef(meetingId);
  const meetingRef = useRef(meetingId);
  meetingRef.current = meetingId;

  useEffect(() => {
    setOtrActive(serverOtrActive);
  }, [serverOtrActive]);

  useEffect(() => {
    setReceipts(serverReceipts);
  }, [snap?.off_the_record?.receipts]);

  useEffect(() => {
    if (prevMeetingIdRef.current !== meetingId) {
      prevMeetingIdRef.current = meetingId;
      priorBotFreeRef.current = serverCaptureMode === "bot_free_extension" ? "bot_free_extension" : "bot_free_desktop";
    } else if (serverCaptureMode === "bot_free_extension" || serverCaptureMode === "bot_free_desktop") {
      priorBotFreeRef.current = serverCaptureMode;
    }
    setCaptureMode(serverCaptureMode);
  }, [meetingId, serverCaptureMode]);

  useEffect(() => {
    dirtyRef.current = false;
    syncRevisionRef.current = false;
    setDraftPolicy(null);
    setDocs([]);
    setDocsLoaded(false);
    setFirewallOpen(false);
    setPolicyConflict(false);
    setError("");
  }, [meetingId]);

  useEffect(() => {
    if (!serverPolicy) return;
    if (!dirtyRef.current) {
      setDraftPolicy(serverPolicy);
      syncRevisionRef.current = false;
    } else if (syncRevisionRef.current && typeof serverPolicy.revision === "number") {
      syncRevisionRef.current = false;
      setDraftPolicy((cur) => (cur ? { ...cur, revision: serverPolicy.revision } : serverPolicy));
    }
  }, [serverPolicy]);

  const loadLinkedDocs = useCallback(async () => {
    if (meetingsOnly || docsLoaded) return;
    const id = meetingId;
    try {
      const r = await fetch(`/api/workspace/meeting-knowledge/${encodeURIComponent(id)}`, { cache: "no-store" });
      if (!r.ok) return;
      const body = (await r.json()) as { documents?: Array<{ path: string; title: string }> };
      if (meetingRef.current === id && Array.isArray(body.documents)) {
        setDocs(body.documents);
        setDocsLoaded(true);
      }
    } catch {
      /* linked doc list is optional when opening firewall disclosure */
    }
  }, [docsLoaded, meetingId, meetingsOnly]);

  if (!snap && !isLive) return null;
  if (!isLive && receipts.length === 0) return null;

  async function toggleOtr() {
    const id = meetingId;
    setOtrBusy(true);
    setError("");
    try {
      const r = await fetch(`/api/meetings/${encodeURIComponent(id)}/off-the-record`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ active: !otrActive, trigger: "button" }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.detail || "Không bật/tắt được Off-the-Record.");
      if (meetingRef.current !== id) return;
      setOtrActive(Boolean(body.active));
      if (Array.isArray(body.receipts)) setReceipts(body.receipts);
      onVoiceMutated?.();
    } catch (e) {
      if (meetingRef.current === id) setError((e as Error).message);
    } finally {
      if (meetingRef.current === id) setOtrBusy(false);
    }
  }

  async function scrubLast60s() {
    const id = meetingId;
    setOtrBusy(true);
    setError("");
    try {
      const r = await fetch(`/api/meetings/${encodeURIComponent(id)}/off-the-record`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scrub_last_seconds: 60, trigger: "button" }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.detail || "Không xóa được 60 giây vừa nói.");
      if (meetingRef.current !== id) return;
      if (Array.isArray(body.receipts)) setReceipts(body.receipts);
      const scrubbedIds = Array.isArray(body.scrubbed_segments)
        ? body.scrubbed_segments.filter((s: unknown): s is string => typeof s === "string" && s.length > 0)
        : [];
      const marker = typeof body.receipt?.marker === "string" ? body.receipt.marker : "";
      if (scrubbedIds.length > 0 && marker) {
        applyLiveTranscriptRedaction(id, scrubbedIds, marker);
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("tina:transcript-corrected", {
            detail: { meetingId: id, redacted: true },
          }),
        );
      }
      onVoiceMutated?.();
    } catch (e) {
      if (meetingRef.current === id) setError((e as Error).message);
    } finally {
      if (meetingRef.current === id) setOtrBusy(false);
    }
  }

  async function toggleCaptureHandoff() {
    const id = meetingId;
    const isBot = captureMode === "live_voice_bot";
    setHandoffBusy(true);
    setError("");
    try {
      const endpoint = isBot ? "dismiss-voice" : "summon-voice";
      if (!isBot && (captureMode === "bot_free_extension" || captureMode === "bot_free_desktop")) {
        priorBotFreeRef.current = captureMode;
      }
      const payload = isBot
        ? { return_mode: priorBotFreeRef.current }
        : {
            audience_mode: draftPolicy?.audience_mode || serverPolicy?.audience_mode || "internal",
            whisper_enabled: Boolean(draftPolicy?.whisper_enabled ?? serverPolicy?.whisper_enabled),
          };
      const r = await fetch(`/api/meetings/${encodeURIComponent(id)}/${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.detail || "Không chuyển được chế độ Bot-Free / Voice Bot.");
      if (meetingRef.current !== id) return;
      if (typeof body.capture_mode === "string") setCaptureMode(body.capture_mode);
      if (!isBot) {
        // Summon bumps server voice_policy.revision; carry the new revision into any unsaved
        // firewall draft (or hydrate cleanly if clean) so the next Save never traps in a 409 loop.
        syncRevisionRef.current = true;
        setPolicyConflict(false);
      }
      onVoiceMutated?.();
    } catch (e) {
      if (meetingRef.current === id) setError((e as Error).message);
    } finally {
      if (meetingRef.current === id) setHandoffBusy(false);
    }
  }

  function patchPolicy(patch: Partial<VoicePolicySnapshot>) {
    dirtyRef.current = true;
    setDraftPolicy((cur) => ({ ...(cur ?? serverPolicy ?? {}), ...patch }));
  }

  async function saveFirewallPolicy() {
    if (!draftPolicy) return;
    const id = meetingId;
    setSavingPolicy(true);
    setPolicyConflict(false);
    setError("");
    try {
      const r = await fetch(`/api/meetings/${encodeURIComponent(id)}/voice-assistant`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draftPolicy),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (r.status === 409 && meetingRef.current === id) setPolicyConflict(true);
        throw new Error(body.detail || "Không lưu được cấu hình Tường lửa 2 kênh.");
      }
      if (meetingRef.current !== id) return;
      dirtyRef.current = false;
      syncRevisionRef.current = false;
      setPolicyConflict(false);
      if (body.policy) setDraftPolicy(body.policy);
      onVoiceMutated?.();
    } catch (e) {
      if (meetingRef.current === id) setError((e as Error).message);
    } finally {
      if (meetingRef.current === id) setSavingPolicy(false);
    }
  }

  function reloadLatestPolicy() {
    dirtyRef.current = false;
    syncRevisionRef.current = false;
    setPolicyConflict(false);
    setError("");
    if (serverPolicy) setDraftPolicy(serverPolicy);
    onVoiceMutated?.();
  }

  const effectivePolicy = draftPolicy ?? serverPolicy;
  const audienceMode = effectivePolicy?.audience_mode === "external" ? "external" : "internal";
  const publicDocs = Array.isArray(effectivePolicy?.documents) ? effectivePolicy!.documents! : [];
  const privateDocs = Array.isArray(effectivePolicy?.private_documents) ? effectivePolicy!.private_documents! : [];
  const allDocPaths = [...new Set([...docs.map((d) => d.path), ...publicDocs, ...privateDocs])];

  return (
    <section
      aria-label="Điều khiển bảo mật & Voice Bot"
      style={{
        display: "grid",
        gap: 6,
        padding: "8px 10px",
        border: "1px solid var(--border-subtle, var(--line2))",
        borderRadius: 8,
        background: "var(--bg-surface, var(--panel2))",
        fontSize: 12,
      }}
    >
      {isLive && (
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className={`${styles.ghostBtn} ${otrActive ? styles.ghostBtnActive : ""}`}
            style={{ minHeight: 26, padding: "0 8px", fontSize: 11.5 }}
            aria-pressed={otrActive}
            disabled={otrBusy}
            onClick={() => void toggleOtr()}
          >
            <span>{otrActive ? "Đang Off-the-Record · Bấm để ghi lại" : "Off-the-Record"}</span>
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            style={{ minHeight: 26, padding: "0 8px", fontSize: 11.5 }}
            disabled={otrBusy}
            onClick={() => void scrubLast60s()}
          >
            <span>Xóa 60s vừa nói</span>
          </button>
          {isVoiceCapablePlatform && captureMode && (
            <button
              type="button"
              className={styles.ghostBtn}
              style={{ minHeight: 26, padding: "0 8px", fontSize: 11.5 }}
              disabled={handoffBusy}
              onClick={() => void toggleCaptureHandoff()}
            >
              <span>{captureMode === "live_voice_bot" ? "Về chế độ Bot-Free" : "Summon Voice Bot"}</span>
            </button>
          )}
          {effectivePolicy && isVoiceCapablePlatform && (
            <button
              type="button"
              className={`${styles.ghostBtn} ${firewallOpen ? styles.ghostBtnActive : ""}`}
              style={{ minHeight: 26, padding: "0 8px", fontSize: 11.5, marginLeft: "auto" }}
              aria-expanded={firewallOpen}
              onClick={() => {
                const next = !firewallOpen;
                setFirewallOpen(next);
                if (next) void loadLinkedDocs();
              }}
            >
              <span>{audienceMode === "external" ? "Tường lửa: Có khách" : "Tường lửa 2 kênh"}</span>
            </button>
          )}
        </div>
      )}

      {receipts.length > 0 && (
        <div role="status" style={{ fontSize: 11, color: "var(--text-muted, var(--t3))" }}>
          Biên nhận xóa minh bạch: {receipts.slice(-2).map((r) => r.marker).join(" · ")}
        </div>
      )}

      {error && (
        <div role="alert" style={{ fontSize: 11.5, color: "var(--warn, #d97706)", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span>{error}</span>
          {policyConflict && (
            <button
              type="button"
              className={styles.ghostBtn}
              style={{ minHeight: 24, padding: "0 8px", fontSize: 11 }}
              onClick={reloadLatestPolicy}
            >
              Tải lại cấu hình mới
            </button>
          )}
        </div>
      )}

      {isLive && firewallOpen && effectivePolicy && (
        <div
          style={{
            display: "grid",
            gap: 8,
            paddingTop: 6,
            borderTop: "1px solid var(--border-subtle, var(--line2))",
          }}
        >
          <label style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span>Chế độ phòng họp</span>
            <select
              aria-label="Chế độ phòng họp"
              value={audienceMode}
              disabled={savingPolicy}
              onChange={(e) => {
                const nextMode = e.target.value as "internal" | "external";
                patchPolicy({
                  audience_mode: nextMode,
                  ...(nextMode === "external" ? { whisper_enabled: true } : {}),
                });
              }}
            >
              <option value="internal">Nội bộ (Internal)</option>
              <option value="external">Có khách / Đối tác — Tường lửa 2 kênh (External)</option>
            </select>
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input
              type="checkbox"
              checked={Boolean(effectivePolicy.whisper_enabled)}
              disabled={savingPolicy}
              onChange={(e) => patchPolicy({ whisper_enabled: e.target.checked })}
            />
            <span>Hiện thẻ nhắc kín (Private Whisper) cho riêng chủ phòng</span>
          </label>
          {allDocPaths.length > 0 && (
            <div style={{ display: "grid", gap: 4 }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted, var(--t3))" }}>
                Tài liệu riêng tư (Cấm đọc ra loa, chỉ hiện Whisper)
              </div>
              {allDocPaths.map((path) => {
                const label = docs.find((d) => d.path === path)?.title || path;
                const isPrivate = privateDocs.includes(path);
                return (
                  <label key={path} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={isPrivate}
                      disabled={savingPolicy}
                      onChange={(e) => {
                        const nextPrivate = e.target.checked
                          ? (isPrivate ? privateDocs : [...privateDocs, path])
                          : privateDocs.filter((p) => p !== path);
                        patchPolicy({
                          private_documents: nextPrivate,
                          ...(e.target.checked ? { documents: publicDocs.filter((p) => p !== path) } : {}),
                        });
                      }}
                    />
                    <span>Riêng tư (chỉ Whisper): {label}</span>
                  </label>
                );
              })}
            </div>
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className={styles.ghostBtn}
              style={{ minHeight: 26, padding: "0 10px", fontSize: 11.5 }}
              disabled={savingPolicy || !dirtyRef.current}
              onClick={() => void saveFirewallPolicy()}
            >
              {savingPolicy ? "Đang lưu…" : "Lưu Tường lửa 2 kênh"}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
