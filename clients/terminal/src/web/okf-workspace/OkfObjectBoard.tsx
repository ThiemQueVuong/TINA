"use client";
/** OkfObjectBoard — Twenty-style OKF Lifecycle Kanban board with full-height lanes,
 *  drag-and-drop transitions (`Draft`, `Human-reviewed`, `Deprecated`), object badges,
 *  tags, Draft quick-add, and reconciled bottom summary bar. */
import { useMemo, useRef, useState, type DragEvent } from "react";
import { WebIcon } from "../Icons";
import { ScrollArea } from "../../ui-kit/ScrollArea";
import { ScrollFade, useScrollFade } from "../../ui-kit/ScrollFade";
import {
  canDropOnBoardColumn,
  computeTableSummary,
  getObjectDisplayMeta,
  getPersonAvatarTone,
  getRecordMonogram,
  groupRecordsForBoard,
  type OkfBoardColumnId,
  type OkfObjectDef,
  type OkfRecord,
} from "./okfWorkspaceModel";
import styles from "./okfObjectWorkspace.module.css";

export interface OkfObjectBoardProps {
  activeObject: OkfObjectDef;
  rows: readonly OkfRecord[];
  totalInObject?: number;
  activeRecordPath: string | null;
  activeFilterCount: number;
  writable: boolean;
  verifyingPath?: string | null;
  onOpenRecord: (path: string) => void;
  onQuickVerify?: (path: string) => void;
  onRequestDeprecate?: (path: string) => void;
  onSetDraftStatus?: (path: string) => void;
  onResetFilters: () => void;
  onCreateNew?: (objectDef: OkfObjectDef) => void;
}

function columnDotClass(id: OkfBoardColumnId): string {
  switch (id) {
    case "draft":
      return styles.dotDraft;
    case "human-reviewed":
      return styles.dotVerified;
    case "contested":
      return styles.dotDanger;
    case "deprecated":
      return styles.dotDeprecated;
    default:
      return styles.dotUnverified;
  }
}

function cardPersonName(rec: OkfRecord): string | null {
  const raw = (rec.properties.assignee || rec.properties.owner || "").trim();
  return raw && raw !== "—" ? raw : null;
}

function secondaryCardDetail(rec: OkfRecord): string | null {
  if (rec.properties.domain) return rec.properties.domain;
  if (rec.properties.role) return rec.properties.role;
  if (rec.properties.company) return rec.properties.company;
  if (rec.properties.due) return `Due ${rec.properties.due}`;
  if (rec.properties.date) return `${rec.entityType === "meeting" ? "Meeting" : "Date"} ${rec.properties.date}`;
  return null;
}

