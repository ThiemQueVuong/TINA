"use client";
/** OkfViewToolbar — Calm 2-row Object header (Identity + Primary Actions on Row 1,
 *  borderless 1-click Saved View tabs + quiet Search/Filter/Sort/Columns/Layout controls on Row 2,
 *  and a conditional active-filter strip that stays invisible when unfiltered). */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { KnowledgeIcon } from "./KnowledgeIcon";
import { ScrollArea } from "../../ui-kit/ScrollArea";
import {
  OKF_COLUMNS,
  type OkfColumnId,
  type OkfFilterState,
  type OkfObjectDef,
  type OkfSavedView,
  type OkfSortField,
  type OkfSortSpec,
  type OkfViewLayout,
} from "./okfWorkspaceModel";
import styles from "./okfObjectWorkspace.module.css";

export interface OkfViewToolbarProps {
  activeObject: OkfObjectDef;
  savedViews: readonly OkfSavedView[];
  viewCounts?: Readonly<Record<string, number>>;
  activeViewId: string;
  layout: OkfViewLayout;
  query: string;
  filters: OkfFilterState;
  sort: OkfSortSpec;
  availableTags: readonly string[];
  visibleColumns: readonly OkfColumnId[];
  matchedCount: number;
  totalInObject: number;
  activeFilterCount: number;
  writable: boolean;
  searchInputRef?: RefObject<HTMLInputElement | null>;
  extraActionsSlot?: ReactNode;
  onOpenMobileSidebar?: () => void;
  onSelectView: (view: OkfSavedView) => void;
  onSaveCustomView?: (label: string) => void;
  onUpdateCustomView?: (viewId: string) => void;
  onDeleteCustomView?: (viewId: string) => void;
  isActiveCustomViewDirty?: boolean;
  onChangeLayout: (layout: OkfViewLayout) => void;
  onChangeQuery: (query: string) => void;
  onChangeFilters: (next: OkfFilterState) => void;
  onResetFilters: () => void;
  onChangeSort: (next: OkfSortSpec) => void;
  onToggleColumn: (colId: OkfColumnId) => void;
  onResetColumns: () => void;
  onCreateNew?: (objectDef: OkfObjectDef) => void;
  panelOpen?: boolean;
  onTogglePanel?: () => void;
  enrichOpen?: boolean;
  enrichRunning?: boolean;
  onToggleEnrich?: () => void;
}

const SORT_OPTIONS: ReadonlyArray<{ value: OkfSortField; label: string }> = [
  { value: "updated", label: "Updated" },
  { value: "name", label: "Name" },
  { value: "stale_after", label: "Review by" },
  { value: "trust", label: "Trust tier" },
  { value: "lifecycle", label: "Lifecycle" },
  { value: "sources", label: "Sources" },
];

