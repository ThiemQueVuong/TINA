"use client";
/** OkfObjectBoard — Twenty-style OKF Lifecycle Kanban board with full-height lanes,
 *  drag-and-drop transitions (`Draft`, `Human-reviewed`, `Deprecated`), object badges,
 *  tags, Draft quick-add, and reconciled bottom summary bar. */
import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { ContextMenuPortal } from "../../ui-kit/arc/context-menu";
import { KnowledgeIcon } from "./KnowledgeIcon";
import { buildRecordContextMenuItems, useRecordContextMenu } from "./OkfRecordContextMenu";
import {
  CompanyLogo,
  SourceBrandMark,
  SourceBrandStack,
  detectSourceBrand,
  resolveCompanyDomain,
  resolveMeetingBrand,
} from "./OkfBrandMarks";
import { ScrollArea } from "../../ui-kit/ScrollArea";
import { ScrollFade, useScrollFade } from "../../ui-kit/ScrollFade";
import {
  canDropOnBoardColumn,
  classifyBoardColumn,
  computeTableSummary,
  getObjectDisplayMeta,
  getPersonAvatarTone,
  getRecordMonogram,
  groupRecordsForBoardBy,
  readOkfBoardGroupBy,
  writeOkfBoardGroupBy,
  type OkfBoardColumnId,
  type OkfBoardGroupBy,
  type OkfBoardLane,
  type OkfMeetingPlatformRef,
  type OkfObjectDef,
  type OkfRecord,
} from "./okfWorkspaceModel";
import styles from "./okfObjectWorkspace.module.css";

const BOARD_LANE_INITIAL_LIMIT = 12;

export interface OkfObjectBoardProps {
  activeObject: OkfObjectDef;
  rows: readonly OkfRecord[];
  totalInObject?: number;
  activeRecordPath: string | null;
  activeFilterCount: number;
  writable: boolean;
  verifyingPath?: string | null;
  meetingLookup?: ReadonlyMap<string, OkfMeetingPlatformRef> | null;
  onOpenRecord: (path: string) => void;
  onOpenFullPage?: (path: string) => void;
  onAskTinaRecord?: (path: string, title: string) => void;
  onQuickVerify?: (path: string) => void;
  onRequestDeprecate?: (path: string) => void;
  onSetDraftStatus?: (path: string) => void;
  onResetFilters: () => void;
  onCreateNew?: (objectDef: OkfObjectDef) => void;
}

function laneDotClass(tone?: OkfBoardLane["tone"]): string {
  switch (tone) {
    case "draft":
    case "medium":
      return styles.dotDraft;
    case "human-reviewed":
      return styles.dotVerified;
    case "contested":
    case "high":
      return styles.dotDanger;
    case "deprecated":
    case "low":
      return styles.dotDeprecated;
    default:
      return styles.dotUnverified;
  }
}

