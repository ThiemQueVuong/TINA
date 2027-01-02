"use client";
import styles from "./MeetingTranscript.module.css";
import { useEffect, useRef, useState } from "react";
import type { TranslationGroup } from "./translationGroups";

export type TranscriptLanguage = "vi" | "en" | "bilingual";
export interface TranslationSnapshot {
  version: "meeting-translation.v2";
  meeting_id: number; target_language?: "en" | "vi";
  status: "pending" | "running" | "paused" | "complete";
  total: number; completed: number; retry_after: number; groups: TranslationGroup[];
  can_advance?: boolean;
  service_error?: string;
}

/** Poll independently of capture. POST advances one ready, server-grouped phrase. */
export function useMeetingTranslation(
  meetingId: string,
  language: TranscriptLanguage,
  segmentIds: string[] = [],
  options: { cleanVietnamese?: boolean; draftDigest?: string } = {},
) {
  const cleanVietnamese = Boolean(options.cleanVietnamese);
  const draftDigest = options.draftDigest ?? "";
  const targetLang: "en" | "vi" = language === "vi" ? "vi" : "en";
  const enabled = /^[1-9]\d*$/.test(meetingId) && (language !== "vi" || cleanVietnamese);
  const [snapshot, setSnapshot] = useState<TranslationSnapshot | null>(null);
  const scopeKey = `${meetingId}:${targetLang}`;
  const [errorState, setErrorState] = useState<{ scope: string; message: string }>({ scope: "", message: "" });
  const setScopedError = (message: string) => setErrorState({ scope: scopeKey, message });
  const error = errorState.scope === scopeKey ? errorState.message : "";
  const [retry, setRetry] = useState(0);
  const retryRequested = useRef(false);
  const recentIds = segmentIds.length > 128 ? segmentIds.slice(-128) : segmentIds;
  const priority = useRef(recentIds);
  priority.current = recentIds;
  const nudgeRef = useRef<(force?: boolean) => void>(() => {});
  const segmentDigest = `${recentIds.join("|")}#${draftDigest}`;
  const valid = /^[1-9]\d*$/.test(meetingId);
  useEffect(() => {
    setSnapshot(null); setErrorState({ scope: scopeKey, message: "" }); retryRequested.current = false;
  }, [meetingId, targetLang, scopeKey]);
  useEffect(() => {
    if (!enabled) return;
    nudgeRef.current();
  }, [segmentDigest, enabled]);
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let nextPollAt: number | null = null;
    let sseReconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let es: EventSource | null = null;
    let sseOpen = false;
    let sseErrors = 0;
    let terminalDone = false;
    let permanentStopped = false;
    let deferredWhileHidden = false;
    let lastSseSnapshotAt = 0;
    let advancing = false;
    let drafting = false;
    let polling = false;
    let queuedNudge = false;
    let requestSeq = 0;
    let lastAppliedSeq = 0;
    let latestApplied: TranslationSnapshot | null = null;
    const isHidden = () => typeof document !== "undefined" && document.hidden === true;
    const isTerminalComplete = () => terminalDone && latestApplied?.status === "complete";
    const clearPollTimer = () => {
      clearTimeout(timer);
      timer = undefined;
      nextPollAt = null;
    };
    const baseDelay = () => (terminalDone ? 10000 : sseOpen ? 5000 : 500);
    const mergeGroupsMonotonic = (
      baseGroups: TranslationGroup[],
      otherGroups: TranslationGroup[],
    ): { groups: TranslationGroup[]; upgraded: boolean } => {
      const otherById = new Map(otherGroups.map((g) => [g.group_id, g]));
      let upgraded = false;
      const merged = baseGroups.map((baseGroup) => {
        const other = otherById.get(baseGroup.group_id);
        if (!other || other.source_text !== baseGroup.source_text) return baseGroup;
        if (baseGroup.status !== "complete" && other.status === "complete" && other.translated_text) {
          upgraded = true;
          return other;
        }
        if (baseGroup.status === "waiting" && !baseGroup.translated_text && other.translated_text) {
          upgraded = true;
          return { ...baseGroup, translated_text: other.translated_text };
        }
        return baseGroup;
      });
      return { groups: merged, upgraded };
    };
    const applySnapshot = (
      incoming: TranslationSnapshot,
      snapSeq: number,
      authoritativePost = false,
    ): TranslationSnapshot => {
      if (abort.signal.aborted) return latestApplied ?? incoming;
      if (!latestApplied) {
        lastAppliedSeq = snapSeq;
        latestApplied = incoming;
        setSnapshot(incoming);
        setScopedError("");
        return incoming;
      }
      const prev = latestApplied;
      const isOlderPost = authoritativePost && snapSeq < lastAppliedSeq;
      if (snapSeq >= lastAppliedSeq || authoritativePost) {
        lastAppliedSeq = Math.max(lastAppliedSeq, snapSeq);
        const { groups: upgradedIncoming } = mergeGroupsMonotonic(incoming.groups, prev.groups);
        let mergedGroups = upgradedIncoming;
        if (isOlderPost) {
          const incomingIds = new Set(mergedGroups.map((g) => g.group_id));
          const coveredSegments = new Set<string>();
          for (const g of mergedGroups) {
            for (const m of g.members ?? []) {
              if (m.segment_id) coveredSegments.add(m.segment_id);
            }
          }
          const unseenNewer = prev.groups.filter((g) => {
            if (incomingIds.has(g.group_id) || g.group_id.startsWith("live:")) return false;
            if ((g.members ?? []).some((m) => m.segment_id && coveredSegments.has(m.segment_id))) return false;
            return true;
          });
          if (unseenNewer.length) mergedGroups = [...mergedGroups, ...unseenNewer];
        }
        const canonicalGroups = mergedGroups.filter((g) => !g.group_id.startsWith("live:"));
        const isGroupComplete = (g: TranslationGroup) =>
          g.status === "complete" || (g.status === undefined && g.ready && Boolean(g.translated_text));
        const completedCount = canonicalGroups.filter(isGroupComplete).length;
        const totalCount = Math.max(incoming.total, canonicalGroups.length);
        const hasIncomplete = canonicalGroups.some((g) => !isGroupComplete(g));
        const allComplete = canonicalGroups.length > 0 && !hasIncomplete && completedCount >= totalCount;
        let nextStatus = incoming.status;
        let nextCanAdvance = incoming.can_advance;
        let nextRetryAfter = incoming.retry_after;
        let nextServiceError = incoming.service_error;
        if (
          !authoritativePost &&
          prev.status === "paused" &&
          incoming.status === "running" &&
          completedCount <= prev.completed &&
          !incoming.service_error
        ) {
          // A mid-flight non-authoritative GET/draftOnce must not mask an authoritative pause/error.
          nextStatus = prev.status;
          nextCanAdvance = prev.can_advance;
          nextRetryAfter = prev.retry_after;
          nextServiceError = prev.service_error;
          const prevFailedById = new Map(
            prev.groups.filter((g) => g.status === "failed").map((g) => [g.group_id, g]),
          );
          if (prevFailedById.size > 0) {
            mergedGroups = mergedGroups.map((g) => {
              const pf = prevFailedById.get(g.group_id);
              return pf && pf.source_text === g.source_text && g.status !== "complete" ? pf : g;
            });
          }
        }
        if (allComplete) {
          nextStatus = "complete";
          nextCanAdvance = false;
          nextRetryAfter = 0;
          nextServiceError = undefined;
        } else if (nextStatus === "complete" && hasIncomplete) {
          nextStatus = "pending";
          nextCanAdvance = true;
        }
        const next: TranslationSnapshot = {
          ...incoming,
          completed: Math.max(incoming.completed, completedCount),
          total: totalCount,
          status: nextStatus,
          can_advance: nextCanAdvance,
          retry_after: nextRetryAfter,
          service_error: nextServiceError,
          groups: mergedGroups,
        };
        latestApplied = next;
        setSnapshot(next);
        setScopedError("");
        return next;
      }
      // Out-of-order non-POST response started before a newer SSE/POST snapshot was applied:
      // never regress finalized translations back to pending/draft, while preserving
      // genuinely new completions or newly filled drafts for identical source text.
      const { groups: mergedGroups, upgraded } = mergeGroupsMonotonic(prev.groups, incoming.groups);
      if (!upgraded) return prev;
      const realGroups = mergedGroups.filter((g) => !g.group_id.startsWith("live:"));
      const completedCount = realGroups.filter((g) => g.status === "complete").length;
      const totalCount = Math.max(prev.total, realGroups.length);
      const allComplete =
        realGroups.length > 0 &&
        completedCount >= totalCount &&
        realGroups.every((g) => g.status === "complete") &&
        incoming.status === "complete";
      const merged: TranslationSnapshot = {
        ...prev,
        completed: Math.max(prev.completed, completedCount),
        total: totalCount,
        status: allComplete ? "complete" : prev.status,
        ...(allComplete ? { can_advance: false, retry_after: 0, service_error: undefined } : {}),
        groups: mergedGroups,
      };
      latestApplied = merged;
      setSnapshot(merged);
      setScopedError("");
      return merged;
    };
    const stopPermanently = () => {
      permanentStopped = true;
      terminalDone = true;
      sseOpen = false;
      deferredWhileHidden = false;
      clearPollTimer();
      clearTimeout(sseReconnectTimer);
      sseReconnectTimer = undefined;
      es?.close();
      es = null;
    };
    const isValidSnapshot = (value: unknown): value is TranslationSnapshot => {
      if (!value || typeof value !== "object") return false;
      const s = value as Partial<TranslationSnapshot>;
      const langOk = s.target_language === undefined ? targetLang === "en" : s.target_language === targetLang;
      return s.version === "meeting-translation.v2" && s.meeting_id === Number(meetingId) && Array.isArray(s.groups) && langOk;
    };
    const progressKey = (snap: TranslationSnapshot) => {
      const drafts = snap.groups
        .filter(g => g.status === "waiting" && g.translated_text)
        .map(g => `${g.group_id}:${g.source_text.length}:${g.translated_text}`)
        .join("\n");
      return `${snap.completed ?? 0}|${drafts}`;
    };
    const querySuffix = targetLang === "vi" ? "?lang=vi" : "";
    const url = `/api/meeting-translations/${meetingId}${querySuffix}`;
    const streamUrl = `/api/meeting-translations/${meetingId}/stream${querySuffix}`;
    const read = async (method = "GET", force = false, authoritativePost = false): Promise<TranslationSnapshot> => {
      const reqSeq = ++requestSeq;
      const response = await fetch(url, { method, cache: "no-store", signal: abort.signal,
        ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ retry: force, segment_ids: priority.current.slice(0, 128) }) } : {}) });
      if (!response.ok) {
        const err = new Error("Translation unavailable. Vietnamese transcript is still available.") as Error & { status?: number };
        err.status = response.status;
        throw err;
      }
      const state = await response.json() as unknown;
      if (!isValidSnapshot(state)) throw new Error("Translation unavailable.");
      return applySnapshot(state, reqSeq, authoritativePost);
    };
    const schedule = (delay: number, { preserveEarlier = false }: { preserveEarlier?: boolean } = {}) => {
      if (abort.signal.aborted || permanentStopped) return;
      if (delay > 0 && isTerminalComplete()) {
        clearPollTimer();
        return;
      }
      if (delay > 0 && isHidden()) {
        clearPollTimer();
        deferredWhileHidden = true;
        return;
      }
      const targetAt = Date.now() + Math.max(0, delay);
      if (preserveEarlier && timer !== undefined && nextPollAt !== null && nextPollAt <= targetAt) {
        return;
      }
      clearPollTimer();
      nextPollAt = targetAt;
      timer = setTimeout(() => {
        timer = undefined;
        nextPollAt = null;
        void poll();
      }, delay);
    };
    const draftOnce = async () => {
      if (drafting || abort.signal.aborted) return;
      drafting = true;
      try { await read("POST", false); } catch { /* silent ephemeral draft */ }
      finally { drafting = false; }
    };
    const advanceLoop = async (initialForce: boolean, initialKey: string) => {
      if (advancing || abort.signal.aborted) return;
      advancing = true;
      let force = initialForce;
      let lastKey = initialKey;
      try {
        while (!abort.signal.aborted) {
          const next = await read("POST", force, true);
          force = false;
          const currentKey = progressKey(next);
          if (next.status === "complete" || next.can_advance === false || (next.retry_after > 0 && next.can_advance !== true) || currentKey === lastKey) break;
          lastKey = currentKey;
        }
      } catch (err) {
        const status = (err as { status?: number } | null)?.status;
        if (status === 401 || status === 403 || status === 404) {
          if (!abort.signal.aborted && targetLang !== "vi") {
            setScopedError("Translation unavailable. Vietnamese transcript is still available.");
          }
          stopPermanently();
          return;
        }
        if (!abort.signal.aborted && targetLang !== "vi") setScopedError("Translation unavailable. Vietnamese transcript is still available.");
      } finally {
        advancing = false;
        if (isTerminalComplete()) {
          clearPollTimer();
        } else if (!abort.signal.aborted && !permanentStopped) {
          if (queuedNudge) {
            queuedNudge = false;
            schedule(0);
          } else if (!polling && timer === undefined) {
            if (isHidden()) deferredWhileHidden = true;
            else schedule(baseDelay());
          }
        }
      }
    };
    const handleSnapshot = (state: TranslationSnapshot) => {
      if (abort.signal.aborted) return;
      const force = retryRequested.current;
      if (!advancing && state.status !== "complete" && (state.can_advance !== false || force) && (state.retry_after === 0 || force || state.can_advance === true)) {
        retryRequested.current = false;
        // Do not block GET polling while another client is waiting for the provider.
        void advanceLoop(force, progressKey(state));
      } else if (advancing && !drafting && state.can_advance === true) {
        void draftOnce();
      }
    };
    const poll = async () => {
      if (polling || abort.signal.aborted) {
        queuedNudge = true;
        return;
      }
      polling = true;
      let delay = baseDelay();
      try {
        const state = await read();
        handleSnapshot(state);
      } catch (err) {
        const status = (err as { status?: number } | null)?.status;
        if (status === 401 || status === 403 || status === 404) {
          if (!abort.signal.aborted && targetLang !== "vi") {
            setScopedError("Translation unavailable. Vietnamese transcript is still available.");
          }
          stopPermanently();
          return;
        }
        if (!abort.signal.aborted && targetLang !== "vi") setScopedError("Translation unavailable. Vietnamese transcript is still available.");
        delay = 10000;
      } finally {
        polling = false;
      }
      if (queuedNudge && !abort.signal.aborted) {
        queuedNudge = false;
        schedule(0);
      } else {
        schedule(delay);
      }
    };
    nudgeRef.current = (force = false) => {
      if (abort.signal.aborted || permanentStopped) return;
      if (!force && sseOpen && Date.now() - lastSseSnapshotAt < 500) return;
      if (!force && isHidden()) {
        deferredWhileHidden = true;
        return;
      }
      if (advancing) {
        queuedNudge = true;
        if (!drafting) void draftOnce();
        return;
      }
      if (polling) { queuedNudge = true; return; }
      schedule(0);
    };
    const onTranscriptCorrected = (event: Event) => {
      const detail = (event as CustomEvent<{ meetingId?: string | number }>).detail;
      if (detail?.meetingId == null || String(detail.meetingId) !== String(meetingId)) return;
      nudgeRef.current(true);
    };
    const onGlossaryUpdated = () => {
      if (abort.signal.aborted || permanentStopped) return;
      nudgeRef.current(true);
    };
    window.addEventListener("tina:transcript-corrected", onTranscriptCorrected);
    window.addEventListener("tina:glossary-updated", onGlossaryUpdated);
    const openEventSource = () => {
      if (abort.signal.aborted || terminalDone || permanentStopped || typeof EventSource === "undefined") return;
      try {
        const source = new EventSource(streamUrl);
        es = source;
        source.onopen = () => {
          if (abort.signal.aborted || terminalDone || es !== source) return;
          sseOpen = true;
          sseErrors = 0;
          if (!polling) schedule(baseDelay());
        };
        source.onmessage = event => {
          if (abort.signal.aborted || es !== source) return;
          try {
            const payload = JSON.parse(event.data) as { type?: string; snapshot?: unknown };
            if (payload.type === "translation" && isValidSnapshot(payload.snapshot)) {
              sseErrors = 0;
              lastSseSnapshotAt = Date.now();
              const applied = applySnapshot(payload.snapshot, ++requestSeq);
              handleSnapshot(applied);
              if (!polling) schedule(baseDelay());
            } else if (payload.type === "done") {
              terminalDone = true;
              sseOpen = false;
              source.close();
              if (es === source) es = null;
              if (!polling) {
                if (isTerminalComplete()) clearPollTimer();
                else schedule(10000);
              }
            }
          } catch { /* ignore malformed SSE comment/frame */ }
        };
        source.onerror = () => {
          if (abort.signal.aborted || terminalDone || permanentStopped || es !== source) return;
          sseOpen = false;
          sseErrors += 1;
          const fallbackDelay = Math.min(2000, 500 * Math.pow(2, Math.min(sseErrors - 1, 2)));
          // Never push back or cancel an already-scheduled earlier HTTP fallback poll.
          if (!polling) schedule(fallbackDelay, { preserveEarlier: true });
          // After repeated SSE failures, close the native ~3s EventSource reconnect loop and
          // retry SSE on an explicit backoff so HTTP fallback polling stays responsive without spam.
          if (sseErrors >= 3) {
            source.close();
            if (es === source) es = null;
            clearTimeout(sseReconnectTimer);
            const sseBackoff = Math.min(60000, 10000 * Math.pow(2, Math.min(sseErrors - 3, 3)));
            sseReconnectTimer = setTimeout(() => {
              sseReconnectTimer = undefined;
              if (!isHidden()) openEventSource();
              else deferredWhileHidden = true;
            }, sseBackoff);
          }
        };
        schedule(500, { preserveEarlier: true });
      } catch {
        es = null;
        void poll();
      }
    };
    const onVisibilityChange = () => {
      if (abort.signal.aborted || permanentStopped) return;
      if (isHidden()) {
        if (timer !== undefined) {
          clearPollTimer();
          deferredWhileHidden = true;
        }
        return;
      }
      if (deferredWhileHidden) {
        deferredWhileHidden = false;
        if (!isTerminalComplete()) {
          if (polling || advancing) queuedNudge = true;
          else schedule(0);
        }
      }
      if (!terminalDone && es === null && typeof EventSource !== "undefined" && !sseReconnectTimer) {
        openEventSource();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof EventSource !== "undefined") {
      openEventSource();
    } else if (!isHidden()) {
      void poll();
    } else {
      deferredWhileHidden = true;
    }
    return () => {
      window.removeEventListener("tina:transcript-corrected", onTranscriptCorrected);
      window.removeEventListener("tina:glossary-updated", onGlossaryUpdated);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      nudgeRef.current = () => {};
      abort.abort();
      clearPollTimer();
      clearTimeout(sseReconnectTimer);
      sseReconnectTimer = undefined;
      es?.close();
      es = null;
    };
  }, [meetingId, targetLang, enabled, retry]);
  const snapshotMatches =
    snapshot?.meeting_id === Number(meetingId) &&
    (snapshot.target_language === undefined ? targetLang === "en" : snapshot.target_language === targetLang);
  return { snapshot: snapshotMatches ? snapshot : null, error,
    retry: () => { retryRequested.current = true; setRetry(n => n + 1); }, valid };
}

