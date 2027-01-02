"use client";
/** OkfObjectWorkspace — Composable Twenty-style OKF v0.3 Object Workspace shell uniting
 *  OkfObjectSidebar, OkfViewToolbar, OkfObjectTable, OkfObjectBoard, and slots for
 *  Memory Inbox and the Slide-over Record Drawer (wired in Phase 3). */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { WorkspaceOkfStatus } from "../../surfaces/workspaceApi";
import { OkfEntityPreviewProvider } from "./OkfHoverCard";
import { OkfObjectBoard } from "./OkfObjectBoard";
import { OkfObjectSidebar } from "./OkfObjectSidebar";
import { OkfObjectTable, type OkfCellPatch } from "./OkfObjectTable";
import type { OkfEnrichRowFn } from "./okfEnrichColumn";
import { OkfResizeHandle, readOkfSplitShare, useResizablePanel, writeOkfSplitShare } from "./OkfResizeHandle";
import { OkfViewToolbar } from "./OkfViewToolbar";
import { ResizablePanel, ResizablePanels } from "../../ui-kit/arc/resizable-panels";
import {
  EMPTY_OKF_FILTERS,
  buildOkfObjectCatalog,
  buildOkfWorkspaceRecords,
  clampColumnWidth,
  collectTagsForObject,
  countRecordsBySavedView,
  doesCustomViewMatchState,
  filterAndSortRecords,
  getSavedViewsForObject,
  makeCustomSavedViewId,
  readOkfCustomViews,
  readOkfWorkspacePrefs,
  writeOkfCustomViews,
  writeOkfWorkspacePrefs,
  type OkfColumnId,
  type OkfFilterState,
  type OkfMeetingPlatformRef,
  type OkfObjectDef,
  type OkfObjectId,
  type OkfRecord,
  type OkfSavedView,
  type OkfSortField,
  type OkfSortSpec,
  type OkfViewLayout,
} from "./okfWorkspaceModel";
import styles from "./okfObjectWorkspace.module.css";

export interface OkfObjectWorkspaceProps {
  workspaceKey: string;
  slug?: string;
  cacheVersion?: number;
  okfStatus: WorkspaceOkfStatus | null;
  workspaceFiles: readonly string[];
  titleOverrides?: Readonly<Record<string, string>>;
  meetingLookup?: ReadonlyMap<string, OkfMeetingPlatformRef> | null;
  writable: boolean;
  activeRecordPath: string | null;
  activeMode?: "objects" | "graph" | "sync" | "document";
  initialObjectId?: OkfObjectId;
  memoryTopicCount?: number;
  healthIssueCount?: number;
  devView?: boolean;
  compactDrawer?: boolean;
  drawerEditing?: boolean;
  bulkBusy?: boolean;
  bulkStatusMessage?: string | null;
  verifyingPath?: string | null;
  isLoading?: boolean;
  sidebarHeaderSlot?: ReactNode;
  upgradeBannerSlot?: ReactNode;
  alertBannerSlot?: ReactNode;
  toolbarExtraActionsSlot?: ReactNode;
  memoryInboxSlot?: ReactNode;
  renderMemoryInbox?: (opts: {
    onOpenMobileSidebar: () => void;
    onSelectObject: (objectId: OkfObjectId) => void;
  }) => ReactNode;
  renderGraph?: (opts: { onOpenMobileSidebar: () => void }) => ReactNode;
  renderSync?: (opts: { onOpenMobileSidebar: () => void }) => ReactNode;
  renderDocument?: (opts: {
    onOpenMobileSidebar: () => void;
    onSelectObject: (objectId: OkfObjectId) => void;
    activeObject: OkfObjectDef;
  }) => ReactNode;
  drawerSlot?: ReactNode;
  renderDrawer?: (nav: {
    prevPath: string | null;
    nextPath: string | null;
    index: number;
    total: number;
    availableTags: readonly string[];
    records: readonly OkfRecord[];
  }) => ReactNode;
  onOpenRecord: (path: string) => void;
  onOpenFullPage?: (path: string) => void;
  onAskTinaRecord?: (path: string, title: string) => void;
  onCloseRecord?: () => void;
  onCreateNew?: (objectDef: OkfObjectDef) => void;
  onBulkVerify?: (paths: readonly string[]) => void | Promise<void>;
  onBulkDeprecate?: (paths: readonly string[]) => void | Promise<void>;
  onQuickVerify?: (path: string) => void;
  onRequestDeprecate?: (path: string) => void;
  onSetDraftStatus?: (path: string) => void;
  onQuickPatchCell?: (patch: OkfCellPatch) => Promise<boolean>;
  onEnrichRow?: OkfEnrichRowFn;
  onReturnToObjects?: () => boolean | void;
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

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"], [role="textbox"], [role="combobox"]'));
}