function trustBadgeLabel(rec: OkfRecord): string {
  const col = classifyBoardColumn(rec);
  if (col === "human-reviewed") return "Verified";
  if (col === "contested") return "Contested";
  if (col === "deprecated") return "Deprecated";
  if (col === "draft") return "Draft";
  return "Unverified";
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
  meetingLookup = null,
  onOpenRecord,
  onOpenFullPage,
  onAskTinaRecord,
  onQuickVerify,
  onRequestDeprecate,
  onSetDraftStatus,
  onResetFilters,
  onCreateNew,
}: OkfObjectBoardProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [draggingPath, setDraggingPath] = useState<string | null>(null);
  const [hoverColId, setHoverColId] = useState<OkfBoardColumnId | null>(null);
  const [groupByPref, setGroupByPref] = useState<OkfBoardGroupBy>(() => readOkfBoardGroupBy());
  const [expandedLanes, setExpandedLanes] = useState<Record<string, boolean>>({});
  const [boardNotice, setBoardNotice] = useState<string | null>(null);
  const boardNoticeTimerRef = useRef<number | null>(null);
  const cardContextMenu = useRecordContextMenu();

  useEffect(() => {
    return () => {
      if (boardNoticeTimerRef.current !== null) window.clearTimeout(boardNoticeTimerRef.current);
    };
  }, []);

  const groupOptions = useMemo<ReadonlyArray<{ id: OkfBoardGroupBy; label: string }>>(() => {
    const opts: Array<{ id: OkfBoardGroupBy; label: string }> = [{ id: "trust", label: "Trust" }];
    if (activeObject.id === "all" || activeObject.id === "needs_review") {
      opts.push({ id: "object", label: "Object" });
    }
    const hasPriority = rows.some((r) => Boolean((r.properties.priority || "").trim()));
    if (activeObject.id === "task" || hasPriority) {
      opts.push({ id: "priority", label: "Priority" });
    }
    return opts;
  }, [activeObject.id, rows]);

  const effectiveGroupBy: OkfBoardGroupBy = groupOptions.some((o) => o.id === groupByPref)
    ? groupByPref
    : "trust";
  const isTrustMode = effectiveGroupBy === "trust";

  const { progress, syncScrollFade } = useScrollFade(
    scrollRef,
    `${activeObject.id}:${rows.length}:${effectiveGroupBy}`,
  );

  useEffect(() => {
    setExpandedLanes({});
    setDraggingPath(null);
    setHoverColId(null);
  }, [activeObject.id, effectiveGroupBy]);

  const handleGroupByChange = (next: OkfBoardGroupBy) => {
    setGroupByPref(next);
    writeOkfBoardGroupBy(next);
  };

  const toggleLaneExpand = (laneId: string) => {
    setExpandedLanes((prev) => ({ ...prev, [laneId]: !prev[laneId] }));
  };

  const columns = useMemo(
    () => groupRecordsForBoardBy(rows, effectiveGroupBy),
    [rows, effectiveGroupBy],
  );
  const summary = useMemo(() => computeTableSummary(rows), [rows]);
  const showObjectType =
    effectiveGroupBy !== "object" && (activeObject.id === "all" || activeObject.id === "needs_review");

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
            <KnowledgeIcon name="plus" size={14} />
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
      {groupOptions.length > 1 && (
        <div className={styles.boardTopBar}>
          <div className={styles.boardGroupBar} role="group" aria-label="Group board by" data-testid="okf-board-group-by">
            <span className={styles.boardGroupLabel}>Group by</span>
            <div className={styles.densityToggle}>
              {groupOptions.map((opt) => {
                const active = effectiveGroupBy === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`${styles.densityBtn} ${active ? styles.densityBtnActive : ""}`}
                    aria-pressed={active}
                    onClick={() => handleGroupByChange(opt.id)}
                    data-testid={`okf-board-group-${opt.id}`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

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
              const trustColId = isTrustMode ? (col.id as OkfBoardColumnId) : null;
              const dropMeta =
                isTrustMode && draggingRecord && trustColId
                  ? canDropOnBoardColumn(draggingRecord, trustColId)
                  : null;
              const isDropAllowed = Boolean(
                isTrustMode && draggingRecord && trustColId && canHandleDropOn(draggingRecord, trustColId),
              );
              const isHovering = Boolean(trustColId && hoverColId === trustColId && isDropAllowed);
              const isExpanded = Boolean(expandedLanes[col.id]);
              const hiddenCount = Math.max(0, col.rows.length - BOARD_LANE_INITIAL_LIMIT);
              const visibleRows = isExpanded ? col.rows : col.rows.slice(0, BOARD_LANE_INITIAL_LIMIT);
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
                  onDragOver={trustColId ? (e) => handleColumnDragOver(e, trustColId) : undefined}
                  onDragLeave={trustColId ? (e) => handleColumnDragLeave(e, trustColId) : undefined}
                  onDrop={trustColId ? (e) => handleColumnDrop(e, trustColId) : undefined}
                  data-testid={`okf-board-col-${col.id}`}
                >
                  <header className={styles.boardColHead}>
                    <span className={styles.boardColTitle}>
                      {col.icon ? (
                        <KnowledgeIcon name={col.icon} size={13} className={styles.boardColIcon} />
                      ) : (
                        <span className={`${styles.dot} ${laneDotClass(col.tone)}`} aria-hidden="true" />
                      )}
                      <span>{col.label}</span>
                    </span>
                    <span className={styles.boardColCount} data-testid={`okf-board-count-${col.id}`}>
                      {col.rows.length}
                    </span>
                  </header>

                  {isTrustMode && draggingRecord && dropMeta?.hint && (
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
                      visibleRows.map((rec) => {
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
                        const isDraggable =
                          isTrustMode && writable && rec.lifecycleStatus !== "deprecated" && !isVerifying;
                        const cardMeetingBrand =
                          rec.entityType === "meeting" && !objMeta
                            ? resolveMeetingBrand({
                                path: rec.path,
                                properties: rec.properties,
                                title: rec.title,
                                meetingLookup,
                              })
                            : null;
                        const linkedMeetingId =
                          rec.entityType !== "meeting" ? (rec.properties.meeting_id || "").trim() || null : null;
                        const hasLinkedMeetingBrand = Boolean(
                          linkedMeetingId && detectSourceBrand({ meetingId: linkedMeetingId, meetingLookup }),
                        );

                        return (
                          <article
                            key={rec.path}
                            draggable={isDraggable}
                            onDragStart={(e) => isDraggable && handleCardDragStart(e, rec)}
                            onDragEnd={clearDragState}
                            onContextMenu={(e) => cardContextMenu.openAtEvent(e, rec)}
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
                              onKeyDown={(e) => {
                                if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  cardContextMenu.openAtElement(e.currentTarget, rec);
                                }
                              }}
                              data-testid={`okf-board-card-${rec.path}`}
                            >
                              {objMeta && (
                                <div className={styles.boardCardTypeRow}>
                                  {rec.entityType === "meeting" ? (
                                    <SourceBrandMark
                                      brand={resolveMeetingBrand({
                                        path: rec.path,
                                        properties: rec.properties,
                                        title: rec.title,
                                        meetingLookup,
                                      })}
                                      size={11}
                                      fallbackIcon={objMeta.icon}
                                    />
                                  ) : (
                                    <KnowledgeIcon name={objMeta.icon} size={11} />
                                  )}
                                  <span>{objMeta.singular}</span>
                                </div>
                              )}

                              <div
                                className={`${styles.boardCardTitle} ${rec.entityType === "person" || rec.entityType === "company" || cardMeetingBrand ? styles.boardCardTitlePerson : ""} ${rec.lifecycleStatus === "deprecated" ? styles.nameCellDeprecated : ""}`}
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
                                {rec.entityType === "company" && (
                                  <CompanyLogo
                                    name={rec.title}
                                    domain={resolveCompanyDomain(rec.properties)}
                                    logo={rec.properties.logo}
                                    size="xs"
                                  />
                                )}
                                {cardMeetingBrand && <SourceBrandMark brand={cardMeetingBrand} size={14} />}
                                <span className={styles.boardCardTitleText} title={rec.title}>
                                  {rec.title}
                                </span>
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
                                        ? isTrustMode
                                          ? `Updated ${rec.updatedAt.slice(0, 10)}`
                                          : rec.updatedAt.slice(0, 10)
                                        : rec.folder}
                                </span>
                                {!isTrustMode ? (
                                  <span className={styles.boardTrustHint}>
                                    <span
                                      className={`${styles.dot} ${laneDotClass(classifyBoardColumn(rec))}`}
                                      aria-hidden="true"
                                    />
                                    <span>{trustBadgeLabel(rec)}</span>
                                  </span>
                                ) : rec.sourcesCount > 0 || hasLinkedMeetingBrand ? (
                                  <SourceBrandStack
                                    resources={rec.sourceResources}
                                    count={rec.sourcesCount}
                                    size={11}
                                    showLabel
                                    meetingId={linkedMeetingId}
                                    meetingLookup={meetingLookup}
                                    testId={`okf-board-sources-${rec.path}`}
                                  />
                                ) : null}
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
                                  <KnowledgeIcon name="check" size={12} weight="bold" />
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
                                  <KnowledgeIcon name="check" size={12} weight="bold" />
                                  <span>{isVerifying ? "Verifying…" : "Verify"}</span>
                                </button>
                              </div>
                            ) : null}
                          </article>
                        );
                      })
                    )}
                  </div>

                  {hiddenCount > 0 && (
                    <button
                      type="button"
                      className={styles.boardExpandBtn}
                      aria-expanded={isExpanded}
                      onClick={() => toggleLaneExpand(col.id)}
                      data-testid={`okf-board-expand-${col.id}`}
                    >
                      {isExpanded ? "Show less" : `Show ${hiddenCount} more`}
                    </button>
                  )}

                  {isTrustMode && col.id === "draft" && onCreateNew && writable && (
                    <button
                      type="button"
                      className={styles.boardQuickAddBtn}
                      onClick={() => onCreateNew(activeObject)}
                      data-testid="okf-board-quick-add"
                    >
                      <KnowledgeIcon name="plus" size={12} />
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
          </span>
        </div>

        <div className={styles.tableFooterActions}>
          {boardNotice && (
            <span role="status" aria-live="polite">
              {boardNotice}
            </span>
          )}
          {isFilteredView && <span>Filtered from {effectiveTotalInObject}</span>}
          {writable && (
            <span>
              {isTrustMode
                ? "Drag cards to Verify, Draft, or Deprecate"
                : "Switch to Trust grouping to drag cards"}
            </span>
          )}
        </div>
      </footer>

      {cardContextMenu.state.record && (
        <ContextMenuPortal
          open={cardContextMenu.state.open}
          x={cardContextMenu.state.x}
          y={cardContextMenu.state.y}
          openKey={cardContextMenu.state.openKey}
          label={`Actions for ${cardContextMenu.state.record.title}`}
          menuTestId="okf-record-context-menu"
          returnFocusEl={cardContextMenu.state.returnFocusEl}
          onClose={cardContextMenu.close}
          items={buildRecordContextMenuItems({
            record: cardContextMenu.state.record,
            writable,
            onOpenRecord,
            onOpenFullPage,
            onQuickVerify,
            onAskTinaRecord,
            onRequestDeprecate,
            onCopiedWikilink: (copiedTitle) => {
              setBoardNotice(`Copied [[${copiedTitle}]]`);
              if (boardNoticeTimerRef.current !== null) window.clearTimeout(boardNoticeTimerRef.current);
              boardNoticeTimerRef.current = window.setTimeout(() => setBoardNotice(null), 2400);
            },
          })}
        />
      )}
    </div>
  );
}
