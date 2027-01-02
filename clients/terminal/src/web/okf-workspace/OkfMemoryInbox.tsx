"use client";
/** OkfMemoryInbox — Twenty-style Strands Memory Inbox for reviewing hidden long-term facts,
 *  selecting bullets, 1-click promoting to OKF v0.3 draft pages, or removing stale memories. */
import { useEffect, useMemo, useRef, useState } from "react";
import { KnowledgeIcon } from "./KnowledgeIcon";
import { SOURCE_BRAND_LABELS, SourceBrandMark, detectSourceBrand } from "./OkfBrandMarks";
import brandStyles from "./okfBrandMarks.module.css";
import { ScrollArea } from "../../ui-kit/ScrollArea";
import { ScrollFade, useScrollFade } from "../../ui-kit/ScrollFade";
import { ConfirmMorph } from "../../ui-kit/arc/confirm-morph";
import {
  deleteWorkspaceMemory,
  promoteWorkspaceMemory,
  type MemoryPromoteResult,
  type WorkspaceMemoryList,
  type WorkspaceMemoryTopic,
} from "../../surfaces/workspaceApi";
import styles from "./okfObjectWorkspace.module.css";

const PROMOTE_OBJECT_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "concept", label: "Concept" },
  { value: "decision", label: "Decision" },
  { value: "project", label: "Project" },
  { value: "company", label: "Company" },
  { value: "person", label: "Person" },
  { value: "task", label: "Task" },
  { value: "meeting", label: "Meeting" },
];

const STALE_DAY_OPTIONS = [30, 60, 90, 180] as const;

export interface OkfMemoryInboxProps {
  memoryData: WorkspaceMemoryList | null;
  loading: boolean;
  targetWorkspaceSlug?: string;
  targetWorkspaceName: string;
  targetWorkspaceIsShared: boolean;
  targetWorkspaceWritable: boolean;
  onOpenMobileSidebar?: () => void;
  onRefresh: () => void | Promise<void>;
  onPromoted: (result: MemoryPromoteResult) => void | Promise<void>;
  onOpenPromotedDoc?: (path: string, promotedToPersonalFallback: boolean) => void;
}

