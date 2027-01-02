/** okfEnrichColumn — Pure presets, Tina prompt & response parser, and concurrency-capped
 *  staggered runner for the AI Enrich Column (inspired by uiarc.dev/components/enrich-column). */
import { useCallback, useEffect, useRef, useState } from "react";
import { safeExternalHttpUrl } from "../knowledgeFriendly";
import type { OkfObjectId, OkfRecord } from "./okfWorkspaceModel";

export interface OkfEnrichColumnConfig {
  id: string;
  name: string;
  targetKey: string;
  prompt: string;
}

export interface OkfEnrichPreset extends OkfEnrichColumnConfig {
  hint: string;
}

export interface OkfEnrichSource {
  label: string;
  href?: string;
}

export interface OkfEnrichResult {
  value: string;
  source?: OkfEnrichSource;
}

export type OkfEnrichCellStatus = "idle" | "queued" | "running" | "done" | "failed";

export interface OkfEnrichCellState {
  status: OkfEnrichCellStatus;
  value?: string;
  activity?: string;
  source?: OkfEnrichSource;
  error?: string;
  attempt: number;
}

export interface OkfEnrichRowContext {
  column: OkfEnrichColumnConfig;
  signal: AbortSignal;
  attempt: number;
  setActivity: (label: string) => void;
}

export type OkfEnrichRowFn = (row: OkfRecord, ctx: OkfEnrichRowContext) => Promise<OkfEnrichResult>;

const SUMMARY_PRESET: OkfEnrichPreset = {
  id: "summary",
  name: "Summary",
  targetKey: "summary",
  hint: "1-line takeaway",
  prompt: "Summarize this page in one concise line (max 14 words) capturing the core fact or takeaway.",
};

const OWNER_PRESET: OkfEnrichPreset = {
  id: "owner",
  name: "Owner",
  targetKey: "owner",
  hint: "Key person",
  prompt: "Identify the primary owner or responsible person mentioned in this page.",
};

export function getEnrichPresetsForObject(objectId: OkfObjectId): readonly OkfEnrichPreset[] {
  switch (objectId) {
    case "company":
      return [
        {
          id: "industry",
          name: "Industry",
          targetKey: "industry",
          hint: "Sector / category",
          prompt: "Identify this company's primary industry or market category in 2–4 words.",
        },
        {
          id: "domain",
          name: "Domain",
          targetKey: "domain",
          hint: "Primary website",
          prompt: "Find the company's primary website domain (e.g., stripe.com) from this page or workspace context.",
        },
        SUMMARY_PRESET,
      ];
    case "person":
      return [
        {
          id: "role",
          name: "Role",
          targetKey: "role",
          hint: "Job title",
          prompt: "Extract this person's job title or role (e.g., AI Engineer, Head of Product) in 2–5 words.",
        },
        {
          id: "company",
          name: "Company",
          targetKey: "company",
          hint: "Organization",
          prompt: "Extract the company or organization this person belongs to.",
        },
        SUMMARY_PRESET,
      ];
    case "task":
      return [
        {
          id: "priority",
          name: "Priority",
          targetKey: "priority",
          hint: "high / medium / low",
          prompt: "Classify this task's priority as exactly one word: high, medium, or low based on urgency in the notes.",
        },
        {
          id: "assignee",
          name: "Assignee",
          targetKey: "assignee",
          hint: "Responsible person",
          prompt: "Identify who is assigned to complete this task from the page content.",
        },
        SUMMARY_PRESET,
      ];
    case "project":
      return [
        {
          id: "phase",
          name: "Phase",
          targetKey: "phase",
          hint: "Current stage",
          prompt: "Identify the current project phase (e.g., Discovery, In Progress, Beta, Launch) in 1–3 words.",
        },
        OWNER_PRESET,
        SUMMARY_PRESET,
      ];
    case "decision":
      return [
        SUMMARY_PRESET,
        OWNER_PRESET,
      ];
    default:
      return [
        SUMMARY_PRESET,
        OWNER_PRESET,
        {
          id: "industry",
          name: "Industry",
          targetKey: "industry",
          hint: "Topic / domain",
          prompt: "Classify the topic or industry category of this page in 2–4 words.",
        },
      ];
  }
}