function hasVisibleOverlay(root: HTMLElement | null): boolean {
  if (typeof document === "undefined") return false;
  const globalOverlays = document.querySelectorAll<HTMLElement>(
    '[role="dialog"][aria-modal="true"], [role="alertdialog"], [data-testid="okf-cell-popover"], [data-testid="okf-record-context-menu"], [data-testid="okf-enrich-detail-popover"], [data-testid="okf-editor-mention-menu"], [data-testid="okf-editor-slash-menu"]',
  );
  for (const el of globalOverlays) {
    if (el.closest('[inert], [aria-hidden="true"], [hidden]')) {
      continue;
    }
    return true;
  }
  if (root) {
    const localOverlays = root.querySelectorAll<HTMLElement>('[role="dialog"], [role="menu"]');
    for (const el of localOverlays) {
      if (el.closest('[inert], [aria-hidden="true"], [hidden]')) {
        continue;
      }
      return true;
    }
  }
  return false;
}

export function OkfObjectWorkspace({
  workspaceKey,
  slug,
  cacheVersion = 0,
  okfStatus,
  workspaceFiles,
  titleOverrides,
  meetingLookup,
  writable,
  activeRecordPath,
  activeMode = "objects",
  initialObjectId = "all",
  memoryTopicCount = 0,
  healthIssueCount = 0,
  devView = false,
  compactDrawer = false,
  drawerEditing = false,
  bulkBusy = false,
  bulkStatusMessage = null,
  verifyingPath = null,
  isLoading = false,
  sidebarHeaderSlot,
  upgradeBannerSlot,
  alertBannerSlot,
  toolbarExtraActionsSlot,
  memoryInboxSlot,
  renderMemoryInbox,
  renderGraph,
  renderSync,
  renderDocument,
  drawerSlot,
  renderDrawer,
  onOpenRecord,
  onOpenFullPage,
  onAskTinaRecord,
  onCloseRecord,
  onCreateNew,
  onBulkVerify,
  onBulkDeprecate,
  onQuickVerify,
  onRequestDeprecate,
  onSetDraftStatus,
  onQuickPatchCell,
  onEnrichRow,
  onReturnToObjects,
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
  const [customViews, setCustomViews] = useState<OkfSavedView[]>(() =>
    readOkfCustomViews(workspaceKey, initialObjectId),
  );
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [enrichOpen, setEnrichOpen] = useState(false);
  const [enrichRunning, setEnrichRunning] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [workspaceWidth, setWorkspaceWidth] = useState(0);
  const [isDesktopSplit, setIsDesktopSplit] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
    const mq = window.matchMedia("(min-width: 861px)");
    // In jsdom matchMedia may return false for width queries even when innerWidth is default 1024; respect innerWidth fallback
    return mq.matches || window.innerWidth >= 861;
  });
  const [initialSidebarShare] = useState<number>(() => readOkfSplitShare("sidebar", 16, 12, 30));
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const lastTriggerRef = useRef<HTMLElement | null>(null);
  const lastOpenedPathRef = useRef<string | null>(activeRecordPath);
  const prevRecordPathRef = useRef<string | null>(activeRecordPath);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 861px)");
    const sync = () => setIsDesktopSplit(mq.matches || window.innerWidth >= 861);
    sync();
    mq.addEventListener?.("change", sync);
    window.addEventListener("resize", sync);
    return () => {
      mq.removeEventListener?.("change", sync);
      window.removeEventListener("resize", sync);
    };
  }, []);

  useEffect(() => {
    const el = workspaceRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const sync = () => setWorkspaceWidth(Math.round(el.getBoundingClientRect().width));
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const dynamicDrawerMax =
    workspaceWidth > 0 ? Math.min(660, Math.max(320, workspaceWidth - 220 - 420)) : 660;
  const drawerPanel = useResizablePanel("drawer", { maxWidth: dynamicDrawerMax });
  const isResizingPane = drawerPanel.isResizing;

  useEffect(() => {
    if (activeRecordPath) lastOpenedPathRef.current = activeRecordPath;
  }, [activeRecordPath]);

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
    () => buildOkfWorkspaceRecords(okfStatus, workspaceFiles, titleOverrides, meetingLookup),
    [okfStatus, workspaceFiles, titleOverrides, meetingLookup],
  );

  const catalog = useMemo(() => buildOkfObjectCatalog(records), [records]);

  const activeObject = useMemo(
    () => catalog.objects.find((o) => o.id === activeObjectId) ?? catalog.objects[0],
    [catalog.objects, activeObjectId],
  );

  const builtinViews = useMemo(() => getSavedViewsForObject(activeObject), [activeObject]);
  const savedViews = useMemo(() => [...builtinViews, ...customViews], [builtinViews, customViews]);
  const viewCounts = useMemo(
    () => countRecordsBySavedView(records, activeObject.id, savedViews),
    [records, activeObject.id, savedViews],
  );

  // Sync custom views whenever workspaceKey or activeObject changes; reset stale Space A custom
  // saved view filters/query/columns when switching Spaces while preserving the user's Table/Board layout.
  const prevWorkspaceKeyRef = useRef(workspaceKey);
  const activeViewIdRef = useRef(activeViewId);
  activeViewIdRef.current = activeViewId;
  const builtinViewsRef = useRef(builtinViews);
  builtinViewsRef.current = builtinViews;
  useEffect(() => {
    const loadedCustom = readOkfCustomViews(workspaceKey, activeObject.id);
    setCustomViews(loadedCustom);
    if (prevWorkspaceKeyRef.current !== workspaceKey) {
      prevWorkspaceKeyRef.current = workspaceKey;
      setSelectedPaths(new Set());
      const curViewId = activeViewIdRef.current;
      if (curViewId.startsWith("custom:")) {
        const matched = loadedCustom.find((v) => v.id === curViewId);
        const target = matched ?? builtinViewsRef.current[0];
        if (target) {
          setActiveViewId(target.id);
          setQuery(target.query ?? "");
          setFilters(target.filters);
          setSort(target.sort);
          setCustomColumns(
            target.isCustom && target.visibleColumns && target.visibleColumns.length > 0
              ? [...target.visibleColumns]
              : null,
          );
        }
      }
    }
  }, [workspaceKey, activeObject.id]);

  // Hydrate Saved View filters when mount-time persisted viewId matches a known Saved View
  const hydratedInitialViewRef = useRef(false);
  useEffect(() => {
    if (hydratedInitialViewRef.current) return;
    hydratedInitialViewRef.current = true;
    const matched = savedViews.find((v) => v.id === activeViewId);
    if (matched) {
      setFilters(matched.filters);
      if (matched.query) setQuery(matched.query);
      if (!initialPrefs.layout && matched.layout) setLayout(matched.layout);
      if (!initialPrefs.sort) setSort(matched.sort);
      if (matched.isCustom && matched.visibleColumns && matched.visibleColumns.length > 0 && !initialPrefs.visibleColumns) {
        setCustomColumns([...matched.visibleColumns]);
      }
    } else if (savedViews[0]) {
      setActiveViewId(savedViews[0].id);
      setFilters(savedViews[0].filters);
      if (!initialPrefs.layout && savedViews[0].layout) setLayout(savedViews[0].layout);
      if (!initialPrefs.sort) setSort(savedViews[0].sort);
    }
  }, [activeViewId, initialPrefs.layout, initialPrefs.sort, initialPrefs.visibleColumns, savedViews]);

  // Restore saved preferences when switching Objects
  const applyObjectSelection = useCallback(
    (nextId: OkfObjectId) => {
      if (onReturnToObjects?.() === false) return;
      const nextObj = catalog.objects.find((o) => o.id === nextId) ?? catalog.objects[0];
      const resolvedId = nextObj.id;
      setActiveObjectId(resolvedId);
      setSelectedPaths(new Set());
      setMobileSidebarOpen(false);
      onObjectChange?.(resolvedId);

      const loadedCustom = readOkfCustomViews(workspaceKey, resolvedId);
      setCustomViews(loadedCustom);
      const views = [...getSavedViewsForObject(nextObj), ...loadedCustom];
      const prefs = readOkfWorkspacePrefs(resolvedId);
      const preferredView = views.find((v) => v.id === prefs.viewId) ?? views[0];

      setActiveViewId(preferredView.id);
      setQuery(preferredView.query ?? "");
      setLayout(prefs.layout ?? preferredView.layout ?? "table");
      setFilters(preferredView.filters);
      setSort(prefs.sort ?? preferredView.sort);
      const restoredCols =
        preferredView.isCustom && preferredView.visibleColumns && preferredView.visibleColumns.length > 0
          ? [...preferredView.visibleColumns]
          : Array.isArray(prefs.visibleColumns) && prefs.visibleColumns.length > 0
            ? prefs.visibleColumns
            : null;
      setCustomColumns(restoredCols);
      setColumnWidths(sanitizeColumnWidths(prefs.columnWidths));
    },
    [catalog.objects, onObjectChange, onReturnToObjects, workspaceKey],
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

  // Linear/Twenty workspace shortcuts: `/` search, `N` new record, `J`/`K` move across rows/cards
  useEffect(() => {
    if (activeMode !== "objects" || activeObject.id === "memory" || activeRecordPath || mobileSidebarOpen) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
      if (hasVisibleOverlay(workspaceRef.current)) return;

      if (e.key === "/") {
        const input = searchInputRef.current;
        if (!input) return;
        e.preventDefault();
        input.focus();
        input.select();
        return;
      }

      const lower = e.key.toLowerCase();
      if (lower === "n" && !e.shiftKey) {
        if (!writable || !onCreateNew) return;
        e.preventDefault();
        onCreateNew(activeObject);
        return;
      }

      if ((lower === "j" || lower === "k") && !e.shiftKey) {
        const root = workspaceRef.current;
        if (!root) return;
        const selector =
          layout === "board"
            ? 'button[data-okf-nav-item="card"]'
            : 'tr[data-okf-nav-item="row"]';
        const items = Array.from(root.querySelectorAll<HTMLElement>(selector));
        if (items.length === 0) return;

        const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const currentItem = activeEl?.closest<HTMLElement>(selector) ?? null;
        const currentIdx = currentItem ? items.indexOf(currentItem) : -1;
        const nextIdx =
          lower === "j"
            ? currentIdx < 0
              ? 0
              : Math.min(currentIdx + 1, items.length - 1)
            : currentIdx < 0
              ? items.length - 1
              : Math.max(currentIdx - 1, 0);

        e.preventDefault();
        const target = items[nextIdx];
        if (target) {
          target.focus();
          target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        }
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeMode, activeObject, activeRecordPath, layout, mobileSidebarOpen, onCreateNew, writable]);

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

  const activeSavedView = useMemo(
    () => savedViews.find((v) => v.id === activeViewId) ?? savedViews[0],
    [savedViews, activeViewId],
  );

  const isActiveCustomViewDirty = useMemo(() => {
    if (!activeSavedView?.isCustom) return false;
    return !doesCustomViewMatchState(activeSavedView, {
      filters,
      query,
      sort,
      layout,
      visibleColumns,
    });
  }, [activeSavedView, filters, query, sort, layout, visibleColumns]);

  const handleSelectView = (view: OkfSavedView) => {
    const nextLayout = view.layout ?? layout;
    const leavingCustomForBuiltin = Boolean(activeSavedView?.isCustom && !view.isCustom);
    const nextCols =
      view.isCustom && view.visibleColumns && view.visibleColumns.length > 0
        ? [...view.visibleColumns]
        : leavingCustomForBuiltin
          ? null
          : customColumns;
    setActiveViewId(view.id);
    if (view.layout) setLayout(view.layout);
    setFilters(view.filters);
    setQuery(view.query ?? "");
    setSort(view.sort);
    if (view.isCustom && view.visibleColumns && view.visibleColumns.length > 0) {
      setCustomColumns([...view.visibleColumns]);
    } else if (leavingCustomForBuiltin) {
      setCustomColumns(null);
    }
    setSelectedPaths(new Set());
    persistPrefs({ viewId: view.id, layout: nextLayout, sort: view.sort, visibleColumns: nextCols });
  };

  const handleSaveCustomView = (rawLabel: string) => {
    const label = rawLabel.trim().slice(0, 40);
    if (!label) return;
    const existingIds = new Set(savedViews.map((v) => v.id));
    const trimmedQuery = query.trim();
    const created: OkfSavedView = {
      id: makeCustomSavedViewId(label, existingIds),
      label,
      layout,
      filters: { ...filters },
      ...(trimmedQuery ? { query: trimmedQuery } : {}),
      sort: { ...sort },
      visibleColumns: [...visibleColumns],
      isCustom: true,
    };
    const nextCustom = [...customViews, created];
    setCustomViews(nextCustom);
    writeOkfCustomViews(workspaceKey, activeObject.id, nextCustom);
    setActiveViewId(created.id);
    persistPrefs({ viewId: created.id, layout, sort, visibleColumns: [...visibleColumns] });
  };

  const handleUpdateCustomView = (viewId: string) => {
    const trimmedQuery = query.trim();
    const nextCustom = customViews.map((v) =>
      v.id === viewId
        ? {
            ...v,
            layout,
            filters: { ...filters },
            query: trimmedQuery || undefined,
            sort: { ...sort },
            visibleColumns: [...visibleColumns],
          }
        : v,
    );
    setCustomViews(nextCustom);
    writeOkfCustomViews(workspaceKey, activeObject.id, nextCustom);
    persistPrefs({ viewId, layout, sort, visibleColumns: [...visibleColumns] });
  };

  const handleDeleteCustomView = (viewId: string) => {
    const nextCustom = customViews.filter((v) => v.id !== viewId);
    setCustomViews(nextCustom);
    writeOkfCustomViews(workspaceKey, activeObject.id, nextCustom);
    if (activeViewId === viewId && builtinViews[0]) {
      handleSelectView(builtinViews[0]);
    }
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

  const syncActiveViewForFilters = useCallback(
    (nextFilters: OkfFilterState, forceBuiltin = false) => {
      if (!forceBuiltin && activeSavedView?.isCustom) return;
      const matched = builtinViews.find(
        (v) =>
          v.filters.trust === nextFilters.trust &&
          v.filters.lifecycle === nextFilters.lifecycle &&
          v.filters.review === nextFilters.review &&
          v.filters.tag === nextFilters.tag,
      );
      if (matched && matched.id !== activeViewId) {
        setActiveViewId(matched.id);
        persistPrefs({ viewId: matched.id });
      }
    },
    [activeSavedView?.isCustom, builtinViews, activeViewId, persistPrefs],
  );

  const handleChangeFilters = (nextFilters: OkfFilterState) => {
    setFilters(nextFilters);
    syncActiveViewForFilters(nextFilters);
  };

  const handleResetFilters = () => {
    setQuery("");
    setFilters(EMPTY_OKF_FILTERS);
    syncActiveViewForFilters(EMPTY_OKF_FILTERS, true);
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
      return { prevPath: null, nextPath: null, index: -1, total, availableTags, records };
    }
    const index = filtered.rows.findIndex((r) => r.path === activeRecordPath);
    if (index < 0) {
      return { prevPath: null, nextPath: null, index: -1, total, availableTags, records };
    }
    return {
      prevPath: index > 0 ? filtered.rows[index - 1].path : null,
      nextPath: index < total - 1 ? filtered.rows[index + 1].path : null,
      index,
      total,
      availableTags,
      records,
    };
  }, [filtered.rows, activeRecordPath, availableTags, records]);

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

  const hasOpenPanel = activeMode === "objects" && activeObject.id !== "memory" && Boolean(activeRecordPath);
  const isDrawerDocked = hasOpenPanel && !compactDrawer && !drawerEditing;

  const handleTogglePanel = useCallback(() => {
    if (activeRecordPath) {
      onCloseRecord?.();
      return;
    }
    const remembered = lastOpenedPathRef.current;
    const target =
      (remembered && filtered.rows.some((r) => r.path === remembered) ? remembered : null) ??
      filtered.rows[0]?.path ??
      null;
    if (target) handleOpenRecordWithFocus(target);
  }, [activeRecordPath, filtered.rows, handleOpenRecordWithFocus, onCloseRecord]);

  const workspaceStyle = useMemo(
    () =>
      ({
        "--okf-drawer-width": `${drawerPanel.width}px`,
      }) as CSSProperties,
    [drawerPanel.width],
  );

  const sidebarElement = (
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
      onOpenGraph={
        onOpenGraph
          ? () => {
              setMobileSidebarOpen(false);
              onOpenGraph();
            }
          : undefined
      }
      onOpenSync={
        onOpenSync
          ? () => {
              setMobileSidebarOpen(false);
              onOpenSync();
            }
          : undefined
      }
      onToggleDevView={onToggleDevView}
    />
  );

  const mainAndDrawerContent = (
    <div className={styles.workspaceContentRow}>
      <section
        className={styles.main}
        aria-label={
          activeMode === "graph"
            ? "Graph workspace"
            : activeMode === "sync"
              ? "Activity & Settings workspace"
              : activeMode === "document"
                ? `${activeObject.label} document`
                : `${activeObject.label} workspace`
        }
      >
        {alertBannerSlot}
        {activeMode === "objects" ? upgradeBannerSlot : null}
        {activeMode === "graph" && renderGraph ? (
          renderGraph({ onOpenMobileSidebar: () => setMobileSidebarOpen(true) })
        ) : activeMode === "sync" && renderSync ? (
          renderSync({ onOpenMobileSidebar: () => setMobileSidebarOpen(true) })
        ) : activeMode === "document" && renderDocument ? (
          renderDocument({
            onOpenMobileSidebar: () => setMobileSidebarOpen(true),
            onSelectObject: applyObjectSelection,
            activeObject,
          })
        ) : activeObject.id === "memory" ? (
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
              searchInputRef={searchInputRef}
              extraActionsSlot={toolbarExtraActionsSlot}
              onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
              onSelectView={handleSelectView}
              onSaveCustomView={handleSaveCustomView}
              onUpdateCustomView={handleUpdateCustomView}
              onDeleteCustomView={handleDeleteCustomView}
              isActiveCustomViewDirty={isActiveCustomViewDirty}
              onChangeLayout={handleChangeLayout}
              onChangeQuery={setQuery}
              onChangeFilters={handleChangeFilters}
              onResetFilters={handleResetFilters}
              onChangeSort={handleChangeSort}
              onToggleColumn={handleToggleColumn}
              onResetColumns={handleResetColumns}
              onCreateNew={onCreateNew}
              panelOpen={hasOpenPanel}
              enrichOpen={enrichOpen}
              enrichRunning={enrichRunning}
              onToggleEnrich={onEnrichRow ? () => setEnrichOpen((v) => !v) : undefined}
              onTogglePanel={
                activeRecordPath
                  ? onCloseRecord
                    ? handleTogglePanel
                    : undefined
                  : filtered.rows.length > 0
                    ? handleTogglePanel
                    : undefined
              }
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
                meetingLookup={meetingLookup}
                onOpenRecord={handleOpenRecordWithFocus}
                onOpenFullPage={onOpenFullPage}
                onAskTinaRecord={onAskTinaRecord}
                onQuickVerify={onQuickVerify}
                onRequestDeprecate={onRequestDeprecate}
                onSetDraftStatus={onSetDraftStatus}
                onResetFilters={handleResetFilters}
                onCreateNew={onCreateNew}
              />
            ) : (
              <OkfObjectTable
                workspaceKey={workspaceKey}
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
                isLoading={isLoading}
                verifyingPath={verifyingPath}
                bulkBusy={bulkBusy}
                bulkStatusMessage={bulkStatusMessage}
                meetingLookup={meetingLookup}
                onToggleSort={handleToggleSort}
                onResizeColumn={handleResizeColumn}
                onResetColumnWidth={handleResetColumnWidth}
                onResetAllColumnWidths={handleResetAllColumnWidths}
                onOpenRecord={handleOpenRecordWithFocus}
                onOpenFullPage={onOpenFullPage}
                onAskTinaRecord={onAskTinaRecord}
                onQuickVerify={onQuickVerify}
                onRequestDeprecate={onRequestDeprecate}
                onQuickPatchCell={onQuickPatchCell}
                onToggleSelect={handleToggleSelect}
                onToggleSelectAll={handleToggleSelectAll}
                onClearSelection={() => setSelectedPaths(new Set())}
                onResetFilters={handleResetFilters}
                onCreateNew={onCreateNew}
                onBulkVerify={handleBulkVerify}
                onBulkDeprecate={handleBulkDeprecate}
                enrichOpen={enrichOpen}
                onRequestOpenEnrich={() => setEnrichOpen(true)}
                onEnrichRow={onEnrichRow}
                onCloseEnrich={() => setEnrichOpen(false)}
                onEnrichRunningChange={setEnrichRunning}
              />
            )}
          </>
        )}
      </section>

      {isDrawerDocked && (
        <OkfResizeHandle
          label="Resize record panel"
          edge="left"
          width={drawerPanel.width}
          minWidth={drawerPanel.minWidth}
          maxWidth={drawerPanel.maxWidth}
          defaultWidth={drawerPanel.defaultWidth}
          isResizing={drawerPanel.isResizing}
          onResizeStart={drawerPanel.onResizeStart}
          onResize={drawerPanel.onResize}
          onResizeEnd={drawerPanel.onResizeEnd}
          onReset={drawerPanel.onReset}
          className={styles.resizeHandleDrawer}
          testId="okf-resize-drawer"
        />
      )}

      {activeMode === "objects" ? (renderDrawer ? renderDrawer(drawerNav) : drawerSlot) : null}
    </div>
  );

  return (
    <OkfEntityPreviewProvider
      workspaceKey={workspaceKey}
      slug={slug}
      records={records}
      activeRecordPath={activeRecordPath}
      cacheVersion={cacheVersion}
      onOpenRecord={handleOpenRecordWithFocus}
    >
      <div
        ref={workspaceRef}
        style={workspaceStyle}
        className={[
          styles.workspace,
          compactDrawer ? styles.workspaceCompactDrawer : "",
          hasOpenPanel && !compactDrawer ? styles.workspacePanelDocked : "",
          isDrawerDocked ? styles.workspaceDrawerSplit : "",
        ]
          .filter(Boolean)
          .join(" ")}
        data-panel-open={hasOpenPanel ? "true" : undefined}
        data-resizing={isResizingPane ? "true" : undefined}
        data-testid="okf-object-workspace"
      >
        {mobileSidebarOpen && (
          <div
            className={styles.mobileScrim}
            onClick={() => setMobileSidebarOpen(false)}
            aria-hidden="true"
          />
        )}

        {isDesktopSplit ? (
          <ResizablePanels
            label="Knowledge workspace"
            quietHandles
            handleTestIds={["okf-resize-sidebar"]}
            className={styles.arcSplitGroup}
            onLayoutChange={(sizes) => {
              if (typeof sizes[0] === "number" && sizes[0] > 0) {
                writeOkfSplitShare("sidebar", sizes[0]);
              }
            }}
          >
            <ResizablePanel
              id="sidebar"
              label="Objects sidebar"
              defaultSize={initialSidebarShare}
              minSize={176}
              maxSize={340}
              collapsible
              className={styles.arcSidebarPane}
            >
              {sidebarElement}
            </ResizablePanel>
            <ResizablePanel
              id="workspace"
              label="Knowledge records"
              defaultSize={100 - initialSidebarShare}
              minSize={420}
              className={styles.arcWorkspacePane}
            >
              {mainAndDrawerContent}
            </ResizablePanel>
          </ResizablePanels>
        ) : (
          <>
            {sidebarElement}
            {mainAndDrawerContent}
          </>
        )}
      </div>
    </OkfEntityPreviewProvider>
  );
}
