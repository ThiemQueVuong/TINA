"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Pencil, Plus, Trash2 } from "lucide-react";
import {
  EMPTY_LIVE_ASSIST_DRAFT,
  mergeLiveMeetingState,
  readAllLiveMeetingState,
  readPlannedLiveAssistDraft,
  writePlannedLiveAssistDraft,
  postLiveMeetingStateAction,
  type LiveMeetingItem,
  type LiveMeetingStateSnapshot,
  type PlannedLiveAssistDraft,
} from "./liveMeetingStateApi";
import styles from "./plannedLiveAssistEditor.module.css";

export interface BriefSyncOutcome {
  ok: boolean;
  persisted: boolean;
  goalSaved: boolean;
  addedSaved: number;
  savedAgendaKeys: string[];
}

export interface BriefSyncResult {
  goalApplied: boolean;
  addedCount: number;
  persisted: boolean;
  done: Promise<BriefSyncOutcome>;
}

interface PlanContextValue {
  state: LiveMeetingStateSnapshot | null;
  draft: PlannedLiveAssistDraft;
  goal: string;
  agendas: Array<LiveMeetingItem | { id: string; text: string; status: "pending"; revision: 0; local: true }>;
  error: string;
  busy: boolean;
  readOnly: boolean;
  loaded: boolean;
  setGoal: (text: string) => void;
  addAgenda: (text: string) => void;
  removeLocalAgenda: (id: string) => void;
  editAgenda: (id: string, text: string, revision: number) => Promise<void>;
  applyBriefSync: (payload: { goal?: string | null; agendaItems: string[] }) => BriefSyncResult;
  retryPending: () => Promise<void>;
}

const PlanContext = createContext<PlanContextValue | null>(null);

function usePlanContext(): PlanContextValue {
  const value = useContext(PlanContext);
  if (!value) throw new Error("Planned Live Assist fields must be inside PlannedLiveAssistProvider");
  return value;
}

export function usePlannedLiveAssistPlan() {
  const value = usePlanContext();
  return {
    goal: value.goal,
    agendas: value.agendas,
    busy: value.busy,
    readOnly: value.readOnly,
    loaded: value.loaded,
    configured: Boolean(value.state?.configured),
    applyBriefSync: value.applyBriefSync,
  };
}