export function getExistingEnrichValue(row: OkfRecord, targetKey: string): string {
  const key = targetKey.trim().toLowerCase();
  if (!key) return "";
  const raw = row.properties[key];
  return typeof raw === "string" ? raw.trim() : "";
}

/** Build a tightly bounded prompt asking Tina for ONE concise frontmatter value grounded on the page. */
export function buildRowEnrichPrompt(opts: {
  row: OkfRecord;
  column: OkfEnrichColumnConfig;
  pageContent: string;
}): string {
  const snippet = opts.pageContent.trim().slice(0, 3200);
  const propsSummary = Object.entries(opts.row.properties)
    .filter(([, v]) => v && v.trim())
    .slice(0, 8)
    .map(([k, v]) => `${k}: ${v}`)
    .join(" | ");

  return [
    "You are enriching a single table cell for a Knowledge workspace record.",
    "Return ONLY valid JSON with this exact shape (no markdown commentary outside the JSON):",
    '{"value": "<short 1-line answer or empty string if unknown>", "source": "<short source label or URL if cited>"}',
    "Rules:",
    "- Keep `value` concise (1 short line, under 120 characters, no quotes or trailing period unless it is a sentence summary).",
    "- Ground your answer in the page content below (or workspace context). If the information is genuinely absent or uncertain, return {\"value\": \"\", \"source\": \"\"}. Never fabricate.",
    `- Target frontmatter field: "${opts.column.targetKey}" (${opts.column.name})`,
    `- Instruction: ${opts.column.prompt.trim()}`,
    `Record: "${opts.row.title}" (type: ${opts.row.entityType}, path: ${opts.row.path})`,
    propsSummary ? `Existing fields: ${propsSummary}` : null,
    "Page content:",
    snippet || "(Empty page)",
  ]
    .filter(Boolean)
    .join("\n");
}

const UNKNOWN_VALUE_RE = /^(?:n\/a|none|unknown|null|undefined|not specified|not mentioned|không rõ|chưa rõ|—|-)$/i;

