"use client";
/** OkfRecordDrawer — Twenty-style Record Show Page drawer with clean Object breadcrumb,
 *  Prev/Next record stepping, inline click-to-edit OKF properties & tags, Relations tab,
 *  Markdown reading/editing, Sources, and History. */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { WebIcon } from "../Icons";
import { KnowledgeDocEditor } from "../KnowledgeDocEditor";
import {
  formatOkfDateInput,
  friendlyPageTitle,
  isOkfConceptPath,
  parseDocumentClean,
  safeExternalHttpUrl,
} from "../knowledgeFriendly";
import { MdxDoc } from "../../ui-kit/MdxDoc";
import { ScrollFade, useScrollFade } from "../../ui-kit/ScrollFade";
import { TinaPetAvatar } from "../../ui-kit/TinaPetAvatar";
import { DocMetaContext, DocNavContext, type DocNavigate } from "../../ui-kit/docLinks";
import {
  extractOutgoingRelations,
  getDrawerEditableFields,
  getObjectDisplayMeta,
  inferEntityTypeFromPath,
  type OkfDrawerFieldDef,
} from "./okfWorkspaceModel";
import styles from "./okfObjectWorkspace.module.css";

type DrawerTab = "content" | "relations" | "sources" | "history";

export interface OkfPropertyPatch {
  key: string;
  label: string;
  value?: string;
  list?: string[];
}

export interface OkfDrawerBacklink {
  path: string;
  line?: number;
  text?: string;
}

export interface OkfRecordDrawerProps {
  path: string;
  slug?: string;
  content: string | null;
  loading: boolean;
  writable: boolean;
  editing: boolean;
  draft: string;
  saveBusy: boolean;
  verifyBusy: boolean;
  propertyBusy?: boolean;
  devView: boolean;
  commitOnSave: boolean;
  commitMsg: string;
  files: string[];
  backlinks?: readonly OkfDrawerBacklink[];
  backlinksLoading?: boolean;
  prevPath?: string | null;
  nextPath?: string | null;
  recordIndex?: number;
  recordTotal?: number;
  resolveTitle: (p: string) => string;
  onDraftChange: (next: string) => void;
  onCommitOnSaveChange: (v: boolean) => void;
  onCommitMsgChange: (v: string) => void;
  onStartEdit: () => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onVerify: () => void;
  onPatchProperty?: (patch: OkfPropertyPatch) => Promise<boolean>;
  onOpenSupersede: () => void;
  onExpandFullPage: () => void;
  onClose: () => void;
  onNavigateDoc: DocNavigate;
  onStepRecord?: (path: string) => void;
  onAskTina?: (prompt: string) => void;
}

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeExternalDomainHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  return safeExternalHttpUrl(candidate);
}

