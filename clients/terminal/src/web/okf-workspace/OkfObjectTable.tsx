"use client";
/** OkfObjectTable — Dense Twenty-style spreadsheet table with sticky Name column,
 *  monochrome object/monogram lead icons, clickable Domain/Email links, persisted
 *  column resizing, inline + New quick-add row, reconciled footer summary, and ScrollFade. */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  useReactTable,
  type ColumnDef,
  type PaginationState,
  type SortingState,
} from "@tanstack/react-table";
import { KnowledgeIcon } from "./KnowledgeIcon";
import {
  CompanyLogo,
  SourceBrandMark,
  SourceBrandStack,
  resolveCompanyDomain,
  resolveMeetingBrand,
} from "./OkfBrandMarks";
import { safeExternalHttpUrl } from "../knowledgeFriendly";
import { ScrollArea } from "../../ui-kit/ScrollArea";
import { ScrollFade, useScrollFade } from "../../ui-kit/ScrollFade";
import { ConfirmMorph } from "../../ui-kit/arc/confirm-morph";
import { OkfHoverCard } from "./OkfHoverCard";
import { ContextMenuPortal } from "../../ui-kit/arc/context-menu";
import { buildRecordContextMenuItems, useRecordContextMenu } from "./OkfRecordContextMenu";
import { OkfEnrichCell, OkfEnrichColumnEditor, OkfEnrichDetailPopover } from "./OkfEnrichCell";
import {
  getExistingEnrichValue,
  useOkfEnrichColumn,
  type OkfEnrichRowFn,
} from "./okfEnrichColumn";
import {
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  OKF_COLUMNS,
  clampColumnWidth,
  computeTableSummary,
  formatRecordCellValue,
  getObjectDisplayMeta,
  getPersonAvatarTone,
  getRecordMonogram,
  readOkfTableDensity,
  readOkfTablePageSize,
  writeOkfTableDensity,
  writeOkfTablePageSize,
  type OkfColumnId,
  type OkfMeetingPlatformRef,
  type OkfObjectDef,
  type OkfRecord,
  type OkfSortField,
  type OkfSortSpec,
  type OkfTableDensity,
  type OkfTablePageSize,
} from "./okfWorkspaceModel";
import styles from "./okfObjectWorkspace.module.css";

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CHECK_COL_WIDTH = 38;
const ENRICH_COL_WIDTH = 278;
const KEY_RESIZE_STEP = 16;

export interface OkfCellPatch {
  path: string;
  key: string;
  label: string;
  value: string;
}

type InlineCellSpec =
  | { kind: "date"; key: string; label: string; presets: ReadonlyArray<{ label: string; days: number }> }
  | { kind: "select"; key: string; label: string; options: readonly string[] }
  | { kind: "text"; key: string; label: string; placeholder: string };

const INLINE_CELL_SPECS: Readonly<Partial<Record<OkfColumnId, InlineCellSpec>>> = {
  stale_after: {
    kind: "date",
    key: "stale_after",
    label: "Review by",
    presets: [
      { label: "+30d", days: 30 },
      { label: "+90d", days: 90 },
      { label: "+180d", days: 180 },
    ],
  },
  due: {
    kind: "date",
    key: "due",
    label: "Due date",
    presets: [
      { label: "Tomorrow", days: 1 },
      { label: "+7d", days: 7 },
      { label: "+30d", days: 30 },
    ],
  },
  task_status: {
    kind: "select",
    key: "task_status",
    label: "Task status",
    options: ["open", "in-progress", "blocked", "done"],
  },
  priority: {
    kind: "select",
    key: "priority",
    label: "Priority",
    options: ["high", "medium", "low"],
  },
  owner: { kind: "text", key: "owner", label: "Owner", placeholder: "Assign owner…" },
  assignee: { kind: "text", key: "assignee", label: "Assignee", placeholder: "Assign person…" },
  phase: { kind: "text", key: "phase", label: "Phase", placeholder: "Set phase…" },
  industry: { kind: "text", key: "industry", label: "Industry", placeholder: "Set industry…" },
  role: { kind: "text", key: "role", label: "Role", placeholder: "Set role…" },
  company: { kind: "text", key: "company", label: "Company", placeholder: "Set company…" },
  summary: { kind: "text", key: "summary", label: "Summary", placeholder: "Add 1-line summary…" },
};

function isoDateOffsetDays(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function initialCellEditValue(rec: OkfRecord, colId: OkfColumnId): string {
  if (colId === "stale_after") return rec.staleMalformed ? "" : (rec.staleAfter ?? "");
  const raw = formatRecordCellValue(rec, colId);
  return raw === "—" ? "" : raw;
}

export interface OkfObjectTableProps {
  workspaceKey?: string;
  activeObject: OkfObjectDef;
  rows: readonly OkfRecord[];
  totalInObject?: number;
  visibleColumns: readonly OkfColumnId[];
  columnWidths?: Readonly<Partial<Record<OkfColumnId, number>>>;
  sort: OkfSortSpec;
  activeRecordPath: string | null;
  selectedPaths: ReadonlySet<string>;
  activeFilterCount: number;
  writable: boolean;
  isLoading?: boolean;
  verifyingPath?: string | null;
  bulkBusy?: boolean;
  bulkStatusMessage?: string | null;
  meetingLookup?: ReadonlyMap<string, OkfMeetingPlatformRef> | null;
  onToggleSort: (field: OkfSortField) => void;
  onResizeColumn?: (colId: OkfColumnId, width: number) => void;
  onResetColumnWidth?: (colId: OkfColumnId) => void;
  onResetAllColumnWidths?: () => void;
  onOpenRecord: (path: string) => void;
  onOpenFullPage?: (path: string) => void;
  onAskTinaRecord?: (path: string, title: string) => void;
  onQuickVerify?: (path: string) => void;
  onRequestDeprecate?: (path: string) => void;
  onQuickPatchCell?: (patch: OkfCellPatch) => Promise<boolean>;
  onToggleSelect: (path: string) => void;
  onToggleSelectAll: (paths: readonly string[]) => void;
  onClearSelection: () => void;
  onResetFilters: () => void;
  onCreateNew?: (objectDef: OkfObjectDef) => void;
  onBulkVerify?: (paths: readonly string[]) => void;
  onBulkDeprecate?: (paths: readonly string[]) => void;
  enrichOpen?: boolean;
  onRequestOpenEnrich?: () => void;
  onEnrichRow?: OkfEnrichRowFn;
  onCloseEnrich?: () => void;
  onEnrichRunningChange?: (running: boolean) => void;
}

function normalizeDomainHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "—") return null;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  return safeExternalHttpUrl(candidate);
}

function renderTrustCell(rec: OkfRecord) {
  const pillClass =
    rec.trustTier === "human-reviewed"
      ? styles.pillPositive
      : rec.trustTier === "machine-confirmed"
        ? styles.pillNeutral
        : styles.pillInfo;
  const label =
    rec.trustTier === "human-reviewed"
      ? "Human-reviewed"
      : rec.trustTier === "machine-confirmed"
        ? "Machine"
        : "Unverified";
  return (
    <span
      className={`${styles.tablePill} ${pillClass}`}
      data-pill-tone={rec.trustTier}
      title={rec.verifiedBy ? `Verified by ${rec.verifiedBy}` : label}
    >
      {label}
    </span>
  );
}

function renderLifecycleCell(rec: OkfRecord) {
  if (rec.contested) {
    return (
      <span className={`${styles.tablePill} ${styles.pillDanger}`} data-pill-tone="contested">
        Contested
      </span>
    );
  }
  if (rec.lifecycleStatus === "deprecated") {
    return <span className={styles.lifecycleQuiet}>Deprecated</span>;
  }
  if (rec.lifecycleStatus === "draft") {
    return (
      <span className={`${styles.tablePill} ${styles.pillWarn}`} data-pill-tone="draft">
        Draft
      </span>
    );
  }
  return <span className={styles.lifecycleStable}>Stable</span>;
}

function renderSemanticCellContent(colId: OkfColumnId, rawVal: string) {
  if (rawVal === "—") {
    return <span className={styles.cellEditValue}>{rawVal}</span>;
  }
  if (colId === "owner" || colId === "assignee") {
    return (
      <span className={styles.cellPersonChip}>
        <span
          className={styles.cellPersonOrb}
          aria-hidden="true"
          data-lead-shape="circle"
          data-avatar-style="orb"
          data-person-tone={getPersonAvatarTone(rawVal)}
        />
        <span className={styles.cellEditValue}>{rawVal}</span>
      </span>
    );
  }
  const norm = rawVal.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (colId === "task_status") {
    if (norm === "deprecated") {
      return <span className={styles.lifecycleQuiet}>{rawVal}</span>;
    }
    const toneClass =
      norm === "done"
        ? styles.pillPositive
        : norm === "in-progress"
          ? styles.pillInfo
          : norm === "blocked"
            ? styles.pillDanger
            : styles.pillNeutral;
    const toneKey =
      norm === "done"
        ? "done"
        : norm === "in-progress"
          ? "in-progress"
          : norm === "blocked"
            ? "blocked"
            : "neutral";
    return <span className={`${styles.tablePill} ${toneClass}`} data-pill-tone={toneKey}>{rawVal}</span>;
  }
  if (colId === "decision_status") {
    if (norm === "deprecated" || norm === "superseded") {
      return <span className={styles.lifecycleQuiet}>{rawVal}</span>;
    }
    const toneClass =
      norm === "contested"
        ? styles.pillDanger
        : norm === "accepted" || norm === "approved" || norm === "decided"
          ? styles.pillPositive
          : norm === "proposed" || norm === "draft"
            ? styles.pillWarn
            : styles.pillNeutral;
    return <span className={`${styles.tablePill} ${toneClass}`}>{rawVal}</span>;
  }
  if (colId === "priority") {
    const toneClass =
      norm === "high"
        ? styles.pillDanger
        : norm === "medium"
          ? styles.pillWarn
          : styles.pillNeutral;
    return <span className={`${styles.tablePill} ${toneClass}`}>{rawVal}</span>;
  }
  return <span className={styles.cellEditValue}>{rawVal}</span>;
}