/** Parse Tina's JSON (or concise single-line fallback) enrichment reply into a sanitized cell result. */
export function parseEnrichResponse(raw: string, targetKey: string): OkfEnrichResult | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const unfenced = trimmed
    .replace(/^```(?:json)?\s*\r?\n?/i, "")
    .replace(/\r?\n?```\s*$/i, "")
    .trim();

  let value = "";
  let sourceRaw = "";

  // Attempt balanced-brace JSON extraction (handles nested objects and trailing commentary)
  let jsonCandidate = "";
  const firstBrace = unfenced.indexOf("{");
  if (firstBrace >= 0) {
    let depth = 0;
    let inStr = false;
    let escaped = false;
    for (let i = firstBrace; i < unfenced.length; i += 1) {
      const ch = unfenced[i]!;
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          jsonCandidate = unfenced.slice(firstBrace, i + 1);
          break;
        }
      }
    }
  }

  if (jsonCandidate) {
    try {
      const parsed = JSON.parse(jsonCandidate) as {
        value?: unknown;
        source?: unknown;
        source_url?: unknown;
        sourceUrl?: unknown;
      };
      if (typeof parsed.value === "string") value = parsed.value;
      else if (typeof parsed.value === "number") value = String(parsed.value);

      if (typeof parsed.source === "string") {
        sourceRaw = parsed.source;
      } else if (parsed.source && typeof parsed.source === "object") {
        const sObj = parsed.source as { label?: unknown; href?: unknown };
        if (typeof sObj.href === "string" && sObj.href.trim()) {
          sourceRaw = sObj.href.trim();
        } else if (typeof sObj.label === "string") {
          sourceRaw = sObj.label.trim();
        }
      }
      if (!sourceRaw && typeof parsed.source_url === "string") sourceRaw = parsed.source_url;
      if (!sourceRaw && typeof parsed.sourceUrl === "string") sourceRaw = parsed.sourceUrl;
    } catch {
      // Fall through to clean single-line fallback below
    }
  }

  if (!value && !jsonCandidate) {
    const firstLine = unfenced.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
    value = firstLine.replace(/^[-*•]\s*/, "").replace(/^["“]|["”]$/g, "");
  }

  let cleanVal = value.replace(/\s+/g, " ").trim().slice(0, 140);
  if (!cleanVal || UNKNOWN_VALUE_RE.test(cleanVal)) return null;

  // Normalize key-specific formats cleanly
  const keyLower = targetKey.trim().toLowerCase();
  if (keyLower === "priority") {
    const pNorm = cleanVal.toLowerCase();
    if (pNorm.includes("high")) cleanVal = "high";
    else if (pNorm.includes("low")) cleanVal = "low";
    else if (pNorm.includes("medium") || pNorm.includes("med")) cleanVal = "medium";
  } else if (keyLower === "domain") {
    cleanVal = cleanVal
      .replace(/^https?:\/\//i, "")
      .replace(/^www\./i, "")
      .replace(/\/.*$/, "")
      .trim();
    if (!cleanVal || !cleanVal.includes(".")) return null;
  }

  let source: OkfEnrichSource | undefined;
  const cleanSource = sourceRaw.replace(/\s+/g, " ").trim();
  if (cleanSource) {
    const safeUrl = safeExternalHttpUrl(
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleanSource) ? cleanSource : `https://${cleanSource}`,
    );
    if (safeUrl && /^https?:\/\//i.test(cleanSource)) {
      let hostLabel = cleanSource;
      try {
        hostLabel = new URL(safeUrl).hostname.replace(/^www\./i, "");
      } catch {
        hostLabel = cleanSource.slice(0, 32);
      }
      source = { label: hostLabel, href: safeUrl };
    } else {
      source = { label: cleanSource.slice(0, 36) };
    }
  } else {
    source = { label: "From page" };
  }

  return { value: cleanVal, source };
}

export function sanitizeFrontmatterKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
}