export function PlannedLiveAssistProvider({
  meetingId, draftKey, readOnly, ensureRow, children,
}: {
  meetingId: string;
  draftKey: string;
  readOnly: boolean;
  ensureRow: () => Promise<string | null>;
  children: ReactNode;
}) {
  const [state, setState] = useState<LiveMeetingStateSnapshot | null>(null);
  const [loadedMeetingId, setLoadedMeetingId] = useState<string | null>(null);
  const stateRef = useRef<LiveMeetingStateSnapshot | null>(null);
  const [draft, setDraftState] = useState<PlannedLiveAssistDraft>({ ...EMPTY_LIVE_ASSIST_DRAFT, agendaItems: [], agendaEdits: [] });
  const draftRef = useRef(draft);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const goalTimer = useRef<number | null>(null);
  const agendaTimers = useRef(new Map<string, number>());
  const saveQueue = useRef(Promise.resolve());
  const syncing = useRef(false);
  const activeMeetingIdRef = useRef(meetingId);
  activeMeetingIdRef.current = meetingId;
  const inFlightPostsRef = useRef(0);
  const inFlightGoal = useRef<string | null>(null);
  const inFlightAgendaIds = useRef(new Set<string>());

  const replaceState = useCallback((next: LiveMeetingStateSnapshot) => {
    const published = mergeLiveMeetingState(stateRef.current, next);
    stateRef.current = published;
    setState(published);
  }, []);
  const replaceDraft = useCallback((next: PlannedLiveAssistDraft) => {
    draftRef.current = next;
    setDraftState(next);
    writePlannedLiveAssistDraft(draftKey, next);
  }, [draftKey]);

  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    const localDraft = readPlannedLiveAssistDraft(draftKey);
    activeMeetingIdRef.current = meetingId;
    stateRef.current = null;
    inFlightGoal.current = null;
    inFlightAgendaIds.current.clear();
    inFlightPostsRef.current = 0;
    setState(null);
    setLoadedMeetingId(null);
    setBusy(false);
    setError("");
    draftRef.current = localDraft;
    setDraftState(localDraft);
    if (meetingId) {
      void readAllLiveMeetingState(meetingId, controller.signal).then((next) => {
        if (alive && activeMeetingIdRef.current === meetingId) {
          replaceState(next);
          setLoadedMeetingId(meetingId);
        }
      }).catch((reason: unknown) => {
        if (alive && !controller.signal.aborted && activeMeetingIdRef.current === meetingId) {
          setError(reason instanceof Error ? reason.message : "Could not load Live Assist state");
        }
      });
    }
    return () => {
      alive = false;
      controller.abort();
      if (goalTimer.current !== null) window.clearTimeout(goalTimer.current);
      agendaTimers.current.forEach((timer) => window.clearTimeout(timer));
      agendaTimers.current.clear();
    };
  }, [meetingId, draftKey, replaceState]);

  const post = useCallback((action: string, payload: unknown) => {
    const targetMeetingId = meetingId;
    if (!targetMeetingId) return Promise.reject(new Error("Save the meeting before saving Live Assist state"));
    inFlightPostsRef.current += 1;
    setBusy(true);
    setError("");
    const queued = saveQueue.current.then(async () => {
      let currentPayload = payload;
      if (action === "edit" && payload && typeof payload === "object" && "id" in payload) {
        const edit = payload as { id: string; expected_revision?: number };
        const latest = activeMeetingIdRef.current === targetMeetingId
          ? (edit.id === "goal" ? stateRef.current?.goal : stateRef.current?.items?.find((item) => item.id === edit.id))
          : undefined;
        currentPayload = { ...edit, expected_revision: latest?.revision ?? edit.expected_revision ?? 0 };
      }
      const next = await postLiveMeetingStateAction(targetMeetingId, action, currentPayload);
      if (activeMeetingIdRef.current === targetMeetingId) {
        replaceState(next);
      }
      return next;
    });
    saveQueue.current = queued.then(() => undefined, () => undefined);
    return queued.catch((reason: unknown) => {
      if (activeMeetingIdRef.current === targetMeetingId) {
        setError(reason instanceof Error ? reason.message : "Could not save Live Assist state");
      }
      throw reason;
    }).finally(() => {
      if (activeMeetingIdRef.current === targetMeetingId) {
        inFlightPostsRef.current = Math.max(0, inFlightPostsRef.current - 1);
        if (inFlightPostsRef.current === 0) setBusy(false);
      }
    });
  }, [meetingId, replaceState]);

  const retryPending = useCallback(async () => {
    const currentMeetingId = meetingId;
    if (!currentMeetingId || !stateRef.current?.configured || syncing.current) return;
    syncing.current = true;
    try {
      let pending = draftRef.current;
      if (pending.goal !== null && inFlightGoal.current !== pending.goal) {
        const goal = pending.goal;
        inFlightGoal.current = goal;
        try {
          await post("edit", { id: "goal", expected_revision: stateRef.current.goal?.revision || 0, patch: { text: goal } });
          if (activeMeetingIdRef.current === currentMeetingId && draftRef.current.goal === goal) {
            replaceDraft({ ...draftRef.current, goal: null });
          }
        } finally {
          if (inFlightGoal.current === goal) inFlightGoal.current = null;
        }
        if (activeMeetingIdRef.current !== currentMeetingId) return;
        pending = draftRef.current;
      }
      for (const item of [...pending.agendaItems]) {
        if (activeMeetingIdRef.current !== currentMeetingId) return;
        if (inFlightAgendaIds.current.has(item.id)) continue;
        inFlightAgendaIds.current.add(item.id);
        try {
          await post("add", { type: "agenda", text: item.text, details: {} });
          if (activeMeetingIdRef.current === currentMeetingId) {
            replaceDraft({ ...draftRef.current, agendaItems: draftRef.current.agendaItems.filter((candidate) => candidate.id !== item.id) });
          }
        } finally {
          inFlightAgendaIds.current.delete(item.id);
        }
      }
      if (activeMeetingIdRef.current !== currentMeetingId) return;
      pending = draftRef.current;
      for (const item of [...pending.agendaEdits]) {
        if (activeMeetingIdRef.current !== currentMeetingId) return;
        const timer = agendaTimers.current.get(item.id);
        if (timer !== undefined) window.clearTimeout(timer);
        agendaTimers.current.delete(item.id);
        const revision = stateRef.current?.items?.find((candidate) => candidate.id === item.id)?.revision ?? item.revision;
        await post("edit", { id: item.id, expected_revision: revision, patch: { text: item.text } });
        if (activeMeetingIdRef.current === currentMeetingId) {
          replaceDraft({ ...draftRef.current, agendaEdits: draftRef.current.agendaEdits.filter((candidate) => candidate.id !== item.id) });
        }
      }
    } catch { /* The draft remains saved locally and can be retried. */ }
    finally { syncing.current = false; }
  }, [meetingId, post, replaceDraft]);

  useEffect(() => {
    if (state?.configured) void retryPending();
  }, [meetingId, state?.configured, retryPending]);

  const setGoal = useCallback((text: string) => {
    const targetMeetingId = meetingId;
    const current = draftRef.current;
    replaceDraft({ ...current, goal: text });
    if (!stateRef.current?.configured) {
      void ensureRow().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Could not save the planned meeting"));
      return;
    }
    if (goalTimer.current !== null) window.clearTimeout(goalTimer.current);
    goalTimer.current = window.setTimeout(() => {
      goalTimer.current = null;
      const currentState = stateRef.current;
      if (activeMeetingIdRef.current !== targetMeetingId || !currentState?.configured) return;
      const revision = currentState.goal?.revision || 0;
      void post("edit", { id: "goal", expected_revision: revision, patch: { text } }).then(() => {
        if (activeMeetingIdRef.current === targetMeetingId && draftRef.current.goal === text) {
          replaceDraft({ ...draftRef.current, goal: null });
        }
      }).catch(() => {});
    }, 450);
  }, [ensureRow, meetingId, post, replaceDraft]);

  const enqueueAddAgenda = useCallback((text: string): Promise<boolean> => {
    const targetMeetingId = meetingId;
    const id = typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `draft-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    if (stateRef.current?.configured && targetMeetingId) {
      replaceDraft({ ...draftRef.current, agendaItems: [...draftRef.current.agendaItems, { id, text }] });
      inFlightAgendaIds.current.add(id);
      return post("add", { type: "agenda", text, details: {} }).then(() => {
        if (activeMeetingIdRef.current === targetMeetingId) {
          replaceDraft({ ...draftRef.current, agendaItems: draftRef.current.agendaItems.filter((item) => item.id !== id) });
        }
        return true;
      }).catch(() => false).finally(() => {
        inFlightAgendaIds.current.delete(id);
      });
    }
    replaceDraft({ ...draftRef.current, agendaItems: [...draftRef.current.agendaItems, { id, text }] });
    void ensureRow().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Could not save the planned meeting"));
    return Promise.resolve(false);
  }, [ensureRow, meetingId, post, replaceDraft]);

  const addAgenda = useCallback((text: string) => {
    void enqueueAddAgenda(text);
  }, [enqueueAddAgenda]);

  const removeLocalAgenda = useCallback((id: string) => {
    const agendaItems = draftRef.current.agendaItems.filter((item) => item.id !== id);
    if (agendaItems.length === draftRef.current.agendaItems.length) return;
    replaceDraft({ ...draftRef.current, agendaItems });
  }, [replaceDraft]);

  const editAgenda = useCallback(async (id: string, text: string, revision: number) => {
    if (!stateRef.current?.configured || !meetingId || draftRef.current.agendaItems.some((item) => item.id === id)) {
      const agendaItems = draftRef.current.agendaItems.map((item) => item.id === id ? { ...item, text } : item);
      replaceDraft({ ...draftRef.current, agendaItems });
      return;
    }
    const original = stateRef.current.items?.find((item) => item.id === id)?.text;
    if (original === text) {
      const previousTimer = agendaTimers.current.get(id);
      if (previousTimer !== undefined) window.clearTimeout(previousTimer);
      agendaTimers.current.delete(id);
      replaceDraft({ ...draftRef.current, agendaEdits: draftRef.current.agendaEdits.filter((item) => item.id !== id) });
      return;
    }
    const agendaEdits = [...draftRef.current.agendaEdits.filter((item) => item.id !== id), { id, text, revision }];
    replaceDraft({ ...draftRef.current, agendaEdits });
    const previousTimer = agendaTimers.current.get(id);
    if (previousTimer !== undefined) window.clearTimeout(previousTimer);
    const targetMeetingId = meetingId;
    const timer = window.setTimeout(() => {
      agendaTimers.current.delete(id);
      if (activeMeetingIdRef.current !== targetMeetingId) return;
      const current = draftRef.current.agendaEdits.find((item) => item.id === id);
      if (!current) return;
      const latestRevision = stateRef.current?.items?.find((item) => item.id === id)?.revision ?? current.revision;
      void post("edit", { id, expected_revision: latestRevision, patch: { text: current.text } }).then(() => {
        if (
          activeMeetingIdRef.current === targetMeetingId &&
          draftRef.current.agendaEdits.find((item) => item.id === id)?.text === current.text
        ) {
          replaceDraft({ ...draftRef.current, agendaEdits: draftRef.current.agendaEdits.filter((item) => item.id !== id) });
        }
      }).catch(() => {});
    }, 450);
    agendaTimers.current.set(id, timer);
  }, [meetingId, post, replaceDraft]);

  const agendaEdits = useMemo(() => new Map(draft.agendaEdits.map((item) => [item.id, item.text])), [draft.agendaEdits]);
  const agendas = useMemo(
    () => [
      ...(state?.configured ? (state.items || []).filter((item) => item.type === "agenda").map((item) => ({ ...item, text: agendaEdits.get(item.id) ?? item.text })) : []),
      ...draft.agendaItems.map((item) => ({ ...item, status: "pending" as const, revision: 0 as const, local: true as const })),
    ],
    [state, agendaEdits, draft.agendaItems],
  );
  const goal = draft.goal ?? state?.goal?.text ?? "";

  const applyBriefSync = useCallback(
    (payload: { goal?: string | null; agendaItems: string[] }): BriefSyncResult => {
      if (readOnly) {
        return {
          goalApplied: false,
          addedCount: 0,
          persisted: false,
          done: Promise.resolve({ ok: false, persisted: false, goalSaved: false, addedSaved: 0, savedAgendaKeys: [] }),
        };
      }
      const targetMeetingId = meetingId;
      const persisted = Boolean(stateRef.current?.configured && targetMeetingId);
      let goalApplied = false;
      let goalPromise: Promise<boolean> = Promise.resolve(false);
      const nextGoal = payload.goal?.trim() ?? "";
      if (nextGoal) {
        if (goalTimer.current !== null) {
          window.clearTimeout(goalTimer.current);
          goalTimer.current = null;
        }
        replaceDraft({ ...draftRef.current, goal: nextGoal });
        if (persisted) {
          const revision = stateRef.current?.goal?.revision || 0;
          inFlightGoal.current = nextGoal;
          goalPromise = post("edit", { id: "goal", expected_revision: revision, patch: { text: nextGoal } }).then(() => {
            if (activeMeetingIdRef.current === targetMeetingId && draftRef.current.goal === nextGoal) {
              replaceDraft({ ...draftRef.current, goal: null });
            }
            return true;
          }).catch(() => false).finally(() => {
            if (inFlightGoal.current === nextGoal) inFlightGoal.current = null;
          });
        } else {
          void ensureRow().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Could not save the planned meeting"));
        }
        goalApplied = true;
      }

      const existing = new Set<string>([
        ...(stateRef.current?.configured
          ? (stateRef.current.items || [])
              .filter((item) => item.type === "agenda")
              .map((item) => item.text.trim().toLowerCase())
          : []),
        ...draftRef.current.agendaItems.map((item) => item.text.trim().toLowerCase()),
      ]);
      let addedCount = 0;
      const agendaTasks: Array<{ key: string; promise: Promise<boolean> }> = [];
      for (const raw of payload.agendaItems) {
        const text = raw.trim();
        if (!text) continue;
        const key = text.toLowerCase();
        if (existing.has(key)) continue;
        existing.add(key);
        agendaTasks.push({ key, promise: enqueueAddAgenda(text) });
        addedCount++;
      }

      const done: Promise<BriefSyncOutcome> = persisted
        ? Promise.all([
            goalPromise,
            Promise.all(agendaTasks.map(async (task) => ({ key: task.key, saved: await task.promise }))),
          ]).then(([goalSaved, agendaResults]) => {
            const savedAgendaKeys = agendaResults.filter((r) => r.saved).map((r) => r.key);
            const addedSaved = savedAgendaKeys.length;
            const ok = (!goalApplied || goalSaved) && addedSaved === agendaTasks.length && (goalSaved || addedSaved > 0);
            return { ok, persisted: true, goalSaved, addedSaved, savedAgendaKeys };
          })
        : Promise.resolve({
            ok: goalApplied || addedCount > 0,
            persisted: false,
            goalSaved: goalApplied,
            addedSaved: addedCount,
            savedAgendaKeys: agendaTasks.map((t) => t.key),
          });

      return { goalApplied, addedCount, persisted, done };
    },
    [enqueueAddAgenda, ensureRow, meetingId, post, readOnly, replaceDraft],
  );

  const loaded = Boolean(meetingId && loadedMeetingId === meetingId && state !== null);
  return <PlanContext.Provider value={{ state, draft, goal, agendas, error, busy, readOnly, loaded, setGoal, addAgenda, removeLocalAgenda, editAgenda, applyBriefSync, retryPending }}>{children}</PlanContext.Provider>;
}

export function PlannedLiveAssistGoal() {
  const value = usePlanContext();
  return (
    <div className={styles.goalRow}>
      <label htmlFor="planned-live-assist-goal" className={styles.goalLabel}>Meeting goal</label>
      {value.readOnly ? (
        <p className={styles.goalReadonly}>{value.goal || "No goal set"}</p>
      ) : (
        <textarea
          id="planned-live-assist-goal"
          rows={2}
          maxLength={2000}
          value={value.goal}
          onChange={(event) => value.setGoal(event.target.value)}
          placeholder="What should this meeting accomplish?"
          className={styles.goalTextarea}
        />
      )}
    </div>
  );
}

function PlannedAgendaRow({
  item, onSave, onRemoveLocal, readOnly,
}: {
  item: LiveMeetingItem | { id: string; text: string; status: "pending"; revision: 0; local: true };
  onSave: (id: string, text: string, revision: number) => Promise<void>;
  onRemoveLocal: (id: string) => void;
  readOnly: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(item.text);
  const [editOrigin, setEditOrigin] = useState(item.text);
  const isLocal = "local" in item;
  useEffect(() => { if (!editing) { setText(item.text); setEditOrigin(item.text); } }, [item.text, editing]);
  return (
    <div className={styles.agendaRow}>
      <span className={styles.rowChevron} aria-hidden="true">
        <ChevronRight size={14} strokeWidth={1.85} />
      </span>
      {editing ? (
        <input
          autoFocus
          value={text}
          maxLength={isLocal ? 3000 : 2000}
          aria-label="Edit agenda item text"
          onChange={(event) => {
            setText(event.target.value);
            if (!readOnly) void onSave(item.id, event.target.value, item.revision);
          }}
          onBlur={() => setEditing(false)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
            if (event.key === "Escape") {
              setText(editOrigin);
              if (!readOnly) void onSave(item.id, editOrigin, item.revision);
              setEditing(false);
            }
          }}
          className={styles.fieldInput}
        />
      ) : (
        <span className={styles.rowText}>{item.text}</span>
      )}
      <span className={`${styles.statusPill} ${item.status === "in_progress" ? styles.statusPillActive : ""}`}>
        {isLocal ? "Draft" : item.status.replaceAll("_", " ")}
      </span>
      {!readOnly && !editing && (
        <div className={styles.rowActions}>
          <button
            type="button"
            aria-label="Edit agenda item"
            title="Edit agenda item"
            onClick={() => setEditing(true)}
            className={styles.iconBtn}
          >
            <Pencil size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
          {isLocal && (
            <button
              type="button"
              aria-label="Remove draft agenda item"
              title="Remove draft agenda item"
              onClick={() => onRemoveLocal(item.id)}
              className={`${styles.iconBtn} ${styles.iconBtnDanger}`}
            >
              <Trash2 size={13} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function PlannedLiveAssistAgenda() {
  const value = usePlanContext();
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState("");
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!text.trim()) return;
    value.addAgenda(text.trim());
    setText("");
    setAdding(false);
  };
  return (
    <section aria-label="Draft agenda" className={styles.agendaSection}>
      <div className={styles.agendaHead}>
        <h3 className={styles.agendaTitle}>Draft agenda</h3>
        <span className={styles.agendaCount}>
          {value.agendas.length} {value.agendas.length === 1 ? "item" : "items"}
        </span>
        <div className={styles.spacer} />
        {!value.readOnly && (
          <button
            type="button"
            className={styles.actionBtn}
            onClick={() => setAdding((open) => !open)}
          >
            <Plus size={13} strokeWidth={2} aria-hidden="true" />
            <span>Add agenda item</span>
          </button>
        )}
      </div>
      {value.error && (
        <p role="alert" className={styles.errorRow}>
          <span>{value.error}</span>
          {value.state?.configured && (
            <button type="button" onClick={() => void value.retryPending()} className={styles.actionBtn}>
              Retry sync
            </button>
          )}
        </p>
      )}
      {adding && (
        <form onSubmit={submit} className={styles.addForm}>
          <input
            autoFocus
            value={text}
            maxLength={3000}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setAdding(false);
                setText("");
              }
            }}
            placeholder="Add an agenda item"
            aria-label="New agenda item"
            className={styles.fieldInput}
          />
          <button type="submit" disabled={!text.trim()} className={styles.primaryBtn}>Add</button>
          <button
            type="button"
            onClick={() => { setAdding(false); setText(""); }}
            className={styles.actionBtn}
          >
            Cancel
          </button>
        </form>
      )}
      {value.agendas.length === 0 ? (
        <p className={styles.emptyText}>No agenda items yet. Add the topics you want to cover.</p>
      ) : (
        value.agendas.map((item) => (
          <PlannedAgendaRow
            key={item.id}
            item={item}
            onSave={value.editAgenda}
            onRemoveLocal={value.removeLocalAgenda}
            readOnly={value.readOnly}
          />
        ))
      )}
      {value.draft.goal !== null && value.state?.configured && (
        <p role="status" className={styles.syncStatus}>Goal changes are syncing…</p>
      )}
    </section>
  );
}
