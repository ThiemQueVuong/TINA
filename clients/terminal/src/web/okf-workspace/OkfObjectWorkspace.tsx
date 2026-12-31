"use client";
/** OkfObjectWorkspace — Composable Twenty-style OKF v0.3 Object Workspace shell uniting
 *  OkfObjectSidebar, OkfViewToolbar, OkfObjectTable, OkfObjectBoard, and slots for
 *  Memory Inbox and the Slide-over Record Drawer (wired in Phase 3). */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { WorkspaceOkfStatus } from "../../surfaces/workspaceApi";
import { OkfObjectBoard } from "./OkfObjectBoard";
import { OkfObjectSidebar } from "./OkfObjectSidebar";
import { OkfObjectTable } from "./OkfObjectTable";
import { OkfViewToolbar } from "./OkfViewToolbar";
import {
  EMPTY_OKF_FILTERS,
  buildOkfObjectCatalog,
  buildOkfWorkspaceRecords,
  clampColumnWidth,
  collectTagsForObject,
  countRecordsBySavedView,
  filterAndSortRecords,
  getSavedViewsForObject,
  readOkfWorkspacePrefs,
  writeOkfWorkspacePrefs,
  type OkfColumnId,
  type OkfFilterState,
  type OkfObjectDef,
  type OkfObjectId,
  type OkfSavedView,
  type OkfSortField,
  type OkfSortSpec,
  type OkfViewLayout,
} from "./okfWorkspaceModel";
import styles from "./okfObjectWorkspace.module.css";

export interface OkfObjectWorkspaceProps {
  workspaceKey: string;
  okfStatus: WorkspaceOkfStatus | null;
  workspaceFiles: readonly string[];
  titleOverrides?: Readonly<Record<string, string>>;
  writable: boolean;
  activeRecordPath: string | null;
  activeMode?: "objects" | "graph" | "sync";
  initialObjectId?: OkfObjectId;
  memoryTopicCount?: number;
  healthIssueCount?: number;
  devView?: boolean;
  compactDrawer?: boolean;
  bulkBusy?: boolean;
  bulkStatusMessage?: string | null;
  verifyingPath?: string | null;
  sidebarHeaderSlot?: ReactNode;
  upgradeBannerSlot?: ReactNode;
  alertBannerSlot?: ReactNode;
  toolbarExtraActionsSlot?: ReactNode;
  memoryInboxSlot?: ReactNode;
  renderMemoryInbox?: (opts: {
    onOpenMobileSidebar: () => void;
    onSelectObject: (objectId: OkfObjectId) => void;
  }) => ReactNode;
  drawerSlot?: ReactNode;
  renderDrawer?: (nav: {
    prevPath: string | null;
    nextPath: string | null;
    index: number;
    total: number;
  }) => ReactNode;
  onOpenRecord: (path: string) => void;
  onCreateNew?: (objectDef: OkfObjectDef) => void;
  onBulkVerify?: (paths: readonly string[]) => void | Promise<void>;
  onBulkDeprecate?: (paths: readonly string[]) => void | Promise<void>;
  onQuickVerify?: (path: string) => void;
  onRequestDeprecate?: (path: string) => void;
  onSetDraftStatus?: (path: string) => void;
  onOpenGraph?: () => void;
  onOpenSync?: () => void;
  onToggleDevView?: (next: boolean) => void;
  onObjectChange?: (objectId: OkfObjectId) => void;
}

function sanitizeColumnWidths(
  raw: Partial<Record<OkfColumnId, number>> | undefined,
): Partial<Record<OkfColumnId, number>> {
  if (!raw || typeof raw !== "object") return {};
  const next: Partial<Record<OkfColumnId, number>> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      next[k as OkfColumnId] = clampColumnWidth(v);
    }
  }
  return next;
}

