"use client";
/** MeetingGuardSettingsPanel — Personal Settings panel for:
 *  1. Dual-Channel Voice Firewall (Public Voice vs Private Whisper)
 *     - Clear live protection status banner + per-user defaults (`GET/PUT /api/user/voice`).
 *     - Live per-meeting override for active Google Meet / MS Teams bots (`GET/PUT /api/meetings/{id}/voice-assistant`).
 *  2. Cross-Platform Decision Drift Detection (Git Knowledge Graph)
 *     - Auto-check toggle (`decision_drift_enabled`) via `PUT /api/user/voice`.
 *     - Quick "+ Record decision" form (`POST /api/workspace/decisions`), scannable tracked decision cards,
 *       and 1-click on-demand drift scanning right inside Settings. */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { DecisionDriftPanel } from "../surfaces/DecisionDriftPanel";
import { platformDisplayLabel } from "../surfaces/meetingId";
import { LucianCheckbox, LucianSwitch } from "./lucian/LucianFormControls";
import { LucianSelectListbox, type SelectListboxOption } from "./lucian/LucianSelectListbox";
import { emitWebToast } from "./lucian/webToast";

interface GuardPrefs {
  audience_mode: "internal" | "external";
  whisper_enabled: boolean;
  decision_drift_enabled: boolean;
}

interface MeetingSummaryItem {
  id: number;
  platform: string;
  title: string;
  status: string;
}

interface LiveVoicePolicy {
  enabled?: boolean;
  audience_mode?: "internal" | "external";
  whisper_enabled?: boolean;
  documents?: string[];
  private_documents?: string[];
  revision?: number;
  [key: string]: unknown;
}

interface TrackedDecision {
  id: string;
  title: string;
  value?: string | null;
  status?: string;
  platform?: string;
  meeting_id?: number;
}

const DEFAULT_PREFS: GuardPrefs = {
  audience_mode: "internal",
  whisper_enabled: false,
  decision_drift_enabled: true,
};

const VOICE_CAPABLE_PLATFORMS = new Set(["google_meet", "teams", "discord"]);

const ROOM_MODE_OPTIONS: ReadonlyArray<SelectListboxOption<"internal" | "external">> = [
  {
    value: "internal",
    label: "Internal",
    description: "Standard room sharing for internal team calls",
    badge: "IN",
    badgeGradient: "linear-gradient(140deg, #176b5b, #2fa388)",
  },
  {
    value: "external",
    label: "External — Dual-Channel Firewall",
    description: "Guests or partners present; keeps private facts off-air",
    badge: "EX",
    badgeGradient: "linear-gradient(140deg, #b45309, #d97706)",
  },
];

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

function toMeetingOption(m: MeetingSummaryItem): SelectListboxOption<string> {
  const { badge, gradient } = platformBadge(m.platform);
  const plat = platformDisplayLabel(m.platform);
  const statusTag = m.status === "active" ? " · Live" : "";
  return {
    value: String(m.id),
    label: m.title || `Meeting #${m.id}`,
    description: `#${m.id} · ${plat}${statusTag}`,
    badge,
    badgeGradient: gradient,
  };
}

function normalizePlatform(raw: string): "google_meet" | "teams" | "discord" | "zoom" | "local" | "unknown" {
  if (raw === "google_meet" || raw === "teams" || raw === "discord" || raw === "zoom" || raw === "local") {
    return raw;
  }
  return "unknown";
}

