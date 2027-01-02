"use client";
/** OkfRecordContextMenu — Shared right-click & keyboard ContextMenu builder for OKF Table rows
 *  and Kanban Board cards, backed by official Free @uiarc/context-menu (ContextMenuPortal). */
import { useCallback, useState, type MouseEvent as ReactMouseEvent } from "react";
import type { ContextMenuItem } from "../../ui-kit/arc/context-menu";
import { KnowledgeIcon } from "./KnowledgeIcon";
import type { OkfRecord } from "./okfWorkspaceModel";

export interface RecordContextMenuState {
  open: boolean;
  record: OkfRecord | null;
  x: number;
  y: number;
  openKey: number;
  returnFocusEl: HTMLElement | null;
}

export function useRecordContextMenu() {
  const [state, setState] = useState<RecordContextMenuState>({
    open: false,
    record: null,
    x: 0,
    y: 0,
    openKey: 0,
    returnFocusEl: null,
  });

  const openAtEvent = useCallback((event: ReactMouseEvent<HTMLElement>, record: OkfRecord) => {
    event.preventDefault();
    event.stopPropagation();
    const target = event.currentTarget;
    setState((prev) => ({
      open: true,
      record,
      x: event.clientX,
      y: event.clientY,
      openKey: prev.openKey + 1,
      returnFocusEl: target,
    }));
  }, []);

  const openAtElement = useCallback((el: HTMLElement, record: OkfRecord) => {
    const rect = el.getBoundingClientRect();
    setState((prev) => ({
      open: true,
      record,
      x: rect.left + Math.min(rect.width * 0.35, 160),
      y: rect.top + Math.min(rect.height, 36),
      openKey: prev.openKey + 1,
      returnFocusEl: el,
    }));
  }, []);

  const close = useCallback(() => {
    setState((prev) => (prev.open ? { ...prev, open: false } : prev));
  }, []);

  return { state, openAtEvent, openAtElement, close };
}

export function buildRecordContextMenuItems(opts: {
  record: OkfRecord;
  writable: boolean;
  onOpenRecord: (path: string) => void;
  onOpenFullPage?: (path: string) => void;
  onQuickVerify?: (path: string) => void;
  onEnrichRecord?: (record: OkfRecord) => void;
  onAskTinaRecord?: (path: string, title: string) => void;
  onRequestDeprecate?: (path: string) => void;
  onCopiedWikilink?: (title: string) => void;
}): ContextMenuItem[] {
  const {
    record,
    writable,
    onOpenRecord,
    onOpenFullPage,
    onQuickVerify,
    onEnrichRecord,
    onAskTinaRecord,
    onRequestDeprecate,
    onCopiedWikilink,
  } = opts;

  const needsVerify =
    record.lifecycleStatus !== "deprecated" &&
    (record.trustTier !== "human-reviewed" ||
      record.contested ||
      record.stale ||
      record.verifiedBeforeLastChange);

  const items: ContextMenuItem[] = [
    {
      id: "open-panel",
      label: "Open in panel",
      shortcut: "↵",
      icon: <KnowledgeIcon name="panelRight" size={14} />,
      testId: "okf-ctx-open-panel",
      onSelect: () => onOpenRecord(record.path),
    },
  ];

  if (onOpenFullPage) {
    items.push({
      id: "open-full",
      label: "Open full page",
      icon: <KnowledgeIcon name="maximize" size={14} />,
      testId: "okf-ctx-open-full",
      onSelect: () => onOpenFullPage(record.path),
    });
  }

  if (writable && onQuickVerify && needsVerify) {
    items.push({
      id: "verify",
      label: "Verify now",
      icon: <KnowledgeIcon name="check" size={14} />,
      separatorBefore: true,
      testId: "okf-ctx-verify",
      onSelect: () => onQuickVerify(record.path),
    });
  }

  if (writable && onEnrichRecord) {
    items.push({
      id: "enrich-row",
      label: "Enrich this row",
      icon: <KnowledgeIcon name="sparkleSmall" size={14} />,
      separatorBefore: !(writable && onQuickVerify && needsVerify),
      testId: "okf-ctx-enrich",
      onSelect: () => onEnrichRecord(record),
    });
  }

  items.push({
    id: "copy-wikilink",
    label: "Copy [[wikilink]]",
    icon: <KnowledgeIcon name="link" size={14} />,
    separatorBefore: !(writable && ((onQuickVerify && needsVerify) || onEnrichRecord)),
    testId: "okf-ctx-copy-wikilink",
    onSelect: () => {
      const text = `[[${record.title}]]`;
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).then(
          () => onCopiedWikilink?.(record.title),
          () => onCopiedWikilink?.(record.title),
        );
      } else {
        onCopiedWikilink?.(record.title);
      }
    },
  });

  if (onAskTinaRecord) {
    items.push({
      id: "ask-tina",
      label: "Ask Tina about this page",
      icon: <KnowledgeIcon name="sparkleSmall" size={14} />,
      testId: "okf-ctx-ask-tina",
      onSelect: () => onAskTinaRecord(record.path, record.title),
    });
  }

  if (writable && onRequestDeprecate && record.lifecycleStatus !== "deprecated") {
    items.push({
      id: "deprecate",
      label: "Deprecate & supersede…",
      icon: <KnowledgeIcon name="trash" size={14} />,
      destructive: true,
      separatorBefore: true,
      testId: "okf-ctx-deprecate",
      onSelect: () => onRequestDeprecate(record.path),
    });
  }

  return items;
}
