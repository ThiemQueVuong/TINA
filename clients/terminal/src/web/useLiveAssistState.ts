"use client";
/** Hook owning Live Assist / Final Meeting State polling, planned-draft sync,
 *  and serial/meeting-guarded state mutations for `MeetingDetailView`. */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  EMPTY_LIVE_ASSIST_DRAFT,
  mergeLiveMeetingState,
  postLiveMeetingStateAction,
  readAllLiveMeetingState,
  readLiveMeetingState,
  readPlannedLiveAssistDraft,
  writePlannedLiveAssistDraft,
  type LiveMeetingStateSnapshot,
  type PlannedLiveAssistDraft,
} from "../surfaces/liveMeetingStateApi";

const LIVE_POLL_CONNECTED_MS = 60_000;
const LIVE_POLL_FALLBACK_MS = 5_000;
const POST_FINALIZING_CONNECTED_MS = 10_000;

export function useLiveAssistState({
  meetingId,
  phase,
  streamConnected = false,
  streamRevision,
  streamReconnects = 0,
  onEnabled,
}: {
  meetingId: string;
  phase: "loading" | "prep" | "live" | "post";
  streamConnected?: boolean;
  streamRevision?: number;
  streamReconnects?: number;
  onEnabled?: () => void;
}) {
  const mountedRef = useRef(true);
  const activeIdRef = useRef(meetingId);
  activeIdRef.current = meetingId;
  const prevMeetingIdRef = useRef(meetingId);
  const onEnabledRef = useRef(onEnabled);
  onEnabledRef.current = onEnabled;
  const streamConnectedRef = useRef(streamConnected);
  streamConnectedRef.current = streamConnected;
  const streamReconnectsRef = useRef(streamReconnects);
  streamReconnectsRef.current = streamReconnects;
  const streamRevisionRef = useRef(streamRevision);
  streamRevisionRef.current = streamRevision;
  const triggerRefreshRef = useRef<(() => void) | null>(null);
  const reschedulePollRef = useRef<(() => void) | null>(null);
  const pendingWakeupRevRef = useRef<number | null>(null);
  const prevConnectedRef = useRef(streamConnected);
  const prevReconnectsRef = useRef(streamReconnects);
  const prevStreamRevRef = useRef<number | undefined>(streamRevision);
  const tzSyncedMeetingRef = useRef("");

  const [state, setState] = useState<LiveMeetingStateSnapshot | null>(null);
  const stateRef = useRef<LiveMeetingStateSnapshot | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusyState] = useState(false);
  const busyRef = useRef(false);
  const requestSerialRef = useRef(0);
  const [syncedAt, setSyncedAt] = useState<number | null>(null);
  const [draft, setDraft] = useState<PlannedLiveAssistDraft>({
    ...EMPTY_LIVE_ASSIST_DRAFT,
    agendaItems: [],
    agendaEdits: [],
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const enabled = Boolean(
    meetingId &&
      ((phase === "live" && state?.enabled) || (phase === "post" && state?.configured)),
  );

  const publish = useCallback(
    (next: LiveMeetingStateSnapshot, mergeHistory = true, refreshed = true) => {
      const published = mergeHistory ? mergeLiveMeetingState(stateRef.current, next) : next;
      stateRef.current = published;
      setState(published);
      if (refreshed) setSyncedAt(Date.now());
    },
    [],
  );

  const setBusy = useCallback((value: boolean) => {
    busyRef.current = value;
    setBusyState(value);
    if (!value && pendingWakeupRevRef.current !== null) {
      const targetRev = pendingWakeupRevRef.current;
      pendingWakeupRevRef.current = null;
      const currentRev = stateRef.current?.revision ?? -1;
      if (targetRev === Number.POSITIVE_INFINITY || targetRev > currentRev) {
        triggerRefreshRef.current?.();
      }
    }
  }, []);

  useEffect(() => {
    const meetingChanged = prevMeetingIdRef.current !== meetingId;
    prevMeetingIdRef.current = meetingId;
    if (meetingChanged || !meetingId) {
      stateRef.current = null;
      busyRef.current = false;
      pendingWakeupRevRef.current = null;
      prevConnectedRef.current = streamConnectedRef.current;
      prevReconnectsRef.current = streamReconnectsRef.current;
      prevStreamRevRef.current = streamRevisionRef.current;
      tzSyncedMeetingRef.current = "";
      setBusyState(false);
      setState(null);
      setError("");
      setSyncedAt(null);
    }
    if (!meetingId) {
      triggerRefreshRef.current = null;
      reschedulePollRef.current = null;
      setDraft({ ...EMPTY_LIVE_ASSIST_DRAFT, agendaItems: [], agendaEdits: [] });
      return;
    }
    setDraft(readPlannedLiveAssistDraft(meetingId));
    const controller = new AbortController();
    let timer: number | null = null;
    const pollIntervalMs = (finalizingPost: boolean) => {
      if (finalizingPost) {
        return streamConnectedRef.current ? POST_FINALIZING_CONNECTED_MS : LIVE_POLL_FALLBACK_MS;
      }
      return streamConnectedRef.current ? LIVE_POLL_CONNECTED_MS : LIVE_POLL_FALLBACK_MS;
    };
    const scheduleNext = (delayMs: number) => {
      if (controller.signal.aborted) return;
      if (timer != null) window.clearTimeout(timer);
      timer = window.setTimeout(() => void refresh(), delayMs);
    };
    const scheduleForCurrentState = () => {
      const current = stateRef.current;
      const finalizingPost =
        phase === "post" &&
        Boolean(current?.configured) &&
        Boolean(current?.final) &&
        current?.final !== "complete";
      if (phase === "live" || finalizingPost) {
        scheduleNext(pollIntervalMs(finalizingPost));
      }
    };
    const refresh = async () => {
      if (controller.signal.aborted) return;
      if (busyRef.current) {
        pendingWakeupRevRef.current = Number.POSITIVE_INFINITY;
        scheduleForCurrentState();
        return;
      }
      if (timer != null) {
        window.clearTimeout(timer);
        timer = null;
      }
      const ticket = ++requestSerialRef.current;
      try {
        const previous = stateRef.current;
        let next = previous
          ? await readLiveMeetingState(meetingId, controller.signal)
          : await readAllLiveMeetingState(meetingId, controller.signal);
        let reloadHistory = !previous;
        if (
          previous &&
          next.configured &&
          (!previous.configured ||
            previous.archive_count !== next.archive_count ||
            (!previous.source_notice && !!next.source_notice))
        ) {
          next = await readAllLiveMeetingState(meetingId, controller.signal);
          reloadHistory = true;
        }
        if (!controller.signal.aborted && ticket === requestSerialRef.current) {
          publish(next, !reloadHistory);
          setError("");
          if (pendingWakeupRevRef.current !== null) {
            const queued = pendingWakeupRevRef.current;
            pendingWakeupRevRef.current = null;
            if (queued === Number.POSITIVE_INFINITY || queued > next.revision) {
              void refresh();
              return;
            }
          }
          const finalizingPost =
            phase === "post" &&
            next.configured &&
            Boolean(next.final) &&
            next.final !== "complete";
          if (phase === "live" || finalizingPost) {
            scheduleNext(pollIntervalMs(finalizingPost));
          }
        }
      } catch (reason) {
        if (!controller.signal.aborted && ticket === requestSerialRef.current) {
          if (phase === "live" || stateRef.current?.configured) {
            setError(reason instanceof Error ? reason.message : "Could not load Live Assist state");
          }
          scheduleForCurrentState();
        }
      }
    };
    triggerRefreshRef.current = () => {
      if (!controller.signal.aborted) void refresh();
    };
    reschedulePollRef.current = () => {
      if (!controller.signal.aborted) scheduleForCurrentState();
    };
    prevStreamRevRef.current = streamRevisionRef.current;
    void refresh();
    return () => {
      controller.abort();
      triggerRefreshRef.current = null;
      reschedulePollRef.current = null;
      if (timer != null) window.clearTimeout(timer);
      requestSerialRef.current++;
    };
  }, [meetingId, phase, publish]);

  // Wake immediately when the meeting SSE stream announces a newer Live Assist revision.
  useEffect(() => {
    const prevRev = prevStreamRevRef.current;
    prevStreamRevRef.current = streamRevision;
    if (!meetingId || typeof streamRevision !== "number" || !Number.isFinite(streamRevision)) return;
    if (stateRef.current === null) {
      if (streamRevision !== prevRev) {
        pendingWakeupRevRef.current = Math.max(pendingWakeupRevRef.current ?? -1, streamRevision);
      }
      return;
    }
    if (streamRevision <= stateRef.current.revision) return;
    if (busyRef.current) {
      pendingWakeupRevRef.current = Math.max(pendingWakeupRevRef.current ?? -1, streamRevision);
      return;
    }
    triggerRefreshRef.current?.();
  }, [meetingId, streamRevision]);

  // Adjust fallback polling interval on SSE connect/disconnect and catch up once on reconnect.
  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    const prevReconnects = prevReconnectsRef.current;
    prevConnectedRef.current = streamConnected;
    prevReconnectsRef.current = streamReconnects;
    if (!meetingId) return;
    const current = stateRef.current;
    if (!current) return;
    const immutableCompleted =
      phase === "post" &&
      (!current.configured ||
        (Boolean(current.readonly) && (!current.final || current.final === "complete")));
    if (immutableCompleted) return;
    const reconnected = streamConnected && (!wasConnected || streamReconnects > prevReconnects);
    if (reconnected) {
      if (busyRef.current) {
        pendingWakeupRevRef.current = Number.POSITIVE_INFINITY;
      } else {
        triggerRefreshRef.current?.();
      }
      return;
    }
    if (wasConnected !== streamConnected) {
      reschedulePollRef.current?.();
    }
  }, [meetingId, phase, streamConnected, streamReconnects]);

  // Auto-sync browser timezone once for auto-enabled meetings stuck on default UTC so AI can normalize deadline_date.
  useEffect(() => {
    if (
      !meetingId ||
      phase !== "live" ||
      !state?.configured ||
      !state.enabled ||
      !state.can_configure ||
      state.readonly ||
      state.config?.timezone_source !== "default" ||
      busyRef.current ||
      tzSyncedMeetingRef.current === meetingId
    ) {
      return;
    }
    let tz = "";
    try {
      tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch {
      tz = "";
    }
    if (!tz) return;
    let cancelled = false;
    tzSyncedMeetingRef.current = meetingId;
    const targetId = meetingId;
    void postLiveMeetingStateAction(targetId, "configure", { timezone: tz })
      .then((updated) => {
        if (cancelled || !mountedRef.current || activeIdRef.current !== targetId) return;
        if (updated.revision < (stateRef.current?.revision ?? -1)) return;
        publish(updated, true, false);
      })
      .catch(() => {
        // Non-blocking best-effort sync; host can still set timezone manually in Advanced controls.
      });
    return () => {
      cancelled = true;
    };
  }, [
    meetingId,
    phase,
    publish,
    state?.can_configure,
    state?.config?.timezone_source,
    state?.configured,
    state?.enabled,
    state?.readonly,
  ]);

  const syncDraft = useCallback(
    async (id: string, initial: LiveMeetingStateSnapshot) => {
      let current = initial;
      let pending = readPlannedLiveAssistDraft(id);
      if (!mountedRef.current || activeIdRef.current !== id) return;
      setDraft(pending);
      const isStillTarget = () => mountedRef.current && activeIdRef.current === id;
      const commit = async (action: string, payload: unknown) => {
        requestSerialRef.current++;
        current = await postLiveMeetingStateAction(id, action, payload);
        if (!isStillTarget()) return false;
        publish(current, true, false);
        return true;
      };
      if (pending.goal !== null) {
        const goal = pending.goal;
        if (!(await commit("edit", { id: "goal", expected_revision: current.goal?.revision || 0, patch: { text: goal } }))) {
          return;
        }
        pending = { ...pending, goal: null };
        writePlannedLiveAssistDraft(id, pending);
        setDraft(pending);
      }
      for (const item of [...pending.agendaItems]) {
        if (!isStillTarget()) return;
        if (!(await commit("add", { type: "agenda", text: item.text, details: {} }))) return;
        pending = { ...pending, agendaItems: pending.agendaItems.filter((candidate) => candidate.id !== item.id) };
        writePlannedLiveAssistDraft(id, pending);
        setDraft(pending);
      }
      for (const item of [...pending.agendaEdits]) {
        if (!isStillTarget()) return;
        const revision = current.items?.find((candidate) => candidate.id === item.id)?.revision ?? item.revision;
        if (!(await commit("edit", { id: item.id, expected_revision: revision, patch: { text: item.text } }))) return;
        pending = { ...pending, agendaEdits: pending.agendaEdits.filter((candidate) => candidate.id !== item.id) };
        writePlannedLiveAssistDraft(id, pending);
        setDraft(pending);
      }
    },
    [publish],
  );

  const enable = useCallback(async () => {
    const id = activeIdRef.current;
    const current = stateRef.current;
    if (!id || !current?.can_configure || current.enabled || busyRef.current) return;
    setBusy(true);
    setError("");
    try {
      requestSerialRef.current++;
      const nextEnabled = await postLiveMeetingStateAction(id, "configure", {
        enabled: true,
        ...(!current.configured ? { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } : {}),
      });
      if (!mountedRef.current || activeIdRef.current !== id) return;
      publish(nextEnabled, true, false);
      onEnabledRef.current?.();
      await syncDraft(id, nextEnabled);
    } catch (reason) {
      if (mountedRef.current && activeIdRef.current === id) {
        setError(reason instanceof Error ? reason.message : "Could not enable Live Assist");
      }
    } finally {
      if (mountedRef.current && activeIdRef.current === id) {
        setBusy(false);
      }
    }
  }, [publish, setBusy, syncDraft]);

  const retryDraft = useCallback(async () => {
    const id = activeIdRef.current;
    const current = stateRef.current;
    if (!id || !current?.configured || current.readonly || busyRef.current) return;
    setBusy(true);
    setError("");
    try {
      await syncDraft(id, current);
    } catch (reason) {
      if (mountedRef.current && activeIdRef.current === id) {
        setError(reason instanceof Error ? reason.message : "Could not sync planned Live Assist edits");
      }
    } finally {
      if (mountedRef.current && activeIdRef.current === id) {
        setBusy(false);
      }
    }
  }, [setBusy, syncDraft]);

  const runAction = useCallback(
    async (action: string, payload: unknown) => {
      const id = activeIdRef.current;
      if (!id || busyRef.current) return false;
      setBusy(true);
      setError("");
      try {
        requestSerialRef.current++;
        const nextSnapshot = await postLiveMeetingStateAction(id, action, payload);
        if (!mountedRef.current || activeIdRef.current !== id) return false;
        publish(nextSnapshot, true, false);
        if (action === "retry") {
          reschedulePollRef.current?.();
        }
        const request =
          payload && typeof payload === "object"
            ? (payload as { id?: string; patch?: { status?: string; withdrawn?: boolean } })
            : {};
        if (
          action === "edit" &&
          request.id &&
          (request.patch?.status === "withdrawn" || request.patch?.withdrawn === true) &&
          stateRef.current
        ) {
          const next = {
            ...stateRef.current,
            items: (stateRef.current.items || []).filter((item) => item.id !== request.id),
          };
          stateRef.current = next;
          setState(next);
        }
        return true;
      } catch (reason) {
        if (mountedRef.current && activeIdRef.current === id) {
          setError(reason instanceof Error ? reason.message : "Could not save Live Assist state");
        }
        return false;
      } finally {
        if (mountedRef.current && activeIdRef.current === id) {
          setBusy(false);
        }
      }
    },
    [publish, setBusy],
  );

  return {
    state,
    enabled,
    error,
    busy,
    syncedAt,
    draft,
    enable,
    retryDraft,
    runAction,
  };
}