export function OkfViewToolbar({
  activeObject,
  savedViews,
  viewCounts,
  activeViewId,
  layout,
  query,
  filters,
  sort,
  availableTags,
  visibleColumns,
  matchedCount,
  totalInObject,
  activeFilterCount,
  writable,
  searchInputRef,
  extraActionsSlot,
  onOpenMobileSidebar,
  onSelectView,
  onSaveCustomView,
  onUpdateCustomView,
  onDeleteCustomView,
  isActiveCustomViewDirty = false,
  onChangeLayout,
  onChangeQuery,
  onChangeFilters,
  onResetFilters,
  onChangeSort,
  onToggleColumn,
  onResetColumns,
  onCreateNew,
  panelOpen = false,
  onTogglePanel,
  enrichOpen = false,
  enrichRunning = false,
  onToggleEnrich,
}: OkfViewToolbarProps) {
  const [openMenu, setOpenMenu] = useState<"filter" | "sort" | "columns" | "save-view" | null>(null);
  const [newViewName, setNewViewName] = useState("");
  const [tabsScrollEdge, setTabsScrollEdge] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  });
  const rootRef = useRef<HTMLDivElement | null>(null);
  const tabsBarRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const saveTriggerRef = useRef<HTMLButtonElement | null>(null);

  const syncTabsScrollEdge = useCallback(() => {
    const el = tabsBarRef.current;
    if (!el) return;
    const nextLeft = el.scrollLeft > 4;
    const nextRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setTabsScrollEdge((prev) =>
      prev.left === nextLeft && prev.right === nextRight
        ? prev
        : { left: nextLeft, right: nextRight },
    );
  }, []);

  useEffect(() => {
    const el = tabsBarRef.current;
    if (!el) return;
    syncTabsScrollEdge();
    const rafId = typeof requestAnimationFrame !== "undefined" ? requestAnimationFrame(syncTabsScrollEdge) : null;
    el.addEventListener("scroll", syncTabsScrollEdge, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncTabsScrollEdge) : null;
    ro?.observe(el);
    window.addEventListener("resize", syncTabsScrollEdge, { passive: true });
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(rafId);
      el.removeEventListener("scroll", syncTabsScrollEdge);
      ro?.disconnect();
      window.removeEventListener("resize", syncTabsScrollEdge);
    };
  }, [syncTabsScrollEdge, savedViews.length, activeObject.id, activeViewId, panelOpen]);

  // Keep the active Saved View tab scrolled into view when newly saved, switched, or restored
  useEffect(() => {
    const activeIdx = savedViews.findIndex((v) => v.id === activeViewId);
    if (activeIdx < 0) return;
    const activeBtn = tabRefs.current[activeIdx];
    const bar = tabsBarRef.current;
    if (!activeBtn || !bar) return;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (typeof activeBtn.scrollIntoView === "function") {
      activeBtn.scrollIntoView({
        behavior: reducedMotion ? "auto" : "smooth",
        block: "nearest",
        inline: "nearest",
      });
    }
    const rafId = typeof requestAnimationFrame !== "undefined" ? requestAnimationFrame(syncTabsScrollEdge) : null;
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(rafId);
    };
  }, [activeViewId, savedViews, syncTabsScrollEdge]);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        const wasSaveView = openMenu === "save-view";
        setOpenMenu(null);
        if (wasSaveView) saveTriggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [openMenu]);

  const activeView = savedViews.find((v) => v.id === activeViewId) ?? savedViews[0];
  const visibleSet = new Set(visibleColumns);
  const activeSortLabel = SORT_OPTIONS.find((opt) => opt.value === sort.field)?.label ?? "Updated";
  const isCustomSort = sort.field !== "updated" || sort.dir !== "desc";

  const openSaveViewPopover = () => {
    setNewViewName("");
    setOpenMenu((m) => (m === "save-view" ? null : "save-view"));
  };

  const handleConfirmSaveView = () => {
    const trimmed = newViewName.trim();
    if (!trimmed || !onSaveCustomView) return;
    onSaveCustomView(trimmed);
    setNewViewName("");
    setOpenMenu(null);
  };

  const handleTabKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, idx: number) => {
    const count = savedViews.length;
    if (count === 0) return;
    let nextIdx = -1;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % count;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + count) % count;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = count - 1;
    if (nextIdx < 0) return;
    e.preventDefault();
    onSelectView(savedViews[nextIdx]);
    const nextBtn = tabRefs.current[nextIdx];
    nextBtn?.focus();
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    nextBtn?.scrollIntoView?.({
      behavior: reducedMotion ? "auto" : "smooth",
      block: "nearest",
      inline: "nearest",
    });
  };

  const activeFilterChips: Array<{ key: string; label: string; onRemove: () => void }> = [];
  if (filters.trust !== "all") {
    const labelMap = {
      "human-reviewed": "Human-reviewed",
      "machine-confirmed": "Machine-confirmed",
      unverified: "Unverified",
    } as const;
    activeFilterChips.push({
      key: "trust",
      label: `Trust: ${labelMap[filters.trust]}`,
      onRemove: () => onChangeFilters({ ...filters, trust: "all" }),
    });
  }
  if (filters.lifecycle !== "all") {
    const labelMap = {
      stable: "Stable",
      draft: "Draft",
      contested: "Contested",
      deprecated: "Deprecated",
    } as const;
    activeFilterChips.push({
      key: "lifecycle",
      label: `Lifecycle: ${labelMap[filters.lifecycle]}`,
      onRemove: () => onChangeFilters({ ...filters, lifecycle: "all" }),
    });
  }
  if (filters.review !== "all") {
    const labelMap = {
      needs_review: "Needs review",
      stale: "Stale / overdue",
      contested: "Contested",
    } as const;
    activeFilterChips.push({
      key: "review",
      label: `Review: ${labelMap[filters.review]}`,
      onRemove: () => onChangeFilters({ ...filters, review: "all" }),
    });
  }
  if (filters.tag.trim()) {
    activeFilterChips.push({
      key: "tag",
      label: `Tag: ${filters.tag.trim()}`,
      onRemove: () => onChangeFilters({ ...filters, tag: "" }),
    });
  }
  const dropdownFilterCount = activeFilterChips.length;

  const capturedSummaryParts: string[] = [];
  if (query.trim()) capturedSummaryParts.push(`Search "${query.trim()}"`);
  for (const chip of activeFilterChips) capturedSummaryParts.push(chip.label);
  if (isCustomSort) capturedSummaryParts.push(`Sort: ${activeSortLabel} (${sort.dir})`);
  if (layout === "board") capturedSummaryParts.push("Board");
  else if (visibleColumns.length !== activeObject.defaultColumns.length) {
    capturedSummaryParts.push(`${visibleColumns.length} columns`);
  }
  const capturedSummary =
    capturedSummaryParts.length > 0 ? capturedSummaryParts.join(" · ") : "Current view settings";

  const isFilteredCount = activeFilterCount > 0 || matchedCount !== totalInObject;
  const countLabel = isFilteredCount
    ? `Showing ${matchedCount} of ${totalInObject}`
    : `${totalInObject} ${totalInObject === 1 ? activeObject.singular.toLowerCase() : "records"}`;
  const showActiveBar =
    activeFilterChips.length > 0 || activeFilterCount > 0 || isFilteredCount || isActiveCustomViewDirty;

  return (
    <div ref={rootRef} className={styles.toolbar}>
      <div className={styles.toolbarHead}>
        <div className={styles.toolbarTitleGroup}>
          {onOpenMobileSidebar && (
            <button
              type="button"
              className={`${styles.ghostBtn} ${styles.mobileMenuBtn}`}
              onClick={onOpenMobileSidebar}
              aria-label="Open objects navigation"
              data-testid="okf-mobile-sidebar-toggle"
            >
              <KnowledgeIcon name="sidebar" size={14} />
            </button>
          )}
          <span className={styles.objectGlyph} aria-hidden="true">
            <KnowledgeIcon name={activeObject.icon} size={15} weight="duotone" />
          </span>
          <h2 className={styles.objectTitle}>{activeObject.label}</h2>
        </div>

        <div className={styles.toolbarActions}>
          {extraActionsSlot}

          {onCreateNew && (
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={!writable}
              title={writable ? `Create a new ${activeObject.singular} (N)` : "This space is read-only"}
              onClick={() => onCreateNew(activeObject)}
              data-testid="okf-new-record-btn"
            >
              <KnowledgeIcon name="plus" size={14} />
              <span>New {activeObject.singular}</span>
            </button>
          )}

          {onTogglePanel && (
            <button
              type="button"
              className={`${styles.panelToggleBtn} ${panelOpen ? styles.panelToggleBtnActive : ""}`}
              aria-pressed={panelOpen}
              aria-label={panelOpen ? "Close details panel" : "Open details panel"}
              title={panelOpen ? "Close details panel" : "Open details panel"}
              onClick={onTogglePanel}
              data-testid="okf-panel-toggle"
            >
              <KnowledgeIcon name="panelRight" size={15} active={panelOpen} />
            </button>
          )}
        </div>
      </div>

      <div className={styles.toolbarSub}>
        {savedViews.length > 1 || onSaveCustomView ? (
          <div className={styles.viewTabsGroup}>
            <div
              className={styles.viewTabsScrollWrap}
              data-fade-left={tabsScrollEdge.left ? "true" : undefined}
              data-fade-right={tabsScrollEdge.right ? "true" : undefined}
              data-testid="okf-view-tabs-wrap"
            >
              <div
                ref={tabsBarRef}
                className={styles.viewTabsBar}
                role="tablist"
                aria-label="Saved views"
                data-testid="okf-view-switcher"
              >
                {savedViews.map((view, idx) => {
                  const selected = view.id === activeView?.id;
                  const tabCount = viewCounts ? viewCounts[view.id] : undefined;
                  const isFirstCustom = view.isCustom && (idx === 0 || !savedViews[idx - 1]?.isCustom);
                  return (
                    <div
                      key={view.id}
                      className={`${styles.viewTabWrap} ${view.isCustom ? styles.viewTabCustomWrap : ""} ${selected ? styles.viewTabWrapActive : ""}`}
                    >
                      {isFirstCustom && <span className={styles.viewTabDivider} aria-hidden="true" />}
                      <button
                        ref={(el) => {
                          tabRefs.current[idx] = el;
                        }}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        tabIndex={selected ? 0 : -1}
                        className={`${styles.viewTab} ${selected ? styles.viewTabActive : ""}`}
                        onClick={(e) => {
                          setOpenMenu(null);
                          onSelectView(view);
                          const reducedMotion =
                            typeof window !== "undefined" &&
                            typeof window.matchMedia === "function" &&
                            window.matchMedia("(prefers-reduced-motion: reduce)").matches;
                          e.currentTarget.scrollIntoView?.({
                            behavior: reducedMotion ? "auto" : "smooth",
                            block: "nearest",
                            inline: "nearest",
                          });
                        }}
                        onKeyDown={(e) => handleTabKeyDown(e, idx)}
                        data-testid={`okf-saved-view-${view.id}`}
                      >
                        <span>{view.label}</span>
                        {selected && view.isCustom && isActiveCustomViewDirty && (
                          <span
                            className={styles.viewTabDirtyDot}
                            title="Unsaved view changes"
                            aria-label="Unsaved changes"
                          />
                        )}
                        {typeof tabCount === "number" && (
                          <span
                            className={`${styles.viewTabCount} ${tabCount === 0 ? styles.viewTabCountZero : ""}`}
                          >
                            {tabCount}
                          </span>
                        )}
                      </button>
                      {view.isCustom && onDeleteCustomView && (
                        <button
                          type="button"
                          className={styles.viewTabDeleteBtn}
                          aria-label={`Delete saved view ${view.label}`}
                          title={`Delete ${view.label}`}
                          onClick={() => onDeleteCustomView(view.id)}
                          data-testid={`okf-delete-view-${view.id}`}
                        >
                          <KnowledgeIcon name="close" size={11} />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {onSaveCustomView && (
              <div className={styles.menuAnchor}>
                <button
                  ref={saveTriggerRef}
                  type="button"
                  className={`${styles.viewTabAddBtn} ${openMenu === "save-view" ? styles.viewTabAddBtnActive : ""}`}
                  aria-haspopup="dialog"
                  aria-expanded={openMenu === "save-view"}
                  aria-label="Save current view"
                  title="Save current view"
                  onClick={openSaveViewPopover}
                  data-testid="okf-save-view-trigger"
                >
                  <KnowledgeIcon name="plus" size={13} />
                </button>
                {openMenu === "save-view" && (
                  <div
                    className={`${styles.popover} ${styles.saveViewPopover}`}
                    role="dialog"
                    aria-label="Save custom view"
                    data-testid="okf-save-view-popover"
                  >
                    <div className={styles.popoverHeader}>
                      <span>Save view</span>
                    </div>
                    <div className={styles.saveViewSummary}>{capturedSummary}</div>
                    <form
                      className={styles.saveViewForm}
                      onSubmit={(e) => {
                        e.preventDefault();
                        handleConfirmSaveView();
                      }}
                    >
                      <input
                        type="text"
                        className={styles.saveViewInput}
                        value={newViewName}
                        onChange={(e) => setNewViewName(e.target.value)}
                        placeholder="e.g., Unverified research"
                        aria-label="Saved view name"
                        maxLength={40}
                        autoFocus
                        data-testid="okf-save-view-name"
                      />
                      <div className={styles.saveViewActions}>
                        <button
                          type="button"
                          className={styles.ghostBtn}
                          onClick={() => {
                            setOpenMenu(null);
                            saveTriggerRef.current?.focus();
                          }}
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          className={styles.primaryBtn}
                          disabled={!newViewName.trim()}
                          data-testid="okf-save-view-submit"
                        >
                          Save
                        </button>
                      </div>
                    </form>
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
          <div />
        )}

        <div className={styles.toolbarControls}>
          <div className={styles.inlineSearchWrap}>
            <span className={styles.inlineSearchIcon}>
              <KnowledgeIcon name="search" size={13} />
            </span>
            <input
              ref={searchInputRef}
              type="text"
              className={`${styles.inlineSearch} ${query ? styles.inlineSearchFilled : ""}`}
              value={query}
              onChange={(e) => onChangeQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  if (query) {
                    onChangeQuery("");
                  } else {
                    e.currentTarget.blur();
                  }
                }
              }}
              placeholder="Search…"
              aria-label={`Search ${activeObject.label}`}
              data-testid="okf-table-search"
            />
            {query ? (
              <button
                type="button"
                className={styles.sidebarSearchClear}
                onClick={() => onChangeQuery("")}
                aria-label="Clear search"
              >
                <KnowledgeIcon name="close" size={12} />
              </button>
            ) : (
              <kbd className={styles.searchKbd} aria-hidden="true">/</kbd>
            )}
          </div>

          <div className={styles.menuAnchor}>
            <button
              type="button"
              className={`${styles.toolbarToolBtn} ${openMenu === "filter" ? styles.toolbarToolBtnOpen : ""} ${dropdownFilterCount > 0 ? styles.toolbarToolBtnActive : ""}`}
              aria-haspopup="dialog"
              aria-expanded={openMenu === "filter"}
              onClick={() => setOpenMenu((m) => (m === "filter" ? null : "filter"))}
              data-testid="okf-filter-btn"
            >
              <KnowledgeIcon name="filter" size={13} active={dropdownFilterCount > 0 || openMenu === "filter"} />
              <span>{dropdownFilterCount > 0 ? `Filter · ${dropdownFilterCount}` : "Filter"}</span>
              {dropdownFilterCount > 0 && <span className={styles.toolbarToolDot} aria-hidden="true" />}
            </button>
            {openMenu === "filter" && (
              <div className={`${styles.popover} ${styles.popoverRight} ${styles.filterPopover}`} role="dialog" aria-label="Filter records">
                <ScrollArea className={styles.popoverScroll} contentClassName={styles.popoverContent}>
                <div className={styles.popoverHeader}>
                  <span>Filters</span>
                  {dropdownFilterCount > 0 && (
                    <button
                      type="button"
                      className={styles.popoverResetLink}
                      onClick={() => onChangeFilters({ trust: "all", lifecycle: "all", review: "all", tag: "" })}
                    >
                      Reset
                    </button>
                  )}
                </div>

                <label className={styles.filterField}>
                  <span>Trust tier</span>
                  <select
                    className={styles.filterFieldSelect}
                    aria-label="Filter by trust tier"
                    value={filters.trust}
                    onChange={(e) => onChangeFilters({ ...filters, trust: e.target.value as OkfFilterState["trust"] })}
                    data-testid="okf-filter-trust"
                  >
                    <option value="all">All trust tiers</option>
                    <option value="human-reviewed">Human-reviewed</option>
                    <option value="machine-confirmed">Machine-confirmed</option>
                    <option value="unverified">Unverified</option>
                  </select>
                </label>

                <label className={styles.filterField}>
                  <span>Lifecycle</span>
                  <select
                    className={styles.filterFieldSelect}
                    aria-label="Filter by lifecycle"
                    value={filters.lifecycle}
                    onChange={(e) =>
                      onChangeFilters({ ...filters, lifecycle: e.target.value as OkfFilterState["lifecycle"] })
                    }
                    data-testid="okf-filter-lifecycle"
                  >
                    <option value="all">All lifecycle states</option>
                    <option value="stable">Stable</option>
                    <option value="draft">Draft</option>
                    <option value="contested">Contested</option>
                    <option value="deprecated">Deprecated</option>
                  </select>
                </label>

                <label className={styles.filterField}>
                  <span>Review status</span>
                  <select
                    className={styles.filterFieldSelect}
                    aria-label="Filter by review state"
                    value={filters.review}
                    onChange={(e) =>
                      onChangeFilters({ ...filters, review: e.target.value as OkfFilterState["review"] })
                    }
                    data-testid="okf-filter-review"
                  >
                    <option value="all">All review states</option>
                    {activeObject.id !== "needs_review" && <option value="needs_review">Needs review</option>}
                    <option value="stale">Stale / overdue</option>
                    <option value="contested">Contested</option>
                  </select>
                </label>

                {availableTags.length > 0 && (
                  <label className={styles.filterField}>
                    <span>Tag</span>
                    <select
                      className={styles.filterFieldSelect}
                      aria-label="Filter by tag"
                      value={filters.tag}
                      onChange={(e) => onChangeFilters({ ...filters, tag: e.target.value })}
                      data-testid="okf-filter-tag"
                    >
                      <option value="">All tags</option>
                      {availableTags.map((t) => (
                        <option key={t} value={t}>{t}</option>
                      ))}
                    </select>
                  </label>
                )}
                </ScrollArea>
              </div>
            )}
          </div>

          <div className={styles.menuAnchor}>
            <button
              type="button"
              className={`${styles.toolbarToolBtn} ${openMenu === "sort" ? styles.toolbarToolBtnOpen : ""} ${isCustomSort ? styles.toolbarToolBtnActive : ""}`}
              aria-haspopup="menu"
              aria-expanded={openMenu === "sort"}
              title={`Sorted by ${activeSortLabel} (${sort.dir === "asc" ? "ascending" : "descending"})`}
              onClick={() => setOpenMenu((m) => (m === "sort" ? null : "sort"))}
              data-testid="okf-sort-btn"
            >
              <KnowledgeIcon name={sort.dir === "asc" ? "chevronUp" : "chevronDown"} size={13} />
              <span>{isCustomSort ? `Sort: ${activeSortLabel}` : "Sort"}</span>
              {isCustomSort && <span className={styles.toolbarToolDot} aria-hidden="true" />}
            </button>
            {openMenu === "sort" && (
              <div className={`${styles.popover} ${styles.popoverRight}`} role="menu" aria-label="Sort records">
                <ScrollArea className={styles.popoverScroll} contentClassName={styles.popoverContent}>
                <div className={styles.popoverHeader}>Sort by</div>
                <div className={styles.sortDirRow} role="group" aria-label="Sort direction">
                  <button
                    type="button"
                    className={`${styles.sortDirBtn} ${sort.dir === "asc" ? styles.sortDirBtnActive : ""}`}
                    aria-pressed={sort.dir === "asc"}
                    onClick={() => onChangeSort({ ...sort, dir: "asc" })}
                    data-testid="okf-sort-asc"
                  >
                    <KnowledgeIcon name="chevronUp" size={12} />
                    <span>Asc</span>
                  </button>
                  <button
                    type="button"
                    className={`${styles.sortDirBtn} ${sort.dir === "desc" ? styles.sortDirBtnActive : ""}`}
                    aria-pressed={sort.dir === "desc"}
                    onClick={() => onChangeSort({ ...sort, dir: "desc" })}
                    data-testid="okf-sort-desc"
                  >
                    <KnowledgeIcon name="chevronDown" size={12} />
                    <span>Desc</span>
                  </button>
                </div>
                {SORT_OPTIONS.map((opt) => {
                  const selected = sort.field === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className={`${styles.popoverItem} ${selected ? styles.popoverItemActive : ""}`}
                      onClick={() => {
                        onChangeSort({
                          field: opt.value,
                          dir: selected ? sort.dir : opt.value === "name" || opt.value === "stale_after" ? "asc" : "desc",
                        });
                        setOpenMenu(null);
                      }}
                      data-testid={`okf-sort-opt-${opt.value}`}
                    >
                      <span>{opt.label}</span>
                      {selected && <KnowledgeIcon name="check" size={13} weight="bold" />}
                    </button>
                  );
                })}
                </ScrollArea>
              </div>
            )}
          </div>

          {layout === "table" && (
            <div className={styles.menuAnchor}>
              <button
                type="button"
                className={`${styles.toolbarToolBtn} ${openMenu === "columns" ? styles.toolbarToolBtnOpen : ""}`}
                aria-haspopup="menu"
                aria-expanded={openMenu === "columns"}
                onClick={() => setOpenMenu((m) => (m === "columns" ? null : "columns"))}
                data-testid="okf-columns-btn"
              >
                <KnowledgeIcon name="sliders" size={13} active={openMenu === "columns"} />
                <span>Columns</span>
              </button>
              {openMenu === "columns" && (
                <div className={`${styles.popover} ${styles.popoverRight}`} role="menu" aria-label="Visible columns">
                  <ScrollArea className={styles.popoverScroll} contentClassName={styles.popoverContent}>
                  <div className={styles.popoverHeader}>
                    <span>Columns</span>
                    <button type="button" className={styles.popoverResetLink} onClick={onResetColumns}>
                      Reset
                    </button>
                  </div>
                  {activeObject.availableColumns.map((colId) => {
                    const col = OKF_COLUMNS[colId];
                    const isLocked = colId === "name";
                    return (
                      <div key={colId} className={styles.popoverItem}>
                        <label className={styles.popoverCheckLabel}>
                          <input
                            type="checkbox"
                            className={styles.checkbox}
                            checked={visibleSet.has(colId)}
                            disabled={isLocked}
                            onChange={() => onToggleColumn(colId)}
                          />
                          <span>{col.label}</span>
                        </label>
                      </div>
                    );
                  })}
                  </ScrollArea>
                </div>
              )}
            </div>
          )}

          {layout === "table" && onToggleEnrich && (
            <button
              type="button"
              className={`${styles.toolbarToolBtn} ${enrichOpen ? styles.toolbarToolBtnEnrichActive : ""}`}
              aria-pressed={enrichOpen}
              aria-label="AI Enrich column"
              title="Run Tina AI across rows to fill missing fields into OKF frontmatter"
              onClick={onToggleEnrich}
              data-testid="okf-enrich-toggle"
            >
              <span className={styles.toolbarEnrichIcon} aria-hidden="true">
                <KnowledgeIcon name="sparkleSmall" size={13} active={enrichOpen} />
              </span>
              <span>Enrich</span>
              {enrichRunning && <span className={styles.enrichLiveDot} aria-hidden="true" />}
            </button>
          )}

          <span className={styles.toolbarToolSep} aria-hidden="true" />

          <div className={styles.layoutSwitch} role="group" aria-label="View layout">
            <button
              type="button"
              className={`${styles.layoutSwitchBtn} ${layout === "table" ? styles.layoutSwitchBtnActive : ""}`}
              aria-pressed={layout === "table"}
              aria-label="Table view"
              title="Table view"
              onClick={() => onChangeLayout("table")}
              data-testid="okf-layout-table"
            >
              <KnowledgeIcon name="table" size={14} active={layout === "table"} />
              <span className={styles.reconciledTotalQuiet}>Table</span>
            </button>
            <button
              type="button"
              className={`${styles.layoutSwitchBtn} ${layout === "board" ? styles.layoutSwitchBtnActive : ""}`}
              aria-pressed={layout === "board"}
              aria-label="Board view"
              title="Board view"
              onClick={() => onChangeLayout("board")}
              data-testid="okf-layout-board"
            >
              <KnowledgeIcon name="kanban" size={14} active={layout === "board"} />
              <span className={styles.reconciledTotalQuiet}>Board</span>
            </button>
          </div>
        </div>
      </div>

      {showActiveBar ? (
        <div className={styles.toolbarActiveBar} data-testid="okf-active-filter-bar">
          <div className={styles.toolbarActiveChips}>
            {activeFilterChips.map((chip) => (
              <span key={chip.key} className={styles.filterChip} data-testid={`okf-active-chip-${chip.key}`}>
                <span>{chip.label}</span>
                <button
                  type="button"
                  className={styles.filterChipRemove}
                  onClick={chip.onRemove}
                  aria-label={`Remove ${chip.label} filter`}
                >
                  <KnowledgeIcon name="close" size={11} />
                </button>
              </span>
            ))}

            {activeFilterCount > 0 && (
              <button
                type="button"
                className={styles.toolbarClearLink}
                onClick={onResetFilters}
                data-testid="okf-reset-filters"
              >
                Clear
              </button>
            )}

            {activeView?.isCustom && isActiveCustomViewDirty && onUpdateCustomView ? (
              <button
                type="button"
                className={styles.toolbarSaveLink}
                onClick={() => onUpdateCustomView(activeView.id)}
                data-testid="okf-update-view-btn"
              >
                Update "{activeView.label}"
              </button>
            ) : onSaveCustomView ? (
              <button
                type="button"
                className={styles.toolbarSaveLink}
                onClick={openSaveViewPopover}
                data-testid="okf-save-view-bar-btn"
              >
                Save view
              </button>
            ) : null}
          </div>

          <div
            className={styles.reconciledTotal}
            data-testid="okf-reconciled-count"
            aria-live="polite"
          >
            {countLabel}
          </div>
        </div>
      ) : (
        <div
          className={styles.reconciledTotalQuiet}
          data-testid="okf-reconciled-count"
          aria-live="polite"
        >
          {countLabel}
        </div>
      )}
    </div>
  );
}
