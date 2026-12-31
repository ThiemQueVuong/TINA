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
import { WebIcon } from "../Icons";
import { safeExternalHttpUrl } from "../knowledgeFriendly";
import { ScrollArea } from "../../ui-kit/ScrollArea";
import { ScrollFade, useScrollFade } from "../../ui-kit/ScrollFade";
import {
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  OKF_COLUMNS,
  clampColumnWidth,
  computeTableSummary,
  formatRecordCellValue,
  getObjectDisplayMeta,
  getRecordMonogram,
  type OkfColumnId,
  type OkfObjectDef,
  type OkfRecord,
  type OkfSortField,
  type OkfSortSpec,
} from "./okfWorkspaceModel";
import styles from "./okfObjectWorkspace.module.css";

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CHECK_COL_WIDTH = 38;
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
  verifyingPath?: string | null;
  bulkBusy?: boolean;
  bulkStatusMessage?: string | null;
  onToggleSort: (field: OkfSortField) => void;
  onResizeColumn?: (colId: OkfColumnId, width: number) => void;
  onResetColumnWidth?: (colId: OkfColumnId) => void;
  onResetAllColumnWidths?: () => void;
  onOpenRecord: (path: string) => void;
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
}

function normalizeDomainHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "—") return null;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  return safeExternalHttpUrl(candidate);
}

