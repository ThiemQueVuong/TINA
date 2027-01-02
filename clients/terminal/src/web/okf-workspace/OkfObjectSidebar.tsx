"use client";
/** OkfObjectSidebar — Twenty-style left Objects navigation rail for OKF v0.3 Knowledge & Memory. */
import { useMemo, useRef, useState, type ReactNode } from "react";
import { KnowledgeIcon } from "./KnowledgeIcon";
import { ScrollArea } from "../../ui-kit/ScrollArea";
import { ScrollFade, useScrollFade } from "../../ui-kit/ScrollFade";
import {
  readOkfMoreObjectsExpanded,
  writeOkfMoreObjectsExpanded,
  type OkfObjectDef,
  type OkfObjectId,
} from "./okfWorkspaceModel";
import styles from "./okfObjectWorkspace.module.css";

export interface OkfObjectSidebarProps {
  headerSlot?: ReactNode;
  objects: readonly OkfObjectDef[];
  counts: Readonly<Record<string, number>>;
  activeObjectId: OkfObjectId;
  activeMode: "objects" | "graph" | "sync" | "document";
  memoryTopicCount?: number;
  healthIssueCount?: number;
  devView?: boolean;
  mobileOpen?: boolean;
  onSelectObject: (objectId: OkfObjectId) => void;
  onCloseMobile?: () => void;
  onOpenGraph?: () => void;
  onOpenSync?: () => void;
  onToggleDevView?: (next: boolean) => void;
}