function renderNameLead(
  rec: OkfRecord,
  meetingLookup?: ReadonlyMap<string, OkfMeetingPlatformRef> | null,
) {
  if (rec.entityType === "person") {
    return (
      <span
        className={`${styles.nameLeadMonogram} ${styles.nameLeadPerson}`}
        aria-hidden="true"
        data-lead-shape="circle"
        data-avatar-style="orb"
        data-person-tone={getPersonAvatarTone(rec.title)}
      >
        <span className={styles.personOrbSr}>{getRecordMonogram(rec.title)}</span>
      </span>
    );
  }
  if (rec.entityType === "company") {
    return (
      <CompanyLogo
        name={rec.title}
        domain={resolveCompanyDomain(rec.properties)}
        logo={rec.properties.logo}
        size="sm"
        className={`${styles.nameLeadMonogram} ${styles.nameLeadCompany}`}
      />
    );
  }
  if (rec.entityType === "meeting") {
    const meetingBrand = resolveMeetingBrand({
      path: rec.path,
      properties: rec.properties,
      title: rec.title,
      meetingLookup,
    });
    if (meetingBrand) {
      return (
        <span className={styles.nameLeadIcon} aria-hidden="true">
          <SourceBrandMark brand={meetingBrand} size={15} />
        </span>
      );
    }
  }
  const meta = getObjectDisplayMeta(rec.entityType);
  return (
    <span className={styles.nameLeadIcon} aria-hidden="true">
      <KnowledgeIcon name={meta.icon} size={15} />
    </span>
  );
}

const SKELETON_ROW_WIDTHS = [
  "72%",
  "58%",
  "80%",
  "64%",
  "76%",
  "54%",
  "69%",
  "61%",
] as const;

const PAGE_SIZE_OPTIONS: ReadonlyArray<{ value: OkfTablePageSize; label: string }> = [
  { value: 25, label: "25" },
  { value: 50, label: "50" },
  { value: "all", label: "All" },
];

