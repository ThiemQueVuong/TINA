"use client";
/** OkfEnrichCell, OkfEnrichDetailPopover & OkfEnrichColumnEditor — Cell state crossfades
 *  (shimmer, drawn check, source link, failure retry), click-to-inspect detail popover,
 *  and inline header prompt editor for the OKF AI Enrich Column. */
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { KnowledgeIcon } from "./KnowledgeIcon";
import { SourceBrandMark, detectSourceBrand } from "./OkfBrandMarks";
import {
  sanitizeFrontmatterKey,
  type OkfEnrichCellState,
  type OkfEnrichColumnConfig,
  type OkfEnrichPreset,
} from "./okfEnrichColumn";
import styles from "./okfObjectWorkspace.module.css";

export function OkfEnrichCell({
  rowPath,
  rowTitle,
  existingValue,
  cell,
  writable,
  disabled,
  isInspecting = false,
  onRunRow,
  onInspect,
}: {
  rowPath: string;
  rowTitle: string;
  existingValue: string;
  cell?: OkfEnrichCellState;
  writable: boolean;
  disabled?: boolean;
  isInspecting?: boolean;
  onRunRow: () => void;
  onInspect?: (anchorEl: HTMLButtonElement) => void;
}) {
  const status = cell?.status ?? "idle";

  return (
    <div
      className={styles.enrichCell}
      data-enrich-status={status}
      data-testid={`okf-enrich-cell-${rowPath}`}
    >
      {status === "queued" ? (
        <span className={styles.enrichStateQueued}>
          <KnowledgeIcon name="clock" size={12} />
          <span>Queued</span>
        </span>
      ) : status === "running" ? (
        <span className={styles.enrichStateRunning}>
          <span className={styles.enrichSpinner} aria-hidden="true" />
          <span className={styles.enrichShimmerText} title={cell?.activity || "Enriching…"}>
            {cell?.activity || "Enriching…"}
          </span>
        </span>
      ) : status === "done" && cell?.value ? (
        <div className={styles.enrichStateDone}>
          <button
            type="button"
            className={`${styles.enrichValueTrigger} ${isInspecting ? styles.enrichValueTriggerActive : ""}`}
            aria-haspopup="dialog"
            aria-expanded={isInspecting}
            title="Click to read full value and details"
            data-testid={`okf-enrich-inspect-${rowPath}`}
            onClick={(e) => {
              e.stopPropagation();
              onInspect?.(e.currentTarget);
            }}
          >
            <span className={styles.enrichCheckIcon} aria-hidden="true">
              <KnowledgeIcon name="check" size={11} weight="bold" />
            </span>
            <span className={styles.enrichValueText}>{cell.value}</span>
          </button>
          {cell.source?.href ? (
            <a
              href={cell.source.href}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.enrichSourceLink}
              title={`Source: ${cell.source.label} (opens in new tab)`}
              aria-label={`Source ${cell.source.label} (opens in new tab)`}
              onClick={(e) => e.stopPropagation()}
            >
              <SourceBrandMark
                brand={detectSourceBrand({ url: cell.source.href, label: cell.source.label })}
                size={11}
              />
              <span>{cell.source.label}</span>
              <KnowledgeIcon name="arrowUpRight" size={10} />
            </a>
          ) : cell.source?.label ? (
            <span className={styles.enrichSourceBadge} title={cell.source.label}>
              <SourceBrandMark brand={detectSourceBrand({ label: cell.source.label })} size={11} />
              <span>{cell.source.label}</span>
            </span>
          ) : null}
          {writable && (
            <button
              type="button"
              className={styles.enrichRowActionBtn}
              disabled={disabled}
              aria-label={`Re-run enrichment for ${rowTitle}`}
              title={`Re-run ${rowTitle}`}
              data-testid={`okf-enrich-run-${rowPath}`}
              onClick={(e) => {
                e.stopPropagation();
                onRunRow();
              }}
            >
              <KnowledgeIcon name="rotateCcw" size={11} />
            </button>
          )}
        </div>
      ) : status === "failed" ? (
        <div className={styles.enrichStateFailed}>
          <button
            type="button"
            className={`${styles.enrichValueTrigger} ${isInspecting ? styles.enrichValueTriggerActive : ""}`}
            aria-haspopup="dialog"
            aria-expanded={isInspecting}
            title="Click to inspect failure details"
            data-testid={`okf-enrich-inspect-${rowPath}`}
            onClick={(e) => {
              e.stopPropagation();
              onInspect?.(e.currentTarget);
            }}
          >
            <KnowledgeIcon name="alertCircle" size={12} className={styles.enrichFailIcon} />
            <span className={styles.enrichFailText}>{cell?.error || "Failed"}</span>
          </button>
          {writable && (
            <button
              type="button"
              className={styles.enrichRetryBtn}
              disabled={disabled}
              aria-label={`Retry enrichment for ${rowTitle}`}
              data-testid={`okf-enrich-retry-${rowPath}`}
              onClick={(e) => {
                e.stopPropagation();
                onRunRow();
              }}
            >
              <KnowledgeIcon name="rotateCcw" size={10} />
              <span>Retry</span>
            </button>
          )}
        </div>
      ) : existingValue ? (
        <div className={styles.enrichStateExisting}>
          <button
            type="button"
            className={`${styles.enrichValueTrigger} ${isInspecting ? styles.enrichValueTriggerActive : ""}`}
            aria-haspopup="dialog"
            aria-expanded={isInspecting}
            title="Click to read full value and details"
            data-testid={`okf-enrich-inspect-${rowPath}`}
            onClick={(e) => {
              e.stopPropagation();
              onInspect?.(e.currentTarget);
            }}
          >
            <span className={styles.enrichValueText}>{existingValue}</span>
          </button>
          {writable && (
            <button
              type="button"
              className={styles.enrichRowActionBtn}
              disabled={disabled}
              aria-label={`Re-run enrichment for ${rowTitle}`}
              title={`Re-run ${rowTitle}`}
              data-testid={`okf-enrich-run-${rowPath}`}
              onClick={(e) => {
                e.stopPropagation();
                onRunRow();
              }}
            >
              <KnowledgeIcon name="rotateCcw" size={11} />
            </button>
          )}
        </div>
      ) : (
        <div className={styles.enrichStateIdle}>
          <span className={styles.enrichIdleLabel}>Not run</span>
          {writable && (
            <button
              type="button"
              className={styles.enrichRowActionBtn}
              disabled={disabled}
              aria-label={`Run enrichment for ${rowTitle}`}
              title={`Run ${rowTitle}`}
              data-testid={`okf-enrich-run-${rowPath}`}
              onClick={(e) => {
                e.stopPropagation();
                onRunRow();
              }}
            >
              <KnowledgeIcon name="play" size={10} weight="fill" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function OkfEnrichDetailPopover({
  popoverRef,
  style,
  column,
  rowTitle,
  existingValue,
  cell,
  writable,
  saving = false,
  onSaveValue,
  onRunRow,
  onOpenRecord,
  onClose,
}: {
  popoverRef: RefObject<HTMLDivElement | null>;
  style: CSSProperties;
  column: OkfEnrichColumnConfig;
  rowTitle: string;
  existingValue: string;
  cell?: OkfEnrichCellState;
  writable: boolean;
  saving?: boolean;
  onSaveValue?: (nextValue: string) => Promise<boolean | void>;
  onRunRow: () => void;
  onOpenRecord: () => void;
  onClose: () => void;
}) {
  const status = cell?.status ?? (existingValue ? "done" : "idle");
  const currentValue = (cell?.status === "done" ? cell.value : undefined) ?? existingValue;
  const isRunning = status === "running" || status === "queued";
  const isFailed = status === "failed";

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(currentValue);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!editing) setDraft(currentValue);
  }, [currentValue, editing]);

  useEffect(() => {
    if (editing) {
      textareaRef.current?.focus({ preventScroll: true });
      textareaRef.current?.select();
    }
  }, [editing]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopy = () => {
    const text = isFailed ? cell?.error || "" : currentValue;
    if (!text) return;
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(
        () => {
          setCopied(true);
          if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
          copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600);
        },
        () => {},
      );
    }
  };

  const commitEdit = async () => {
    if (!onSaveValue || saving) return;
    setSaveError(null);
    const res = await onSaveValue(draft.trim());
    if (res === false) {
      setSaveError("Could not save changes. Try again.");
      return;
    }
    setEditing(false);
  };

  return (
    <div
      ref={popoverRef}
      className={styles.enrichDetailPopover}
      style={style}
      role="dialog"
      aria-label={`${column.name} details for ${rowTitle}`}
      data-testid="okf-enrich-detail-popover"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (editing) {
            setEditing(false);
            setDraft(currentValue);
          } else {
            onClose();
          }
        }
      }}
    >
      <div className={styles.enrichDetailHead}>
        <div className={styles.enrichDetailHeading}>
          <KnowledgeIcon name="sparkleSmall" size={12} weight="duotone" className={styles.enrichHeadSparkle} />
          <span className={styles.enrichDetailColName}>{column.name}</span>
          <span className={styles.enrichDetailKey}>{column.targetKey}</span>
        </div>
        <button
          type="button"
          className={styles.enrichEditorClose}
          aria-label="Close details"
          onClick={onClose}
        >
          <KnowledgeIcon name="close" size={13} />
        </button>
      </div>

      <div className={styles.enrichDetailRecord} title={rowTitle}>
        {rowTitle}
      </div>

      {isRunning ? (
        <div className={styles.enrichDetailRunning}>
          <span className={styles.enrichSpinner} aria-hidden="true" />
          <span className={styles.enrichShimmerText}>{cell?.activity || "Enriching…"}</span>
        </div>
      ) : isFailed ? (
        <div className={styles.enrichDetailError} data-testid="okf-enrich-detail-error">
          <KnowledgeIcon name="alertCircle" size={13} weight="duotone" className={styles.enrichFailIcon} />
          <span>{cell?.error || "Enrichment failed."}</span>
        </div>
      ) : editing ? (
        <div className={styles.enrichDetailEditWrap}>
          <textarea
            ref={textareaRef}
            rows={3}
            className={styles.enrichEditorTextarea}
            aria-label={`Edit ${column.name}`}
            value={draft}
            disabled={saving}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                void commitEdit();
              }
            }}
            data-testid="okf-enrich-detail-input"
          />
          <div className={styles.enrichDetailEditActions}>
            {saveError && (
              <span className={styles.enrichDetailError} role="alert" style={{ marginRight: "auto" }}>
                {saveError}
              </span>
            )}
            <button
              type="button"
              className={styles.aiEditDiscardBtn}
              disabled={saving}
              onClick={() => {
                setEditing(false);
                setDraft(currentValue);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className={styles.aiEditApplyBtn}
              disabled={saving}
              onClick={() => void commitEdit()}
              data-testid="okf-enrich-detail-save"
            >
              <KnowledgeIcon name="check" size={12} weight="bold" />
              <span>{saving ? "Saving…" : "Save"}</span>
            </button>
          </div>
        </div>
      ) : (
        <p className={styles.enrichDetailValue} data-testid="okf-enrich-detail-value">
          {currentValue || "No value yet."}
        </p>
      )}

      <div className={styles.enrichDetailMeta}>
        {cell?.source?.href ? (
          <div className={styles.enrichDetailMetaRow}>
            <span className={styles.enrichDetailMetaLabel}>Source</span>
            <a
              href={cell.source.href}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.enrichSourceLink}
            >
              <SourceBrandMark
                brand={detectSourceBrand({ url: cell.source.href, label: cell.source.label })}
                size={11}
              />
              <span>{cell.source.label}</span>
              <KnowledgeIcon name="arrowUpRight" size={10} />
            </a>
          </div>
        ) : cell?.source?.label ? (
          <div className={styles.enrichDetailMetaRow}>
            <span className={styles.enrichDetailMetaLabel}>Source</span>
            <span className={styles.enrichDetailMetaValue} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <SourceBrandMark brand={detectSourceBrand({ label: cell.source.label })} size={11} />
              <span>{cell.source.label}</span>
            </span>
          </div>
        ) : (
          <div className={styles.enrichDetailMetaRow}>
            <span className={styles.enrichDetailMetaLabel}>Stored in</span>
            <span className={styles.enrichDetailMetaValue}>YAML frontmatter ({column.targetKey})</span>
          </div>
        )}
        <div className={styles.enrichDetailMetaRow}>
          <span className={styles.enrichDetailMetaLabel}>Prompt</span>
          <span className={styles.enrichDetailPromptText}>{column.prompt}</span>
        </div>
      </div>

      <div className={styles.enrichDetailFoot}>
        <button
          type="button"
          className={styles.enrichDetailOpenBtn}
          onClick={onOpenRecord}
          data-testid="okf-enrich-detail-open-record"
        >
          <span>Open page</span>
          <KnowledgeIcon name="arrowUpRight" size={12} />
        </button>

        <div className={styles.enrichDetailActions}>
          {!isRunning && (currentValue || isFailed) && (
            <button
              type="button"
              className={styles.enrichDetailIconBtn}
              aria-label={copied ? "Copied" : "Copy value"}
              title={copied ? "Copied" : "Copy"}
              onClick={handleCopy}
              data-testid="okf-enrich-detail-copy"
            >
              {copied ? <KnowledgeIcon name="check" size={12} weight="bold" /> : <KnowledgeIcon name="copy" size={12} />}
            </button>
          )}
          {writable && !isRunning && !isFailed && !editing && onSaveValue && (
            <button
              type="button"
              className={styles.enrichDetailActionBtn}
              onClick={() => setEditing(true)}
              data-testid="okf-enrich-detail-edit-btn"
            >
              <KnowledgeIcon name="edit" size={11} />
              <span>Edit</span>
            </button>
          )}
          {writable && !isRunning && (
            <button
              type="button"
              className={styles.enrichDetailActionBtn}
              onClick={() => {
                setEditing(false);
                onRunRow();
              }}
              data-testid="okf-enrich-detail-rerun"
            >
              <KnowledgeIcon name="rotateCcw" size={11} />
              <span>{isFailed ? "Retry" : "Re-run"}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function OkfEnrichColumnEditor({
  column,
  presets,
  triggerRef,
  onSave,
  onCancel,
}: {
  column: OkfEnrichColumnConfig;
  presets: readonly OkfEnrichPreset[];
  triggerRef?: React.RefObject<HTMLElement | null>;
  onSave: (next: OkfEnrichColumnConfig) => void;
  onCancel: (returnFocus?: boolean) => void;
}) {
  const [name, setName] = useState(column.name);
  const [targetKey, setTargetKey] = useState(column.targetKey);
  const [prompt, setPrompt] = useState(column.prompt);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const triggerElRef = useRef(triggerRef);
  triggerElRef.current = triggerRef;

  useEffect(() => {
    nameInputRef.current?.focus({ preventScroll: true });
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (editorRef.current?.contains(target)) return;
      if (triggerElRef.current?.current?.contains(target)) return;
      onCancelRef.current(false);
    };
    const onDocKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        onCancelRef.current(true);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onDocKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onDocKeyDown, true);
    };
  }, []);

  const commitSave = () => {
    const cleanName = name.trim() || column.name;
    const cleanKey = sanitizeFrontmatterKey(targetKey) || sanitizeFrontmatterKey(cleanName) || column.targetKey;
    const cleanPrompt = prompt.trim() || column.prompt;
    onSave({
      id: cleanKey,
      name: cleanName,
      targetKey: cleanKey,
      prompt: cleanPrompt,
    });
  };

  const handleKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onCancel(true);
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      commitSave();
    }
  };

  return (
    <div
      ref={editorRef}
      className={styles.enrichEditorPopover}
      role="dialog"
      aria-label="Configure AI Enrich column"
      data-testid="okf-enrich-editor"
      onKeyDown={handleKeyDown}
      onClick={(e) => e.stopPropagation()}
    >
      <div className={styles.enrichEditorHead}>
        <span className={styles.enrichEditorTitle}>
          <KnowledgeIcon name="sparkleSmall" size={12} weight="duotone" />
          <span>Edit AI column</span>
        </span>
        <button
          type="button"
          className={styles.enrichEditorClose}
          aria-label="Close column editor"
          onClick={() => onCancel(true)}
        >
          <KnowledgeIcon name="close" size={13} />
        </button>
      </div>

      {presets.length > 0 && (
        <div className={styles.enrichPresetRow} role="group" aria-label="Field presets">
          {presets.map((p) => {
            const active = targetKey.trim().toLowerCase() === p.targetKey;
            return (
              <button
                key={p.id}
                type="button"
                className={`${styles.enrichPresetChip} ${active ? styles.enrichPresetChipActive : ""}`}
                onClick={() => {
                  setName(p.name);
                  setTargetKey(p.targetKey);
                  setPrompt(p.prompt);
                }}
              >
                {p.name}
              </button>
            );
          })}
        </div>
      )}

      <div className={styles.enrichEditorGrid}>
        <label className={styles.enrichEditorField}>
          <span>Column name</span>
          <input
            ref={nameInputRef}
            type="text"
            className={styles.enrichEditorInput}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g., Industry"
            data-testid="okf-enrich-name-input"
          />
        </label>
        <label className={styles.enrichEditorField}>
          <span>OKF field key</span>
          <input
            type="text"
            className={styles.enrichEditorInput}
            value={targetKey}
            onChange={(e) => setTargetKey(e.target.value)}
            placeholder="e.g., industry"
            data-testid="okf-enrich-key-input"
          />
        </label>
      </div>

      <label className={styles.enrichEditorField}>
        <span>Prompt for Tina</span>
        <textarea
          rows={3}
          className={styles.enrichEditorTextarea}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Describe what Tina should extract for each row…"
          data-testid="okf-enrich-prompt-input"
        />
      </label>

      <div className={styles.enrichEditorFoot}>
        <span className={styles.enrichEditorHint}>Saves to YAML frontmatter</span>
        <div className={styles.enrichEditorActions}>
          <button type="button" className={styles.aiEditDiscardBtn} onClick={() => onCancel(true)}>
            Cancel
          </button>
          <button
            type="button"
            className={styles.aiEditApplyBtn}
            onClick={commitSave}
            data-testid="okf-enrich-save-btn"
          >
            <KnowledgeIcon name="check" size={12} weight="bold" />
            <span>Save &amp; run</span>
          </button>
        </div>
      </div>
    </div>
  );
}
