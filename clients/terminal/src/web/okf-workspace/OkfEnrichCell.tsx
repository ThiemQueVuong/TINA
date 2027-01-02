"use client";
/** OkfEnrichCell & OkfEnrichColumnEditor — Cell state crossfades (shimmer, drawn check, source link,
 *  failure retry) and inline header prompt editor for the OKF AI Enrich Column. */
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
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
  onRunRow,
}: {
  rowPath: string;
  rowTitle: string;
  existingValue: string;
  cell?: OkfEnrichCellState;
  writable: boolean;
  disabled?: boolean;
  onRunRow: () => void;
}) {
  const status = cell?.status ?? "idle";

  return (
    <div
      className={styles.enrichCell}
      data-enrich-status={status}
      data-testid={`okf-enrich-cell-${rowPath}`}
      onClick={(e) => e.stopPropagation()}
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
          <span className={styles.enrichCheckIcon} aria-hidden="true">
            <KnowledgeIcon name="check" size={12} weight="bold" />
          </span>
          <span className={styles.enrichValueText} title={cell.value}>
            {cell.value}
          </span>
          {cell.source?.href ? (
            <a
              href={cell.source.href}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.enrichSourceLink}
              title={`Source: ${cell.source.label} (opens in new tab)`}
              aria-label={`Source ${cell.source.label} (opens in new tab)`}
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
              onClick={onRunRow}
            >
              <KnowledgeIcon name="rotateCcw" size={11} />
            </button>
          )}
        </div>
      ) : status === "failed" ? (
        <div className={styles.enrichStateFailed}>
          <KnowledgeIcon name="alertCircle" size={12} className={styles.enrichFailIcon} />
          <span className={styles.enrichFailText} title={cell?.error || "Enrichment failed"}>
            {cell?.error || "Failed"}
          </span>
          {writable && (
            <button
              type="button"
              className={styles.enrichRetryBtn}
              disabled={disabled}
              aria-label={`Retry enrichment for ${rowTitle}`}
              data-testid={`okf-enrich-retry-${rowPath}`}
              onClick={onRunRow}
            >
              <KnowledgeIcon name="rotateCcw" size={10} />
              <span>Retry</span>
            </button>
          )}
        </div>
      ) : existingValue ? (
        <div className={styles.enrichStateExisting}>
          <span className={styles.enrichValueText} title={existingValue}>
            {existingValue}
          </span>
          {writable && (
            <button
              type="button"
              className={styles.enrichRowActionBtn}
              disabled={disabled}
              aria-label={`Re-run enrichment for ${rowTitle}`}
              title={`Re-run ${rowTitle}`}
              data-testid={`okf-enrich-run-${rowPath}`}
              onClick={onRunRow}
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
              onClick={onRunRow}
            >
              <KnowledgeIcon name="play" size={10} weight="fill" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function OkfEnrichColumnEditor({
  column,
  presets,
  onSave,
  onCancel,
}: {
  column: OkfEnrichColumnConfig;
  presets: readonly OkfEnrichPreset[];
  onSave: (next: OkfEnrichColumnConfig) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(column.name);
  const [targetKey, setTargetKey] = useState(column.targetKey);
  const [prompt, setPrompt] = useState(column.prompt);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    nameInputRef.current?.focus({ preventScroll: true });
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
      onCancel();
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
          onClick={onCancel}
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
          <button type="button" className={styles.aiEditDiscardBtn} onClick={onCancel}>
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