export function OkfObjectSidebar({
  headerSlot,
  objects,
  counts,
  activeObjectId,
  activeMode,
  memoryTopicCount = 0,
  healthIssueCount = 0,
  devView = false,
  mobileOpen = false,
  onSelectObject,
  onCloseMobile,
  onOpenGraph,
  onOpenSync,
  onToggleDevView,
}: OkfObjectSidebarProps) {
  const [filterText, setFilterText] = useState("");
  const [moreExpanded, setMoreExpanded] = useState<boolean>(() => readOkfMoreObjectsExpanded());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { progress, syncScrollFade } = useScrollFade(scrollRef, `${objects.length}:${filterText}:${moreExpanded}`);

  const query = filterText.trim().toLowerCase();

  const { workspaceObjects, primaryEntityObjects, collapsedEntityObjects, memoryObjects } = useMemo(() => {
    const match = (o: OkfObjectDef) => !query || o.label.toLowerCase().includes(query) || o.id.toLowerCase().includes(query);
    const matchedEntities = objects.filter((o) => o.section === "objects" && match(o));
    // Keep all matches flat while searching; when browsing, fold 0-count Objects under "More objects"
    // while keeping the active Object visible when collapsed (and stable while expanded so clicks never jump).
    const primary: OkfObjectDef[] = [];
    const collapsed: OkfObjectDef[] = [];
    for (const obj of matchedEntities) {
      const count = counts[obj.id] ?? 0;
      const isActive = (activeMode === "objects" || activeMode === "document") && activeObjectId === obj.id;
      if (query || count > 0 || (isActive && !moreExpanded)) {
        primary.push(obj);
      } else {
        collapsed.push(obj);
      }
    }
    return {
      workspaceObjects: objects.filter((o) => o.section === "workspace" && match(o)),
      primaryEntityObjects: primary,
      collapsedEntityObjects: collapsed,
      memoryObjects: objects.filter((o) => o.section === "memory" && match(o)),
    };
  }, [objects, counts, activeMode, activeObjectId, moreExpanded, query]);

  const handleToggleMoreObjects = () => {
    setMoreExpanded((prev) => {
      const next = !prev;
      writeOkfMoreObjectsExpanded(next);
      return next;
    });
  };

  const renderObjectButton = (obj: OkfObjectDef) => {
    const isActive = (activeMode === "objects" || activeMode === "document") && activeObjectId === obj.id;
    const count = obj.id === "memory" ? memoryTopicCount : (counts[obj.id] ?? 0);
    const attention = (obj.id === "needs_review" || obj.id === "memory") && count > 0;
    return (
      <button
        key={obj.id}
        type="button"
        className={`${styles.navRow} ${isActive ? styles.navRowActive : ""}`}
        onClick={() => onSelectObject(obj.id)}
        aria-current={isActive ? "page" : undefined}
        data-testid={`okf-nav-object-${obj.id}`}
      >
        <span className={styles.navRowIcon}>
          <KnowledgeIcon name={obj.icon} size={15} active={isActive} />
        </span>
        <span className={styles.navRowLabel}>{obj.label}</span>
        <span className={`${styles.navRowCount} ${attention ? styles.navRowCountAttention : ""}`}>
          {count}
        </span>
      </button>
    );
  };

  return (
    <aside
      className={`${styles.sidebar} ${mobileOpen ? styles.sidebarMobileOpen : ""}`}
      aria-label="Knowledge objects navigation"
    >
      <div className={styles.sidebarTop}>
        {onCloseMobile && (
          <div className={styles.sidebarMobileHeader}>
            <span className={styles.sidebarSectionLabel} style={{ padding: 0 }}>Knowledge</span>
            <button
              type="button"
              className={styles.sidebarSearchClear}
              style={{ position: "static" }}
              onClick={onCloseMobile}
              aria-label="Close objects navigation"
            >
              <KnowledgeIcon name="close" size={14} />
            </button>
          </div>
        )}
        {headerSlot}
        <div className={styles.sidebarSearchWrap}>
          <span className={styles.sidebarSearchIcon}>
            <KnowledgeIcon name="search" size={13} />
          </span>
          <input
            type="text"
            className={styles.sidebarSearch}
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder="Filter objects…"
            aria-label="Filter objects"
          />
          {filterText && (
            <button
              type="button"
              className={styles.sidebarSearchClear}
              onClick={() => setFilterText("")}
              aria-label="Clear object filter"
            >
              <KnowledgeIcon name="close" size={12} />
            </button>
          )}
        </div>
      </div>

      <ScrollArea
        orientation="vertical"
        className={styles.sidebarScrollWrap}
        viewportRef={scrollRef}
        viewportClassName={styles.sidebarScroll}
        contentClassName={styles.sidebarScrollContent}
        overlaySlot={<ScrollFade progress={progress} />}
        onScroll={syncScrollFade}
      >
          <div className={styles.sidebarSection}>
            <div className={styles.sidebarSectionLabel}>Workspace</div>
            {workspaceObjects.map(renderObjectButton)}
            {onOpenGraph && (!query || "connections map".includes(query) || "graph".includes(query)) && (
              <button
                type="button"
                className={`${styles.navRow} ${activeMode === "graph" ? styles.navRowActive : ""}`}
                onClick={onOpenGraph}
                aria-current={activeMode === "graph" ? "page" : undefined}
                data-testid="okf-nav-graph"
              >
                <span className={styles.navRowIcon}>
                  <KnowledgeIcon name="graph" size={15} active={activeMode === "graph"} />
                </span>
                <span className={styles.navRowLabel}>Graph</span>
              </button>
            )}
          </div>

          {(primaryEntityObjects.length > 0 || collapsedEntityObjects.length > 0) && (
            <div className={styles.sidebarSection}>
              <div className={styles.sidebarSectionLabel}>Objects</div>
              {primaryEntityObjects.map(renderObjectButton)}
              {collapsedEntityObjects.length > 0 && (
                <>
                  <button
                    type="button"
                    className={`${styles.navRow} ${styles.navRowMoreToggle}`}
                    onClick={handleToggleMoreObjects}
                    aria-expanded={moreExpanded}
                    aria-controls="okf-more-objects-panel"
                    data-testid="okf-sidebar-more-objects"
                  >
                    <span className={`${styles.navRowIcon} ${moreExpanded ? styles.navRowChevronOpen : ""}`}>
                      <KnowledgeIcon name="chevronRight" size={14} />
                    </span>
                    <span className={styles.navRowLabel}>More objects</span>
                    <span className={styles.navRowCount}>{collapsedEntityObjects.length}</span>
                  </button>
                  {moreExpanded && (
                    <div id="okf-more-objects-panel" className={styles.sidebarSubGroup}>
                      {collapsedEntityObjects.map(renderObjectButton)}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {memoryObjects.length > 0 && (
            <div className={styles.sidebarSection}>
              <div className={styles.sidebarSectionLabel}>Memory</div>
              {memoryObjects.map(renderObjectButton)}
            </div>
          )}
      </ScrollArea>

      <div className={styles.sidebarFooter}>
        {onOpenSync && (
          <button
            type="button"
            className={`${styles.navRow} ${activeMode === "sync" ? styles.navRowActive : ""}`}
            onClick={onOpenSync}
            aria-current={activeMode === "sync" ? "page" : undefined}
            data-testid="okf-nav-sync"
          >
            <span className={styles.navRowIcon}>
              <KnowledgeIcon name="settings" size={15} active={activeMode === "sync"} />
            </span>
            <span className={styles.navRowLabel}>Activity &amp; Settings</span>
            {healthIssueCount > 0 && (
              <span className={`${styles.navRowCount} ${styles.navRowCountAttention}`} title={`${healthIssueCount} OKF health issue(s)`}>
                {healthIssueCount}
              </span>
            )}
          </button>
        )}
        {onToggleDevView && (
          <button
            type="button"
            className={styles.navRow}
            onClick={() => onToggleDevView(!devView)}
            data-testid="okf-nav-dev-toggle"
          >
            <span className={styles.navRowIcon}>
              <KnowledgeIcon name="fileTree" size={15} active={devView} />
            </span>
            <span className={styles.navRowLabel}>Classic file tree</span>
          </button>
        )}
      </div>
    </aside>
  );
}