function renderTrustCell(rec: OkfRecord) {
  const dotClass =
    rec.trustTier === "human-reviewed"
      ? styles.dotVerified
      : rec.trustTier === "machine-confirmed"
        ? styles.dotMachine
        : styles.dotUnverified;
  const label =
    rec.trustTier === "human-reviewed"
      ? "Human-reviewed"
      : rec.trustTier === "machine-confirmed"
        ? "Machine"
        : "Unverified";
  return (
    <span className={styles.statusToken} title={rec.verifiedBy ? `Verified by ${rec.verifiedBy}` : label}>
      <span className={`${styles.dot} ${dotClass}`} aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

function renderLifecycleCell(rec: OkfRecord) {
  if (rec.contested) {
    return (
      <span className={styles.statusToken}>
        <span className={`${styles.dot} ${styles.dotDanger}`} aria-hidden="true" />
        <span className={styles.staleText}>Contested</span>
      </span>
    );
  }
  if (rec.lifecycleStatus === "deprecated") {
    return (
      <span className={`${styles.statusToken} ${styles.tdMuted}`}>
        <span className={`${styles.dot} ${styles.dotDeprecated}`} aria-hidden="true" />
        <span>Deprecated</span>
      </span>
    );
  }
  if (rec.lifecycleStatus === "draft") {
    return (
      <span className={styles.statusToken}>
        <span className={`${styles.dot} ${styles.dotDraft}`} aria-hidden="true" />
        <span>Draft</span>
      </span>
    );
  }
  return (
    <span className={styles.statusToken}>
      <span className={`${styles.dot} ${styles.dotVerified}`} aria-hidden="true" />
      <span>Stable</span>
    </span>
  );
}

function renderNameLead(rec: OkfRecord) {
  if (rec.entityType === "person") {
    return (
      <span
        className={`${styles.nameLeadMonogram} ${styles.nameLeadPerson}`}
        aria-hidden="true"
        data-lead-shape="circle"
      >
        {getRecordMonogram(rec.title)}
      </span>
    );
  }
  if (rec.entityType === "company") {
    return (
      <span
        className={`${styles.nameLeadMonogram} ${styles.nameLeadCompany}`}
        aria-hidden="true"
        data-lead-shape="square"
      >
        {getRecordMonogram(rec.title)}
      </span>
    );
  }
  const meta = getObjectDisplayMeta(rec.entityType);
  return (
    <span className={styles.nameLeadIcon} aria-hidden="true">
      <WebIcon name={meta.icon} size={13} />
    </span>
  );
}

export function OkfObjectTable({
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
  verifyingPath = null,
  bulkBusy = false,
  bulkStatusMessage = null,
  onToggleSort,
  onResizeColumn,
  onResetColumnWidth,
  onResetAllColumnWidths,
  onOpenRecord,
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
}: OkfObjectTableProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const selectAllRef = useRef<HTMLInputElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const [confirmBulkDeprecate, setConfirmBulkDeprecate] = useState(false);
  const [draggingCol, setDraggingCol] = useState<OkfColumnId | null>(null);
  const [liveDragWidth, setLiveDragWidth] = useState<number | null>(null);
  const [activeEditor, setActiveEditor] = useState<{
    path: string;
    colId: OkfColumnId;
    rect: { top: number; bottom: number; left: number; width: number };
    triggerEl: HTMLButtonElement | null;
  } | null>(null);
  const [cellDraft, setCellDraft] = useState("");
  const [savingCellKey, setSavingCellKey] = useState<string | null>(null);
  const [cellFeedback, setCellFeedback] = useState<string | null>(null);
  const { progress, syncScrollFade } = useScrollFade(scrollRef, `${activeObject.id}:${rows.length}`);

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

  useEffect(() => {
    setActiveEditor(null);
    setCellDraft("");
  }, [activeObject.id]);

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
    if (activeEditor && activeEditor.path === rec.path && activeEditor.colId === colId) {
      closeCellEditor(false);
      return;
    }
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

  const visiblePaths = rows.map((r) => r.path);
  const selectedInView = visiblePaths.filter((p) => selectedPaths.has(p));
  const allSelected = visiblePaths.length > 0 && selectedInView.length === visiblePaths.length;
  const someSelected = selectedInView.length > 0 && !allSelected;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someSelected;
    }
  }, [someSelected]);

  useEffect(() => {
    setConfirmBulkDeprecate(false);
  }, [activeObject.id, selectedInView.length]);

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
    let sum = CHECK_COL_WIDTH;
    for (const colId of visibleColumns) {
      sum += draggingCol === colId && liveDragWidth !== null
        ? liveDragWidth
        : (typeof columnWidths?.[colId] === "number" && Number.isFinite(columnWidths[colId])
            ? clampColumnWidth(columnWidths[colId]!)
            : OKF_COLUMNS[colId].width);
    }
    return sum;
  }, [visibleColumns, columnWidths, draggingCol, liveDragWidth]);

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

  const handleRowKeyDown = (e: KeyboardEvent<HTMLTableRowElement>, path: string) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter") {
      e.preventDefault();
      onOpenRecord(path);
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

  if (rows.length === 0) {
    return (
      <div className={styles.emptyState} data-testid="okf-table-empty">
        <WebIcon name={activeObject.icon} size={22} />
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
            <WebIcon name="plus" size={14} />
            <span>New {activeObject.singular}</span>
          </button>
        ) : null}
      </div>
    );
  }

  const effectiveTotalInObject = typeof totalInObject === "number" ? totalInObject : rows.length;
  const isFilteredView = activeFilterCount > 0 || summary.total !== effectiveTotalInObject;

  return (
    <div className={styles.surfaceWrap}>
      {(selectedInView.length > 0 || bulkStatusMessage) && (
        <div className={styles.bulkBar} data-testid="okf-bulk-bar" role="region" aria-label="Selected record actions">
          <div className={styles.bulkMeta}>
            {selectedInView.length > 0 && <span>{selectedInView.length} selected</span>}
            {bulkStatusMessage && <span className={styles.bulkStatusNote}>{bulkStatusMessage}</span>}
          </div>
          {selectedInView.length > 0 && (
            <div className={styles.bulkActions}>
              {onBulkVerify && !confirmBulkDeprecate && (
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={!writable || bulkBusy || verifiableSelected.length === 0}
                  onClick={() => onBulkVerify(verifiableSelected)}
                  data-testid="okf-bulk-verify"
                >
                  <WebIcon name="check" size={13} />
                  <span>{bulkBusy ? "Updating…" : `Verify (${verifiableSelected.length})`}</span>
                </button>
              )}
              {onBulkDeprecate &&
                (confirmBulkDeprecate ? (
                  <>
                    <button
                      type="button"
                      className={styles.dangerBtn}
                      disabled={!writable || bulkBusy || deprecatableSelected.length === 0}
                      onClick={() => {
                        setConfirmBulkDeprecate(false);
                        onBulkDeprecate(deprecatableSelected);
                      }}
                      data-testid="okf-bulk-confirm-deprecate"
                    >
                      <span>{bulkBusy ? "Updating…" : `Confirm deprecate (${deprecatableSelected.length})`}</span>
                    </button>
                    <button
                      type="button"
                      className={styles.ghostBtn}
                      disabled={bulkBusy}
                      onClick={() => setConfirmBulkDeprecate(false)}
                      data-testid="okf-bulk-cancel-deprecate"
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className={styles.ghostBtn}
                    disabled={!writable || bulkBusy || deprecatableSelected.length === 0}
                    onClick={() => setConfirmBulkDeprecate(true)}
                    data-testid="okf-bulk-deprecate"
                  >
                    <span>Deprecate ({deprecatableSelected.length})</span>
                  </button>
                ))}
              {!confirmBulkDeprecate && (
                <button
                  type="button"
                  className={styles.ghostBtn}
                  onClick={onClearSelection}
                  data-testid="okf-bulk-clear"
                >
                  Clear
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <ScrollArea
        orientation="both"
        className={styles.surfaceWrap}
        viewportRef={scrollRef}
        viewportClassName={styles.tableScroll}
        overlaySlot={<ScrollFade progress={progress} className={styles.tableScrollFade} />}
        onScroll={() => {
          syncScrollFade();
          if (activeEditor) closeCellEditor(false);
        }}
      >
        <table
            className={styles.table}
            style={{ width: "100%", minWidth: totalTableWidth }}
            data-bulk={selectedInView.length > 0 ? "true" : undefined}
            data-testid="okf-object-table"
          >
            <colgroup>
              <col style={{ width: CHECK_COL_WIDTH }} />
              {visibleColumns.map((colId) => {
                const isFluidName = colId === "name" && !hasCustomNameWidth && draggingCol !== "name";
                return (
                  <col
                    key={colId}
                    style={isFluidName ? undefined : { width: getColWidth(colId) }}
                    data-col-fluid={isFluidName ? "true" : undefined}
                  />
                );
              })}
            </colgroup>
            <thead>
              <tr>
                <th scope="col" className={`${styles.th} ${styles.thStickyCheck}`}>
                  <input
                    ref={selectAllRef}
                    type="checkbox"
                    className={styles.checkbox}
                    checked={allSelected}
                    onChange={() => onToggleSelectAll(visiblePaths)}
                    aria-label="Select all visible records"
                    data-testid="okf-select-all"
                  />
                </th>
                {visibleColumns.map((colId) => {
                  const col = OKF_COLUMNS[colId];
                  const colWidth = getColWidth(colId);
                  const isFluidName = colId === "name" && !hasCustomNameWidth && draggingCol !== "name";
                  const isSorted = col.sortable && sort.field === col.sortable;
                  return (
                    <th
                      key={colId}
                      scope="col"
                      style={isFluidName ? { minWidth: colWidth } : { width: colWidth, minWidth: colWidth }}
                      className={`${styles.th} ${col.sticky ? styles.thStickyName : ""} ${col.align === "right" ? styles.thAlignRight : ""}`}
                      aria-sort={isSorted ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
                    >
                      {col.sortable ? (
                        <button
                          type="button"
                          className={styles.thSortBtn}
                          onClick={() => onToggleSort(col.sortable!)}
                          data-testid={`okf-col-sort-${colId}`}
                        >
                          <span>{col.label}</span>
                          {isSorted && (
                            <WebIcon name={sort.dir === "asc" ? "chevronUp" : "chevronDown"} size={12} />
                          )}
                        </button>
                      ) : (
                        col.label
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
                })}
              </tr>
            </thead>
            <tbody>
              {rows.map((rec) => {
                const isSelected = selectedPaths.has(rec.path);
                const isActive = activeRecordPath === rec.path;
                return (
                  <tr
                    key={rec.path}
                    tabIndex={0}
                    data-okf-nav-item="row"
                    className={`${styles.tr} ${isSelected ? styles.trSelected : ""} ${isActive ? styles.trActive : ""}`}
                    onClick={() => onOpenRecord(rec.path)}
                    onKeyDown={(e) => handleRowKeyDown(e, rec.path)}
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
                    {visibleColumns.map((colId) => {
                      if (colId === "name") {
                        const canQuickVerify =
                          Boolean(onQuickVerify) &&
                          writable &&
                          rec.lifecycleStatus !== "deprecated" &&
                          (rec.trustTier !== "human-reviewed" ||
                            rec.contested ||
                            rec.stale ||
                            rec.verifiedBeforeLastChange);
                        const isVerifying = verifyingPath === rec.path;
                        return (
                          <td key={colId} className={`${styles.td} ${styles.tdStickyName}`}>
                            <div className={styles.nameCellInner}>
                              {renderNameLead(rec)}
                              <span
                                className={`${styles.nameCellTitle} ${rec.lifecycleStatus === "deprecated" ? styles.nameCellDeprecated : ""}`}
                                title={rec.title}
                              >
                                {rec.title}
                              </span>
                              <span className={`${styles.nameRowActions} ${isVerifying ? styles.nameRowActionsVisible : ""}`}>
                                {canQuickVerify && (
                                  <button
                                    type="button"
                                    className={styles.rowQuickVerifyBtn}
                                    disabled={isVerifying}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onQuickVerify?.(rec.path);
                                    }}
                                    aria-label={`Verify ${rec.title}`}
                                    data-testid={`okf-row-verify-${rec.path}`}
                                  >
                                    <WebIcon name="check" size={11} />
                                    <span>{isVerifying ? "Verifying…" : "Verify"}</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className={styles.openRowBtn}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onOpenRecord(rec.path);
                                  }}
                                  aria-label={`Open ${rec.title}`}
                                >
                                  Open
                                </button>
                              </span>
                            </div>
                          </td>
                        );
                      }
                      if (colId === "trust") {
                        const canEditTrust =
                          writable &&
                          rec.lifecycleStatus !== "deprecated" &&
                          Boolean(onQuickVerify || onRequestDeprecate);
                        const isOpen = activeEditor?.path === rec.path && activeEditor.colId === "trust";
                        const isBusy = verifyingPath === rec.path;
                        return (
                          <td key={colId} className={styles.td}>
                            {canEditTrust ? (
                              <button
                                type="button"
                                className={`${styles.cellEditBtn} ${isOpen ? styles.cellEditBtnActive : ""}`}
                                aria-haspopup="dialog"
                                aria-expanded={isOpen}
                                disabled={isBusy}
                                onClick={(e) => openCellEditor(e, rec, "trust")}
                                data-testid={`okf-cell-edit-trust-${rec.path}`}
                              >
                                {isBusy ? <span className={styles.cellSavingText}>Verifying…</span> : renderTrustCell(rec)}
                              </button>
                            ) : (
                              renderTrustCell(rec)
                            )}
                          </td>
                        );
                      }
                      if (colId === "lifecycle") {
                        return <td key={colId} className={styles.td}>{renderLifecycleCell(rec)}</td>;
                      }
                      if (colId === "stale_after") {
                        const isOpen = activeEditor?.path === rec.path && activeEditor.colId === "stale_after";
                        const isSaving = savingCellKey === `${rec.path}:stale_after`;
                        const labelText = isSaving
                          ? "Saving…"
                          : rec.staleMalformed
                            ? "Invalid date"
                            : rec.staleAfter
                              ? (rec.stale ? `${rec.staleAfter} · overdue` : rec.staleAfter)
                              : "—";
                        return (
                          <td
                            key={colId}
                            className={`${styles.td} ${styles.tdTabular} ${rec.stale || rec.staleMalformed ? styles.staleText : rec.staleAfter ? "" : styles.tdMuted}`}
                            title={rec.staleMalformed && rec.staleAfter ? `Malformed stale_after: ${rec.staleAfter}` : undefined}
                          >
                            {writable && onQuickPatchCell ? (
                              <button
                                type="button"
                                className={`${styles.cellEditBtn} ${styles.tdTabular} ${isOpen ? styles.cellEditBtnActive : ""}`}
                                aria-haspopup="dialog"
                                aria-expanded={isOpen}
                                aria-label={`Edit review date for ${rec.title}`}
                                disabled={isSaving}
                                onClick={(e) => openCellEditor(e, rec, "stale_after")}
                                data-testid={`okf-cell-edit-stale_after-${rec.path}`}
                              >
                                <span className={isSaving ? styles.cellSavingText : undefined}>{labelText}</span>
                              </button>
                            ) : (
                              labelText
                            )}
                          </td>
                        );
                      }
                      if (colId === "sources") {
                        return (
                          <td
                            key={colId}
                            className={`${styles.td} ${styles.tdTabular} ${styles.tdAlignRight} ${rec.sourcesCount === 0 ? styles.tdMuted : ""}`}
                          >
                            {rec.sourcesCount}
                          </td>
                        );
                      }
                      if (colId === "tags") {
                        return (
                          <td key={colId} className={styles.td}>
                            {rec.tags.length > 0 ? (
                              <span className={styles.tagRow}>
                                {rec.tags.slice(0, 3).map((tag) => (
                                  <span key={tag} className={styles.tagItem}>{tag}</span>
                                ))}
                              </span>
                            ) : (
                              <span className={styles.tdMuted}>—</span>
                            )}
                          </td>
                        );
                      }
                      if (colId === "domain") {
                        const rawDomain = formatRecordCellValue(rec, colId);
                        const href = normalizeDomainHref(rawDomain);
                        return (
                          <td key={colId} className={`${styles.td} ${rawDomain === "—" ? styles.tdMuted : ""}`}>
                            {href ? (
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
                                <WebIcon name="externalLink" size={11} className={styles.cellLinkIcon} />
                              </a>
                            ) : (
                              rawDomain
                            )}
                          </td>
                        );
                      }
                      if (colId === "email") {
                        const rawEmail = formatRecordCellValue(rec, colId);
                        const isValidEmail = SIMPLE_EMAIL_RE.test(rawEmail);
                        return (
                          <td key={colId} className={`${styles.td} ${rawEmail === "—" ? styles.tdMuted : ""}`}>
                            {isValidEmail ? (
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
                            )}
                          </td>
                        );
                      }
                      const rawVal = formatRecordCellValue(rec, colId);
                      const isTabular = colId === "updated" || colId === "date" || colId === "due";
                      const inlineSpec = INLINE_CELL_SPECS[colId];
                      if (inlineSpec && writable && onQuickPatchCell) {
                        const isOpen = activeEditor?.path === rec.path && activeEditor.colId === colId;
                        const isSaving = savingCellKey === `${rec.path}:${colId}`;
                        return (
                          <td
                            key={colId}
                            className={`${styles.td} ${isTabular ? styles.tdTabular : ""} ${rawVal === "—" ? styles.tdMuted : ""}`}
                            title={rawVal !== "—" ? rawVal : undefined}
                          >
                            <button
                              type="button"
                              className={`${styles.cellEditBtn} ${isTabular ? styles.tdTabular : ""} ${isOpen ? styles.cellEditBtnActive : ""}`}
                              aria-haspopup="dialog"
                              aria-expanded={isOpen}
                              aria-label={`Edit ${inlineSpec.label} for ${rec.title}`}
                              disabled={isSaving}
                              onClick={(e) => openCellEditor(e, rec, colId)}
                              data-testid={`okf-cell-edit-${colId}-${rec.path}`}
                            >
                              <span className={isSaving ? styles.cellSavingText : styles.cellEditValue}>
                                {isSaving ? "Saving…" : rawVal}
                              </span>
                            </button>
                          </td>
                        );
                      }
                      return (
                        <td
                          key={colId}
                          className={`${styles.td} ${isTabular ? styles.tdTabular : ""} ${rawVal === "—" ? styles.tdMuted : ""}`}
                          title={rawVal !== "—" ? rawVal : undefined}
                        >
                          {rawVal}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}

              {onCreateNew && writable && (
                <tr className={styles.quickAddRow}>
                  <td colSpan={visibleColumns.length + 1} className={styles.quickAddCell}>
                    <button
                      type="button"
                      className={styles.quickAddBtn}
                      onClick={() => onCreateNew(activeObject)}
                      data-testid="okf-table-quick-add"
                    >
                      <WebIcon name="plus" size={13} />
                      <span>New {activeObject.singular}</span>
                    </button>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
      </ScrollArea>

      <footer className={styles.tableFooter} data-testid="okf-table-footer" aria-label="Table summary">
        <div className={styles.tableFooterStats}>
          <span>
            {summary.total} {summary.total === 1 ? "record" : "records"}
          </span>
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
        </div>

        <div className={styles.tableFooterActions}>
          {cellFeedback ? (
            <span className={styles.cellFooterFeedback} role="status" data-testid="okf-cell-feedback">
              {cellFeedback}
            </span>
          ) : (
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
          {isFilteredView && <span>Filtered from {effectiveTotalInObject}</span>}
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
                  <WebIcon name="check" size={13} />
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
                      {selected && <WebIcon name="check" size={13} />}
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
    </div>
  );
}