export function TranslationControls({ language, onChange, snapshot, error, onRetry, disabled }: {
  language: TranscriptLanguage; onChange: (mode: TranscriptLanguage) => void;
  snapshot: TranslationSnapshot | null; error: string; onRetry: () => void; disabled?: boolean;
}) {
  const paused = snapshot?.status === "paused";
  const retrying = snapshot?.groups.filter(g => g.status === "retrying").length ?? 0;
  const failed = snapshot?.groups.filter(g => g.status === "failed").length ?? 0;
  const serviceMessages: Record<string, string> = {
    auth: "API từ chối quyền truy cập · kiểm tra khóa trong Settings → Models rồi thử lại",
    configuration: "Kiểm tra provider và model trong Settings → Models rồi thử lại",
    rate_limit: "API đang giới hạn lượt gọi · sẽ tự thử lại",
    unavailable: "Dịch vụ dịch chưa khả dụng · sẽ tự thử lại",
  };
  const message = snapshot?.service_error ? serviceMessages[snapshot.service_error] : undefined;
  const hasWaitingDraft = snapshot?.groups.some(g => (!g.ready || (g.status !== undefined && g.status !== "complete")) && !!g.translated_text) ?? false;
  const hasWaitingEmpty = snapshot?.groups.some(g => !g.ready && !g.translated_text) ?? false;
  const progress = snapshot ? [
    `EN · ${snapshot.completed}/${snapshot.total} cụm`,
    retrying ? `${retrying} cụm chờ thử lại` : "",
    failed ? `${failed} cụm cần thử lại` : "",
    hasWaitingDraft ? "Đang dịch live…" : hasWaitingEmpty ? "Đang gom câu…" : "",
  ].filter(Boolean).join(" · ") : "Đang tải bản dịch…";
  return <>
    <select className={styles.select} aria-label="Transcript language" title="Transcript language" value={language} disabled={disabled}
      onChange={event => onChange(event.currentTarget.value as TranscriptLanguage)}>
      {([["vi", "Tiếng Việt"], ["en", "English"], ["bilingual", "Song ngữ"]] as const).map(([mode, label]) =>
        <option key={mode} value={mode}>{label}</option>)}
    </select>
    {language !== "vi" && <div className={styles.translationStatus} data-state={paused || error ? "attention" : "normal"}>
      <span role="status">{error || message || (paused && !retrying && !failed ? "Dịch tạm dừng · sẽ tự thử lại" : progress)}</span>
      {(paused || error || retrying > 0 || failed > 0) && <button className={styles.retry} type="button" onClick={onRetry}>Thử lại</button>}
    </div>}
  </>;
}