export function MeetingGuardSettingsPanel() {
  const [prefs, setPrefs] = useState<GuardPrefs>(DEFAULT_PREFS);
  const [loadingPrefs, setLoadingPrefs] = useState(true);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [prefsError, setPrefsError] = useState("");

  const [meetings, setMeetings] = useState<MeetingSummaryItem[]>([]);
  const [loadingMeetings, setLoadingMeetings] = useState(true);

  const [liveMeetingId, setLiveMeetingId] = useState("");
  const [livePolicy, setLivePolicy] = useState<LiveVoicePolicy | null>(null);
  const [liveServerPolicy, setLiveServerPolicy] = useState<LiveVoicePolicy | null>(null);
  const [liveDocs, setLiveDocs] = useState<Array<{ path: string; title: string }>>([]);
  const [loadingLive, setLoadingLive] = useState(false);
  const [savingLive, setSavingLive] = useState(false);
  const [liveDirty, setLiveDirty] = useState(false);
  const [liveConflict, setLiveConflict] = useState(false);
  const [liveError, setLiveError] = useState("");

  const [decisions, setDecisions] = useState<TrackedDecision[]>([]);
  const [decisionsAvailable, setDecisionsAvailable] = useState(true);
  const [driftMeetingId, setDriftMeetingId] = useState("");
  const [showAllDecisions, setShowAllDecisions] = useState(false);

  // Quick "+ Record decision" builder
  const [recordOpen, setRecordOpen] = useState(false);
  const [decisionTitle, setDecisionTitle] = useState("");
  const [decisionValue, setDecisionValue] = useState("");
  const [decisionQuote, setDecisionQuote] = useState("");
  const [decisionSourceMeetingId, setDecisionSourceMeetingId] = useState("");
  const [savingDecision, setSavingDecision] = useState(false);
  const [decisionError, setDecisionError] = useState("");

  const mountedRef = useRef(true);
  const liveMeetingIdRef = useRef(liveMeetingId);
  liveMeetingIdRef.current = liveMeetingId;
  const liveLoadSeqRef = useRef(0);
  const liveAbortRef = useRef<AbortController | null>(null);

  const activeVoiceMeetings = useMemo(
    () =>
      meetings.filter(
        (m) => m.status === "active" && VOICE_CAPABLE_PLATFORMS.has(m.platform),
      ),
    [meetings],
  );

  const activeVoiceOptions = useMemo(
    () => activeVoiceMeetings.map(toMeetingOption),
    [activeVoiceMeetings],
  );

  const driftMeetingOptions = useMemo(
    () => meetings.map(toMeetingOption),
    [meetings],
  );

  const refreshDecisions = useCallback(async () => {
    try {
      const r = await fetch("/api/workspace/decisions", { cache: "no-store" });
      if (!r.ok) {
        if (mountedRef.current && (r.status === 404 || r.status === 503)) {
          setDecisionsAvailable(false);
        }
        return;
      }
      const body = (await r.json()) as { decisions?: TrackedDecision[] };
      if (mountedRef.current) {
        setDecisionsAvailable(true);
        setDecisions(Array.isArray(body.decisions) ? body.decisions : []);
      }
    } catch {
      /* optional when workspace agent is unavailable */
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const abort = new AbortController();

    void fetch("/api/user/voice", { cache: "no-store", signal: abort.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as Partial<GuardPrefs>;
      })
      .then((data) => {
        if (!mountedRef.current || abort.signal.aborted) return;
        setPrefs({
          audience_mode: data.audience_mode === "external" ? "external" : "internal",
          whisper_enabled: Boolean(data.whisper_enabled),
          decision_drift_enabled:
            typeof data.decision_drift_enabled === "boolean"
              ? data.decision_drift_enabled
              : DEFAULT_PREFS.decision_drift_enabled,
        });
        setPrefsError("");
      })
      .catch(() => {
        if (!mountedRef.current || abort.signal.aborted) return;
        setPrefsError("Could not load Firewall & Decision Drift preferences.");
      })
      .finally(() => {
        if (mountedRef.current && !abort.signal.aborted) setLoadingPrefs(false);
      });

    void fetch("/api/meetings?limit=20", { cache: "no-store", signal: abort.signal })
      .then(async (res) => {
        if (!res.ok) return { meetings: [] };
        return (await res.json()) as { meetings?: Array<Record<string, unknown>> };
      })
      .then((data) => {
        if (!mountedRef.current || abort.signal.aborted) return;
        const rows: MeetingSummaryItem[] = (Array.isArray(data.meetings) ? data.meetings : [])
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
              status: typeof m.status === "string" ? m.status : "completed",
            };
          });
        setMeetings(rows);
        const firstActiveVoice = rows.find(
          (m) => m.status === "active" && VOICE_CAPABLE_PLATFORMS.has(m.platform),
        );
        if (firstActiveVoice) {
          setLiveMeetingId((cur) => cur || String(firstActiveVoice.id));
        }
        const firstForDrift = firstActiveVoice ?? rows[0];
        if (firstForDrift) {
          setDriftMeetingId((cur) => cur || String(firstForDrift.id));
          setDecisionSourceMeetingId((cur) => cur || String(firstForDrift.id));
        }
      })
      .catch(() => {
        /* meetings list is best-effort */
      })
      .finally(() => {
        if (mountedRef.current && !abort.signal.aborted) setLoadingMeetings(false);
      });

    void refreshDecisions();

    return () => {
      mountedRef.current = false;
      abort.abort();
      liveAbortRef.current?.abort();
    };
  }, [refreshDecisions]);

  const loadLiveMeetingPolicy = useCallback(async (id: string) => {
    liveAbortRef.current?.abort();
    const seq = ++liveLoadSeqRef.current;
    // Always clear previous meeting state before fetching so a failed load can never
    // leave Meeting A's policy displayed or submittable under Meeting B.
    setLivePolicy(null);
    setLiveServerPolicy(null);
    setLiveDocs([]);
    setLiveDirty(false);
    setLiveConflict(false);
    setLiveError("");
    if (!id) {
      setLoadingLive(false);
      return;
    }
    const controller = new AbortController();
    liveAbortRef.current = controller;
    setLoadingLive(true);
    try {
      const [voiceRes, knowRes] = await Promise.all([
        fetch(`/api/meetings/${encodeURIComponent(id)}/voice-assistant`, {
          cache: "no-store",
          signal: controller.signal,
        }),
        fetch(`/api/workspace/meeting-knowledge/${encodeURIComponent(id)}`, {
          cache: "no-store",
          signal: controller.signal,
        }).catch(() => null),
      ]);
      if (!voiceRes.ok) throw new Error("Could not load firewall policy for the active meeting.");
      const voiceBody = (await voiceRes.json()) as { policy?: LiveVoicePolicy };
      const knowBody =
        knowRes && knowRes.ok
          ? ((await knowRes.json().catch(() => ({}))) as { documents?: Array<{ path: string; title: string }> })
          : {};
      if (!mountedRef.current || liveLoadSeqRef.current !== seq || liveMeetingIdRef.current !== id) return;
      const nextPolicy = voiceBody.policy ?? null;
      setLivePolicy(nextPolicy);
      setLiveServerPolicy(nextPolicy);
      setLiveDocs(Array.isArray(knowBody.documents) ? knowBody.documents : []);
      setLiveDirty(false);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (mountedRef.current && liveLoadSeqRef.current === seq && liveMeetingIdRef.current === id) {
        setLiveError((err as Error).message || "Could not load meeting policy.");
      }
    } finally {
      if (mountedRef.current && liveLoadSeqRef.current === seq && liveMeetingIdRef.current === id) {
        setLoadingLive(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadLiveMeetingPolicy(liveMeetingId);
  }, [liveMeetingId, loadLiveMeetingPolicy]);

  const updatePrefs = async (patch: Partial<GuardPrefs>, toastText: string) => {
    if (savingPrefs) return;
    const previous = prefs;
    const optimistic: GuardPrefs = { ...prefs, ...patch };
    setPrefs(optimistic);
    setSavingPrefs(true);
    setPrefsError("");
    try {
      const res = await fetch("/api/user/voice", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
        cache: "no-store",
      });
      if (!res.ok) {
        const detail = (await res.json().catch(() => ({}))) as { detail?: string };
        throw new Error(detail.detail || `Failed to save (HTTP ${res.status})`);
      }
      const saved = (await res.json()) as Partial<GuardPrefs>;
      if (!mountedRef.current) return;
      setPrefs({
        audience_mode:
          saved.audience_mode === "external" || saved.audience_mode === "internal"
            ? saved.audience_mode
            : optimistic.audience_mode,
        whisper_enabled:
          typeof saved.whisper_enabled === "boolean" ? saved.whisper_enabled : optimistic.whisper_enabled,
        decision_drift_enabled:
          typeof saved.decision_drift_enabled === "boolean"
            ? saved.decision_drift_enabled
            : optimistic.decision_drift_enabled,
      });
      emitWebToast(toastText);
    } catch (err) {
      if (!mountedRef.current) return;
      setPrefs(previous);
      setPrefsError((err as Error).message || "Could not save preferences.");
    } finally {
      if (mountedRef.current) setSavingPrefs(false);
    }
  };

  function patchLivePolicy(patch: Partial<LiveVoicePolicy>) {
    setLiveDirty(true);
    setLivePolicy((cur) => ({ ...(cur ?? liveServerPolicy ?? {}), ...patch }));
  }

  async function saveLivePolicy() {
    if (!liveMeetingId || !livePolicy) return;
    const id = liveMeetingId;
    setSavingLive(true);
    setLiveConflict(false);
    setLiveError("");
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(id)}/voice-assistant`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(livePolicy),
      });
      const body = (await res.json().catch(() => ({}))) as { policy?: LiveVoicePolicy; detail?: string };
      if (!res.ok) {
        if (res.status === 409 && liveMeetingIdRef.current === id) setLiveConflict(true);
        throw new Error(body.detail || "Could not save Dual-Channel Firewall policy for this meeting.");
      }
      if (!mountedRef.current || liveMeetingIdRef.current !== id) return;
      const updated = body.policy ?? livePolicy;
      setLivePolicy(updated);
      setLiveServerPolicy(updated);
      setLiveDirty(false);
      setLiveConflict(false);
      emitWebToast("Updated Dual-Channel Firewall for the active meeting");
    } catch (err) {
      if (mountedRef.current && liveMeetingIdRef.current === id) {
        setLiveError((err as Error).message || "Could not save policy.");
      }
    } finally {
      if (mountedRef.current && liveMeetingIdRef.current === id) {
        setSavingLive(false);
      }
    }
  }

  async function handleRecordDecision(e: FormEvent) {
    e.preventDefault();
    const title = decisionTitle.trim();
    const value = decisionValue.trim();
    const sourceId = Number(decisionSourceMeetingId || driftMeetingId);
    if (!title) {
      setDecisionError("Enter a short decision title (e.g. Launch API v2).");
      return;
    }
    if (!Number.isFinite(sourceId) || sourceId <= 0) {
      setDecisionError("Select a source meeting for this decision.");
      return;
    }
    const sourceMeeting = meetings.find((m) => m.id === sourceId);
    const quote =
      decisionQuote.trim() ||
      (value ? `Agreed: ${title} — ${value}` : `Agreed: ${title}`);

    setSavingDecision(true);
    setDecisionError("");
    try {
      const res = await fetch("/api/workspace/decisions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          ...(value ? { value } : {}),
          platform: normalizePlatform(sourceMeeting?.platform || "unknown"),
          meeting_id: sourceId,
          meeting_title: (sourceMeeting?.title || `Meeting #${sourceId}`).slice(0, 300),
          quote,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { detail?: string };
      if (!res.ok) {
        throw new Error(body.detail || `Could not save decision (HTTP ${res.status})`);
      }
      if (!mountedRef.current) return;
      setDecisionTitle("");
      setDecisionValue("");
      setDecisionQuote("");
      setRecordOpen(false);
      emitWebToast(`Recorded decision: ${title}`);
      await refreshDecisions();
    } catch (err) {
      if (mountedRef.current) {
        setDecisionError(err instanceof Error ? err.message : "Could not save decision.");
      }
    } finally {
      if (mountedRef.current) setSavingDecision(false);
    }
  }

  const liveAudienceMode = livePolicy?.audience_mode === "external" ? "external" : "internal";
  const livePublicDocs = Array.isArray(livePolicy?.documents) ? livePolicy!.documents! : [];
  const livePrivateDocs = Array.isArray(livePolicy?.private_documents) ? livePolicy!.private_documents! : [];
  const allLiveDocPaths = [...new Set([...liveDocs.map((d) => d.path), ...livePublicDocs, ...livePrivateDocs])];
  const isExternalDefault = prefs.audience_mode === "external";
  const visibleDecisions = showAllDecisions ? decisions : decisions.slice(0, 5);

  return (
    <div className="tina-web-settings-stack">
      <section
        className="tina-web-settings-card tina-web-account-session"
        aria-labelledby="settings-dual-firewall-heading"
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
          <h2 id="settings-dual-firewall-heading" style={{ margin: 0 }}>
            Dual-Channel Voice Firewall
          </h2>
          <span
            style={{
              fontSize: 11.5,
              fontWeight: 600,
              padding: "3px 10px",
              borderRadius: 999,
              border: `1px solid ${isExternalDefault ? "rgba(217, 119, 6, 0.45)" : "rgba(47, 163, 136, 0.4)"}`,
              background: isExternalDefault ? "rgba(217, 119, 6, 0.12)" : "rgba(23, 107, 91, 0.16)",
              color: isExternalDefault ? "#f59e0b" : "var(--tw-mint, var(--green))",
            }}
          >
            {isExternalDefault ? "External Safe Mode" : "Internal Team Mode"}
          </span>
        </div>
        <p className="tina-web-account-subtitle">
          {isExternalDefault
            ? "Safe for guests & clients: TINA speaks only public-safe answers aloud and keeps private facts on your screen."
            : "Standard internal mode: TINA speaks freely using shared workspace context. Switch to External whenever guests join."}
        </p>

        <div className="tina-web-account-action">
          <div>
            <h3>Default room mode</h3>
            <p>Applied automatically when a bot joins a new Google Meet or Microsoft Teams meeting.</p>
          </div>
          <div style={{ flex: "0 1 310px", minWidth: 240, maxWidth: "100%" }}>
            <LucianSelectListbox
              ariaLabel="Default room mode"
              options={ROOM_MODE_OPTIONS}
              value={prefs.audience_mode}
              disabled={loadingPrefs || savingPrefs}
              onChange={(nextMode) => {
                void updatePrefs(
                  {
                    audience_mode: nextMode,
                    ...(nextMode === "external" ? { whisper_enabled: true } : {}),
                  },
                  "Default Dual-Channel Firewall mode saved",
                );
              }}
            />
          </div>
        </div>

        <div className="tina-web-account-action">
          <div>
            <h3>Private Whisper cards</h3>
            <p>Display owner-only whisper cards when internal sources are withheld from spoken room replies.</p>
          </div>
          <LucianSwitch
            size="default"
            checked={prefs.whisper_enabled}
            ariaLabel="Private Whisper cards"
            disabled={loadingPrefs || savingPrefs}
            onChange={(e) =>
              void updatePrefs({ whisper_enabled: e.target.checked }, "Private Whisper preference saved")
            }
          />
        </div>

        {prefsError && (
          <p className="tina-web-account-error" role="alert">
            {prefsError}
          </p>
        )}

        <div
          style={{
            marginTop: 16,
            paddingTop: 16,
            borderTop: "1px solid var(--tw-line, var(--line2))",
            display: "grid",
            gap: 12,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <h3 style={{ margin: 0, fontSize: 13.5 }}>Active meeting override</h3>
                {activeVoiceMeetings.length > 0 && (
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      padding: "2px 8px",
                      borderRadius: 999,
                      background: "var(--greenbg)",
                      color: "var(--green)",
                    }}
                  >
                    Live · {activeVoiceMeetings.length}
                  </span>
                )}
              </div>
              <p style={{ margin: "2px 0 0", fontSize: 12, color: "var(--t3)" }}>
                Override room mode and pick Whisper-only documents for an ongoing Google Meet or Microsoft Teams call.
              </p>
            </div>
            {activeVoiceOptions.length > 0 && (
              <div style={{ flex: "0 1 310px", minWidth: 240, maxWidth: "100%" }}>
                <LucianSelectListbox
                  ariaLabel="Active meeting"
                  options={activeVoiceOptions}
                  value={liveMeetingId}
                  disabled={loadingLive || savingLive}
                  onChange={setLiveMeetingId}
                />
              </div>
            )}
          </div>

          {!loadingMeetings && activeVoiceMeetings.length === 0 && (
            <p role="status" style={{ margin: 0, fontSize: 12, color: "var(--t3)" }}>
              No active Google Meet or Microsoft Teams bot right now. Your default settings above will apply automatically to new meetings.
            </p>
          )}

          {liveMeetingId && loadingLive && (
            <p role="status" style={{ margin: 0, fontSize: 12, color: "var(--t3)" }}>
              Loading policy for meeting #{liveMeetingId}…
            </p>
          )}

          {liveMeetingId && !loadingLive && !livePolicy && liveError && (
            <div role="alert" style={{ fontSize: 12, color: "var(--warn, #d97706)", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span>{liveError}</span>
              <button
                type="button"
                className="tina-web-btn-ghost"
                onClick={() => void loadLiveMeetingPolicy(liveMeetingId)}
              >
                Retry
              </button>
            </div>
          )}

          {liveMeetingId && !loadingLive && livePolicy && (
            <div
              style={{
                display: "grid",
                gap: 12,
                fontSize: 13,
                padding: "12px 14px",
                borderRadius: 10,
                border: "1px solid var(--line)",
                background: "var(--bg)",
              }}
            >
              <div className="tina-web-account-action" style={{ paddingTop: 0, borderTop: 0 }}>
                <div>
                  <h3>Live room mode (#{liveMeetingId})</h3>
                  <p>Switch immediately between Internal and External firewall isolation.</p>
                </div>
                <div style={{ flex: "0 1 310px", minWidth: 240, maxWidth: "100%" }}>
                  <LucianSelectListbox
                    ariaLabel="Active meeting room mode"
                    options={ROOM_MODE_OPTIONS}
                    value={liveAudienceMode}
                    disabled={savingLive}
                    onChange={(nextMode) => {
                      patchLivePolicy({
                        audience_mode: nextMode,
                        ...(nextMode === "external" ? { whisper_enabled: true } : {}),
                      });
                    }}
                  />
                </div>
              </div>

              <LucianSwitch
                size="compact"
                checked={Boolean(livePolicy.whisper_enabled)}
                ariaLabel="Enable Private Whisper for active meeting"
                label="Enable Private Whisper for this meeting"
                disabled={savingLive}
                onChange={(e) => patchLivePolicy({ whisper_enabled: e.target.checked })}
              />

              {allLiveDocPaths.length > 0 && (
                <div style={{ display: "grid", gap: 6 }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: "var(--t3)" }}>
                    Private documents (Whisper only, never spoken aloud)
                  </div>
                  {allLiveDocPaths.map((path) => {
                    const label = liveDocs.find((d) => d.path === path)?.title || path;
                    const isPrivate = livePrivateDocs.includes(path);
                    return (
                      <LucianCheckbox
                        key={path}
                        checked={isPrivate}
                        disabled={savingLive}
                        onChange={(e) => {
                          const nextPrivate = e.target.checked
                            ? isPrivate
                              ? livePrivateDocs
                              : [...livePrivateDocs, path]
                            : livePrivateDocs.filter((p) => p !== path);
                          const wasServerPublic = Array.isArray(liveServerPolicy?.documents) && liveServerPolicy.documents.includes(path);
                          const nextPublic = e.target.checked
                            ? livePublicDocs.filter((p) => p !== path)
                            : wasServerPublic && !livePublicDocs.includes(path)
                              ? [...livePublicDocs, path]
                              : livePublicDocs;
                          patchLivePolicy({
                            private_documents: nextPrivate,
                            documents: nextPublic,
                          });
                        }}
                      >
                        Private (Whisper only): {label}
                      </LucianCheckbox>
                    );
                  })}
                </div>
              )}

              {liveError && (
                <div role="alert" style={{ fontSize: 12, color: "var(--warn, #d97706)", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span>{liveError}</span>
                  {liveConflict && (
                    <button
                      type="button"
                      className="tina-web-btn-ghost"
                      onClick={() => void loadLiveMeetingPolicy(liveMeetingId)}
                    >
                      Reload latest policy
                    </button>
                  )}
                </div>
              )}

              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <button
                  type="button"
                  className={liveDirty ? "tina-web-btn-primary" : "tina-web-btn-ghost"}
                  disabled={savingLive || !liveDirty}
                  onClick={() => void saveLivePolicy()}
                >
                  {savingLive ? "Saving…" : "Apply to active meeting"}
                </button>
                {liveDirty && (
                  <span style={{ fontSize: 12, color: "var(--t3)" }}>Unsaved live changes</span>
                )}
              </div>
            </div>
          )}
        </div>
      </section>

      <section
        className="tina-web-settings-card tina-web-account-session"
        aria-labelledby="settings-decision-drift-heading"
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
          <h2 id="settings-decision-drift-heading" style={{ margin: 0 }}>
            Decision Drift Detection
          </h2>
          {decisionsAvailable && meetings.length > 0 && (
            <button
              type="button"
              className="tina-web-btn-ghost"
              onClick={() => {
                setDecisionError("");
                setRecordOpen((v) => !v);
              }}
            >
              {recordOpen ? "Close form" : "+ Record decision"}
            </button>
          )}
        </div>
        <p className="tina-web-account-subtitle">
          Compare meeting transcripts against canonical decisions in your Git Knowledge Graph across Google Meet, Microsoft Teams, and Discord.
        </p>

        <div className="tina-web-account-action">
          <div>
            <h3>Automatic drift detection</h3>
            <p>Automatically check for schedule shifts, budget changes, owner swaps, or reversed decisions when opening meetings.</p>
          </div>
          <LucianSwitch
            size="default"
            checked={prefs.decision_drift_enabled}
            ariaLabel="Automatic drift detection"
            disabled={loadingPrefs || savingPrefs}
            onChange={(e) =>
              void updatePrefs(
                { decision_drift_enabled: e.target.checked },
                e.target.checked ? "Automatic Decision Drift detection enabled" : "Automatic Decision Drift detection paused",
              )
            }
          />
        </div>

        {/* Inline quick decision recorder */}
        {recordOpen && decisionsAvailable && (
          <form
            onSubmit={(e) => void handleRecordDecision(e)}
            style={{
              marginTop: 14,
              padding: "13px 14px",
              borderRadius: 10,
              border: "1px solid var(--line)",
              background: "var(--bg)",
              display: "grid",
              gap: 10,
            }}
          >
            <div>
              <strong style={{ fontSize: 13 }}>Record a canonical decision</strong>
              <p style={{ margin: "2px 0 0", fontSize: 12, color: "var(--t3)" }}>
                Saves a decision to your Git Decision Ledger so future meetings are checked against it automatically.
              </p>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 8 }}>
              <input
                type="text"
                aria-label="Decision title"
                value={decisionTitle}
                maxLength={240}
                disabled={savingDecision}
                placeholder="Decision (e.g. Launch API v2)"
                onChange={(e) => setDecisionTitle(e.target.value)}
                style={inputStyle}
              />
              <input
                type="text"
                aria-label="Agreed value"
                value={decisionValue}
                maxLength={240}
                disabled={savingDecision}
                placeholder="Agreed target (e.g. Friday, $15,000, Minh)"
                onChange={(e) => setDecisionValue(e.target.value)}
                style={inputStyle}
              />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 8, alignItems: "center" }}>
              <input
                type="text"
                aria-label="Decision quote"
                value={decisionQuote}
                maxLength={1200}
                disabled={savingDecision}
                placeholder="Optional note or quote (auto-filled if empty)"
                onChange={(e) => setDecisionQuote(e.target.value)}
                style={inputStyle}
              />
              {driftMeetingOptions.length > 0 && (
                <LucianSelectListbox
                  ariaLabel="Decision source meeting"
                  options={driftMeetingOptions}
                  value={decisionSourceMeetingId || driftMeetingId}
                  disabled={savingDecision}
                  onChange={setDecisionSourceMeetingId}
                />
              )}
            </div>
            {decisionError && (
              <p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--warn, #d97706)" }}>
                {decisionError}
              </p>
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="submit"
                className="tina-web-btn-primary"
                disabled={savingDecision || !decisionTitle.trim()}
              >
                {savingDecision ? "Saving…" : "Save decision"}
              </button>
              <button
                type="button"
                className="tina-web-btn-ghost"
                disabled={savingDecision}
                onClick={() => setRecordOpen(false)}
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        <div
          style={{
            marginTop: 16,
            paddingTop: 16,
            borderTop: "1px solid var(--tw-line, var(--line2))",
            display: "grid",
            gap: 12,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
            <div style={{ minWidth: 0 }}>
              <h3 style={{ margin: 0, fontSize: 13.5 }}>Tracked decisions &amp; manual scan</h3>
              <p style={{ margin: "2px 0 0", fontSize: 12, color: "var(--t3)" }}>
                {decisionsAvailable
                  ? `Tracking ${decisions.length} canonical decision${decisions.length === 1 ? "" : "s"} in your Git Decision Ledger.`
                  : "Enable Wiki workspace mode to track and scan Decision Logs in Git."}
              </p>
            </div>
            {driftMeetingOptions.length > 0 && (
              <div style={{ flex: "0 1 310px", minWidth: 240, maxWidth: "100%" }}>
                <LucianSelectListbox
                  ariaLabel="Meeting to scan for Decision Drift"
                  options={driftMeetingOptions}
                  value={driftMeetingId}
                  onChange={setDriftMeetingId}
                />
              </div>
            )}
          </div>

          {decisionsAvailable && decisions.length === 0 && !recordOpen && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                flexWrap: "wrap",
                padding: "10px 13px",
                borderRadius: 10,
                border: "1px dashed var(--line2)",
                background: "var(--bg)",
                fontSize: 12.5,
                color: "var(--t2)",
              }}
            >
              <span>
                No decisions recorded yet. Add one (e.g. a launch date, budget, or owner), then scan any meeting to catch contradictions.
              </span>
              {meetings.length > 0 && (
                <button
                  type="button"
                  className="tina-web-btn-ghost"
                  onClick={() => setRecordOpen(true)}
                >
                  Record your first decision
                </button>
              )}
            </div>
          )}

          {decisions.length > 0 && (
            <div style={{ display: "grid", gap: 6 }}>
              {visibleDecisions.map((d) => (
                <div
                  key={d.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap",
                    padding: "8px 12px",
                    borderRadius: 9,
                    border: "1px solid var(--line)",
                    background: "var(--bg)",
                    fontSize: 12.5,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <strong style={{ color: "var(--t1)" }}>{d.title}</strong>
                    {d.value && (
                      <span
                        style={{
                          padding: "1px 8px",
                          borderRadius: 999,
                          background: "color-mix(in srgb, var(--accent) 14%, transparent)",
                          color: "var(--accent)",
                          fontWeight: 600,
                          fontSize: 11.5,
                        }}
                      >
                        {d.value}
                      </span>
                    )}
                  </div>
                  <span style={{ fontSize: 11.5, color: "var(--t3)" }}>
                    {d.platform ? platformDisplayLabel(d.platform) : "Workspace"}
                    {d.meeting_id ? ` · #${d.meeting_id}` : ""}
                  </span>
                </div>
              ))}
              {decisions.length > 5 && (
                <div>
                  <button
                    type="button"
                    className="tina-web-btn-ghost"
                    onClick={() => setShowAllDecisions((v) => !v)}
                  >
                    {showAllDecisions ? "Show fewer" : `Show all (${decisions.length})`}
                  </button>
                </div>
              )}
            </div>
          )}

          {!loadingMeetings && meetings.length === 0 && (
            <p role="status" style={{ margin: 0, fontSize: 12, color: "var(--t3)" }}>
              No meetings available to scan yet.
            </p>
          )}

          {driftMeetingId && (
            <DecisionDriftPanel
              key={`settings-drift-${driftMeetingId}`}
              meetingId={driftMeetingId}
              allowScanWhenEmpty={true}
              locale="en"
              onResolved={refreshDecisions}
            />
          )}
        </div>
      </section>
    </div>
  );
}