export function OkfObjectTable({
  workspaceKey = "",
  activeObject,
  rows,
  totalInObject,
  visibleColumns,
  columnWidths,
  sort,
  activeRecordPath,
  selectedPaths,
  activeFilterCount,
  writable,
  isLoading = false,
  verifyingPath = null,
  bulkBusy = false,
  bulkStatusMessage = null,
  meetingLookup = null,
  onToggleSort,
  onResizeColumn,
  onResetColumnWidth,
  onResetAllColumnWidths,
  onOpenRecord,
  onOpenFullPage,
  onAskTinaRecord,
  onQuickVerify,
  onRequestDeprecate,
  onQuickPatchCell,
  onToggleSelect,
  onToggleSelectAll,
  onClearSelection,
  onResetFilters,
  onCreateNew,
  onBulkVerify,
  onBulkDeprecate,
  enrichOpen = false,
  onRequestOpenEnrich,
  onEnrichRow,
  onCloseEnrich,
  onEnrichRunningChange,
}: OkfObjectTableProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const edgeWrapRef = useRef<HTMLDivElement | null>(null);
  const selectAllRef = useRef<HTMLInputElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const [confirmBulkDeprecate, setConfirmBulkDeprecate] = useState(false);
  const [draggingCol, setDraggingCol] = useState<OkfColumnId | null>(null);
  const [liveDragWidth, setLiveDragWidth] = useState<number | null>(null);
  const [density, setDensity] = useState<OkfTableDensity>(() => readOkfTableDensity());
  const [pageSizePref, setPageSizePref] = useState<OkfTablePageSize>(() => readOkfTablePageSize());
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: 25,
  });
  const [lastLoading, setLastLoading] = useState(isLoading);
  const [revealRows, setRevealRows] = useState(false);
  if (lastLoading !== isLoading) {
    setLastLoading(isLoading);
    setRevealRows(!isLoading);
  }
  const [activeEditor, setActiveEditor] = useState<{
    path: string;
    colId: OkfColumnId;
    rect: { top: number; bottom: number; left: number; width: number };
    triggerEl: HTMLButtonElement | null;
  } | null>(null);
  const activeEditorRef = useRef(activeEditor);
  activeEditorRef.current = activeEditor;
  const [cellDraft, setCellDraft] = useState("");
  const [savingCellKey, setSavingCellKey] = useState<string | null>(null);
  const [cellFeedback, setCellFeedback] = useState<string | null>(null);
  const [enrichScope, setEnrichScope] = useState<"missing" | "all">("missing");
  const [enrichEditorOpen, setEnrichEditorOpen] = useState(false);
  const [activeEnrichInspect, setActiveEnrichInspect] = useState<{
    path: string;
    rect: { top: number; bottom: number; left: number; width: number };
    triggerEl: HTMLButtonElement | null;
  } | null>(null);
  const [savingEnrichDetail, setSavingEnrichDetail] = useState(false);
  const enrichEditTriggerRef = useRef<HTMLButtonElement | null>(null);
  const enrichDetailPopoverRef = useRef<HTMLDivElement | null>(null);
  const rowContextMenu = useRecordContextMenu();
  const enrich = useOkfEnrichColumn({
    workspaceKey,
    objectId: activeObject.id,
    rows,
    enrichRow: onEnrichRow,
  });

  useEffect(() => {
    onEnrichRunningChange?.(enrich.running);
  }, [enrich.running, onEnrichRunningChange]);

  useEffect(() => {
    if (!enrichOpen) {
      setEnrichEditorOpen(false);
      setActiveEnrichInspect(null);
    }
  }, [enrichOpen]);

  const { progress, syncScrollFade } = useScrollFade(
    scrollRef,
    `${activeObject.id}:${rows.length}:${pagination.pageIndex}:${density}:${isLoading}:${enrichOpen}`,
  );

  // Sync effective TanStack pagination size when user toggles 25 / 50 / All or row count changes
  const effectivePageSize = pageSizePref === "all" ? Math.max(1, rows.length) : pageSizePref;
  useEffect(() => {
    setPagination((prev) => {
      const maxPage = Math.max(0, Math.ceil(rows.length / effectivePageSize) - 1);
      const nextIndex = Math.min(prev.pageIndex, maxPage);
      if (prev.pageSize === effectivePageSize && prev.pageIndex === nextIndex) return prev;
      return { pageIndex: nextIndex, pageSize: effectivePageSize };
    });
  }, [effectivePageSize, rows.length]);

  useEffect(() => {
    setPagination((prev) => (prev.pageIndex === 0 ? prev : { ...prev, pageIndex: 0 }));
  }, [activeObject.id, sort.field, sort.dir]);

  // Zero-rerender horizontal overflow edge fade + sticky Name shadow (BoardUI Table pattern)
  useEffect(() => {
    const scroller = scrollRef.current;
    const wrap = edgeWrapRef.current;
    if (!scroller || !wrap) return;
    const updateEdges = () => {
      const max = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
      const left = Math.max(0, Math.min(max, Math.abs(scroller.scrollLeft)));
      const right = Math.max(0, max - left);
      wrap.toggleAttribute("data-scrolled-x", left > 2);
      wrap.toggleAttribute("data-overflow-right", right > 2);
    };
    updateEdges();
    scroller.addEventListener("scroll", updateEdges, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateEdges) : null;
    ro?.observe(scroller);
    if (scroller.firstElementChild) ro?.observe(scroller.firstElementChild);
    return () => {
      scroller.removeEventListener("scroll", updateEdges);
      ro?.disconnect();
    };
  }, [visibleColumns, density, rows.length, isLoading]);

  const handleDensityChange = (next: OkfTableDensity) => {
    setDensity(next);
    writeOkfTableDensity(next);
  };

  const handlePageSizeChange = (next: OkfTablePageSize) => {
    setPageSizePref(next);
    writeOkfTablePageSize(next);
    setPagination({ pageIndex: 0, pageSize: next === "all" ? Math.max(1, rows.length) : next });
  };

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
    };
  }, []);

  const closeCellEditor = (restoreFocus = false) => {
    const trigger = activeEditor?.triggerEl ?? null;
    setActiveEditor(null);
    setCellDraft("");
    if (restoreFocus && trigger && trigger.isConnected) {
      trigger.focus();
    }
  };

  const closeEnrichInspect = (restoreFocus = false) => {
    const trigger = activeEnrichInspect?.triggerEl ?? null;
    setActiveEnrichInspect(null);
    if (restoreFocus && trigger && trigger.isConnected) {
      trigger.focus();
    }
  };

  useEffect(() => {
    setActiveEditor(null);
    setCellDraft("");
    setActiveEnrichInspect(null);
  }, [activeObject.id, enrich.column.targetKey]);

  useEffect(() => {
    if (!activeEnrichInspect) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        enrichDetailPopoverRef.current &&
        !enrichDetailPopoverRef.current.contains(target) &&
        (!activeEnrichInspect.triggerEl || !activeEnrichInspect.triggerEl.contains(target))
      ) {
        closeEnrichInspect(false);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        const targetEl = e.target as HTMLElement | null;
        if (targetEl?.closest?.('[data-testid="okf-enrich-detail-input"]')) return;
        e.preventDefault();
        e.stopPropagation();
        closeEnrichInspect(true);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [activeEnrichInspect]);

  useEffect(() => {
    if (!activeEditor) return;
    const onPointerDown = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        closeCellEditor(false);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeCellEditor(true);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [activeEditor]);

  const openCellEditor = (
    e: ReactMouseEvent<HTMLButtonElement>,
    rec: OkfRecord,
    colId: OkfColumnId,
  ) => {
    e.stopPropagation();
    const btn = e.currentTarget;
    const current = activeEditorRef.current;
    if (current && current.path === rec.path && current.colId === colId) {
      closeCellEditor(false);
      return;
    }
    setActiveEnrichInspect(null);
    const r = btn.getBoundingClientRect();
    setCellDraft(initialCellEditValue(rec, colId));
    setActiveEditor({
      path: rec.path,
      colId,
      rect: { top: r.top, bottom: r.bottom, left: r.left, width: r.width },
      triggerEl: btn,
    });
  };

  const commitCellValue = async (rec: OkfRecord, colId: OkfColumnId, rawValue: string) => {
    const spec = INLINE_CELL_SPECS[colId];
    if (!spec || !onQuickPatchCell) return;
    const trimmed = rawValue.trim();
    const key = `${rec.path}:${colId}`;
    setSavingCellKey(key);
    closeCellEditor(false);
    try {
      const ok = await onQuickPatchCell({
        path: rec.path,
        key: spec.key,
        label: spec.label,
        value: trimmed,
      });
      if (ok) {
        setCellFeedback(trimmed ? `Updated ${spec.label}` : `Cleared ${spec.label}`);
        if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = window.setTimeout(() => setCellFeedback(null), 2600);
      }
    } finally {
      setSavingCellKey((prev) => (prev === key ? null : prev));
    }
  };

  const sortingState = useMemo<SortingState>(
    () => [{ id: sort.field, desc: sort.dir === "desc" }],
    [sort.field, sort.dir],
  );

  const rowSelectionState = useMemo<Record<string, boolean>>(() => {
    const out: Record<string, boolean> = {};
    selectedPaths.forEach((p) => {
      out[p] = true;
    });
    return out;
  }, [selectedPaths]);

  const columnDefs = useMemo<ColumnDef<OkfRecord>[]>(() => {
    return visibleColumns.map((colId) => {
      const col = OKF_COLUMNS[colId];
      return {
        id: colId,
        header: () => col.label,
        enableSorting: Boolean(col.sortable),
        cell: ({ row, table: tbl }) => {
          const rec = row.original;
          const meta = tbl.options.meta as {
            writable: boolean;
            verifyingPath: string | null;
            meetingLookup?: ReadonlyMap<string, OkfMeetingPlatformRef> | null;
            activeEditor: { path: string; colId: OkfColumnId } | null;
            savingCellKey: string | null;
            openCellEditor: (e: ReactMouseEvent<HTMLButtonElement>, r: OkfRecord, c: OkfColumnId) => void;
            onQuickVerify?: (path: string) => void;
            onRequestDeprecate?: (path: string) => void;
            onQuickPatchCell?: (patch: OkfCellPatch) => Promise<boolean>;
            onOpenRecord: (path: string) => void;
          };
          if (colId === "name") {
            const canQuickVerify =
              Boolean(meta.onQuickVerify) &&
              meta.writable &&
              rec.lifecycleStatus !== "deprecated" &&
              (rec.trustTier !== "human-reviewed" ||
                rec.contested ||
                rec.stale ||
                rec.verifiedBeforeLastChange);
            const isVerifying = meta.verifyingPath === rec.path;
            return (
              <div className={styles.nameCellInner}>
                <OkfHoverCard
                  record={rec}
                  openDelay={320}
                  suppressIfActive
                  className={styles.nameCellLeadTitle}
                >
                  {renderNameLead(rec, meta.meetingLookup)}
                  <span
                    className={`${styles.nameCellTitle} ${rec.lifecycleStatus === "deprecated" ? styles.nameCellDeprecated : ""}`}
                  >
                    {rec.title}
                  </span>
                </OkfHoverCard>
                <span className={`${styles.nameRowActions} ${isVerifying ? styles.nameRowActionsVisible : ""}`}>
                  {canQuickVerify && (
                    <button
                      type="button"
                      className={styles.rowQuickVerifyBtn}
                      disabled={isVerifying}
                      onClick={(e) => {
                        e.stopPropagation();
                        meta.onQuickVerify?.(rec.path);
                      }}
                      aria-label={`Verify ${rec.title}`}
                      data-testid={`okf-row-verify-${rec.path}`}
                    >
                      <KnowledgeIcon name="check" size={11} weight="bold" />
                      <span>{isVerifying ? "Verifying…" : "Verify"}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.openRowBtn}
                    onClick={(e) => {
                      e.stopPropagation();
                      meta.onOpenRecord(rec.path);
                    }}
                    aria-label={`Open ${rec.title}`}
                  >
                    Open
                  </button>
                </span>
              </div>
            );
          }
          if (colId === "trust") {
            const canEditTrust =
              meta.writable &&
              rec.lifecycleStatus !== "deprecated" &&
              Boolean(meta.onQuickVerify || meta.onRequestDeprecate);
            const isOpen = meta.activeEditor?.path === rec.path && meta.activeEditor.colId === "trust";
            const isBusy = meta.verifyingPath === rec.path;
            return canEditTrust ? (
              <button
                type="button"
                className={`${styles.cellEditBtn} ${styles.cellEditBtnFit} ${isOpen ? styles.cellEditBtnActive : ""}`}
                aria-haspopup="dialog"
                aria-expanded={isOpen}
                disabled={isBusy}
                onClick={(e) => meta.openCellEditor(e, rec, "trust")}
                data-testid={`okf-cell-edit-trust-${rec.path}`}
              >
                {isBusy ? <span className={styles.cellSavingText}>Verifying…</span> : renderTrustCell(rec)}
              </button>
            ) : (
              renderTrustCell(rec)
            );
          }
          if (colId === "lifecycle") {
            return renderLifecycleCell(rec);
          }
          if (colId === "stale_after") {
            const isOpen = meta.activeEditor?.path === rec.path && meta.activeEditor.colId === "stale_after";
            const isSaving = meta.savingCellKey === `${rec.path}:stale_after`;
            const labelText = isSaving
              ? "Saving…"
              : rec.staleMalformed
                ? "Invalid date"
                : rec.staleAfter
                  ? (rec.stale ? `${rec.staleAfter} · overdue` : rec.staleAfter)
                  : "—";
            return meta.writable && meta.onQuickPatchCell ? (
              <button
                type="button"
                className={`${styles.cellEditBtn} ${styles.tdTabular} ${isOpen ? styles.cellEditBtnActive : ""}`}
                aria-haspopup="dialog"
                aria-expanded={isOpen}
                aria-label={`Edit review date for ${rec.title}`}
                disabled={isSaving}
                onClick={(e) => meta.openCellEditor(e, rec, "stale_after")}
                data-testid={`okf-cell-edit-stale_after-${rec.path}`}
              >
                <span className={isSaving ? styles.cellSavingText : undefined}>{labelText}</span>
              </button>
            ) : (
              labelText
            );
          }
          if (colId === "sources") {
            return (
              <SourceBrandStack
                resources={rec.sourceResources}
                count={rec.sourcesCount}
                size={12}
                meetingId={rec.entityType !== "meeting" ? rec.properties.meeting_id : null}
                meetingLookup={meta.meetingLookup}
                testId={`okf-sources-cell-${rec.path}`}
              />
            );
          }
          if (colId === "tags") {
            return rec.tags.length > 0 ? (
              <span className={styles.tagRow}>
                {rec.tags.slice(0, 3).map((tag) => (
                  <span key={tag} className={styles.tagItem}>{tag}</span>
                ))}
              </span>
            ) : (
              <span className={styles.tdMuted}>—</span>
            );
          }
          if (colId === "domain") {
            const rawDomain = formatRecordCellValue(rec, colId);
            const href = normalizeDomainHref(rawDomain);
            return href ? (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.cellLink}
                title={`Open ${rawDomain}`}
                onClick={(e) => e.stopPropagation()}
                data-testid={`okf-domain-link-${rec.path}`}
              >
                <span className={styles.cellLinkText}>{rawDomain}</span>
                <KnowledgeIcon name="externalLink" size={11} className={styles.cellLinkIcon} />
              </a>
            ) : (
              rawDomain
            );
          }
          if (colId === "email") {
            const rawEmail = formatRecordCellValue(rec, colId);
            const isValidEmail = SIMPLE_EMAIL_RE.test(rawEmail);
            return isValidEmail ? (
              <a
                href={`mailto:${rawEmail}`}
                className={styles.cellLink}
                title={`Email ${rawEmail}`}
                onClick={(e) => e.stopPropagation()}
                data-testid={`okf-email-link-${rec.path}`}
              >
                <span className={styles.cellLinkText}>{rawEmail}</span>
              </a>
            ) : (
              rawEmail
            );
          }
          const rawVal = formatRecordCellValue(rec, colId);
          const isTabular = colId === "updated" || colId === "date" || colId === "due";
          const isFitPill = (colId === "task_status" || colId === "priority") && rawVal !== "—";
          const isEntityRefCol =
            colId === "company" || colId === "owner" || colId === "assignee" || colId === "superseded_by";
          const inlineSpec = INLINE_CELL_SPECS[colId];
          if (inlineSpec && meta.writable && meta.onQuickPatchCell) {
            const isOpen = meta.activeEditor?.path === rec.path && meta.activeEditor.colId === colId;
            const isSaving = meta.savingCellKey === `${rec.path}:${colId}`;
            const content = isSaving ? (
              <span className={styles.cellSavingText}>Saving…</span>
            ) : (
              renderSemanticCellContent(colId, rawVal)
            );
            const btn = (
              <button
                type="button"
                className={`${styles.cellEditBtn} ${isFitPill ? styles.cellEditBtnFit : ""} ${isTabular ? styles.tdTabular : ""} ${isOpen ? styles.cellEditBtnActive : ""}`}
                aria-haspopup="dialog"
                aria-expanded={isOpen}
                aria-label={`Edit ${inlineSpec.label} for ${rec.title}`}
                disabled={isSaving}
                onClick={(e) => meta.openCellEditor(e, rec, colId)}
                data-testid={`okf-cell-edit-${colId}-${rec.path}`}
              >
                {content}
              </button>
            );
            if (isEntityRefCol && rawVal !== "—") {
              return (
                <OkfHoverCard name={rawVal} openDelay={280} disabled={isOpen || isSaving}>
                  {btn}
                </OkfHoverCard>
              );
            }
            return btn;
          }
          const staticContent = renderSemanticCellContent(colId, rawVal);
          if (isEntityRefCol && rawVal !== "—") {
            return (
              <OkfHoverCard name={rawVal} openDelay={280}>
                {staticContent}
              </OkfHoverCard>
            );
          }
          return staticContent;
        },
      };
    });
  }, [visibleColumns]);

  const table = useReactTable({
    data: rows as OkfRecord[],
    columns: columnDefs,
    getRowId: (rec) => rec.path,
    meta: {
      writable,
      verifyingPath,
      meetingLookup,
      activeEditor,
      savingCellKey,
      openCellEditor,
      onQuickVerify,
      onRequestDeprecate,
      onQuickPatchCell,
      onOpenRecord,
    },
    state: {
      sorting: sortingState,
      rowSelection: rowSelectionState,
      pagination,
    },
    manualSorting: true,
    enableRowSelection: true,
    autoResetPageIndex: false,
    onPaginationChange: setPagination,
    getCoreRowModel: getCoreRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
  });

  const pageRows = table.getRowModel().rows;
  const totalPages = table.getPageCount();
  const visiblePaths = pageRows.map((r) => r.original.path);
  const selectedInView = rows.filter((r) => selectedPaths.has(r.path)).map((r) => r.path);
  const selectedOnPage = visiblePaths.filter((p) => selectedPaths.has(p));
  const allSelected = visiblePaths.length > 0 && selectedOnPage.length === visiblePaths.length;
  const someSelected = selectedOnPage.length > 0 && !allSelected;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someSelected;
    }
  }, [someSelected]);

  useEffect(() => {
    setConfirmBulkDeprecate(false);
  }, [activeObject.id, selectedInView.length]);

  // Escape cancels pending deprecate confirmation first, then clears active bulk selection
  useEffect(() => {
    if (selectedInView.length === 0) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (activeEditorRef.current) return;
      if (activeRecordPath && !confirmBulkDeprecate) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable ||
          (target.tagName === "INPUT" && target.getAttribute("type") !== "checkbox"))
      ) {
        return;
      }
      if (
        typeof document !== "undefined" &&
        document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')
      ) {
        return;
      }
      e.preventDefault();
      if (confirmBulkDeprecate) {
        e.stopImmediatePropagation();
        setConfirmBulkDeprecate(false);
      } else {
        onClearSelection();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [selectedInView.length, activeRecordPath, confirmBulkDeprecate, onClearSelection]);

  const summary = useMemo(() => computeTableSummary(rows), [rows]);

  const getColWidth = (colId: OkfColumnId): number => {
    if (draggingCol === colId && liveDragWidth !== null) return liveDragWidth;
    const saved = columnWidths?.[colId];
    return typeof saved === "number" && Number.isFinite(saved) ? clampColumnWidth(saved) : OKF_COLUMNS[colId].width;
  };

  const hasCustomNameWidth =
    typeof columnWidths?.name === "number" && Number.isFinite(columnWidths.name);

  const hasCustomWidths = useMemo(
    () => Boolean(columnWidths && Object.values(columnWidths).some((v) => typeof v === "number" && Number.isFinite(v))),
    [columnWidths],
  );

  const totalTableWidth = useMemo(() => {
    let sum = CHECK_COL_WIDTH + (enrichOpen ? ENRICH_COL_WIDTH : 0);
    for (const colId of visibleColumns) {
      sum += draggingCol === colId && liveDragWidth !== null
        ? liveDragWidth
        : (typeof columnWidths?.[colId] === "number" && Number.isFinite(columnWidths[colId])
            ? clampColumnWidth(columnWidths[colId]!)
            : OKF_COLUMNS[colId].width);
    }
    return sum;
  }, [visibleColumns, columnWidths, draggingCol, liveDragWidth, enrichOpen]);

  const startColumnResize = (e: ReactPointerEvent<HTMLDivElement>, colId: OkfColumnId) => {
    if (!onResizeColumn || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragCleanupRef.current?.();

    const startX = e.clientX;
    const renderedWidth =
      colId === "name" && !hasCustomNameWidth
        ? Math.round((e.currentTarget.parentElement as HTMLElement | null)?.getBoundingClientRect().width ?? 0)
        : 0;
    const initialW = renderedWidth > 0 ? clampColumnWidth(renderedWidth) : getColWidth(colId);
    let latestW = initialW;
    setDraggingCol(colId);
    setLiveDragWidth(initialW);

    const onMove = (moveEvent: PointerEvent) => {
      latestW = clampColumnWidth(initialW + (moveEvent.clientX - startX));
      setLiveDragWidth(latestW);
    };

    const cleanupDrag = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      dragCleanupRef.current = null;
      setDraggingCol(null);
      setLiveDragWidth(null);
    };

    const onUp = () => {
      const committed = latestW;
      cleanupDrag();
      if (committed !== initialW) {
        onResizeColumn(colId, committed);
      }
    };

    const onCancel = () => {
      cleanupDrag();
    };

    dragCleanupRef.current = cleanupDrag;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  const handleResizeKeyDown = (e: KeyboardEvent<HTMLDivElement>, colId: OkfColumnId) => {
    if (!onResizeColumn) return;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      onResizeColumn(colId, clampColumnWidth(getColWidth(colId) + KEY_RESIZE_STEP));
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      onResizeColumn(colId, clampColumnWidth(getColWidth(colId) - KEY_RESIZE_STEP));
    } else if (e.key === "Enter" || e.key === "Home") {
      e.preventDefault();
      e.stopPropagation();
      onResetColumnWidth?.(colId);
    }
  };

  const verifiableSelected = rows
    .filter(
      (r) =>
        selectedPaths.has(r.path) &&
        r.lifecycleStatus !== "deprecated" &&
        (r.trustTier !== "human-reviewed" || r.contested || r.stale || r.verifiedBeforeLastChange),
    )
    .map((r) => r.path);

  const deprecatableSelected = rows
    .filter((r) => selectedPaths.has(r.path) && r.lifecycleStatus !== "deprecated")
    .map((r) => r.path);

  const handleRowKeyDown = (e: KeyboardEvent<HTMLTableRowElement>, rec: OkfRecord) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      e.stopPropagation();
      closeCellEditor(false);
      closeEnrichInspect(false);
      rowContextMenu.openAtElement(e.currentTarget, rec);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      onOpenRecord(rec.path);
      return;
    }
    if (e.key === "ArrowDown") {
      const next = e.currentTarget.nextElementSibling as HTMLElement | null;
      if (next && next.hasAttribute("tabindex")) {
        e.preventDefault();
        next.focus();
      }
      return;
    }
    if (e.key === "ArrowUp") {
      const prev = e.currentTarget.previousElementSibling as HTMLElement | null;
      if (prev && prev.hasAttribute("tabindex")) {
        e.preventDefault();
        prev.focus();
      }
    }
  };

  const pageNumbers = useMemo(() => {
    if (totalPages <= 1) return [] as number[];
    const pages: number[] = [];
    const maxButtons = 5;
    let start = Math.max(0, pagination.pageIndex - 2);
    const end = Math.min(totalPages - 1, start + maxButtons - 1);
    start = Math.max(0, end - maxButtons + 1);
    for (let i = start; i <= end; i += 1) pages.push(i);
    return pages;
  }, [totalPages, pagination.pageIndex]);

  const pageRecordList = useMemo(() => pageRows.map((r) => r.original), [pageRows]);
  const enrichTargetRows = useMemo(() => {
    if (!enrichOpen) return [] as OkfRecord[];
    const selectedRows =
      selectedPaths.size > 0
        ? pageRecordList.filter((r) => selectedPaths.has(r.path))
        : [];
    const pool = selectedRows.length > 0 ? selectedRows : pageRecordList;
    if (enrichScope === "all" || selectedRows.length > 0) return pool;
    return pool.filter((r) => !getExistingEnrichValue(r, enrich.column.targetKey));
  }, [enrichOpen, pageRecordList, selectedPaths, enrichScope, enrich.column.targetKey]);

  const enrichFailedRows = useMemo(
    () => pageRecordList.filter((r) => enrich.cells[r.path]?.status === "failed"),
    [pageRecordList, enrich.cells],
  );

  const enrichProgress = useMemo(() => {
    let completed = 0;
    let total = 0;
    for (const r of pageRecordList) {
      const st = enrich.cells[r.path]?.status;
      if (st && st !== "idle") {
        total += 1;
        if (st === "done" || st === "failed") completed += 1;
      }
    }
    return { completed, total };
  }, [pageRecordList, enrich.cells]);

  if (!isLoading && rows.length === 0) {
    return (
      <div className={styles.emptyState} data-testid="okf-table-empty">
        <KnowledgeIcon name={activeObject.icon} size={22} weight="duotone" />
        <h3 className={styles.emptyTitle}>
          {activeFilterCount > 0
            ? "No matching records"
            : activeObject.id === "all"
              ? "No knowledge pages yet"
              : activeObject.id === "needs_review"
                ? "Nothing needs review"
                : `No ${activeObject.label.toLowerCase()} yet`}
        </h3>
        <p className={styles.emptyCopy}>
          {activeFilterCount > 0
            ? "Adjust or clear the active search and filters to see the remaining records in this object."
            : `Create your first ${activeObject.singular.toLowerCase()} or ask Tina to capture one from a meeting.`}
        </p>
        {activeFilterCount > 0 ? (
          <button type="button" className={styles.ghostBtn} onClick={onResetFilters}>
            Clear filters
          </button>
        ) : onCreateNew ? (
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={!writable}
            onClick={() => onCreateNew(activeObject)}
          >
            <KnowledgeIcon name="plus" size={14} />
            <span>New {activeObject.singular}</span>
          </button>
        ) : null}
      </div>
    );
  }

  const effectiveTotalInObject = typeof totalInObject === "number" ? totalInObject : rows.length;
  const isFilteredView = activeFilterCount > 0 || summary.total !== effectiveTotalInObject;
  const showPagination = !isLoading && (totalPages > 1 || rows.length > 25);
  const rangeStart = rows.length === 0 ? 0 : pagination.pageIndex * pagination.pageSize + 1;
  const rangeEnd = Math.min(rows.length, (pagination.pageIndex + 1) * pagination.pageSize);

  return (
    <div className={styles.surfaceWrap} aria-busy={isLoading || undefined}>
      {enrichOpen && (
        <div
          className={styles.enrichBar}
          role="region"
          aria-label="AI Enrich column controls"
          data-testid="okf-enrich-bar"
          data-running={enrich.running ? "true" : undefined}
        >
          <span className={styles.srOnly} role="status" aria-live="polite" data-testid="okf-enrich-live">
            {enrich.announcement}
          </span>
          <div className={styles.enrichBarLeft}>
            <div className={styles.enrichBarPresets} role="group" aria-label="Target OKF field">
              {enrich.presets.map((preset) => {
                const isActive = enrich.column.targetKey === preset.targetKey;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={`${styles.enrichPresetChip} ${isActive ? styles.enrichPresetChipActive : ""}`}
                    aria-pressed={isActive}
                    disabled={enrich.running}
                    onClick={() => enrich.setColumn(preset)}
                    data-testid={`okf-enrich-preset-${preset.id}`}
                  >
                    {preset.name}
                  </button>
                );
              })}
            </div>
            {selectedPaths.size === 0 && (
              <>
                <span className={styles.enrichBarDivider} aria-hidden="true" />
                <div className={styles.enrichScopeSwitch} role="group" aria-label="Rows to enrich">
                  <button
                    type="button"
                    className={`${styles.enrichScopeBtn} ${enrichScope === "missing" ? styles.enrichScopeBtnActive : ""}`}
                    aria-pressed={enrichScope === "missing"}
                    disabled={enrich.running}
                    onClick={() => setEnrichScope("missing")}
                    data-testid="okf-enrich-scope-missing"
                  >
                    Missing only
                  </button>
                  <button
                    type="button"
                    className={`${styles.enrichScopeBtn} ${enrichScope === "all" ? styles.enrichScopeBtnActive : ""}`}
                    aria-pressed={enrichScope === "all"}
                    disabled={enrich.running}
                    onClick={() => setEnrichScope("all")}
                    data-testid="okf-enrich-scope-all"
                  >
                    All
                  </button>
                </div>
              </>
            )}
          </div>

          <div className={styles.enrichBarRight}>
            {!enrich.running && enrichFailedRows.length > 0 && writable && (
              <button
                type="button"
                className={styles.enrichRetryAllBtn}
                onClick={() => void enrich.runRows(enrichFailedRows)}
                data-testid="okf-enrich-retry-failed"
              >
                <KnowledgeIcon name="rotateCcw" size={11} />
                <span>Retry {enrichFailedRows.length}</span>
              </button>
            )}
            {enrich.running ? (
              <div className={styles.enrichProgressGroup}>
                <span className={styles.enrichProgressMeta}>
                  <span className={styles.enrichLiveDot} aria-hidden="true" />
                  <span>
                    Enriching {enrichProgress.completed}/{Math.max(1, enrichProgress.total)}
                  </span>
                </span>
                <button
                  type="button"
                  className={styles.enrichStopBtn}
                  onClick={enrich.stopAll}
                  data-testid="okf-enrich-stop-btn"
                >
                  <KnowledgeIcon name="stop" size={9} weight="fill" />
                  <span>Stop</span>
                </button>
              </div>
            ) : (
              <button
                type="button"
                className={styles.enrichRunBtn}
                disabled={!writable || !onEnrichRow || enrichTargetRows.length === 0}
                onClick={() => void enrich.runRows(enrichTargetRows)}
                title={
                  !writable
                    ? "View-only space"
                    : enrichTargetRows.length === 0
                      ? "All visible rows already have a value — switch to All to re-run"
                      : `Run Tina AI across ${enrichTargetRows.length} rows and write to frontmatter`
                }
                data-testid="okf-enrich-run-col-btn"
              >
                <KnowledgeIcon name="play" size={10} weight="fill" />
                <span>
                  {selectedPaths.size > 0
                    ? `Enrich ${enrichTargetRows.length} selected`
                    : `Run · ${enrichTargetRows.length}`}
                </span>
              </button>
            )}
            {onCloseEnrich && (
              <button
                type="button"
                className={styles.enrichBarCloseBtn}
                aria-label="Close AI Enrich column"
                title="Hide Enrich column"
                onClick={() => {
                  enrich.stopAll();
                  onCloseEnrich();
                }}
              >
                <KnowledgeIcon name="close" size={13} />
              </button>
            )}
          </div>
          {enrich.running && (
            <span
              className={styles.enrichProgressRail}
              aria-hidden="true"
              style={{
                width: `${Math.max(6, Math.round((enrichProgress.completed / Math.max(1, enrichProgress.total)) * 100))}%`,
              }}
            />
          )}
        </div>
      )}
      <div ref={edgeWrapRef} className={styles.tableEdgeWrap}>
      <ScrollArea
        orientation="both"
        className={styles.surfaceWrap}
        viewportRef={scrollRef}
        viewportClassName={styles.tableScroll}
        overlaySlot={<ScrollFade progress={progress} className={styles.tableScrollFade} />}
        onScroll={() => {
          syncScrollFade();
          if (activeEditor) closeCellEditor(false);
          if (activeEnrichInspect) closeEnrichInspect(false);
        }}
      >
        <table
            className={styles.table}
            style={{ width: "100%", minWidth: totalTableWidth }}
            data-density={density}
            data-bulk={selectedInView.length > 0 ? "true" : undefined}
            data-testid="okf-object-table"
          >
            <colgroup>
              <col style={{ width: CHECK_COL_WIDTH }} />
              {visibleColumns.flatMap((colId) => {
                const isFluidName = colId === "name" && !hasCustomNameWidth && draggingCol !== "name";
                const baseCol = (
                  <col
                    key={colId}
                    style={isFluidName ? undefined : { width: getColWidth(colId) }}
                    data-col-fluid={isFluidName ? "true" : undefined}
                  />
                );
                if (colId === "name" && enrichOpen) {
                  return [baseCol, <col key="__enrich__" style={{ width: ENRICH_COL_WIDTH }} />];
                }
                return [baseCol];
              })}
            </colgroup>
            <thead>
              {table.getHeaderGroups().map((headerGroup) => (
                <tr key={headerGroup.id}>
                  <th scope="col" className={`${styles.th} ${styles.thStickyCheck}`}>
                    <input
                      ref={selectAllRef}
                      type="checkbox"
                      className={styles.checkbox}
                      checked={!isLoading && allSelected}
                      disabled={isLoading}
                      onChange={() => onToggleSelectAll(visiblePaths)}
                      aria-label="Select all visible records"
                      data-testid="okf-select-all"
                    />
                  </th>
                  {headerGroup.headers.flatMap((header) => {
                    const colId = header.column.id as OkfColumnId;
                    const col = OKF_COLUMNS[colId];
                    const colWidth = getColWidth(colId);
                    const isFluidName = colId === "name" && !hasCustomNameWidth && draggingCol !== "name";
                    const isSorted = col.sortable && sort.field === col.sortable;
                    const thEl = (
                      <th
                        key={header.id}
                        scope="col"
                        style={isFluidName ? { minWidth: colWidth } : { width: colWidth, minWidth: colWidth }}
                        className={`${styles.th} ${col.sticky ? styles.thStickyName : ""} ${col.align === "right" ? styles.thAlignRight : ""}`}
                        aria-sort={isSorted ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
                      >
                        {col.sortable ? (
                          <button
                            type="button"
                            className={styles.thSortBtn}
                            disabled={isLoading}
                            onClick={() => onToggleSort(col.sortable!)}
                            data-testid={`okf-col-sort-${colId}`}
                          >
                            <span>{flexRender(header.column.columnDef.header, header.getContext())}</span>
                            {isSorted && (
                              <KnowledgeIcon name={sort.dir === "asc" ? "chevronUp" : "chevronDown"} size={12} />
                            )}
                          </button>
                        ) : (
                          flexRender(header.column.columnDef.header, header.getContext())
                        )}
                        {onResizeColumn && (
                          <div
                            role="separator"
                            aria-orientation="vertical"
                            aria-label={`Resize ${col.label} column`}
                            aria-valuemin={MIN_COLUMN_WIDTH}
                            aria-valuemax={MAX_COLUMN_WIDTH}
                            aria-valuenow={colWidth}
                            tabIndex={0}
                            title="Drag to resize · Double-click to reset"
                            className={`${styles.colResizeHandle} ${draggingCol === colId ? styles.colResizeHandleActive : ""}`}
                            onPointerDown={(e) => startColumnResize(e, colId)}
                            onDoubleClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              onResetColumnWidth?.(colId);
                            }}
                            onKeyDown={(e) => handleResizeKeyDown(e, colId)}
                            onClick={(e) => e.stopPropagation()}
                            data-testid={`okf-col-resize-${colId}`}
                          />
                        )}
                      </th>
                    );
                    if (colId === "name" && enrichOpen) {
                      return [
                        thEl,
                        <th
                          key="__enrich_head__"
                          scope="col"
                          style={{ width: ENRICH_COL_WIDTH, minWidth: ENRICH_COL_WIDTH }}
                          className={`${styles.th} ${styles.thEnrich}`}
                          data-testid="okf-enrich-col-header"
                        >
                          <div className={styles.enrichHeadInner}>
                            <div className={styles.enrichHeadCopy}>
                              <span className={styles.enrichHeadTitleRow}>
                                <KnowledgeIcon name="sparkleSmall" size={12} weight="duotone" className={styles.enrichHeadSparkle} />
                                <span className={styles.enrichHeadName}>{enrich.column.name}</span>
                              </span>
                              <span className={styles.enrichHeadPrompt} title={enrich.column.prompt}>
                                {enrich.column.prompt}
                              </span>
                            </div>
                            {writable && (
                              <button
                                ref={enrichEditTriggerRef}
                                type="button"
                                className={styles.enrichHeadEditBtn}
                                aria-label="Edit enrich prompt"
                                aria-expanded={enrichEditorOpen}
                                title="Edit column name, OKF field, and prompt"
                                data-testid="okf-enrich-edit-btn"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setEnrichEditorOpen((v) => !v);
                                }}
                              >
                                <KnowledgeIcon name="edit" size={12} />
                              </button>
                            )}
                          </div>
                          {enrichEditorOpen && (
                            <OkfEnrichColumnEditor
                              column={enrich.column}
                              presets={enrich.presets}
                              triggerRef={enrichEditTriggerRef}
                              onSave={(nextCol) => {
                                setEnrichEditorOpen(false);
                                const rowsToRun =
                                  enrichScope === "all"
                                    ? pageRecordList
                                    : pageRecordList.filter((r) => !getExistingEnrichValue(r, nextCol.targetKey));
                                enrich.setColumn(nextCol, writable && onEnrichRow ? rowsToRun : undefined);
                                enrichEditTriggerRef.current?.focus();
                              }}
                              onCancel={(returnFocus = true) => {
                                setEnrichEditorOpen(false);
                                if (returnFocus) enrichEditTriggerRef.current?.focus();
                              }}
                            />
                          )}
                        </th>,
                      ];
                    }
                    return [thEl];
                  })}
                </tr>
              ))}
            </thead>
            <tbody data-testid={isLoading ? "okf-table-skeleton" : undefined}>
              {isLoading ? (
                SKELETON_ROW_WIDTHS.map((barW, idx) => (
                  <tr key={`skeleton-${idx}`} className={styles.skeletonRow} aria-hidden="true">
                    <td className={`${styles.td} ${styles.tdStickyCheck}`}>
                      <span className={styles.skeletonBox} />
                    </td>
                    {visibleColumns.flatMap((colId) => {
                      const col = OKF_COLUMNS[colId];
                      if (colId === "name") {
                        const nameTd = (
                          <td key={colId} className={`${styles.td} ${styles.tdStickyName}`}>
                            <div className={styles.nameCellInner}>
                              <span className={styles.skeletonCircle} />
                              <span className={styles.skeletonBar} style={{ width: barW }} />
                            </div>
                          </td>
                        );
                        if (enrichOpen) {
                          return [
                            nameTd,
                            <td key="__enrich_skel__" className={styles.td}>
                              <span className={styles.skeletonBar} style={{ width: "74%" }} />
                            </td>,
                          ];
                        }
                        return [nameTd];
                      }
                      if (colId === "trust" || colId === "task_status" || colId === "priority") {
                        return [
                          <td key={colId} className={styles.td}>
                            <span className={styles.skeletonPill} />
                          </td>,
                        ];
                      }
                      return [
                        <td
                          key={colId}
                          className={`${styles.td} ${col.align === "right" ? styles.tdAlignRight : ""}`}
                        >
                          <span
                            className={styles.skeletonBar}
                            style={{ width: col.align === "right" ? "34px" : "68%" }}
                          />
                        </td>,
                      ];
                    })}
                  </tr>
                ))
              ) : (
                pageRows.map((tableRow) => {
                  const rec = tableRow.original;
                  const isSelected = tableRow.getIsSelected();
                  const isActive = activeRecordPath === rec.path;
                  return (
                    <tr
                      key={rec.path}
                      tabIndex={0}
                      data-okf-nav-item="row"
                      data-checked={isSelected ? "true" : undefined}
                      className={`${styles.tr} ${revealRows ? styles.trReveal : ""} ${isSelected ? styles.trSelected : ""} ${isActive ? styles.trActive : ""}`}
                      onClick={() => onOpenRecord(rec.path)}
                      onContextMenu={(e) => {
                        closeCellEditor(false);
                        closeEnrichInspect(false);
                        rowContextMenu.openAtEvent(e, rec);
                      }}
                      onKeyDown={(e) => handleRowKeyDown(e, rec)}
                      data-testid={`okf-row-${rec.path}`}
                    >
                      <td
                        className={`${styles.td} ${styles.tdStickyCheck}`}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          className={styles.checkbox}
                          checked={isSelected}
                          onChange={() => onToggleSelect(rec.path)}
                          aria-label={`Select ${rec.title}`}
                          data-testid={`okf-select-${rec.path}`}
                        />
                      </td>
                      {tableRow.getVisibleCells().flatMap((cell) => {
                        const colId = cell.column.id as OkfColumnId;
                        const col = OKF_COLUMNS[colId];
                        let tdClass = styles.td;
                        if (colId === "name") {
                          tdClass = `${styles.td} ${styles.tdStickyName}`;
                        } else if (colId === "stale_after") {
                          tdClass = `${styles.td} ${styles.tdTabular} ${rec.stale || rec.staleMalformed ? styles.staleText : rec.staleAfter ? "" : styles.tdMuted}`;
                        } else if (colId === "sources") {
                          const hasMeetingSource =
                            rec.entityType !== "meeting" &&
                            Boolean(rec.properties.meeting_id && meetingLookup?.has(rec.properties.meeting_id));
                          tdClass = `${styles.td} ${styles.tdTabular} ${styles.tdAlignRight} ${rec.sourcesCount === 0 && !hasMeetingSource ? styles.tdMuted : ""}`;
                        } else if (colId === "domain" || colId === "email") {
                          const raw = formatRecordCellValue(rec, colId);
                          tdClass = `${styles.td} ${raw === "—" ? styles.tdMuted : ""}`;
                        } else if (colId !== "trust" && colId !== "lifecycle" && colId !== "tags") {
                          const raw = formatRecordCellValue(rec, colId);
                          const isTabular = colId === "updated" || colId === "date" || colId === "due";
                          tdClass = `${styles.td} ${isTabular ? styles.tdTabular : ""} ${raw === "—" ? styles.tdMuted : ""}`;
                        }
                        const cellTitle =
                          colId === "stale_after" && rec.staleMalformed && rec.staleAfter
                            ? `Malformed stale_after: ${rec.staleAfter}`
                            : colId !== "name" &&
                                colId !== "trust" &&
                                colId !== "lifecycle" &&
                                colId !== "tags" &&
                                colId !== "sources" &&
                                colId !== "domain" &&
                                colId !== "email" &&
                                colId !== "stale_after"
                              ? (() => {
                                  const raw = formatRecordCellValue(rec, colId);
                                  return raw !== "—" ? raw : undefined;
                                })()
                              : undefined;
                        const tdEl = (
                          <td key={cell.id} className={tdClass} title={cellTitle}>
                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                          </td>
                        );
                        if (colId === "name" && enrichOpen) {
                          return [
                            tdEl,
                            <td key={`${cell.id}__enrich`} className={`${styles.td} ${styles.tdEnrich}`}>
                              <OkfEnrichCell
                                rowPath={rec.path}
                                rowTitle={rec.title}
                                existingValue={getExistingEnrichValue(rec, enrich.column.targetKey)}
                                cell={enrich.cells[rec.path]}
                                writable={writable && Boolean(onEnrichRow)}
                                disabled={enrich.running && enrich.cells[rec.path]?.status === "running"}
                                isInspecting={activeEnrichInspect?.path === rec.path}
                                onRunRow={() => void enrich.runSingleRow(rec)}
                                onInspect={(anchorEl) => {
                                  if (activeEnrichInspect?.path === rec.path) {
                                    closeEnrichInspect(false);
                                    return;
                                  }
                                  closeCellEditor(false);
                                  setEnrichEditorOpen(false);
                                  const r = anchorEl.getBoundingClientRect();
                                  setActiveEnrichInspect({
                                    path: rec.path,
                                    rect: { top: r.top, bottom: r.bottom, left: r.left, width: r.width },
                                    triggerEl: anchorEl,
                                  });
                                }}
                              />
                            </td>,
                          ];
                        }
                        return [tdEl];
                      })}
                    </tr>
                  );
                })
              )}

              {!isLoading && onCreateNew && writable && (
                <tr className={styles.quickAddRow}>
                  <td colSpan={visibleColumns.length + 1 + (enrichOpen ? 1 : 0)} className={styles.quickAddCell}>
                    <button
                      type="button"
                      className={styles.quickAddBtn}
                      onClick={() => onCreateNew(activeObject)}
                      data-testid="okf-table-quick-add"
                    >
                      <KnowledgeIcon name="plus" size={13} />
                      <span>New {activeObject.singular}</span>
                    </button>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
      </ScrollArea>
      <div className={styles.tableRightFade} aria-hidden="true" />
      {(selectedInView.length > 0 || bulkStatusMessage) && (
        <div className={styles.bulkDock}>
          <div
            className={`${styles.bulkBar} ${selectedInView.length === 0 ? styles.bulkBarStatusOnly : ""} ${confirmBulkDeprecate && !bulkStatusMessage ? styles.bulkBarConfirming : ""}`}
            data-testid="okf-bulk-bar"
            data-floating="true"
            role={selectedInView.length > 0 ? "region" : "status"}
            aria-label="Selected record actions"
          >
            {(!confirmBulkDeprecate || Boolean(bulkStatusMessage)) && (
              <div className={styles.bulkMeta}>
                {selectedInView.length > 0 ? (
                  <>
                    <span className={styles.bulkSelectionDot} aria-hidden="true" />
                    <span>{selectedInView.length} selected</span>
                  </>
                ) : bulkStatusMessage?.startsWith("Could not") ? (
                  <KnowledgeIcon name="alertTriangle" size={13} weight="duotone" className={styles.bulkStatusIcon} />
                ) : (
                  <KnowledgeIcon name="check" size={13} weight="bold" className={styles.bulkStatusIcon} />
                )}
                {bulkStatusMessage && <span className={styles.bulkStatusNote}>{bulkStatusMessage}</span>}
              </div>
            )}
            {selectedInView.length > 0 && (
              <>
                {(!confirmBulkDeprecate || Boolean(bulkStatusMessage)) && (
                  <span className={styles.bulkDivider} aria-hidden="true" />
                )}
                <div className={styles.bulkActions}>
                  {onBulkVerify && !confirmBulkDeprecate && (
                    <button
                      type="button"
                      className={`${styles.primaryBtn} ${styles.bulkActionBtn}`}
                      disabled={!writable || bulkBusy || verifiableSelected.length === 0}
                      onClick={() => onBulkVerify(verifiableSelected)}
                      data-testid="okf-bulk-verify"
                    >
                      <KnowledgeIcon name="check" size={13} weight="bold" />
                      <span>{bulkBusy ? "Updating…" : `Verify (${verifiableSelected.length})`}</span>
                    </button>
                  )}
                  {onBulkDeprecate && (
                    <ConfirmMorph
                      label={`Deprecate (${deprecatableSelected.length})`}
                      prompt={`Deprecate ${deprecatableSelected.length} ${deprecatableSelected.length === 1 ? "record" : "records"}?`}
                      confirmLabel={bulkBusy ? "Updating…" : `Confirm deprecate (${deprecatableSelected.length})`}
                      cancelLabel="Cancel"
                      pendingLabel="Deprecating…"
                      doneLabel="Deprecated"
                      tone="danger"
                      state={confirmBulkDeprecate ? "confirming" : "idle"}
                      onStateChange={(next) => {
                        setConfirmBulkDeprecate(next === "confirming");
                      }}
                      onConfirm={() => {
                        setConfirmBulkDeprecate(false);
                        onBulkDeprecate(deprecatableSelected);
                      }}
                      onCancel={() => setConfirmBulkDeprecate(false)}
                      disabled={!writable || bulkBusy || deprecatableSelected.length === 0}
                      confirmTimeout={0}
                      resultTimeout={0}
                      cancelOnOutsidePress={false}
                      triggerTestId="okf-bulk-deprecate"
                      confirmTestId="okf-bulk-confirm-deprecate"
                      cancelTestId="okf-bulk-cancel-deprecate"
                      className={styles.bulkConfirmMorph}
                    />
                  )}
                  {!confirmBulkDeprecate && (
                    <button
                      type="button"
                      className={`${styles.ghostBtn} ${styles.bulkClearBtn}`}
                      onClick={onClearSelection}
                      title="Clear selection (Esc)"
                      data-testid="okf-bulk-clear"
                    >
                      <span>Clear</span>
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}
      </div>

      <footer className={styles.tableFooter} data-testid="okf-table-footer" aria-label="Table summary">
        <div className={styles.tableFooterStats}>
          {isLoading ? (
            <span className={styles.skeletonBar} style={{ width: 96 }} />
          ) : (
            <>
              <span>
                {totalPages > 1
                  ? rangeStart === rangeEnd
                    ? `${rangeStart} of ${summary.total}`
                    : `${rangeStart}–${rangeEnd} of ${summary.total}`
                  : `${summary.total} ${summary.total === 1 ? "record" : "records"}`}
              </span>
              <span className={styles.tableFooterBreakdowns}>
                <span className={styles.tableFooterSep} aria-hidden="true">·</span>
                <span>{summary.verified} verified</span>
                <span className={styles.tableFooterSep} aria-hidden="true">·</span>
                <span>{summary.needsReview} needs review</span>
                {summary.stale > 0 && (
                  <>
                    <span className={styles.tableFooterSep} aria-hidden="true">·</span>
                    <span className={styles.tableFooterWarn}>{summary.stale} overdue</span>
                  </>
                )}
                {summary.contested > 0 && (
                  <>
                    <span className={styles.tableFooterSep} aria-hidden="true">·</span>
                    <span className={styles.tableFooterWarn}>{summary.contested} contested</span>
                  </>
                )}
                {summary.deprecated > 0 && (
                  <>
                    <span className={styles.tableFooterSep} aria-hidden="true">·</span>
                    <span>{summary.deprecated} deprecated</span>
                  </>
                )}
                {summary.sourcesTotal > 0 && (
                  <>
                    <span className={styles.tableFooterSep} aria-hidden="true">·</span>
                    <span>{summary.sourcesTotal} {summary.sourcesTotal === 1 ? "source" : "sources"}</span>
                  </>
                )}
                {isFilteredView && (
                  <>
                    <span className={styles.tableFooterSep} aria-hidden="true">·</span>
                    <span>Filtered from {effectiveTotalInObject}</span>
                  </>
                )}
              </span>
            </>
          )}
        </div>

        <div className={styles.tableFooterActions}>
          {cellFeedback ? (
            <span className={styles.cellFooterFeedback} role="status" data-testid="okf-cell-feedback">
              {cellFeedback}
            </span>
          ) : null}

          {showPagination && (
            <nav className={styles.paginationBar} aria-label="Pagination" data-testid="okf-pagination">
              {totalPages > 1 && (
                <>
                  <button
                    type="button"
                    className={styles.pageBtn}
                    disabled={!table.getCanPreviousPage()}
                    onClick={() => table.previousPage()}
                    aria-label="Previous page"
                    data-testid="okf-page-prev"
                  >
                    <KnowledgeIcon name="chevronRight" size={12} className={styles.pagePrevIcon} />
                  </button>
                  {pageNumbers.map((pageIdx) => {
                    const current = pageIdx === pagination.pageIndex;
                    return (
                      <button
                        key={pageIdx}
                        type="button"
                        className={`${styles.pageBtn} ${current ? styles.pageBtnActive : ""}`}
                        aria-current={current ? "page" : undefined}
                        onClick={() => table.setPageIndex(pageIdx)}
                        data-testid={`okf-page-${pageIdx + 1}`}
                      >
                        {pageIdx + 1}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    className={styles.pageBtn}
                    disabled={!table.getCanNextPage()}
                    onClick={() => table.nextPage()}
                    aria-label="Next page"
                    data-testid="okf-page-next"
                  >
                    <KnowledgeIcon name="chevronRight" size={12} />
                  </button>
                  <span className={styles.footerMiniSep} aria-hidden="true" />
                </>
              )}
              <div className={styles.pageSizeGroup} role="group" aria-label="Rows per page">
                {PAGE_SIZE_OPTIONS.map((opt) => {
                  const active = pageSizePref === opt.value;
                  return (
                    <button
                      key={String(opt.value)}
                      type="button"
                      className={`${styles.pageSizeBtn} ${active ? styles.pageSizeBtnActive : ""}`}
                      aria-pressed={active}
                      onClick={() => handlePageSizeChange(opt.value)}
                      data-testid={`okf-page-size-${opt.value}`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </nav>
          )}

          <div className={styles.densityToggle} role="group" aria-label="Table density" data-testid="okf-density-toggle">
            <button
              type="button"
              className={`${styles.densityBtn} ${density === "normal" ? styles.densityBtnActive : ""}`}
              aria-pressed={density === "normal"}
              onClick={() => handleDensityChange("normal")}
              data-testid="okf-density-normal"
            >
              Normal
            </button>
            <button
              type="button"
              className={`${styles.densityBtn} ${density === "compact" ? styles.densityBtnActive : ""}`}
              aria-pressed={density === "compact"}
              onClick={() => handleDensityChange("compact")}
              data-testid="okf-density-compact"
            >
              Compact
            </button>
          </div>

          {!cellFeedback && !showPagination && (
            <span className={styles.shortcutHint} aria-hidden="true">
              <kbd className={styles.footerKbd}>/</kbd> Search
              <span className={styles.tableFooterSep}>·</span>
              <kbd className={styles.footerKbd}>J</kbd>/<kbd className={styles.footerKbd}>K</kbd> Move
              {onCreateNew && writable && (
                <>
                  <span className={styles.tableFooterSep}>·</span>
                  <kbd className={styles.footerKbd}>N</kbd> New
                </>
              )}
            </span>
          )}
          {hasCustomWidths && onResetAllColumnWidths && (
            <button
              type="button"
              className={styles.tableFooterResetBtn}
              onClick={onResetAllColumnWidths}
              data-testid="okf-reset-col-widths"
            >
              Reset widths
            </button>
          )}
        </div>
      </footer>

      {activeEditor && (() => {
        const rec = rows.find((r) => r.path === activeEditor.path);
        if (!rec) return null;
        const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
        const vh = typeof window !== "undefined" ? window.innerHeight : 800;
        const popW = activeEditor.colId === "trust" ? 228 : 240;
        const left = Math.max(12, Math.min(activeEditor.rect.left, vw - popW - 12));
        const openAbove = vh - activeEditor.rect.bottom < 220 && activeEditor.rect.top > 220;
        const posStyle = openAbove
          ? { left, bottom: Math.max(12, vh - activeEditor.rect.top + 4), width: popW }
          : { left, top: Math.min(vh - 60, activeEditor.rect.bottom + 4), width: popW };

        if (activeEditor.colId === "trust") {
          const needsAction =
            rec.trustTier !== "human-reviewed" || rec.contested || rec.stale || rec.verifiedBeforeLastChange;
          return (
            <div
              ref={popoverRef}
              className={styles.cellPopover}
              style={posStyle}
              role="dialog"
              aria-label={`Trust actions for ${rec.title}`}
              data-testid="okf-cell-popover"
              onClick={(e) => e.stopPropagation()}
            >
              <div className={styles.cellPopoverHead}>
                <span>Trust</span>
                <span className={styles.cellPopoverMeta}>
                  {rec.verifiedBy ? rec.verifiedBy : "Unverified"}
                </span>
              </div>
              {onQuickVerify && (
                <button
                  type="button"
                  className={styles.cellPopoverPrimaryBtn}
                  onClick={() => {
                    closeCellEditor(false);
                    onQuickVerify(rec.path);
                  }}
                  data-testid="okf-cell-trust-verify"
                >
                  <KnowledgeIcon name="check" size={13} weight="bold" />
                  <span>{needsAction ? "Verify now" : "Re-verify"}</span>
                </button>
              )}
              {onRequestDeprecate && (
                <button
                  type="button"
                  className={styles.cellPopoverItem}
                  onClick={() => {
                    closeCellEditor(false);
                    onRequestDeprecate(rec.path);
                  }}
                  data-testid="okf-cell-trust-deprecate"
                >
                  <span>Deprecate &amp; supersede…</span>
                </button>
              )}
            </div>
          );
        }

        const spec = INLINE_CELL_SPECS[activeEditor.colId];
        if (!spec) return null;

        if (spec.kind === "select") {
          const currentNorm = initialCellEditValue(rec, activeEditor.colId).toLowerCase();
          return (
            <div
              ref={popoverRef}
              className={styles.cellPopover}
              style={posStyle}
              role="dialog"
              aria-label={`Edit ${spec.label} for ${rec.title}`}
              data-testid="okf-cell-popover"
              onClick={(e) => e.stopPropagation()}
            >
              <div className={styles.cellPopoverHead}>
                <span>{spec.label}</span>
                {currentNorm && (
                  <button
                    type="button"
                    className={styles.popoverResetLink}
                    onClick={() => void commitCellValue(rec, activeEditor.colId, "")}
                    data-testid="okf-cell-clear"
                  >
                    Clear
                  </button>
                )}
              </div>
              <div className={styles.cellPopoverList}>
                {spec.options.map((opt) => {
                  const selected = currentNorm === opt.toLowerCase();
                  return (
                    <button
                      key={opt}
                      type="button"
                      className={`${styles.cellPopoverItem} ${selected ? styles.cellPopoverItemActive : ""}`}
                      onClick={() => void commitCellValue(rec, activeEditor.colId, opt)}
                      data-testid={`okf-cell-opt-${opt}`}
                    >
                      <span>{opt}</span>
                      {selected && <KnowledgeIcon name="check" size={13} weight="bold" />}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        }

        if (spec.kind === "date") {
          return (
            <div
              ref={popoverRef}
              className={styles.cellPopover}
              style={posStyle}
              role="dialog"
              aria-label={`Edit ${spec.label} for ${rec.title}`}
              data-testid="okf-cell-popover"
              onClick={(e) => e.stopPropagation()}
            >
              <div className={styles.cellPopoverHead}>
                <span>{spec.label}</span>
                {cellDraft && (
                  <button
                    type="button"
                    className={styles.popoverResetLink}
                    onClick={() => void commitCellValue(rec, activeEditor.colId, "")}
                    data-testid="okf-cell-clear"
                  >
                    Clear
                  </button>
                )}
              </div>
              <input
                type="date"
                className={styles.cellPopoverInput}
                aria-label={spec.label}
                autoFocus
                value={cellDraft}
                onChange={(e) => setCellDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void commitCellValue(rec, activeEditor.colId, cellDraft);
                  }
                }}
                data-testid="okf-cell-date-input"
              />
              <div className={styles.cellPresetRow}>
                {spec.presets.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    className={styles.cellPresetBtn}
                    onClick={() => void commitCellValue(rec, activeEditor.colId, isoDateOffsetDays(preset.days))}
                    data-testid={`okf-cell-preset-${preset.label}`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <div className={styles.cellPopoverFoot}>
                <button type="button" className={styles.ghostBtn} onClick={() => closeCellEditor(true)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={() => void commitCellValue(rec, activeEditor.colId, cellDraft)}
                  data-testid="okf-cell-save"
                >
                  Save
                </button>
              </div>
            </div>
          );
        }

        return (
          <div
            ref={popoverRef}
            className={styles.cellPopover}
            style={posStyle}
            role="dialog"
            aria-label={`Edit ${spec.label} for ${rec.title}`}
            data-testid="okf-cell-popover"
            onClick={(e) => e.stopPropagation()}
          >
            <div className={styles.cellPopoverHead}>
              <span>{spec.label}</span>
              {cellDraft && (
                <button
                  type="button"
                  className={styles.popoverResetLink}
                  onClick={() => void commitCellValue(rec, activeEditor.colId, "")}
                  data-testid="okf-cell-clear"
                >
                  Clear
                </button>
              )}
            </div>
            <input
              type="text"
              className={styles.cellPopoverInput}
              aria-label={spec.label}
              placeholder={spec.placeholder}
              autoFocus
              value={cellDraft}
              onChange={(e) => setCellDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void commitCellValue(rec, activeEditor.colId, cellDraft);
                }
              }}
              data-testid="okf-cell-text-input"
            />
            <div className={styles.cellPopoverFoot}>
              <button type="button" className={styles.ghostBtn} onClick={() => closeCellEditor(true)}>
                Cancel
              </button>
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={() => void commitCellValue(rec, activeEditor.colId, cellDraft)}
                data-testid="okf-cell-save"
              >
                Save
              </button>
            </div>
          </div>
        );
      })()}
      {activeEnrichInspect &&
        (() => {
          const rec = rows.find((r) => r.path === activeEnrichInspect.path);
          if (!rec) return null;
          const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
          const vh = typeof window !== "undefined" ? window.innerHeight : 800;
          const popW = Math.min(352, vw - 24);
          const left = Math.max(12, Math.min(activeEnrichInspect.rect.left, vw - popW - 12));
          const openAbove = activeEnrichInspect.rect.bottom + 270 > vh && activeEnrichInspect.rect.top > 240;
          const posStyle = openAbove
            ? { left, bottom: Math.max(12, vh - activeEnrichInspect.rect.top + 6), width: popW }
            : { left, top: Math.min(vh - 80, activeEnrichInspect.rect.bottom + 6), width: popW };
          return (
            <OkfEnrichDetailPopover
              popoverRef={enrichDetailPopoverRef}
              style={posStyle}
              column={enrich.column}
              rowTitle={rec.title}
              existingValue={getExistingEnrichValue(rec, enrich.column.targetKey)}
              cell={enrich.cells[rec.path]}
              writable={writable && Boolean(onEnrichRow)}
              saving={savingEnrichDetail}
              onSaveValue={
                writable && onQuickPatchCell
                  ? async (nextVal) => {
                      setSavingEnrichDetail(true);
                      try {
                        const ok = await onQuickPatchCell({
                          path: rec.path,
                          key: enrich.column.targetKey,
                          label: enrich.column.name,
                          value: nextVal,
                        });
                        if (ok) {
                          enrich.setCellValue(rec.path, nextVal);
                          setCellFeedback(
                            nextVal ? `Updated ${enrich.column.name}` : `Cleared ${enrich.column.name}`,
                          );
                          if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
                          feedbackTimerRef.current = window.setTimeout(() => setCellFeedback(null), 2600);
                        }
                        return ok;
                      } finally {
                        setSavingEnrichDetail(false);
                      }
                    }
                  : undefined
              }
              onRunRow={() => void enrich.runSingleRow(rec)}
              onOpenRecord={() => {
                closeEnrichInspect(false);
                onOpenRecord(rec.path);
              }}
              onClose={() => closeEnrichInspect(true)}
            />
          );
        })()}
      {rowContextMenu.state.record && (
        <ContextMenuPortal
          open={rowContextMenu.state.open}
          x={rowContextMenu.state.x}
          y={rowContextMenu.state.y}
          openKey={rowContextMenu.state.openKey}
          label={`Actions for ${rowContextMenu.state.record.title}`}
          menuTestId="okf-record-context-menu"
          returnFocusEl={rowContextMenu.state.returnFocusEl}
          onClose={rowContextMenu.close}
          items={buildRecordContextMenuItems({
            record: rowContextMenu.state.record,
            writable,
            onOpenRecord,
            onOpenFullPage,
            onQuickVerify,
            onEnrichRecord: onEnrichRow
              ? (targetRec) => {
                  if (!enrichOpen) onRequestOpenEnrich?.();
                  void enrich.runSingleRow(targetRec);
                }
              : undefined,
            onAskTinaRecord,
            onRequestDeprecate,
            onCopiedWikilink: (copiedTitle) => {
              setCellFeedback(`Copied [[${copiedTitle}]]`);
              if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
              feedbackTimerRef.current = window.setTimeout(() => setCellFeedback(null), 2400);
            },
          })}
        />
      )}
    </div>
  );
}