export function OkfMemoryInbox({
  memoryData,
  loading,
  targetWorkspaceSlug,
  targetWorkspaceName,
  targetWorkspaceIsShared,
  targetWorkspaceWritable,
  onOpenMobileSidebar,
  onRefresh,
  onPromoted,
  onOpenPromotedDoc,
}: OkfMemoryInboxProps) {
  const [query, setQuery] = useState("");
  const [selectedTopicSlug, setSelectedTopicSlug] = useState<string | null>(null);
  const [checkedBullets, setCheckedBullets] = useState<Set<string>>(() => new Set());
  const [promoteTitle, setPromoteTitle] = useState("");
  const [conceptType, setConceptType] = useState("concept");
  const [staleDays, setStaleDays] = useState<number>(90);
  const [archiveAfter, setArchiveAfter] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmDeleteTopic, setConfirmDeleteTopic] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<{
    result: MemoryPromoteResult;
    personalFallback: boolean;
  } | null>(null);

  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const topics = memoryData?.topics ?? [];
  const { progress: listProgress, syncScrollFade: syncListFade } = useScrollFade(listScrollRef, `${topics.length}:${query}`);

  const filteredTopics = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return topics;
    return topics.filter((t) => {
      const hay = `${t.topic} ${t.title} ${t.bullets.join(" ")}`.toLowerCase();
      return hay.includes(q);
    });
  }, [topics, query]);

  const activeTopic: WorkspaceMemoryTopic | null = useMemo(() => {
    if (filteredTopics.length === 0) return null;
    return filteredTopics.find((t) => t.topic === selectedTopicSlug) ?? filteredTopics[0];
  }, [filteredTopics, selectedTopicSlug]);

  const activeBulletsKey = activeTopic ? activeTopic.bullets.join("\0") : "";

  // Clear last promoted banner when switching Spaces so "Open draft" never targets the wrong workspace
  useEffect(() => {
    setLastResult(null);
  }, [targetWorkspaceSlug]);

  // Reset per-topic defaults whenever the selected topic or its bullet content changes
  useEffect(() => {
    setConfirmDeleteTopic(false);
    setError(null);
    if (!activeTopic) {
      setCheckedBullets(new Set());
      setPromoteTitle("");
      return;
    }
    setCheckedBullets(new Set(activeTopic.bullets));
    setPromoteTitle(activeTopic.title);
    setConceptType(activeTopic.topic === "priority-projects" ? "project" : "concept");
  }, [activeTopic?.topic, activeBulletsKey]);

  const matchedBulletsTotal = useMemo(
    () => filteredTopics.reduce((sum, t) => sum + t.bullet_count, 0),
    [filteredTopics],
  );
  const allBulletsTotal = memoryData?.total_bullets ?? 0;

  const readOnlyFallback = !targetWorkspaceWritable;
  const privateOnlyFallback = Boolean(activeTopic?.private_only && targetWorkspaceIsShared);
  const personalFallback = privateOnlyFallback || readOnlyFallback;
  const effectiveSlug = personalFallback ? undefined : targetWorkspaceSlug;
  const effectiveWorkspaceLabel = personalFallback ? "My Space (private)" : targetWorkspaceName;
  const canPromote = Boolean(activeTopic) && checkedBullets.size > 0 && !busy;

  const toggleBullet = (bullet: string) => {
    setCheckedBullets((prev) => {
      const next = new Set(prev);
      if (next.has(bullet)) next.delete(bullet);
      else next.add(bullet);
      return next;
    });
  };

  const handlePromote = async () => {
    if (!activeTopic || checkedBullets.size === 0) return;
    setBusy(true);
    setError(null);
    setLastResult(null);
    try {
      const bullets = activeTopic.bullets.filter((b) => checkedBullets.has(b));
      const res = await promoteWorkspaceMemory({
        topic: activeTopic.topic,
        slug: effectiveSlug ?? null,
        title: promoteTitle.trim() || activeTopic.title,
        concept_type: conceptType,
        bullets,
        stale_after_days: staleDays,
        archive_from_memory: archiveAfter,
        commit: true,
      });
      setLastResult({ result: res, personalFallback });
      await onPromoted(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not promote memory topic.");
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSelectedBullets = async () => {
    if (!activeTopic || checkedBullets.size === 0) return;
    setBusy(true);
    setError(null);
    setLastResult(null);
    try {
      const bullets = activeTopic.bullets.filter((b) => checkedBullets.has(b));
      await deleteWorkspaceMemory({ topic: activeTopic.topic, bullets });
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete selected facts.");
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteWholeTopic = async () => {
    if (!activeTopic) return;
    setBusy(true);
    setError(null);
    setLastResult(null);
    try {
      await deleteWorkspaceMemory({ topic: activeTopic.topic });
      setConfirmDeleteTopic(false);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete memory topic.");
    } finally {
      setBusy(false);
    }
  };

  const countLabel =
    query.trim()
      ? `${filteredTopics.length} of ${topics.length} topics · ${matchedBulletsTotal} ${matchedBulletsTotal === 1 ? "fact" : "facts"}`
      : `${topics.length} ${topics.length === 1 ? "topic" : "topics"} · ${allBulletsTotal} ${allBulletsTotal === 1 ? "fact" : "facts"}`;

  return (
    <div className={styles.surfaceWrap} data-testid="okf-memory-inbox">
      <div className={styles.toolbar}>
        <div className={styles.toolbarHead}>
          <div className={styles.toolbarTitleGroup}>
            {onOpenMobileSidebar && (
              <button
                type="button"
                className={`${styles.ghostBtn} ${styles.mobileMenuBtn}`}
                onClick={onOpenMobileSidebar}
                aria-label="Open objects navigation"
              >
                <KnowledgeIcon name="sidebar" size={14} />
              </button>
            )}
            <span className={styles.objectGlyph}>
              <KnowledgeIcon name="memory" size={14} weight="duotone" />
            </span>
            <h2 className={styles.objectTitle}>Memory Inbox</h2>
            <span className={styles.headDivider} aria-hidden="true" />
            <span className={styles.sourceMeta}>Saved from chats · review before adding</span>
          </div>

          <div className={styles.toolbarActions}>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={loading || busy}
              onClick={() => void onRefresh()}
              data-testid="okf-memory-refresh"
            >
              <KnowledgeIcon name="refresh" size={13} />
              <span>{loading ? "Refreshing…" : "Refresh"}</span>
            </button>
          </div>
        </div>

        <div className={styles.toolbarSub}>
          <div className={styles.memorySearchWrap}>
            <span className={styles.inlineSearchIcon}>
              <KnowledgeIcon name="search" size={13} />
            </span>
            <input
              type="text"
              className={styles.memorySearchInput}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search saved facts…"
              aria-label="Search memory facts"
              data-testid="okf-memory-search"
            />
            {query && (
              <button
                type="button"
                className={styles.sidebarSearchClear}
                onClick={() => setQuery("")}
                aria-label="Clear memory search"
              >
                <KnowledgeIcon name="close" size={12} />
              </button>
            )}
          </div>

          <div className={styles.reconciledTotal} data-testid="okf-memory-count" aria-live="polite">
            {countLabel}
          </div>
        </div>
      </div>

      {lastResult && (
        <div className={styles.upgradeStrip} role="status" data-testid="okf-memory-promoted-banner">
          <span>
            Saved {lastResult.result.bullets_promoted}{" "}
            {lastResult.result.bullets_promoted === 1 ? "fact" : "facts"} to{" "}
            <strong>{lastResult.result.path}</strong>
            {lastResult.result.archived_from_memory ? " and cleared from inbox." : "."}
            {lastResult.result.archive_error ? ` (${lastResult.result.archive_error})` : ""}
            {lastResult.result.commit_error ? ` (${lastResult.result.commit_error})` : ""}
          </span>
          {onOpenPromotedDoc && (
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() => onOpenPromotedDoc(lastResult.result.path, lastResult.personalFallback)}
              data-testid="okf-memory-open-promoted"
            >
              <span>Open draft</span>
            </button>
          )}
        </div>
      )}

      {error && (
        <div className={styles.upgradeStrip} role="alert" style={{ color: "var(--tw-danger)" }}>
          <span>{error}</span>
          <button type="button" className={styles.ghostBtn} onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {loading && !memoryData ? (
        <div className={styles.emptyState}>
          <p className={styles.emptyCopy}>Loading saved facts…</p>
        </div>
      ) : filteredTopics.length === 0 ? (
        <div className={styles.emptyState} data-testid="okf-memory-empty">
          <KnowledgeIcon name="memory" size={22} weight="duotone" />
          <h3 className={styles.emptyTitle}>
            {query.trim() ? "No matching facts" : "Memory Inbox is clear"}
          </h3>
          <p className={styles.emptyCopy}>
            {query.trim()
              ? "Try a shorter keyword to search across saved topics."
              : "Facts remembered from your conversations appear here so you can review and save them as workspace pages."}
          </p>
          {query.trim() && (
            <button type="button" className={styles.ghostBtn} onClick={() => setQuery("")}>
              Clear search
            </button>
          )}
        </div>
      ) : (
        <div className={styles.memorySplit}>
          <div className={styles.memoryListPane}>
            <ScrollArea
              orientation="vertical"
              className={styles.surfaceWrap}
              viewportRef={listScrollRef}
              viewportClassName={styles.memoryListScroll}
              contentClassName={styles.memoryListContent}
              overlaySlot={<ScrollFade progress={listProgress} />}
              onScroll={syncListFade}
            >
                {filteredTopics.map((topic) => {
                  const selected = activeTopic?.topic === topic.topic;
                  const topicBrand = detectSourceBrand({
                    resource: topic.source_uri,
                    title: topic.title,
                  });
                  return (
                    <button
                      key={topic.topic}
                      type="button"
                      className={`${styles.memoryTopicBtn} ${selected ? styles.memoryTopicBtnActive : ""}`}
                      onClick={() => setSelectedTopicSlug(topic.topic)}
                      aria-pressed={selected}
                      data-testid={`okf-memory-topic-${topic.topic}`}
                    >
                      <div className={styles.memoryTopicHead}>
                        <span className={styles.memoryTopicTitle} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          {topicBrand && <SourceBrandMark brand={topicBrand} size={13} />}
                          <span>{topic.title}</span>
                        </span>
                        <span className={styles.navRowCount}>{topic.bullet_count}</span>
                      </div>
                      <div className={styles.memoryTopicSub}>
                        <span>{topic.private_only ? "Private only" : "Workspace candidate"}</span>
                        <span>{topic.updated_at ? topic.updated_at.slice(0, 10) : "—"}</span>
                      </div>
                    </button>
                  );
                })}
            </ScrollArea>
          </div>

          {activeTopic && (
            <ScrollArea
              orientation="vertical"
              className={styles.memoryDetailPane}
              viewportClassName={styles.memoryDetailViewport}
              contentClassName={styles.memoryDetailContent}
              data-testid="okf-memory-detail"
            >
              <div className={styles.memoryDetailHeader}>
                <div className={styles.memoryDetailHeading}>
                  <h3 className={styles.drawerTitle}>{activeTopic.title}</h3>
                  <div className={styles.memoryDetailMeta} title={activeTopic.source_uri}>
                    {(() => {
                      const activeTopicBrand = detectSourceBrand({
                        resource: activeTopic.source_uri,
                        title: activeTopic.title,
                      });
                      return activeTopicBrand ? (
                        <span className={brandStyles.sourceBrandChip} data-testid="okf-memory-source-brand">
                          <SourceBrandMark brand={activeTopicBrand} size={12} />
                          <span>{SOURCE_BRAND_LABELS[activeTopicBrand]}</span>
                        </span>
                      ) : null;
                    })()}
                    <span>
                      {checkedBullets.size} of {activeTopic.bullet_count} selected
                    </span>
                    {activeTopic.private_only && (
                      <span className={styles.memoryPrivatePill}>Private only</span>
                    )}
                    {activeTopic.updated_at && (
                      <span>Updated {activeTopic.updated_at.slice(0, 10)}</span>
                    )}
                  </div>
                </div>

                <div className={styles.memoryDetailActions}>
                  <ConfirmMorph
                    label="Delete topic"
                    icon={<KnowledgeIcon name="trash" size={12} />}
                    prompt="Delete this topic?"
                    confirmLabel="Confirm delete"
                    cancelLabel="Cancel"
                    pendingLabel="Deleting…"
                    doneLabel="Deleted"
                    tone="danger"
                    state={confirmDeleteTopic ? "confirming" : "idle"}
                    onStateChange={(next) => {
                      setConfirmDeleteTopic(next === "confirming");
                    }}
                    onConfirm={() => void handleDeleteWholeTopic()}
                    onCancel={() => setConfirmDeleteTopic(false)}
                    disabled={busy}
                    confirmTimeout={8000}
                    resultTimeout={0}
                    triggerTestId="okf-memory-delete-topic"
                    confirmTestId="okf-memory-confirm-delete"
                    className={styles.memoryConfirmMorph}
                  />
                </div>
              </div>

              <ul className={styles.bulletList} aria-label="Memory facts">
                {activeTopic.bullets.map((bullet, idx) => {
                  const checked = checkedBullets.has(bullet);
                  const bulletBrand = detectSourceBrand({ description: bullet });
                  return (
                    <li key={`${activeTopic.topic}-${idx}`} className={styles.bulletRow}>
                      <label className={styles.bulletLabel}>
                        <input
                          type="checkbox"
                          className={styles.checkbox}
                          checked={checked}
                          onChange={() => toggleBullet(bullet)}
                          aria-label={`Select fact ${idx + 1}`}
                        />
                        <span>
                          {bulletBrand && (
                            <span
                              style={{ display: "inline-flex", verticalAlign: "-2px", marginRight: 6 }}
                              title={SOURCE_BRAND_LABELS[bulletBrand]}
                            >
                              <SourceBrandMark brand={bulletBrand} size={13} />
                            </span>
                          )}
                          {bullet}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>

              <section className={styles.promoteCard} aria-label="Save facts as draft page">
                <div className={styles.promoteHead}>
                  <h4 className={styles.promoteTitle}>Save as draft page</h4>
                  <span className={styles.sourceMeta}>Destination: {effectiveWorkspaceLabel}</span>
                </div>

                {personalFallback && (
                  <div className={styles.memoryNotice} data-testid="okf-memory-private-notice">
                    {privateOnlyFallback
                      ? "Personal preferences stay private, so this saves to My Space instead of the shared space."
                      : `${targetWorkspaceName} is read-only, so this saves to My Space (private).`}
                  </div>
                )}

                <div className={styles.promoteGrid}>
                  <label className={`${styles.fieldGroup} ${styles.fieldGroupFull}`}>
                    <span>Title</span>
                    <input
                      type="text"
                      className={styles.textInput}
                      value={promoteTitle}
                      onChange={(e) => setPromoteTitle(e.target.value)}
                      placeholder={activeTopic.title}
                      data-testid="okf-memory-promote-title"
                    />
                  </label>

                  <label className={styles.fieldGroup}>
                    <span>Object</span>
                    <div className={styles.memorySelectWrap}>
                      <select
                        className={styles.memorySelect}
                        value={conceptType}
                        onChange={(e) => setConceptType(e.target.value)}
                        data-testid="okf-memory-promote-type"
                      >
                        {PROMOTE_OBJECT_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </select>
                      <span className={styles.memorySelectChevron} aria-hidden="true">
                        <KnowledgeIcon name="chevronDown" size={13} />
                      </span>
                    </div>
                  </label>

                  <label className={styles.fieldGroup}>
                    <span>Review in</span>
                    <div className={styles.memorySelectWrap}>
                      <select
                        className={styles.memorySelect}
                        value={staleDays}
                        onChange={(e) => setStaleDays(Number(e.target.value))}
                        data-testid="okf-memory-promote-stale"
                      >
                        {STALE_DAY_OPTIONS.map((d) => (
                          <option key={d} value={d}>{d} days</option>
                        ))}
                      </select>
                      <span className={styles.memorySelectChevron} aria-hidden="true">
                        <KnowledgeIcon name="chevronDown" size={13} />
                      </span>
                    </div>
                  </label>
                </div>

                <label className={styles.checkRow}>
                  <input
                    type="checkbox"
                    className={styles.checkbox}
                    checked={archiveAfter}
                    onChange={(e) => setArchiveAfter(e.target.checked)}
                    data-testid="okf-memory-promote-archive"
                  />
                  <span>Remove from inbox after saving</span>
                </label>

                <div className={styles.promoteFooter}>
                  <button
                    type="button"
                    className={styles.ghostBtn}
                    disabled={busy || checkedBullets.size === 0}
                    onClick={() => void handleDeleteSelectedBullets()}
                    data-testid="okf-memory-delete-selected"
                  >
                    Remove selected ({checkedBullets.size})
                  </button>

                  <button
                    type="button"
                    className={styles.primaryBtn}
                    disabled={!canPromote}
                    onClick={() => void handlePromote()}
                    data-testid="okf-memory-promote-submit"
                  >
                    <KnowledgeIcon name="check" size={13} weight="bold" />
                    <span>
                      {busy
                        ? "Saving…"
                        : `Save ${checkedBullets.size} ${checkedBullets.size === 1 ? "fact" : "facts"} as draft`}
                    </span>
                  </button>
                </div>
              </section>
            </ScrollArea>
          )}
        </div>
      )}
    </div>
  );
}