export function OkfRecordDrawer({
  path,
  slug,
  content,
  loading,
  writable,
  editing,
  draft,
  saveBusy,
  verifyBusy,
  propertyBusy = false,
  devView,
  commitOnSave,
  commitMsg,
  files,
  backlinks = [],
  backlinksLoading = false,
  prevPath = null,
  nextPath = null,
  recordIndex = -1,
  recordTotal = 0,
  resolveTitle,
  onDraftChange,
  onCommitOnSaveChange,
  onCommitMsgChange,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
  onVerify,
  onPatchProperty,
  onOpenSupersede,
  onExpandFullPage,
  onClose,
  onNavigateDoc,
  onStepRecord,
  onAskTina,
}: OkfRecordDrawerProps) {
  const [activeTab, setActiveTab] = useState<DrawerTab>("content");
  const [editingFieldKey, setEditingFieldKey] = useState<string | null>(null);
  const [fieldDraft, setFieldDraft] = useState("");
  const [addingTag, setAddingTag] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  const [propFeedback, setPropFeedback] = useState<{ kind: "saved" | "error"; text: string } | null>(null);

  const feedbackTimerRef = useRef<number | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { progress, syncScrollFade } = useScrollFade(scrollRef, `${path}:${activeTab}:${editing}`);

  // Reset per-record UI state when switching records
  useEffect(() => {
    setActiveTab("content");
    setEditingFieldKey(null);
    setFieldDraft("");
    setAddingTag(false);
    setTagDraft("");
    setPropFeedback(null);
  }, [path]);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  const showFeedback = (kind: "saved" | "error", text: string) => {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setPropFeedback({ kind, text });
    if (kind === "saved") {
      feedbackTimerRef.current = window.setTimeout(() => {
        setPropFeedback(null);
        feedbackTimerRef.current = null;
      }, 2200);
    }
  };

  // Close drawer on Escape (cancels inline property edit first!) + Alt+ArrowUp/Down stepping
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        if (editingFieldKey !== null || addingTag) {
          setEditingFieldKey(null);
          setAddingTag(false);
          setTagDraft("");
          return;
        }
        if (editing) return;
        if (typeof document !== "undefined" && document.querySelector('[role="dialog"][aria-modal="true"]')) {
          return;
        }
        onClose();
        return;
      }
      if (e.altKey && !editing && editingFieldKey === null && !addingTag && onStepRecord) {
        if (e.key === "ArrowUp" && prevPath) {
          e.preventDefault();
          onStepRecord(prevPath);
        } else if (e.key === "ArrowDown" && nextPath) {
          e.preventDefault();
          onStepRecord(nextPath);
        }
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [editing, editingFieldKey, addingTag, onClose, onStepRecord, prevPath, nextPath]);

  const parsed = useMemo(() => {
    if (content === null) return null;
    return parseDocumentClean(content, path);
  }, [content, path]);

  const okf = parsed?.okf ?? null;
  const entityType = useMemo(
    () => inferEntityTypeFromPath(path, parsed?.fieldMap.type),
    [path, parsed?.fieldMap.type],
  );
  const objectMeta = useMemo(() => getObjectDisplayMeta(entityType), [entityType]);
  const editableFields = useMemo(() => getDrawerEditableFields(entityType), [entityType]);

  const canInlineEdit = writable && !editing && parsed !== null && Boolean(onPatchProperty);

  const canVerify =
    writable &&
    !editing &&
    parsed !== null &&
    isOkfConceptPath(path) &&
    okf !== null &&
    okf.lifecycleStatus !== "deprecated" &&
    (okf.trustTier !== "human-reviewed" || okf.isContested || okf.isStale || okf.verifiedBeforeLastChange);

  const canDeprecate =
    writable &&
    !editing &&
    parsed !== null &&
    isOkfConceptPath(path) &&
    okf !== null &&
    okf.lifecycleStatus !== "deprecated";

  const title = parsed?.displayTitle || friendlyPageTitle(path);
  const trustLabel =
    okf?.trustTier === "human-reviewed"
      ? "Human-reviewed"
      : okf?.trustTier === "machine-confirmed"
        ? "Machine-confirmed"
        : "Unverified";
  const trustDot =
    okf?.trustTier === "human-reviewed"
      ? styles.dotVerified
      : okf?.trustTier === "machine-confirmed"
        ? styles.dotMachine
        : styles.dotUnverified;

  const updatedLabel = useMemo(() => {
    const raw = parsed?.fieldMap.updated;
    if (!raw) return null;
    return /^\d{4}-\d{2}-\d{2}T/.test(raw) ? raw.slice(0, 10) : raw;
  }, [parsed?.fieldMap.updated]);

  const sourceBundlePaths = useMemo(
    () => (okf?.sources ?? []).map((s) => s.bundlePath).filter((p): p is string => Boolean(p)),
    [okf?.sources],
  );

  const outgoingRelations = useMemo(() => {
    if (!parsed) return [];
    return extractOutgoingRelations({
      body: parsed.body,
      path,
      supersededByPath: okf?.supersededByPath ?? null,
      sourceBundlePaths,
      files,
      resolveTitle,
    });
  }, [parsed, path, okf?.supersededByPath, sourceBundlePaths, files, resolveTitle]);

  const cleanBacklinks = useMemo(() => {
    const selfClean = path.replace(/^\/+/, "");
    const seen = new Set<string>();
    const list: Array<{ path: string; title: string; icon: ReturnType<typeof getObjectDisplayMeta>["icon"]; badge: string }> = [];
    for (const bl of backlinks) {
      const clean = (bl.path || "").replace(/^\/+/, "");
      if (!clean || clean === selfClean || seen.has(clean)) continue;
      if (!isOkfConceptPath(clean)) continue;
      seen.add(clean);
      const etype = inferEntityTypeFromPath(clean);
      const meta = getObjectDisplayMeta(etype);
      list.push({
        path: clean,
        title: resolveTitle(clean) || friendlyPageTitle(clean),
        icon: meta.icon,
        badge: meta.singular,
      });
    }
    return list;
  }, [backlinks, path, resolveTitle]);

  const totalRelationsCount = outgoingRelations.length + cleanBacklinks.length;

  const docMetaValue = useMemo(() => ({ path, slug }), [path, slug]);

  const commitInlineField = async (key: string, label: string, nextValue: string, prevValue: string) => {
    setEditingFieldKey(null);
    if (!onPatchProperty || propertyBusy) return;
    const cleanNext = nextValue.trim();
    const cleanPrev = prevValue.trim();
    if (cleanNext === cleanPrev) return;
    const ok = await onPatchProperty({ key, label, value: cleanNext });
    if (ok) showFeedback("saved", `Updated ${label}`);
    else showFeedback("error", `Could not update ${label}`);
  };

  const handleFieldKeyDown = (
    e: KeyboardEvent<HTMLInputElement | HTMLSelectElement>,
    key: string,
    label: string,
    prevValue: string,
  ) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void commitInlineField(key, label, fieldDraft, prevValue);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setEditingFieldKey(null);
      setFieldDraft("");
    }
  };

  const commitAddTag = async (raw: string) => {
    const clean = raw.replace(/,/g, "").trim();
    setAddingTag(false);
    setTagDraft("");
    if (!clean || !parsed || !onPatchProperty || propertyBusy) return;
    if (parsed.tags.some((t) => t.toLowerCase() === clean.toLowerCase())) return;
    const ok = await onPatchProperty({ key: "tags", label: "Tags", list: [...parsed.tags, clean] });
    if (ok) showFeedback("saved", "Added tag");
    else showFeedback("error", "Could not update tags");
  };

  const handleRemoveTag = async (tagToRemove: string) => {
    if (!parsed || !onPatchProperty || propertyBusy) return;
    const next = parsed.tags.filter((t) => t !== tagToRemove);
    const ok = await onPatchProperty({ key: "tags", label: "Tags", list: next });
    if (ok) showFeedback("saved", "Removed tag");
    else showFeedback("error", "Could not update tags");
  };

  const renderEditableFieldValue = (field: OkfDrawerFieldDef) => {
    const currentValue = parsed?.fieldMap[field.key] ?? "";
    const isEditingThis = editingFieldKey === field.key;

    if (isEditingThis && canInlineEdit) {
      if (field.kind === "select") {
        return (
          <div className={styles.propInlineWrap}>
            <select
              className={styles.propInlineSelect}
              aria-label={`Edit ${field.label}`}
              value={fieldDraft}
              autoFocus
              disabled={propertyBusy}
              onChange={(e) => {
                const next = e.target.value;
                setFieldDraft(next);
                void commitInlineField(field.key, field.label, next, currentValue);
              }}
              onBlur={() => setEditingFieldKey(null)}
              onKeyDown={(e) => handleFieldKeyDown(e, field.key, field.label, currentValue)}
              data-testid={`okf-prop-input-${field.key}`}
            >
              <option value="">None</option>
              {(field.options ?? []).map((opt) => (
                <option key={opt} value={opt}>{opt}</option>
              ))}
            </select>
          </div>
        );
      }
      return (
        <div className={styles.propInlineWrap}>
          <input
            type={field.kind === "date" ? "date" : field.kind === "email" ? "email" : "text"}
            className={styles.propInlineInput}
            aria-label={`Edit ${field.label}`}
            value={fieldDraft}
            placeholder={field.placeholder}
            autoFocus
            disabled={propertyBusy}
            onChange={(e) => setFieldDraft(e.target.value)}
            onBlur={() => void commitInlineField(field.key, field.label, fieldDraft, currentValue)}
            onKeyDown={(e) => handleFieldKeyDown(e, field.key, field.label, currentValue)}
            data-testid={`okf-prop-input-${field.key}`}
          />
          {currentValue && (
            <button
              type="button"
              className={styles.propClearBtn}
              disabled={propertyBusy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void commitInlineField(field.key, field.label, "", currentValue)}
              aria-label={`Clear ${field.label}`}
            >
              Clear
            </button>
          )}
        </div>
      );
    }

    const externalHref = field.kind === "url" ? normalizeExternalDomainHref(currentValue) : null;
    const mailtoHref =
      field.kind === "email" && SIMPLE_EMAIL_RE.test(currentValue.trim())
        ? `mailto:${currentValue.trim()}`
        : null;

    if (!canInlineEdit) {
      return (
        <>
          <span className={currentValue ? undefined : styles.propPlaceholder}>{currentValue || "—"}</span>
          {externalHref && (
            <a
              href={externalHref}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.propExtLink}
              aria-label={`Open ${currentValue}`}
              title={`Open ${currentValue}`}
            >
              <WebIcon name="externalLink" size={12} />
            </a>
          )}
          {mailtoHref && (
            <a href={mailtoHref} className={styles.propExtLink} aria-label={`Email ${currentValue}`}>
              <WebIcon name="externalLink" size={12} />
            </a>
          )}
        </>
      );
    }

    return (
      <>
        <button
          type="button"
          className={styles.propTriggerBtn}
          disabled={propertyBusy}
          onClick={() => {
            setEditingFieldKey(field.key);
            setFieldDraft(field.kind === "date" ? (formatOkfDateInput(currentValue) || currentValue) : currentValue);
          }}
          data-testid={`okf-prop-edit-${field.key}`}
        >
          <span className={currentValue ? undefined : styles.propPlaceholder}>
            {currentValue || field.placeholder}
          </span>
        </button>
        {externalHref && (
          <a
            href={externalHref}
            target="_blank"
            rel="noopener noreferrer"
            className={styles.propExtLink}
            aria-label={`Open ${currentValue}`}
            title={`Open ${currentValue}`}
          >
            <WebIcon name="externalLink" size={12} />
          </a>
        )}
        {mailtoHref && (
          <a href={mailtoHref} className={styles.propExtLink} aria-label={`Email ${currentValue}`}>
            <WebIcon name="externalLink" size={12} />
          </a>
        )}
      </>
    );
  };

  const staleDateInputValue = formatOkfDateInput(okf?.staleAfter ?? null);

  return (
    <aside
      className={styles.drawerBackdrop}
      aria-label={`${title} details`}
      data-testid="okf-record-drawer"
    >
      <header className={styles.drawerHeader}>
        <div className={styles.drawerBreadcrumb} title={path}>
          {onStepRecord && recordTotal > 1 && (
            <div className={styles.drawerStepper} role="group" aria-label="Step between records">
              <button
                type="button"
                className={styles.drawerStepBtn}
                disabled={!prevPath || editing}
                onClick={() => prevPath && onStepRecord(prevPath)}
                aria-label="Previous record"
                title="Previous record (Alt+↑)"
                data-testid="okf-drawer-prev"
              >
                <WebIcon name="chevronUp" size={13} />
              </button>
              <button
                type="button"
                className={styles.drawerStepBtn}
                disabled={!nextPath || editing}
                onClick={() => nextPath && onStepRecord(nextPath)}
                aria-label="Next record"
                title="Next record (Alt+↓)"
                data-testid="okf-drawer-next"
              >
                <WebIcon name="chevronDown" size={13} />
              </button>
              {recordIndex >= 0 && (
                <span className={styles.drawerStepCounter} data-testid="okf-drawer-position">
                  {recordIndex + 1}/{recordTotal}
                </span>
              )}
            </div>
          )}
          <WebIcon name={objectMeta.icon} size={13} />
          <span>{objectMeta.label}</span>
          <span className={styles.drawerCrumbSep} aria-hidden="true">/</span>
          <span className={styles.drawerCrumbTitle}>{title}</span>
        </div>

        <div className={styles.drawerHeadActions}>
          {onAskTina && (
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() => onAskTina(`Review and summarize ${path}`)}
              title="Ask Tina about this page"
              data-testid="okf-drawer-ask"
            >
              <TinaPetAvatar size={16} state="idle" animated={false} interactive={false} />
              <span>Ask Tina</span>
            </button>
          )}
          <button
            type="button"
            className={styles.ghostBtn}
            onClick={onExpandFullPage}
            title="Open full-page reader and editor"
            data-testid="okf-drawer-expand"
          >
            <WebIcon name="maximize" size={13} />
            <span>Full page</span>
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            onClick={onClose}
            aria-label="Close record drawer"
            data-testid="okf-drawer-close"
          >
            <WebIcon name="close" size={14} />
          </button>
        </div>
      </header>

      <div className={styles.drawerBodyWrap}>
        <ScrollFade progress={progress} />
        <div ref={scrollRef} className={styles.drawerScroll} onScroll={syncScrollFade}>
          {loading && content === null ? (
            <div className={styles.emptyState}>
              <p className={styles.emptyCopy}>Loading document…</p>
            </div>
          ) : parsed === null ? (
            <div className={styles.emptyState}>
              <p className={styles.emptyCopy}>Could not load this document.</p>
            </div>
          ) : (
            <>
              <div className={styles.drawerTitleRow}>
                <h2 className={styles.drawerTitle}>{title}</h2>
                <div className={styles.drawerActionStrip}>
                  {canVerify && (
                    <button
                      type="button"
                      className={styles.primaryBtn}
                      disabled={verifyBusy}
                      onClick={onVerify}
                      data-testid="okf-drawer-verify"
                    >
                      <WebIcon name="check" size={13} />
                      <span>
                        {verifyBusy
                          ? "Verifying…"
                          : okf?.verifiedBeforeLastChange
                            ? "Re-verify"
                            : "Verify"}
                      </span>
                    </button>
                  )}
                  {writable && !editing && (
                    <button
                      type="button"
                      className={styles.ghostBtn}
                      onClick={onStartEdit}
                      data-testid="okf-drawer-edit"
                    >
                      <WebIcon name="edit" size={13} />
                      <span>Edit</span>
                    </button>
                  )}
                  {canDeprecate && (
                    <button
                      type="button"
                      className={styles.ghostBtn}
                      onClick={onOpenSupersede}
                      data-testid="okf-drawer-deprecate"
                    >
                      <span>Deprecate</span>
                    </button>
                  )}
                </div>
              </div>

              {okf?.isContested && (
                <div className={`${styles.drawerBanner} ${styles.drawerBannerDanger}`} role="status">
                  <span>Contested decision — review sources before verifying.</span>
                  <button
                    type="button"
                    className={styles.ghostBtn}
                    onClick={() => setActiveTab("sources")}
                  >
                    View sources
                  </button>
                </div>
              )}

              {okf?.lifecycleStatus === "deprecated" && (
                <div className={styles.drawerBanner} role="status">
                  <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                    <strong>Deprecated concept</strong>
                    {okf.supersededByPath && (
                      <span>Replaced by {friendlyPageTitle(okf.supersededByPath)}</span>
                    )}
                  </div>
                  {okf.supersededByPath && (
                    <button
                      type="button"
                      className={styles.ghostBtn}
                      onClick={() => onNavigateDoc({ path: okf.supersededByPath! })}
                    >
                      Open replacement
                    </button>
                  )}
                </div>
              )}

              {!editing && (
                <section className={styles.propCard} aria-label="Document properties">
                  <div className={styles.propCardHead}>
                    <span>Properties</span>
                    {propertyBusy ? (
                      <span className={styles.sourceMeta} role="status">Saving…</span>
                    ) : propFeedback ? (
                      <span
                        className={propFeedback.kind === "error" ? styles.propSaveError : styles.propSaveState}
                        role="status"
                        data-testid="okf-prop-feedback"
                      >
                        {propFeedback.text}
                      </span>
                    ) : devView ? (
                      <span className={styles.sourceMeta}>{path}</span>
                    ) : null}
                  </div>

                  <dl className={styles.propGrid}>
                    <dt className={styles.propLabel}>Trust</dt>
                    <dd className={styles.propValue}>
                      <span className={styles.propStaticValue}>
                        <span className={styles.statusToken}>
                          <span className={`${styles.dot} ${trustDot}`} aria-hidden="true" />
                          <span>{trustLabel}</span>
                        </span>
                        {okf?.verifiedBeforeLastChange && (
                          <span className={styles.staleText}>Needs re-review</span>
                        )}
                        {okf?.latestHumanVerification?.by && (
                          <span className={styles.sourceMeta}>by {okf.latestHumanVerification.by}</span>
                        )}
                      </span>
                    </dd>

                    <dt className={styles.propLabel}>Lifecycle</dt>
                    <dd className={styles.propValue}>
                      <span className={styles.propStaticValue}>
                        {okf?.isContested
                          ? "Contested"
                          : okf?.lifecycleStatus === "deprecated"
                            ? "Deprecated"
                            : okf?.lifecycleStatus === "draft"
                              ? "Draft"
                              : "Stable"}
                      </span>
                    </dd>

                    {(canInlineEdit || okf?.staleAfter || okf?.staleMalformed) && (
                      <>
                        <dt className={styles.propLabel}>Review by</dt>
                        <dd className={`${styles.propValue} ${styles.tdTabular}`}>
                          {editingFieldKey === "stale_after" && canInlineEdit ? (
                            <div className={styles.propInlineWrap}>
                              <input
                                type="date"
                                className={styles.propInlineInput}
                                aria-label="Edit Review by date"
                                value={fieldDraft}
                                autoFocus
                                disabled={propertyBusy}
                                onChange={(e) => {
                                  const next = e.target.value;
                                  setFieldDraft(next);
                                  if (/^\d{4}-\d{2}-\d{2}$/.test(next)) {
                                    void commitInlineField("stale_after", "Review by", next, staleDateInputValue);
                                  }
                                }}
                                onBlur={() =>
                                  void commitInlineField("stale_after", "Review by", fieldDraft, staleDateInputValue)
                                }
                                onKeyDown={(e) =>
                                  handleFieldKeyDown(e, "stale_after", "Review by", staleDateInputValue)
                                }
                                data-testid="okf-prop-input-stale_after"
                              />
                              {(okf?.staleAfter || okf?.staleMalformed) && (
                                <button
                                  type="button"
                                  className={styles.propClearBtn}
                                  disabled={propertyBusy}
                                  onMouseDown={(e) => e.preventDefault()}
                                  onClick={() =>
                                    void commitInlineField("stale_after", "Review by", "", okf?.staleAfter ?? "__malformed__")
                                  }
                                  data-testid="okf-prop-clear-stale_after"
                                >
                                  Clear
                                </button>
                              )}
                            </div>
                          ) : canInlineEdit ? (
                            <button
                              type="button"
                              className={styles.propTriggerBtn}
                              disabled={propertyBusy}
                              onClick={() => {
                                setEditingFieldKey("stale_after");
                                setFieldDraft(staleDateInputValue);
                              }}
                              data-testid="okf-prop-edit-stale_after"
                            >
                              {okf?.staleMalformed ? (
                                <span
                                  className={styles.staleText}
                                  title={okf.staleAfter ? `Malformed stale_after: ${okf.staleAfter}` : undefined}
                                >
                                  Invalid date
                                </span>
                              ) : okf?.staleAfter ? (
                                <>
                                  <span>{staleDateInputValue || okf.staleAfter}</span>
                                  {okf.isStale && <span className={styles.staleText}>Stale</span>}
                                </>
                              ) : (
                                <span className={styles.propPlaceholder}>Set review date…</span>
                              )}
                            </button>
                          ) : okf?.staleMalformed ? (
                            <span
                              className={styles.staleText}
                              title={okf.staleAfter ? `Malformed stale_after: ${okf.staleAfter}` : undefined}
                            >
                              Invalid date
                            </span>
                          ) : (
                            <>
                              <span>{staleDateInputValue || okf?.staleAfter}</span>
                              {okf?.isStale && <span className={styles.staleText}>Stale</span>}
                            </>
                          )}
                        </dd>
                      </>
                    )}

                    {editableFields.map((field) => (
                      <div key={field.key} style={{ display: "contents" }}>
                        <dt className={styles.propLabel}>{field.label}</dt>
                        <dd className={styles.propValue}>{renderEditableFieldValue(field)}</dd>
                      </div>
                    ))}

                    {(canInlineEdit || parsed.tags.length > 0) && (
                      <>
                        <dt className={styles.propLabel}>Tags</dt>
                        <dd className={styles.propValue}>
                          <div className={styles.propTagWrap} data-testid="okf-prop-tags">
                            {parsed.tags.map((tag) => (
                              <span key={tag} className={styles.propTagChip}>
                                <span>{tag}</span>
                                {canInlineEdit && (
                                  <button
                                    type="button"
                                    className={styles.propTagRemove}
                                    disabled={propertyBusy}
                                    onClick={() => void handleRemoveTag(tag)}
                                    aria-label={`Remove tag ${tag}`}
                                    data-testid={`okf-tag-remove-${tag}`}
                                  >
                                    <WebIcon name="close" size={10} />
                                  </button>
                                )}
                              </span>
                            ))}
                            {canInlineEdit &&
                              (addingTag ? (
                                <input
                                  type="text"
                                  className={styles.propTagInput}
                                  value={tagDraft}
                                  placeholder="Tag name…"
                                  aria-label="New tag name"
                                  autoFocus
                                  disabled={propertyBusy}
                                  onChange={(e) => setTagDraft(e.target.value)}
                                  onBlur={() => void commitAddTag(tagDraft)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.key === ",") {
                                      e.preventDefault();
                                      void commitAddTag(tagDraft);
                                    } else if (e.key === "Escape") {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      setAddingTag(false);
                                      setTagDraft("");
                                    }
                                  }}
                                  data-testid="okf-tag-input"
                                />
                              ) : (
                                <button
                                  type="button"
                                  className={styles.propTagAddBtn}
                                  disabled={propertyBusy}
                                  onClick={() => setAddingTag(true)}
                                  data-testid="okf-tag-add"
                                >
                                  <WebIcon name="plus" size={10} />
                                  <span>Add tag</span>
                                </button>
                              ))}
                          </div>
                        </dd>
                      </>
                    )}

                    {updatedLabel && (
                      <>
                        <dt className={styles.propLabel}>Updated</dt>
                        <dd className={`${styles.propValue} ${styles.tdTabular}`}>
                          <span className={`${styles.propStaticValue} ${styles.sourceMeta}`}>{updatedLabel}</span>
                        </dd>
                      </>
                    )}
                  </dl>
                </section>
              )}

              {editing ? (
                <KnowledgeDocEditor
                  path={path}
                  slug={slug}
                  initialContent={content ?? ""}
                  draft={draft}
                  onDraftChange={onDraftChange}
                  files={files}
                  busy={saveBusy}
                  devView={devView}
                  commitOnSave={commitOnSave}
                  onCommitOnSaveChange={onCommitOnSaveChange}
                  commitMsg={commitMsg}
                  onCommitMsgChange={onCommitMsgChange}
                  onSave={onSaveEdit}
                  onCancel={onCancelEdit}
                  onNavigateDoc={onNavigateDoc}
                  resolveTitle={resolveTitle}
                />
              ) : (
                <>
                  <div className={styles.drawerTabs} role="tablist" aria-label="Record sections">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "content"}
                      className={`${styles.drawerTabBtn} ${activeTab === "content" ? styles.drawerTabBtnActive : ""}`}
                      onClick={() => setActiveTab("content")}
                      data-testid="okf-drawer-tab-content"
                    >
                      Content
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "relations"}
                      className={`${styles.drawerTabBtn} ${activeTab === "relations" ? styles.drawerTabBtnActive : ""}`}
                      onClick={() => setActiveTab("relations")}
                      data-testid="okf-drawer-tab-relations"
                    >
                      Relations ({totalRelationsCount})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "sources"}
                      className={`${styles.drawerTabBtn} ${activeTab === "sources" ? styles.drawerTabBtnActive : ""}`}
                      onClick={() => setActiveTab("sources")}
                      data-testid="okf-drawer-tab-sources"
                    >
                      Sources ({okf?.sources.length ?? 0})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "history"}
                      className={`${styles.drawerTabBtn} ${activeTab === "history" ? styles.drawerTabBtnActive : ""}`}
                      onClick={() => setActiveTab("history")}
                      data-testid="okf-drawer-tab-history"
                    >
                      History ({(okf?.verifiedEvents.length ?? 0) + (okf?.generatedBy ? 1 : 0)})
                    </button>
                  </div>

                  {activeTab === "content" && (
                    <div className={styles.drawerContentBox} data-testid="okf-drawer-content">
                      <DocNavContext.Provider value={onNavigateDoc}>
                        <DocMetaContext.Provider value={docMetaValue}>
                          <MdxDoc>{parsed.bodyWithoutLeadingH1}</MdxDoc>
                        </DocMetaContext.Provider>
                      </DocNavContext.Provider>
                    </div>
                  )}

                  {activeTab === "relations" && (
                    <div className={styles.relationsWrap} data-testid="okf-drawer-relations">
                      {outgoingRelations.length === 0 && cleanBacklinks.length === 0 && !backlinksLoading ? (
                        <p className={styles.emptyCopy}>
                          No linked records yet. Mention another record with <code>[[Name]]</code> to connect it in the
                          knowledge graph.
                        </p>
                      ) : (
                        <>
                          {outgoingRelations.length > 0 && (
                            <div className={styles.relationsGroup}>
                              <div className={styles.relationsGroupTitle}>
                                <span>Linked from this record</span>
                                <span>{outgoingRelations.length}</span>
                              </div>
                              {outgoingRelations.map((rel) => (
                                <button
                                  key={`out-${rel.path}`}
                                  type="button"
                                  className={styles.relationRow}
                                  onClick={() => onNavigateDoc({ path: rel.path })}
                                  data-testid={`okf-relation-out-${rel.path}`}
                                >
                                  <span className={styles.relationMain}>
                                    <span className={styles.relationIcon}>
                                      <WebIcon name={rel.icon} size={14} />
                                    </span>
                                    <span className={styles.relationTitle}>{rel.title}</span>
                                  </span>
                                  <span className={styles.relationBadge}>{rel.badge}</span>
                                </button>
                              ))}
                            </div>
                          )}

                          <div className={styles.relationsGroup}>
                            <div className={styles.relationsGroupTitle}>
                              <span>Referenced by</span>
                              <span>{backlinksLoading ? "…" : cleanBacklinks.length}</span>
                            </div>
                            {backlinksLoading ? (
                              <p className={styles.emptyCopy}>Finding referencing pages…</p>
                            ) : cleanBacklinks.length === 0 ? (
                              <p className={styles.emptyCopy}>No other pages mention this record yet.</p>
                            ) : (
                              cleanBacklinks.map((bl) => (
                                <button
                                  key={`in-${bl.path}`}
                                  type="button"
                                  className={styles.relationRow}
                                  onClick={() => onNavigateDoc({ path: bl.path })}
                                  data-testid={`okf-relation-in-${bl.path}`}
                                >
                                  <span className={styles.relationMain}>
                                    <span className={styles.relationIcon}>
                                      <WebIcon name={bl.icon} size={14} />
                                    </span>
                                    <span className={styles.relationTitle}>{bl.title}</span>
                                  </span>
                                  <span className={styles.relationBadge}>{bl.badge}</span>
                                </button>
                              ))
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  )}

                  {activeTab === "sources" && (
                    <div data-testid="okf-drawer-sources">
                      {okf && okf.sources.length > 0 ? (
                        <ul className={styles.sourceList}>
                          {okf.sources.map((src, idx) => (
                            <li key={`${src.resource}-${idx}`} className={styles.sourceItem}>
                              {src.externalHref ? (
                                <a
                                  href={src.externalHref}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className={styles.sourceTitleLink}
                                >
                                  <span>{src.label}</span>
                                  <WebIcon name="externalLink" size={12} />
                                </a>
                              ) : src.bundlePath ? (
                                <button
                                  type="button"
                                  className={styles.sourceTitleLink}
                                  onClick={() => onNavigateDoc({ path: src.bundlePath! })}
                                >
                                  <span>{src.label}</span>
                                </button>
                              ) : (
                                <span style={{ fontWeight: 550 }}>{src.label}</span>
                              )}
                              <span className={styles.sourceMeta}>
                                {src.resource}
                                {src.author ? ` · ${src.author}` : ""}
                                {src.lastModified ? ` · ${src.lastModified}` : ""}
                              </span>
                              {src.description && (
                                <span className={styles.sourceMeta}>{src.description}</span>
                              )}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className={styles.emptyCopy}>No OKF sources recorded on this page yet.</p>
                      )}
                    </div>
                  )}

                  {activeTab === "history" && (
                    <div data-testid="okf-drawer-history">
                      <ul className={styles.historyList}>
                        {okf?.verifiedEvents.map((ev, idx) => (
                          <li key={`v-${idx}`} className={styles.historyRow}>
                            <span>Verified by {ev.by}</span>
                            <span className={styles.sourceMeta}>{ev.at}</span>
                          </li>
                        ))}
                        {okf?.generatedBy && (
                          <li className={styles.historyRow}>
                            <span>Generated by {okf.generatedBy}</span>
                            <span className={styles.sourceMeta}>{okf.generatedAt ?? "—"}</span>
                          </li>
                        )}
                        {(!okf || (okf.verifiedEvents.length === 0 && !okf.generatedBy)) && (
                          <li className={styles.historyRow}>
                            <span className={styles.sourceMeta}>No OKF provenance events recorded yet.</span>
                          </li>
                        )}
                      </ul>
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </div>
    </aside>
  );
}