export function OkfObjectBoard({
  activeObject,
  rows,
  totalInObject,
  activeRecordPath,
  activeFilterCount,
  writable,
  verifyingPath = null,
  onOpenRecord,
  onQuickVerify,
  onRequestDeprecate,
  onSetDraftStatus,
  onResetFilters,
  onCreateNew,
}: OkfObjectBoardProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [draggingPath, setDraggingPath] = useState<string | null>(null);
  const [hoverColId, setHoverColId] = useState<OkfBoardColumnId | null>(null);
  const { progress, syncScrollFade } = useScrollFade(scrollRef, `${activeObject.id}:${rows.length}`);

  const columns = useMemo(() => groupRecordsForBoard(rows), [rows]);
  const summary = useMemo(() => computeTableSummary(rows), [rows]);
  const showObjectType = activeObject.id === "all" || activeObject.id === "needs_review";

  const draggingRecord = useMemo(
    () => (draggingPath ? rows.find((r) => r.path === draggingPath) ?? null : null),
    [draggingPath, rows],
  );

  const canHandleDropOn = (rec: OkfRecord, colId: OkfBoardColumnId): boolean => {
    if (!writable) return false;
    const base = canDropOnBoardColumn(rec, colId);
    if (!base.allowed) return false;
    if (colId === "human-reviewed") return Boolean(onQuickVerify);
    if (colId === "deprecated") return Boolean(onRequestDeprecate);
    if (colId === "draft") return Boolean(onSetDraftStatus);
    return false;
  };

  const clearDragState = () => {
    setDraggingPath(null);
    setHoverColId(null);
  };

  const handleCardDragStart = (e: DragEvent<HTMLElement>, rec: OkfRecord) => {
    setDraggingPath(rec.path);
    try {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", rec.path);
    } catch {
      /* jsdom or restricted drag environments */
    }
  };

  const handleColumnDragOver = (e: DragEvent<HTMLElement>, colId: OkfBoardColumnId) => {
    if (!draggingRecord) return;
    if (canHandleDropOn(draggingRecord, colId)) {
      e.preventDefault();
      try {
        e.dataTransfer.dropEffect = "move";
      } catch {
        /* ignore */
      }
    }
    if (hoverColId !== colId) setHoverColId(colId);
  };

  const handleColumnDragLeave = (e: DragEvent<HTMLElement>, colId: OkfBoardColumnId) => {
    const related = e.relatedTarget as Node | null;
    if (related && e.currentTarget.contains(related)) return;
    if (hoverColId === colId) setHoverColId(null);
  };

  const handleColumnDrop = (e: DragEvent<HTMLElement>, colId: OkfBoardColumnId) => {
    e.preventDefault();
    let droppedPath = draggingPath;
    if (!droppedPath) {
      try {
        droppedPath = e.dataTransfer.getData("text/plain") || null;
      } catch {
        droppedPath = null;
      }
    }
    clearDragState();
    if (!droppedPath) return;
    const rec = rows.find((r) => r.path === droppedPath);
    if (!rec || !canHandleDropOn(rec, colId)) return;

    if (colId === "human-reviewed") {
      onQuickVerify?.(rec.path);
    } else if (colId === "deprecated") {
      onRequestDeprecate?.(rec.path);
    } else if (colId === "draft") {
      onSetDraftStatus?.(rec.path);
    }
  };

  if (rows.length === 0) {
    return (
      <div className={styles.emptyState} data-testid="okf-board-empty">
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
            ? "Clear the active filters to restore all lifecycle lanes."
            : `Create a ${activeObject.singular.toLowerCase()} to track its OKF review lifecycle here.`}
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
      <ScrollArea
        orientation="both"
        className={styles.surfaceWrap}
        viewportRef={scrollRef}
        viewportClassName={styles.boardScroll}
        contentClassName={styles.boardContent}
        viewportProps={{ "data-testid": "okf-object-board" }}
        overlaySlot={<ScrollFade progress={progress} />}
        onScroll={syncScrollFade}
      >
        <div className={styles.boardGrid}>
            {columns.map((col) => {
              const dropMeta = draggingRecord ? canDropOnBoardColumn(draggingRecord, col.id) : null;
              const isDropAllowed = Boolean(draggingRecord && canHandleDropOn(draggingRecord, col.id));
              const isHovering = hoverColId === col.id && isDropAllowed;
              const colClassName = [
                styles.boardCol,
                col.rows.length === 0 ? styles.boardColEmpty : "",
                isDropAllowed ? styles.boardColDropValid : "",
                isHovering ? styles.boardColDropActive : "",
              ]
                .filter(Boolean)
                .join(" ");

              return (
                <section
                  key={col.id}
                  className={colClassName}
                  aria-label={`${col.label} (${col.rows.length})`}
                  data-empty={col.rows.length === 0 ? "true" : undefined}
                  onDragOver={(e) => handleColumnDragOver(e, col.id)}
                  onDragLeave={(e) => handleColumnDragLeave(e, col.id)}
                  onDrop={(e) => handleColumnDrop(e, col.id)}
                  data-testid={`okf-board-col-${col.id}`}
                >
                  <header className={styles.boardColHead}>
                    <span className={styles.boardColTitle}>
                      <span className={`${styles.dot} ${columnDotClass(col.id)}`} aria-hidden="true" />
                      <span>{col.label}</span>
                    </span>
                    <span className={styles.boardColCount} data-testid={`okf-board-count-${col.id}`}>
                      {col.rows.length}
                    </span>
                  </header>

                  {draggingRecord && dropMeta?.hint && (
                    <div
                      className={isDropAllowed ? styles.boardColDropHint : styles.boardColDropHintMuted}
                      data-testid={`okf-board-hint-${col.id}`}
                    >
                      {dropMeta.hint}
                    </div>
                  )}

                  <div className={styles.boardCardList}>
                    {col.rows.length === 0 ? (
                      <div className={styles.boardEmptyCol}>No records</div>
                    ) : (
                      col.rows.map((rec) => {
                        const detail = secondaryCardDetail(rec);
                        const person = cardPersonName(rec);
                        const objMeta = showObjectType ? getObjectDisplayMeta(rec.entityType) : null;
                        const canQuickVerify =
                          Boolean(onQuickVerify) &&
                          writable &&
                          rec.lifecycleStatus !== "deprecated" &&
                          (rec.trustTier !== "human-reviewed" ||
                            rec.contested ||
                            rec.stale ||
                            rec.verifiedBeforeLastChange);
                        const isVerifying = verifyingPath === rec.path;
                        const isDragging = draggingPath === rec.path;
                        const isDraggable = writable && rec.lifecycleStatus !== "deprecated" && !isVerifying;

                        return (
                          <article
                            key={rec.path}
                            draggable={isDraggable}
                            onDragStart={(e) => isDraggable && handleCardDragStart(e, rec)}
                            onDragEnd={clearDragState}
                            className={[
                              styles.boardCard,
                              isDraggable ? styles.boardCardDraggable : "",
                              isDragging ? styles.boardCardDragging : "",
                              activeRecordPath === rec.path ? styles.boardCardActive : "",
                            ]
                              .filter(Boolean)
                              .join(" ")}
                            data-testid={`okf-board-article-${rec.path}`}
                          >
                            <button
                              type="button"
                              data-okf-nav-item="card"
                              className={styles.boardCardMain}
                              onClick={() => onOpenRecord(rec.path)}
                              data-testid={`okf-board-card-${rec.path}`}
                            >
                              {objMeta && (
                                <div className={styles.boardCardTypeRow}>
                                  <WebIcon name={objMeta.icon} size={11} />
                                  <span>{objMeta.singular}</span>
                                </div>
                              )}

                              <div
                                className={`${styles.boardCardTitle} ${rec.entityType === "person" ? styles.boardCardTitlePerson : ""} ${rec.lifecycleStatus === "deprecated" ? styles.nameCellDeprecated : ""}`}
                              >
                                {rec.entityType === "person" && (
                                  <span
                                    className={styles.boardPersonAvatar}
                                    aria-hidden="true"
                                    data-lead-shape="circle"
                                    data-avatar-style="orb"
                                    data-person-tone={getPersonAvatarTone(rec.title)}
                                  >
                                    <span className={styles.personOrbSr}>{getRecordMonogram(rec.title)}</span>
                                  </span>
                                )}
                                <span>{rec.title}</span>
                              </div>

                              {detail && (
                                <div className={styles.boardCardMeta}>
                                  <span>{detail}</span>
                                </div>
                              )}

                              {person && (
                                <div
                                  className={styles.boardCardPerson}
                                  data-testid={`okf-board-person-${rec.path}`}
                                >
                                  <span
                                    className={styles.boardPersonAvatar}
                                    aria-hidden="true"
                                    data-lead-shape="circle"
                                    data-avatar-style="orb"
                                    data-person-tone={getPersonAvatarTone(person)}
                                  >
                                    <span className={styles.personOrbSr}>{getRecordMonogram(person)}</span>
                                  </span>
                                  <span className={styles.boardPersonName} title={person}>
                                    {person}
                                  </span>
                                </div>
                              )}

                              {rec.tags.length > 0 && (
                                <div className={styles.boardTagRow}>
                                  {rec.tags.slice(0, 2).map((tag) => (
                                    <span key={tag} className={styles.tagItem}>{tag}</span>
                                  ))}
                                </div>
                              )}

                              <div className={styles.boardCardMeta}>
                                <span
                                  className={rec.stale || rec.staleMalformed ? styles.staleText : undefined}
                                  title={
                                    rec.staleMalformed && rec.staleAfter
                                      ? `Malformed stale_after: ${rec.staleAfter}`
                                      : undefined
                                  }
                                >
                                  {rec.staleMalformed
                                    ? "Invalid review date"
                                    : rec.staleAfter
                                      ? `Review ${rec.staleAfter}`
                                      : rec.updatedAt
                                        ? `Updated ${rec.updatedAt.slice(0, 10)}`
                                        : rec.folder}
                                </span>
                                {rec.sourcesCount > 0 && (
                                  <span>
                                    {rec.sourcesCount} {rec.sourcesCount === 1 ? "source" : "sources"}
                                  </span>
                                )}
                              </div>
                            </button>

                            {canQuickVerify && (rec.contested || rec.stale) ? (
                              <div className={styles.boardCardActions}>
                                <span
                                  className={
                                    rec.contested ? styles.boardCardStatusDanger : styles.boardCardStatusWarn
                                  }
                                >
                                  {rec.contested ? "Contested" : "Overdue"}
                                </span>
                                <button
                                  type="button"
                                  className={styles.ghostBtn}
                                  disabled={isVerifying}
                                  onClick={() => onQuickVerify?.(rec.path)}
                                  data-testid={`okf-board-verify-${rec.path}`}
                                >
                                  <WebIcon name="check" size={12} />
                                  <span>{isVerifying ? "Verifying…" : "Verify"}</span>
                                </button>
                              </div>
                            ) : canQuickVerify ? (
                              <div
                                className={styles.boardCardVerifyFloat}
                                data-verifying={isVerifying ? "true" : undefined}
                              >
                                <button
                                  type="button"
                                  className={styles.boardCardVerifyBtn}
                                  disabled={isVerifying}
                                  onClick={() => onQuickVerify?.(rec.path)}
                                  data-testid={`okf-board-verify-${rec.path}`}
                                >
                                  <WebIcon name="check" size={12} />
                                  <span>{isVerifying ? "Verifying…" : "Verify"}</span>
                                </button>
                              </div>
                            ) : null}
                          </article>
                        );
                      })
                    )}
                  </div>

                  {col.id === "draft" && onCreateNew && writable && (
                    <button
                      type="button"
                      className={styles.boardQuickAddBtn}
                      onClick={() => onCreateNew(activeObject)}
                      data-testid="okf-board-quick-add"
                    >
                      <WebIcon name="plus" size={12} />
                      <span>New {activeObject.singular}</span>
                    </button>
                  )}
                </section>
              );
            })}
          </div>
      </ScrollArea>

      <footer className={styles.tableFooter} data-testid="okf-board-footer" aria-label="Board summary">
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
        </div>

        <div className={styles.tableFooterActions}>
          {isFilteredView && <span>Filtered from {effectiveTotalInObject}</span>}
          {writable && <span>Drag cards to Verify, Draft, or Deprecate</span>}
        </div>
      </footer>
    </div>
  );
}