export function OkfObjectWorkspace({
  workspaceKey,
  okfStatus,
  workspaceFiles,
  titleOverrides,
  writable,
  activeRecordPath,
  activeMode = "objects",
  initialObjectId = "all",
  memoryTopicCount = 0,
  healthIssueCount = 0,
  devView = false,
  compactDrawer = false,
  bulkBusy = false,
  bulkStatusMessage = null,
  verifyingPath = null,
  sidebarHeaderSlot,
  upgradeBannerSlot,
  alertBannerSlot,
  toolbarExtraActionsSlot,
  memoryInboxSlot,
  renderMemoryInbox,
  drawerSlot,
  renderDrawer,
  onOpenRecord,
  onCreateNew,
  onBulkVerify,
  onBulkDeprecate,
  onQuickVerify,
  onRequestDeprecate,
  onSetDraftStatus,
  onOpenGraph,
  onOpenSync,
  onToggleDevView,
  onObjectChange,
}: OkfObjectWorkspaceProps) {
  const initialPrefs = useMemo(() => readOkfWorkspacePrefs(initialObjectId), [initialObjectId]);
  const [activeObjectId, setActiveObjectId] = useState<OkfObjectId>(initialObjectId);
  const [activeViewId, setActiveViewId] = useState<string>(() => initialPrefs.viewId ?? "all-table");
  const [layout, setLayout] = useState<OkfViewLayout>(() => initialPrefs.layout ?? "table");
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<OkfFilterState>(EMPTY_OKF_FILTERS);
  const [sort, setSort] = useState<OkfSortSpec>(() => initialPrefs.sort ?? { field: "updated", dir: "desc" });
  const [customColumns, setCustomColumns] = useState<OkfColumnId[] | null>(() =>
    Array.isArray(initialPrefs.visibleColumns) && initialPrefs.visibleColumns.length > 0
      ? initialPrefs.visibleColumns
      : null,
  );
  const [columnWidths, setColumnWidths] = useState<Partial<Record<OkfColumnId, number>>>(() =>
    sanitizeColumnWidths(initialPrefs.columnWidths),
  );
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const lastTriggerRef = useRef<HTMLElement | null>(null);
  const prevRecordPathRef = useRef<string | null>(activeRecordPath);

  const handleOpenRecordWithFocus = useCallback(
    (path: string) => {
      if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
        lastTriggerRef.current = document.activeElement;
      }
      onOpenRecord(path);
    },
    [onOpenRecord],
  );

  // Restore keyboard focus to the row/card that opened the Record Drawer when it closes
  useEffect(() => {
    if (prevRecordPathRef.current && !activeRecordPath) {
      const target = lastTriggerRef.current;
      if (target && target.isConnected) {
        target.focus();
      }
      lastTriggerRef.current = null;
    }
    prevRecordPathRef.current = activeRecordPath;
  }, [activeRecordPath]);

  const records = useMemo(
    () => buildOkfWorkspaceRecords(okfStatus, workspaceFiles, titleOverrides),
    [okfStatus, workspaceFiles, titleOverrides],
  );

  const catalog = useMemo(() => buildOkfObjectCatalog(records), [records]);

  const activeObject = useMemo(
    () => catalog.objects.find((o) => o.id === activeObjectId) ?? catalog.objects[0],
    [catalog.objects, activeObjectId],
  );

  const savedViews = useMemo(() => getSavedViewsForObject(activeObject), [activeObject]);
  const viewCounts = useMemo(
    () => countRecordsBySavedView(records, activeObject.id, savedViews),
    [records, activeObject.id, savedViews],
  );

  // Hydrate Saved View filters when mount-time persisted viewId matches a known Saved View
  const hydratedInitialViewRef = useRef(false);
  useEffect(() => {
    if (hydratedInitialViewRef.current) return;
    hydratedInitialViewRef.current = true;
    const matched = savedViews.find((v) => v.id === activeViewId);
    if (matched) {
      setFilters(matched.filters);
      if (!initialPrefs.layout) setLayout(matched.layout);
      if (!initialPrefs.sort) setSort(matched.sort);
    } else if (savedViews[0]) {
      setActiveViewId(savedViews[0].id);
      setFilters(savedViews[0].filters);
      if (!initialPrefs.layout) setLayout(savedViews[0].layout);
      if (!initialPrefs.sort) setSort(savedViews[0].sort);
    }
  }, [activeViewId, initialPrefs.layout, initialPrefs.sort, savedViews]);

  // Restore saved preferences when switching Objects
  const applyObjectSelection = useCallback(
    (nextId: OkfObjectId) => {
      const nextObj = catalog.objects.find((o) => o.id === nextId) ?? catalog.objects[0];
      const resolvedId = nextObj.id;
      setActiveObjectId(resolvedId);
      setSelectedPaths(new Set());
      setQuery("");
      setMobileSidebarOpen(false);
      onObjectChange?.(resolvedId);

      const views = getSavedViewsForObject(nextObj);
      const prefs = readOkfWorkspacePrefs(resolvedId);
      const preferredView = views.find((v) => v.id === prefs.viewId) ?? views[0];

      setActiveViewId(preferredView.id);
      setLayout(prefs.layout ?? preferredView.layout);
      setFilters(preferredView.filters);
      setSort(prefs.sort ?? preferredView.sort);
      setCustomColumns(
        Array.isArray(prefs.visibleColumns) && prefs.visibleColumns.length > 0
          ? prefs.visibleColumns
          : null,
      );
      setColumnWidths(sanitizeColumnWidths(prefs.columnWidths));
    },
    [catalog.objects, onObjectChange],
  );

  // Reset activeObjectId cleanly if a custom Object no longer exists in the newly selected workspace
  // (wait until records hydrate so remounting during tree load does not prematurely drop a custom Object).
  useEffect(() => {
    if (records.length > 0 && !catalog.objects.some((o) => o.id === activeObjectId)) {
      applyObjectSelection("all");
    }
  }, [records.length, catalog.objects, activeObjectId, applyObjectSelection]);

  // Clear stale selection and close mobile sidebar whenever workspace changes
  useEffect(() => {
    setSelectedPaths(new Set());
    setMobileSidebarOpen(false);
  }, [workspaceKey]);

  // Close mobile sidebar overlay on Escape
  useEffect(() => {
    if (!mobileSidebarOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileSidebarOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [mobileSidebarOpen]);

  const persistPrefs = useCallback(
    (patch: {
      viewId?: string;
      layout?: OkfViewLayout;
      visibleColumns?: OkfColumnId[] | null;
      columnWidths?: Partial<Record<OkfColumnId, number>>;
      sort?: OkfSortSpec;
    }) => {
      const nextCols = patch.visibleColumns !== undefined ? patch.visibleColumns : customColumns;
      const nextWidths = patch.columnWidths !== undefined ? patch.columnWidths : columnWidths;
      writeOkfWorkspacePrefs(activeObject.id, {
        viewId: patch.viewId ?? activeViewId,
        layout: patch.layout ?? layout,
        ...(nextCols ? { visibleColumns: nextCols } : {}),
        ...(Object.keys(nextWidths).length > 0 ? { columnWidths: nextWidths } : {}),
        sort: patch.sort ?? sort,
      });
    },
    [activeObject.id, activeViewId, customColumns, columnWidths, layout, sort],
  );

  const filtered = useMemo(
    () => filterAndSortRecords(records, { objectId: activeObject.id, query, filters, sort }),
    [records, activeObject.id, query, filters, sort],
  );

  // Prune any selected paths that are no longer visible in the active filtered result
  useEffect(() => {
    const visible = new Set(filtered.rows.map((r) => r.path));
    setSelectedPaths((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const p of prev) {
        if (visible.has(p)) next.add(p);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [filtered.rows]);

  const availableTags = useMemo(
    () => collectTagsForObject(records, activeObject.id),
    [records, activeObject.id],
  );

  const visibleColumns = useMemo(() => {
    const allowed = new Set(activeObject.availableColumns);
    const source = customColumns ?? activeObject.defaultColumns;
    const filteredCols = source.filter((c) => c === "name" || allowed.has(c));
    if (!filteredCols.includes("name")) filteredCols.unshift("name");
    return filteredCols;
  }, [activeObject.availableColumns, activeObject.defaultColumns, customColumns]);

  const handleSelectView = (view: OkfSavedView) => {
    setActiveViewId(view.id);
    setLayout(view.layout);
    setFilters(view.filters);
    setSort(view.sort);
    setSelectedPaths(new Set());
    persistPrefs({ viewId: view.id, layout: view.layout, sort: view.sort });
  };

  const handleChangeLayout = (nextLayout: OkfViewLayout) => {
    setLayout(nextLayout);
    persistPrefs({ layout: nextLayout });
  };

  const handleToggleSort = (field: OkfSortField) => {
    const nextSort: OkfSortSpec =
      sort.field === field
        ? { field, dir: sort.dir === "asc" ? "desc" : "asc" }
        : { field, dir: field === "name" || field === "stale_after" ? "asc" : "desc" };
    setSort(nextSort);
    persistPrefs({ sort: nextSort });
  };

  const handleChangeSort = (nextSort: OkfSortSpec) => {
    setSort(nextSort);
    persistPrefs({ sort: nextSort });
  };

  const handleToggleColumn = (colId: OkfColumnId) => {
    if (colId === "name") return;
    const current = new Set(visibleColumns);
    if (current.has(colId)) {
      current.delete(colId);
    } else {
      current.add(colId);
    }
    const ordered = activeObject.availableColumns.filter((c) => c === "name" || current.has(c));
    setCustomColumns(ordered);
    persistPrefs({ visibleColumns: ordered });
  };

  const handleResetColumns = () => {
    setCustomColumns(null);
    setColumnWidths({});
    persistPrefs({ visibleColumns: null, columnWidths: {} });
  };

  const handleResizeColumn = (colId: OkfColumnId, width: number) => {
    const clamped = clampColumnWidth(width);
    const nextWidths = { ...columnWidths, [colId]: clamped };
    setColumnWidths(nextWidths);
    persistPrefs({ columnWidths: nextWidths });
  };

  const handleResetColumnWidth = (colId: OkfColumnId) => {
    if (!(colId in columnWidths)) return;
    const nextWidths = { ...columnWidths };
    delete nextWidths[colId];
    setColumnWidths(nextWidths);
    persistPrefs({ columnWidths: nextWidths });
  };

  const handleResetAllColumnWidths = () => {
    setColumnWidths({});
    persistPrefs({ columnWidths: {} });
  };

  const handleResetFilters = () => {
    setQuery("");
    setFilters(EMPTY_OKF_FILTERS);
  };

  const handleToggleSelect = (path: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const handleToggleSelectAll = (paths: readonly string[]) => {
    setSelectedPaths((prev) => {
      const allPresent = paths.length > 0 && paths.every((p) => prev.has(p));
      if (allPresent) return new Set();
      return new Set(paths);
    });
  };

  const drawerNav = useMemo(() => {
    const total = filtered.rows.length;
    if (!activeRecordPath || total === 0) {
      return { prevPath: null, nextPath: null, index: -1, total };
    }
    const index = filtered.rows.findIndex((r) => r.path === activeRecordPath);
    if (index < 0) {
      return { prevPath: null, nextPath: null, index: -1, total };
    }
    return {
      prevPath: index > 0 ? filtered.rows[index - 1].path : null,
      nextPath: index < total - 1 ? filtered.rows[index + 1].path : null,
      index,
      total,
    };
  }, [filtered.rows, activeRecordPath]);

  const handleBulkVerify = onBulkVerify
    ? (paths: readonly string[]) => {
        const res = onBulkVerify(paths);
        if (res && typeof (res as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(res).finally(() => setSelectedPaths(new Set()));
        }
      }
    : undefined;

  const handleBulkDeprecate = onBulkDeprecate
    ? (paths: readonly string[]) => {
        const res = onBulkDeprecate(paths);
        if (res && typeof (res as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(res).finally(() => setSelectedPaths(new Set()));
        }
      }
    : undefined;

  return (
    <div
      className={`${styles.workspace} ${compactDrawer ? styles.workspaceCompactDrawer : ""}`}
      data-testid="okf-object-workspace"
    >
      {mobileSidebarOpen && (
        <div
          className={styles.mobileScrim}
          onClick={() => setMobileSidebarOpen(false)}
          aria-hidden="true"
        />
      )}
      <OkfObjectSidebar
        headerSlot={sidebarHeaderSlot}
        objects={catalog.objects}
        counts={catalog.counts}
        activeObjectId={activeObject.id}
        activeMode={activeMode}
        memoryTopicCount={memoryTopicCount}
        healthIssueCount={healthIssueCount}
        devView={devView}
        mobileOpen={mobileSidebarOpen}
        onSelectObject={applyObjectSelection}
        onCloseMobile={() => setMobileSidebarOpen(false)}
        onOpenGraph={onOpenGraph}
        onOpenSync={onOpenSync}
        onToggleDevView={onToggleDevView}
      />

      <section className={styles.main} aria-label={`${activeObject.label} workspace`}>
        {alertBannerSlot}
        {upgradeBannerSlot}
        {activeObject.id === "memory" ? (
          (renderMemoryInbox
            ? renderMemoryInbox({
                onOpenMobileSidebar: () => setMobileSidebarOpen(true),
                onSelectObject: applyObjectSelection,
              })
            : memoryInboxSlot) ?? (
            <div className={styles.emptyState} data-testid="okf-memory-placeholder">
              <h3 className={styles.emptyTitle}>Memory Inbox</h3>
              <p className={styles.emptyCopy}>
                Strands long-term memories awaiting promotion into OKF v0.3 appear here.
              </p>
            </div>
          )
        ) : (
          <>
            <OkfViewToolbar
              activeObject={activeObject}
              savedViews={savedViews}
              viewCounts={viewCounts}
              activeViewId={activeViewId}
              layout={layout}
              query={query}
              filters={filters}
              sort={sort}
              availableTags={availableTags}
              visibleColumns={visibleColumns}
              matchedCount={filtered.matchedCount}
              totalInObject={filtered.totalInObject}
              activeFilterCount={filtered.activeFilterCount}
              writable={writable}
              extraActionsSlot={toolbarExtraActionsSlot}
              onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
              onSelectView={handleSelectView}
              onChangeLayout={handleChangeLayout}
              onChangeQuery={setQuery}
              onChangeFilters={setFilters}
              onResetFilters={handleResetFilters}
              onChangeSort={handleChangeSort}
              onToggleColumn={handleToggleColumn}
              onResetColumns={handleResetColumns}
              onCreateNew={onCreateNew}
            />

            {layout === "board" ? (
              <OkfObjectBoard
                activeObject={activeObject}
                rows={filtered.rows}
                totalInObject={filtered.totalInObject}
                activeRecordPath={activeRecordPath}
                activeFilterCount={filtered.activeFilterCount}
                writable={writable}
                verifyingPath={verifyingPath}
                onOpenRecord={handleOpenRecordWithFocus}
                onQuickVerify={onQuickVerify}
                onRequestDeprecate={onRequestDeprecate}
                onSetDraftStatus={onSetDraftStatus}
                onResetFilters={handleResetFilters}
                onCreateNew={onCreateNew}
              />
            ) : (
              <OkfObjectTable
                activeObject={activeObject}
                rows={filtered.rows}
                totalInObject={filtered.totalInObject}
                visibleColumns={visibleColumns}
                columnWidths={columnWidths}
                sort={sort}
                activeRecordPath={activeRecordPath}
                selectedPaths={selectedPaths}
                activeFilterCount={filtered.activeFilterCount}
                writable={writable}
                bulkBusy={bulkBusy}
                bulkStatusMessage={bulkStatusMessage}
                onToggleSort={handleToggleSort}
                onResizeColumn={handleResizeColumn}
                onResetColumnWidth={handleResetColumnWidth}
                onResetAllColumnWidths={handleResetAllColumnWidths}
                onOpenRecord={handleOpenRecordWithFocus}
                onToggleSelect={handleToggleSelect}
                onToggleSelectAll={handleToggleSelectAll}
                onClearSelection={() => setSelectedPaths(new Set())}
                onResetFilters={handleResetFilters}
                onCreateNew={onCreateNew}
                onBulkVerify={handleBulkVerify}
                onBulkDeprecate={handleBulkDeprecate}
              />
            )}
          </>
        )}
      </section>

      {renderDrawer ? renderDrawer(drawerNav) : drawerSlot}
    </div>
  );
}