/** Concurrency-capped, staggered worker hook managing column & single-row AI enrichment runs. */
export function useOkfEnrichColumn({
  workspaceKey = "",
  objectId,
  rows,
  enrichRow,
  concurrency = 2,
  staggerMs = 140,
}: {
  workspaceKey?: string;
  objectId: OkfObjectId;
  rows: readonly OkfRecord[];
  enrichRow?: OkfEnrichRowFn;
  concurrency?: number;
  staggerMs?: number;
}) {
  const presets = getEnrichPresetsForObject(objectId);
  const [column, setColumn] = useState<OkfEnrichColumnConfig>(() => presets[0]!);
  const [cells, setCells] = useState<Record<string, OkfEnrichCellState>>({});
  const [running, setRunning] = useState(false);
  const [announcement, setAnnouncement] = useState("");

  const columnRef = useRef(column);
  columnRef.current = column;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const enrichRef = useRef(enrichRow);
  enrichRef.current = enrichRow;
  const runAbortRef = useRef<AbortController | null>(null);
  const rowAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const inFlightPathsRef = useRef<Map<string, AbortSignal>>(new Map());
  const attemptCountsRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runAbortRef.current?.abort();
      for (const ctrl of rowAbortsRef.current.values()) ctrl.abort();
      rowAbortsRef.current.clear();
      inFlightPathsRef.current.clear();
    };
  }, []);

  // Abort & reset enrichment cleanly whenever user switches Space OR Object
  const prevScopeRef = useRef<{ workspaceKey: string; objectId: OkfObjectId }>({ workspaceKey, objectId });
  useEffect(() => {
    if (prevScopeRef.current.workspaceKey === workspaceKey && prevScopeRef.current.objectId === objectId) return;
    const objectChanged = prevScopeRef.current.objectId !== objectId;
    prevScopeRef.current = { workspaceKey, objectId };
    runAbortRef.current?.abort();
    runAbortRef.current = null;
    for (const ctrl of rowAbortsRef.current.values()) ctrl.abort();
    rowAbortsRef.current.clear();
    inFlightPathsRef.current.clear();
    attemptCountsRef.current.clear();
    if (objectChanged) {
      const nextPresets = getEnrichPresetsForObject(objectId);
      setColumn(nextPresets[0]!);
    }
    setCells({});
    setRunning(false);
    setAnnouncement("");
  }, [workspaceKey, objectId]);

  const stopAll = useCallback(() => {
    runAbortRef.current?.abort();
    runAbortRef.current = null;
    for (const ctrl of rowAbortsRef.current.values()) ctrl.abort();
    rowAbortsRef.current.clear();
    inFlightPathsRef.current.clear();
    setCells((prev) => {
      const next: Record<string, OkfEnrichCellState> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (v.status === "queued" || v.status === "running") {
          next[k] = { ...v, status: "idle", activity: undefined };
        } else {
          next[k] = v;
        }
      }
      return next;
    });
    setRunning(false);
    setAnnouncement("Enrichment stopped.");
  }, []);

  const executeOneRow = useCallback(
    async (
      row: OkfRecord,
      signal: AbortSignal,
      colSnapshot: OkfEnrichColumnConfig,
      fnSnapshot?: OkfEnrichRowFn,
    ): Promise<boolean> => {
      const fn = fnSnapshot ?? enrichRef.current;
      if (!fn) return false;
      const nextAttempt = (attemptCountsRef.current.get(row.path) ?? 0) + 1;
      attemptCountsRef.current.set(row.path, nextAttempt);
      inFlightPathsRef.current.set(row.path, signal);
      setCells((prev) => ({
        ...prev,
        [row.path]: {
          status: "running",
          activity: `Reading ${row.title}…`,
          attempt: nextAttempt,
        },
      }));

      try {
        const res = await fn(row, {
          column: colSnapshot,
          signal,
          attempt: nextAttempt,
          setActivity: (label) => {
            if (!mountedRef.current || signal.aborted) return;
            setCells((prev) => {
              const cur = prev[row.path];
              if (!cur || cur.status !== "running") return prev;
              return { ...prev, [row.path]: { ...cur, activity: label } };
            });
          },
        });
        if (!mountedRef.current || signal.aborted) return false;
        setCells((prev) => ({
          ...prev,
          [row.path]: {
            status: "done",
            value: res.value,
            source: res.source,
            attempt: nextAttempt,
          },
        }));
        return true;
      } catch (err) {
        if (!mountedRef.current || signal.aborted) return false;
        const msg = err instanceof Error && err.message.trim() ? err.message.trim() : "Could not enrich";
        setCells((prev) => ({
          ...prev,
          [row.path]: {
            status: "failed",
            error: msg,
            attempt: nextAttempt,
          },
        }));
        return false;
      } finally {
        if (inFlightPathsRef.current.get(row.path) === signal) {
          inFlightPathsRef.current.delete(row.path);
        }
      }
    },
    [],
  );

  const runRows = useCallback(
    async (targetRows: readonly OkfRecord[], colOverride?: OkfEnrichColumnConfig) => {
      const fnSnapshot = enrichRef.current;
      if (!fnSnapshot || targetRows.length === 0) return;
      runAbortRef.current?.abort();
      for (const ctrl of rowAbortsRef.current.values()) ctrl.abort();
      rowAbortsRef.current.clear();

      const controller = new AbortController();
      runAbortRef.current = controller;
      const colSnapshot = colOverride ?? columnRef.current;

      setRunning(true);
      setAnnouncement(`Enriching ${targetRows.length} ${targetRows.length === 1 ? "row" : "rows"} for ${colSnapshot.name}…`);
      setCells((prev) => {
        const next = { ...prev };
        for (const r of targetRows) {
          next[r.path] = {
            status: "queued",
            attempt: attemptCountsRef.current.get(r.path) ?? prev[r.path]?.attempt ?? 0,
          };
        }
        return next;
      });

      const queue = [...targetRows];
      let doneCount = 0;
      let failedCount = 0;
      const workerCount = Math.max(1, Math.min(concurrency, queue.length));

      const runWorker = async (workerIdx: number) => {
        if (workerIdx > 0 && staggerMs > 0) {
          await new Promise<void>((resolve) => {
            const timer = window.setTimeout(resolve, workerIdx * staggerMs);
            controller.signal.addEventListener("abort", () => {
              window.clearTimeout(timer);
              resolve();
            }, { once: true });
          });
        }
        while (!controller.signal.aborted && queue.length > 0) {
          const item = queue.shift();
          if (!item) break;
          const ok = await executeOneRow(item, controller.signal, colSnapshot, fnSnapshot);
          if (controller.signal.aborted) break;
          if (ok) doneCount += 1;
          else failedCount += 1;
        }
      };

      await Promise.all(Array.from({ length: workerCount }, (_, idx) => runWorker(idx)));

      if (mountedRef.current && runAbortRef.current === controller) {
        runAbortRef.current = null;
        setRunning(false);
        if (!controller.signal.aborted) {
          setAnnouncement(
            failedCount > 0
              ? `Enriched ${doneCount} of ${targetRows.length} records (${failedCount} failed).`
              : `Enriched ${doneCount} ${doneCount === 1 ? "record" : "records"} for ${colSnapshot.name}.`,
          );
        }
      }
    },
    [concurrency, staggerMs, executeOneRow],
  );

  const runSingleRow = useCallback(
    async (row: OkfRecord) => {
      const fnSnapshot = enrichRef.current;
      if (!fnSnapshot) return;
      if (inFlightPathsRef.current.has(row.path) && !rowAbortsRef.current.has(row.path)) {
        // Already actively running inside a column batch — avoid parallel 409 conflict on same file.
        return;
      }
      rowAbortsRef.current.get(row.path)?.abort();
      const ctrl = new AbortController();
      rowAbortsRef.current.set(row.path, ctrl);
      setAnnouncement(`Enriching ${row.title}…`);
      const ok = await executeOneRow(row, ctrl.signal, columnRef.current, fnSnapshot);
      if (rowAbortsRef.current.get(row.path) === ctrl) {
        rowAbortsRef.current.delete(row.path);
      }
      if (mountedRef.current && !ctrl.signal.aborted) {
        setAnnouncement(ok ? `Enriched ${row.title}.` : `Failed to enrich ${row.title}.`);
      }
    },
    [executeOneRow],
  );

  const updateColumn = useCallback(
    (nextCol: OkfEnrichColumnConfig, autoRunTargetRows?: readonly OkfRecord[]) => {
      stopAll();
      attemptCountsRef.current.clear();
      setColumn(nextCol);
      setCells({});
      if (autoRunTargetRows && autoRunTargetRows.length > 0) {
        void runRows(autoRunTargetRows, nextCol);
      }
    },
    [stopAll, runRows],
  );

  const setCellValue = useCallback((rowPath: string, value: string) => {
    const clean = value.trim();
    setCells((prev) => {
      if (!clean) {
        if (!(rowPath in prev)) return prev;
        const next = { ...prev };
        delete next[rowPath];
        return next;
      }
      const existing = prev[rowPath];
      return {
        ...prev,
        [rowPath]: {
          status: "done",
          value: clean,
          source: existing?.source,
          attempt: existing?.attempt ?? 1,
        },
      };
    });
  }, []);

  return {
    presets,
    column,
    cells,
    running,
    announcement,
    setColumn: updateColumn,
    setCellValue,
    runRows,
    runSingleRow,
    stopAll,
  };
}
