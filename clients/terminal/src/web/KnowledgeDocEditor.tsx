"use client";
/** KnowledgeDocEditor — Notion-style clean page editor for non-tech users with Developer view raw mode.
 *  - Normal mode: Hides YAML `---` frontmatter cleanly, exposes a large Page Title input + optional Status
 *    selector (for Projects/Tasks), distraction-free 1-column writer (with Preview & Split toggles), visual
 *    "Link page" picker + `[[` wikilink autocomplete, and a single clean Save (`⌘S`) action.
 *  - Developer view: Unlocks Raw Markdown + YAML editing and custom Git commit message controls. */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type UIEvent } from "react";
import { KnowledgeIcon } from "./okf-workspace/KnowledgeIcon";
import { LucianUnsavedBar } from "./lucian/LucianUnsavedBar";
import { LucianSelectionFormatting } from "./lucian/LucianSelectionFormatting";
import { LucianSlidingTabs, type SlidingTabOption } from "./lucian/LucianSlidingTabs";
import { LucianFindReplaceBar } from "./lucian/LucianFindReplaceBar";
import { OkfAiInlineEdit } from "./okf-workspace/OkfAiInlineEdit";
import { selectSentenceAroundCaret } from "./okf-workspace/okfAiDiff";
import {
  OkfEditorMentionMenu,
  OkfEditorSlashMenu,
  buildEditorMentionCandidates,
  detectEditorTrigger,
  filterSlashCommands,
  measureTextareaCaretAnchor,
  rankMentionCandidates,
  readRecentSlashIds,
  recordRecentSlashId,
  type CaretAnchorRect,
  type EditorSlashCommand,
  type EditorSlashCommandId,
  type OkfEditorMentionCandidate,
} from "./okf-workspace/OkfEditorMenus";
import type { OkfRecord } from "./okf-workspace/okfWorkspaceModel";
import { MdxDoc } from "../ui-kit/MdxDoc";
import { DocMetaContext, DocNavContext, type DocNavigate } from "../ui-kit/docLinks";
import { ScrollArea } from "../ui-kit/ScrollArea";
import {
  CATEGORY_BY_ID,
  categorizePath,
  formatOkfDateInput,
  friendlyPageTitle,
  isOkfConceptPath,
  parseDocumentClean,
  parseOkfRfc3339Ms,
  patchFrontmatterField,
  updateCleanDocumentBody,
  updateCleanDocumentTitle,
  upsertFrontmatterField,
} from "./knowledgeFriendly";
import styles from "./knowledgeView.module.css";

type EditorMode = "write" | "split" | "preview" | "raw";

const EDITOR_MODE_TABS_NORMAL: ReadonlyArray<SlidingTabOption<EditorMode>> = [
  { id: "write", label: "Write" },
  { id: "split", label: "Split" },
  { id: "preview", label: "Preview" },
];

const EDITOR_MODE_TABS_DEV: ReadonlyArray<SlidingTabOption<EditorMode>> = [
  ...EDITOR_MODE_TABS_NORMAL,
  { id: "raw", label: "Raw" },
];

const STATUS_OPTIONS = [
  "",
  "draft",
  "stable",
  "deprecated",
  "contested",
  "active",
  "in-progress",
  "open",
  "completed",
  "on-hold",
] as const;

export function KnowledgeDocEditor({
  path,
  slug,
  initialContent,
  draft,
  onDraftChange,
  files,
  busy,
  devView,
  commitOnSave,
  onCommitOnSaveChange,
  commitMsg,
  onCommitMsgChange,
  onSave,
  onCancel,
  onNavigateDoc,
  resolveTitle,
  mentionRecords,
}: {
  path: string;
  slug?: string;
  initialContent: string;
  draft: string;
  onDraftChange: (next: string) => void;
  files: string[];
  busy: boolean;
  devView: boolean;
  commitOnSave: boolean;
  onCommitOnSaveChange: (v: boolean) => void;
  commitMsg: string;
  onCommitMsgChange: (v: string) => void;
  onSave: () => void;
  onCancel: () => void;
  onNavigateDoc: DocNavigate;
  resolveTitle?: (path: string) => string;
  mentionRecords?: readonly OkfRecord[];
}) {
  const linkListboxId = `kpicker-${useId().replace(/:/g, "")}`;
  const [mode, setMode] = useState<EditorMode>("write");
  const [cursorPos, setCursorPos] = useState<number>(0);
  const [acIndex, setAcIndex] = useState<number>(0);
  const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);
  const [recentSlashIds, setRecentSlashIds] = useState<EditorSlashCommandId[]>(() => readRecentSlashIds());
  const [caretAnchor, setCaretAnchor] = useState<CaretAnchorRect>({
    x: 8,
    y: 44,
    lineHeight: 22,
    above: false,
    containerWidth: 640,
  });
  const [linkPickerOpen, setLinkPickerOpen] = useState(false);
  const [linkPickerQuery, setLinkPickerQuery] = useState("");
  const [linkPickerIndex, setLinkPickerIndex] = useState(0);
  const [findOpen, setFindOpen] = useState(false);
  const [findSeedQuery, setFindSeedQuery] = useState("");
  const [findFocusSeq, setFindFocusSeq] = useState(0);
  const [selectionRange, setSelectionRange] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  const [aiInlineState, setAiInlineState] = useState<{
    start: number;
    end: number;
    text: string;
    previousEditorValue: string;
    mode?: "rewrite" | "insert";
    initialInstruction?: string;
    autoRun?: boolean;
  } | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const editorPaneColRef = useRef<HTMLDivElement>(null);
  const previewPaneRef = useRef<HTMLDivElement>(null);
  const linkPickerAnchorRef = useRef<HTMLSpanElement>(null);
  const linkPickerBtnRef = useRef<HTMLButtonElement>(null);
  const isSyncingScrollRef = useRef(false);

  // If Developer view is turned off while in "raw" mode, gracefully return to clean Write mode
  useEffect(() => {
    if (!devView && mode === "raw") setMode("write");
  }, [devView, mode]);

  // Close Link page popover when entering Preview mode or clicking outside the picker anchor
  useEffect(() => {
    if (mode === "preview") setLinkPickerOpen(false);
  }, [mode]);

  useEffect(() => {
    if (!linkPickerOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!linkPickerAnchorRef.current?.contains(e.target as Node)) {
        setLinkPickerOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [linkPickerOpen]);

  const parsed = useMemo(() => parseDocumentClean(draft, path), [draft, path]);
  const [titleInput, setTitleInput] = useState<string>(() => parseDocumentClean(initialContent, path).displayTitle);

  useEffect(() => {
    setTitleInput(parseDocumentClean(initialContent, path).displayTitle);
  }, [path, initialContent]);
  const category = useMemo(() => categorizePath(path), [path]);
  const catMeta = CATEGORY_BY_ID[category];
  const isDirty = draft !== initialContent;
  const isRawMode = mode === "raw" && devView;
  const isPreviewMode = mode === "preview";
  const editorValue = isRawMode ? draft : parsed.bodyWithoutLeadingH1;
  const initialParsed = useMemo(() => parseDocumentClean(initialContent, path), [initialContent, path]);
  const changeCount = useMemo(() => {
    if (!isDirty) return 0;
    let count = 0;
    if (parsed.displayTitle !== initialParsed.displayTitle) count += 1;
    if ((parsed.fieldMap.status ?? "") !== (initialParsed.fieldMap.status ?? "")) count += 1;
    if (
      (parsed.okf.staleAfter ?? "") !== (initialParsed.okf.staleAfter ?? "") ||
      parsed.okf.staleMalformed !== initialParsed.okf.staleMalformed
    ) {
      count += 1;
    }
    if (parsed.bodyWithoutLeadingH1 !== initialParsed.bodyWithoutLeadingH1) count += 1;
    return Math.max(1, count);
  }, [isDirty, parsed, initialParsed]);

  const selectedEditorText =
    selectionRange.end > selectionRange.start
      ? editorValue.slice(selectionRange.start, selectionRange.end)
      : "";

  const syncSelection = (ta: HTMLTextAreaElement) => {
    setCursorPos(ta.selectionStart);
    setSelectionRange({ start: ta.selectionStart, end: ta.selectionEnd });
  };

  const showStatusControl =
    !isRawMode &&
    parsed.hasFrontmatter &&
    (category === "projects" ||
      category === "tasks" ||
      Boolean(parsed.fieldMap.status) ||
      Boolean(initialParsed.fieldMap.status));

  const showStaleControl = !isRawMode && isOkfConceptPath(path);
  const staleDateValue = useMemo(() => formatOkfDateInput(parsed.okf.staleAfter), [parsed.okf.staleAfter]);
  const [staleDateInput, setStaleDateInput] = useState<string>(staleDateValue);
  useEffect(() => {
    setStaleDateInput(staleDateValue);
  }, [staleDateValue, path]);

  const handleClearStaleDate = () => {
    setStaleDateInput("");
    const stripped = patchFrontmatterField(draft, "stale_after", "");
    if (!initialParsed.hasFrontmatter && parsed.hasFrontmatter) {
      const afterStrip = parseDocumentClean(stripped, path);
      const remainingKeys = afterStrip.fields.map(([k]) => k.toLowerCase());
      if (remainingKeys.every((k) => k === "title")) {
        const cleanBody = afterStrip.bodyWithoutLeadingH1;
        const headingTitle = (afterStrip.explicitTitle || "").trim();
        const rebuiltPlain = initialParsed.hasLeadingH1 && headingTitle
          ? `# ${headingTitle}\n\n${cleanBody}`
          : cleanBody;
        onDraftChange(rebuiltPlain === initialContent ? initialContent : rebuiltPlain);
        return;
      }
    }
    onDraftChange(stripped);
  };

  const setEditorText = (nextText: string) => {
    if (isRawMode) {
      onDraftChange(nextText);
    } else {
      onDraftChange(updateCleanDocumentBody(draft, path, nextText));
    }
  };

  const mentionCandidates = useMemo(
    () =>
      buildEditorMentionCandidates({
        files,
        currentPath: path,
        records: mentionRecords,
        resolveTitle,
      }),
    [files, path, mentionRecords, resolveTitle],
  );

  const linkCandidates = useMemo(
    () =>
      mentionCandidates.map((c) => ({
        path: c.path,
        label: c.label,
        category: c.categoryLabel,
      })),
    [mentionCandidates],
  );

  const activeTrigger = useMemo(() => {
    if (isPreviewMode || selectionRange.end > selectionRange.start) return null;
    return detectEditorTrigger(editorValue, cursorPos);
  }, [editorValue, cursorPos, isPreviewMode, selectionRange.end, selectionRange.start]);

  const activeTriggerKey = activeTrigger ? `${activeTrigger.kind}:${activeTrigger.start}` : null;
  const isTriggerDismissed = Boolean(activeTriggerKey && activeTriggerKey === dismissedTriggerKey);

  useEffect(() => {
    if (dismissedTriggerKey && dismissedTriggerKey !== activeTriggerKey) {
      setDismissedTriggerKey(null);
    }
  }, [activeTriggerKey, dismissedTriggerKey]);

  const mentionMatches = useMemo<OkfEditorMentionCandidate[]>(() => {
    if (!activeTrigger || activeTrigger.kind !== "mention" || isTriggerDismissed) return [];
    return rankMentionCandidates(mentionCandidates, activeTrigger.query, 7);
  }, [activeTrigger, isTriggerDismissed, mentionCandidates]);

  const slashFiltered = useMemo(() => {
    if (!activeTrigger || activeTrigger.kind !== "slash" || isTriggerDismissed) {
      return { flat: [] as EditorSlashCommand[], sections: [] };
    }
    return filterSlashCommands(activeTrigger.query, recentSlashIds, !isRawMode);
  }, [activeTrigger, isTriggerDismissed, recentSlashIds, isRawMode]);

  const [editorFocused, setEditorFocused] = useState(false);

  // Keep `@` quiet when user continues typing multi-word prose with zero matches; `[[` always shows feedback
  const mentionMenuOpen = Boolean(
    editorFocused &&
      activeTrigger &&
      activeTrigger.kind === "mention" &&
      !isTriggerDismissed &&
      (mentionMatches.length > 0 || activeTrigger.trigger === "[[" || !activeTrigger.query.includes(" ")),
  );

  const slashMenuOpen = Boolean(
    editorFocused &&
      activeTrigger &&
      activeTrigger.kind === "slash" &&
      !isTriggerDismissed &&
      (slashFiltered.flat.length > 0 || !activeTrigger.query.includes(" ")),
  );

  const updateCaretAnchor = () => {
    if (!activeTrigger) return;
    const width = activeTrigger.kind === "slash" ? 508 : 312;
    setCaretAnchor(measureTextareaCaretAnchor(taRef.current, editorPaneColRef.current, activeTrigger.start, width));
  };

  useLayoutEffect(() => {
    if (mentionMenuOpen || slashMenuOpen) {
      updateCaretAnchor();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mentionMenuOpen, slashMenuOpen, activeTrigger?.start, activeTrigger?.kind, editorValue]);

  const pickerMatches = useMemo(() => {
    const q = linkPickerQuery.trim().toLowerCase();
    return linkCandidates
      .filter(
        (c) =>
          !q ||
          c.label.toLowerCase().includes(q) ||
          c.category.toLowerCase().includes(q) ||
          c.path.toLowerCase().includes(q),
      )
      .slice(0, 10);
  }, [linkCandidates, linkPickerQuery]);

  const activePickerIndex = pickerMatches.length > 0 ? Math.min(linkPickerIndex, pickerMatches.length - 1) : -1;

  const applyMentionChoice = (candidate: OkfEditorMentionCandidate) => {
    if (!activeTrigger || activeTrigger.kind !== "mention") return;
    const before = editorValue.slice(0, activeTrigger.start);
    const after = editorValue.slice(cursorPos);
    const needsSpace = activeTrigger.trigger === "@" && (!after || !/^[\s.,;:!?)]/.test(after));
    const inserted = `[[${candidate.label}]]${needsSpace ? " " : ""}`;
    const next = `${before}${inserted}${after}`;
    const nextPos = before.length + inserted.length;
    setEditorText(next);
    setCursorPos(nextPos);
    setSelectionRange({ start: nextPos, end: nextPos });
    setAcIndex(0);
    window.requestAnimationFrame(() => {
      taRef.current?.focus();
      taRef.current?.setSelectionRange(nextPos, nextPos);
    });
  };

  const applySlashCommand = (cmd: EditorSlashCommand) => {
    if (!activeTrigger || activeTrigger.kind !== "slash") return;
    const before = editorValue.slice(0, activeTrigger.start);
    const after = editorValue.slice(cursorPos);
    setRecentSlashIds(recordRecentSlashId(cmd.id));
    setAcIndex(0);

    if (cmd.action === "open-wikilink") {
      const next = `${before}[[${after}`;
      const nextPos = before.length + 2;
      setEditorText(next);
      setCursorPos(nextPos);
      setSelectionRange({ start: nextPos, end: nextPos });
      window.requestAnimationFrame(() => {
        taRef.current?.focus();
        taRef.current?.setSelectionRange(nextPos, nextPos);
      });
      return;
    }

    if (cmd.action === "ai-write" || cmd.action === "ai-summarize") {
      const cleaned = `${before}${after}`;
      const insertAt = before.length;
      setEditorText(cleaned);
      setCursorPos(insertAt);
      setSelectionRange({ start: insertAt, end: insertAt });
      setLinkPickerOpen(false);
      setFindOpen(false);
      setAiInlineState({
        start: insertAt,
        end: insertAt,
        text: "",
        previousEditorValue: cleaned,
        mode: "insert",
        initialInstruction:
          cmd.action === "ai-summarize"
            ? "Write a concise 3-bullet TL;DR summary of this page."
            : "",
        autoRun: cmd.action === "ai-summarize",
      });
      return;
    }

    const insertText = cmd.insertText ?? "";
    const offset = cmd.cursorOffset ?? insertText.length;
    const next = `${before}${insertText}${after}`;
    const nextPos = before.length + offset;
    setEditorText(next);
    setCursorPos(nextPos);
    setSelectionRange({ start: nextPos, end: nextPos });
    window.requestAnimationFrame(() => {
      taRef.current?.focus();
      taRef.current?.setSelectionRange(nextPos, nextPos);
    });
  };

  const insertPageLinkAtCursor = (label: string) => {
    if (isPreviewMode) return;
    const ta = taRef.current;
    const start = ta?.selectionStart ?? editorValue.length;
    const end = ta?.selectionEnd ?? editorValue.length;
    const inserted = `[[${label}]]`;
    const next = `${editorValue.slice(0, start)}${inserted}${editorValue.slice(end)}`;
    const nextPos = start + inserted.length;
    setEditorText(next);
    setCursorPos(nextPos);
    setLinkPickerOpen(false);
    setLinkPickerQuery("");
    setLinkPickerIndex(0);
    window.requestAnimationFrame(() => {
      taRef.current?.focus();
      taRef.current?.setSelectionRange(nextPos, nextPos);
    });
  };

  const wrapSelection = (prefix: string, suffix = "", placeholder = "") => {
    if (isPreviewMode) return;
    const ta = taRef.current;
    const start = ta?.selectionStart ?? editorValue.length;
    const end = ta?.selectionEnd ?? editorValue.length;
    const selected = editorValue.slice(start, end) || placeholder;
    const next = `${editorValue.slice(0, start)}${prefix}${selected}${suffix}${editorValue.slice(end)}`;
    const nextEnd = start + prefix.length + selected.length;
    setEditorText(next);
    setCursorPos(nextEnd);
    window.requestAnimationFrame(() => {
      taRef.current?.focus();
      taRef.current?.setSelectionRange(start + prefix.length, nextEnd);
    });
  };

  const handleEditorScroll = (e: UIEvent<HTMLTextAreaElement>) => {
    if (mentionMenuOpen || slashMenuOpen) {
      updateCaretAnchor();
    }
    if (mode !== "split" || isSyncingScrollRef.current) return;
    const preview = previewPaneRef.current;
    if (!preview) return;
    const ta = e.currentTarget;
    const maxTa = ta.scrollHeight - ta.clientHeight;
    const maxPreview = preview.scrollHeight - preview.clientHeight;
    if (maxTa <= 0 || maxPreview <= 0) return;
    isSyncingScrollRef.current = true;
    preview.scrollTop = (ta.scrollTop / maxTa) * maxPreview;
    window.requestAnimationFrame(() => {
      isSyncingScrollRef.current = false;
    });
  };

  const openAiInlineEdit = () => {
    if (isPreviewMode || isRawMode) return;
    const ta = taRef.current;
    const selStart = ta?.selectionStart ?? selectionRange.start;
    const selEnd = ta?.selectionEnd ?? selectionRange.end;
    if (selEnd > selStart) {
      const slice = editorValue.slice(selStart, selEnd);
      if (slice.trim()) {
        setLinkPickerOpen(false);
        setFindOpen(false);
        setAiInlineState({ start: selStart, end: selEnd, text: slice, previousEditorValue: editorValue });
        return;
      }
    }
    const expanded = selectSentenceAroundCaret(editorValue, selStart);
    if (!expanded) return;
    setLinkPickerOpen(false);
    setFindOpen(false);
    setAiInlineState({
      start: expanded.start,
      end: expanded.end,
      text: expanded.text,
      previousEditorValue: editorValue,
    });
    window.requestAnimationFrame(() => {
      taRef.current?.setSelectionRange(expanded.start, expanded.end);
    });
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      onSave();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && !isRawMode && !isPreviewMode) {
      e.preventDefault();
      e.stopPropagation();
      if (aiInlineState) {
        setAiInlineState(null);
      } else {
        openAiInlineEdit();
      }
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      const ta = taRef.current;
      const sel =
        ta && ta.selectionEnd > ta.selectionStart
          ? editorValue.slice(ta.selectionStart, ta.selectionEnd)
          : "";
      if (sel && !sel.includes("\n") && sel.length <= 80) {
        setFindSeedQuery(sel);
      }
      setLinkPickerOpen(false);
      setFindOpen(true);
      setFindFocusSeq((n) => n + 1);
      return;
    }
    if (mentionMenuOpen && activeTrigger?.kind === "mention") {
      if (e.key === "ArrowDown" && mentionMatches.length > 0) {
        e.preventDefault();
        setAcIndex((i) => (i + 1) % mentionMatches.length);
        return;
      }
      if (e.key === "ArrowUp" && mentionMatches.length > 0) {
        e.preventDefault();
        setAcIndex((i) => (i - 1 + mentionMatches.length) % mentionMatches.length);
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && mentionMatches.length > 0) {
        e.preventDefault();
        const chosen = mentionMatches[Math.min(acIndex, mentionMatches.length - 1)];
        if (chosen) applyMentionChoice(chosen);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setDismissedTriggerKey(activeTriggerKey);
        return;
      }
    }
    if (slashMenuOpen && activeTrigger?.kind === "slash") {
      const count = slashFiltered.flat.length;
      if (e.key === "ArrowDown" && count > 0) {
        e.preventDefault();
        setAcIndex((i) => (i + 1) % count);
        return;
      }
      if (e.key === "ArrowUp" && count > 0) {
        e.preventDefault();
        setAcIndex((i) => (i - 1 + count) % count);
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && count > 0) {
        e.preventDefault();
        const chosen = slashFiltered.flat[Math.min(acIndex, count - 1)];
        if (chosen) applySlashCommand(chosen);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setDismissedTriggerKey(activeTriggerKey);
        return;
      }
    }
  };

  const modeTabs = devView ? EDITOR_MODE_TABS_DEV : EDITOR_MODE_TABS_NORMAL;

  return (
    <div className={styles.editorWrap}>
      <LucianUnsavedBar
        dirty={isDirty}
        changeCount={changeCount}
        saving={busy}
        onSave={onSave}
        onDiscard={() => {
          setAiInlineState(null);
          onDraftChange(initialContent);
          setTitleInput(parseDocumentClean(initialContent, path).displayTitle);
          setSelectionRange({ start: 0, end: 0 });
          setCursorPos(0);
        }}
      />

      {/* ── Clean Notion-style Title & Status Header (hidden in Raw dev mode) ── */}
      {!isRawMode && (
        <div className={styles.cleanEditorHeader}>
          <div className={styles.cleanEditorMetaRow}>
            <span className={styles.categoryPill}>
              <KnowledgeIcon name={catMeta.icon} size={12} />
              <span>{catMeta.singular}</span>
            </span>
            {showStatusControl && (() => {
              const currentStatus = (parsed.fieldMap.status ?? "").trim().toLowerCase();
              const options: string[] = [...STATUS_OPTIONS];
              if (currentStatus && !options.includes(currentStatus)) {
                options.push(currentStatus);
              }
              return (
                <label className={styles.statusSelectWrap}>
                  <span>Status</span>
                  <select
                    aria-label="Page status"
                    className={styles.statusSelect}
                    value={currentStatus}
                    onChange={(e) => {
                      const nextStatus = e.target.value;
                      let nextDraft = patchFrontmatterField(draft, "status", nextStatus);
                      if (nextStatus !== "deprecated" && parsed.okf.rawSupersededBy) {
                        nextDraft = patchFrontmatterField(nextDraft, "superseded_by", "");
                      }
                      const existingDecStatus = (parsed.fieldMap["x-tina-decision-status"] ?? "").trim().toLowerCase();
                      if (existingDecStatus) {
                        if (nextStatus === "deprecated") {
                          nextDraft = patchFrontmatterField(nextDraft, "x-tina-decision-status", "superseded");
                        } else if (nextStatus === "contested") {
                          nextDraft = patchFrontmatterField(nextDraft, "x-tina-decision-status", "contested");
                        } else if (nextStatus === "stable") {
                          nextDraft = patchFrontmatterField(nextDraft, "x-tina-decision-status", "decided");
                        } else if (nextStatus === "draft") {
                          nextDraft = patchFrontmatterField(nextDraft, "x-tina-decision-status", "proposed");
                        } else if (existingDecStatus === "superseded" || existingDecStatus === "contested") {
                          nextDraft = patchFrontmatterField(nextDraft, "x-tina-decision-status", "");
                        }
                      }
                      onDraftChange(nextDraft);
                    }}
                  >
                    {options.map((opt) => (
                      <option key={opt || "none"} value={opt}>
                        {opt ? opt.replace(/-/g, " ").replace(/^\w/, (c) => c.toUpperCase()) : "None"}
                      </option>
                    ))}
                  </select>
                </label>
              );
            })()}
            {showStaleControl && (
              <div className={styles.staleControlWrap}>
                <label className={styles.statusSelectWrap}>
                  <span>Review by</span>
                  <input
                    type="date"
                    min="1000-01-01"
                    max="9999-12-31"
                    aria-label="Review due date"
                    className={styles.dateInput}
                    value={staleDateInput}
                    onChange={(e) => {
                      const val = e.target.value.trim();
                      setStaleDateInput(val);
                      if (!val) return;
                      if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return;
                      const nextIso = `${val}T00:00:00Z`;
                      if (parseOkfRfc3339Ms(nextIso) === null) return;
                      onDraftChange(upsertFrontmatterField(draft, path, "stale_after", nextIso));
                    }}
                  />
                </label>
                {parsed.okf.staleMalformed && (
                  <span
                    className={styles.okfPillWarn}
                    title={
                      parsed.okf.staleAfter
                        ? `Malformed stale_after value: ${parsed.okf.staleAfter}`
                        : "Malformed stale_after value"
                    }
                  >
                    Invalid date
                  </span>
                )}
                {(staleDateValue || staleDateInput || parsed.okf.staleMalformed) && (
                  <button
                    type="button"
                    className={styles.tinyBtn}
                    aria-label="Clear review due date"
                    onClick={handleClearStaleDate}
                  >
                    Clear
                  </button>
                )}
              </div>
            )}
          </div>

          <input
            type="text"
            className={styles.cleanTitleInput}
            aria-label="Page title"
            placeholder="Untitled page"
            value={titleInput}
            onChange={(e) => {
              const nextTitle = e.target.value;
              setTitleInput(nextTitle);
              onDraftChange(updateCleanDocumentTitle(draft, path, nextTitle));
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                onSave();
              } else if (e.key === "Enter") {
                e.preventDefault();
                taRef.current?.focus();
              }
            }}
          />
        </div>
      )}

      {/* ── Formatting & View Toolbar ── */}
      <div className={styles.editorToolbar}>
        <div className={styles.railHeadActions} style={{ flexWrap: "wrap" }}>
          <button
            type="button"
            className={styles.tinyBtn}
            title={isPreviewMode ? "Switch to Write or Split to edit" : "Add section heading"}
            disabled={isPreviewMode}
            onClick={() => wrapSelection("## ", "", "Section heading")}
          >
            Heading
          </button>
          <button
            type="button"
            className={styles.tinyBtn}
            title={isPreviewMode ? "Switch to Write or Split to edit" : "Bold"}
            disabled={isPreviewMode}
            onClick={() => wrapSelection("**", "**", "bold text")}
          >
            <strong>B</strong>
          </button>
          <button
            type="button"
            className={styles.tinyBtn}
            title={isPreviewMode ? "Switch to Write or Split to edit" : "Italic"}
            disabled={isPreviewMode}
            onClick={() => wrapSelection("_", "_", "italic")}
          >
            <em>I</em>
          </button>
          <button
            type="button"
            className={styles.tinyBtn}
            title={isPreviewMode ? "Switch to Write or Split to edit" : "Bullet list"}
            disabled={isPreviewMode}
            onClick={() => wrapSelection("- ", "", "Item")}
          >
            • List
          </button>
          <button
            type="button"
            className={styles.tinyBtn}
            title={isPreviewMode ? "Switch to Write or Split to edit" : "Checklist item"}
            disabled={isPreviewMode}
            onClick={() => wrapSelection("- [ ] ", "", "Follow up")}
          >
            ☐ Checklist
          </button>
          <span ref={linkPickerAnchorRef} className={styles.linkPickerAnchor}>
            <button
              ref={linkPickerBtnRef}
              type="button"
              className={styles.tinyBtn}
              title={isPreviewMode ? "Switch to Write or Split to insert links" : "Link to another page in this space"}
              aria-expanded={linkPickerOpen}
              aria-haspopup="dialog"
              disabled={isPreviewMode}
              onClick={() => {
                setLinkPickerOpen((prev) => {
                  const next = !prev;
                  if (next) {
                    setFindOpen(false);
                    setLinkPickerQuery("");
                    setLinkPickerIndex(0);
                  }
                  return next;
                });
              }}
            >
              <KnowledgeIcon name="link" size={12} />
              <span>Link page</span>
            </button>
            {linkPickerOpen && !isPreviewMode && (
              <div className={styles.linkPickerPopover} role="dialog" aria-label="Link another page">
                <div className={styles.searchBox} style={{ height: 30 }}>
                  <KnowledgeIcon name="search" size={12} />
                  <input
                    type="search"
                    autoFocus
                    role="combobox"
                    aria-expanded="true"
                    aria-controls={linkListboxId}
                    aria-activedescendant={
                      activePickerIndex >= 0 ? `${linkListboxId}-opt-${activePickerIndex}` : undefined
                    }
                    aria-label="Search pages to link"
                    placeholder="Find a page to link…"
                    value={linkPickerQuery}
                    onChange={(e) => {
                      setLinkPickerQuery(e.target.value);
                      setLinkPickerIndex(0);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setLinkPickerOpen(false);
                        linkPickerBtnRef.current?.focus();
                      } else if (e.key === "ArrowDown" && pickerMatches.length > 0) {
                        e.preventDefault();
                        setLinkPickerIndex((i) => (i + 1) % pickerMatches.length);
                      } else if (e.key === "ArrowUp" && pickerMatches.length > 0) {
                        e.preventDefault();
                        setLinkPickerIndex((i) => (i - 1 + pickerMatches.length) % pickerMatches.length);
                      } else if (e.key === "Enter" && activePickerIndex >= 0) {
                        e.preventDefault();
                        const chosen = pickerMatches[activePickerIndex];
                        if (chosen) insertPageLinkAtCursor(chosen.label);
                      }
                    }}
                  />
                </div>
                <ScrollArea
                  maxHeight={220}
                  className={styles.linkPickerList}
                  contentClassName={styles.linkPickerListContent}
                  viewportProps={{ id: linkListboxId, role: "listbox", "aria-label": "Matching pages" }}
                >
                  {pickerMatches.map((item, idx) => (
                    <button
                      key={item.path}
                      id={`${linkListboxId}-opt-${idx}`}
                      type="button"
                      role="option"
                      aria-selected={idx === activePickerIndex}
                      className={`${styles.acItem} ${idx === activePickerIndex ? styles.acItemActive : ""}`}
                      onMouseEnter={() => setLinkPickerIndex(idx)}
                      onClick={() => insertPageLinkAtCursor(item.label)}
                    >
                      <span className={styles.linkPickerItemLabel}>{item.label}</span>
                      <span className={styles.wsTag}>{item.category}</span>
                    </button>
                  ))}
                  {pickerMatches.length === 0 && (
                    <div className={styles.cardSub} style={{ padding: "8px 10px" }}>
                      No other pages found.
                    </div>
                  )}
                </ScrollArea>
              </div>
            )}
          </span>
          <button
            type="button"
            className={styles.tinyBtn}
            title="Find and replace (⌘F / Ctrl+F)"
            aria-pressed={findOpen}
            onClick={() => {
              if (!findOpen) {
                setLinkPickerOpen(false);
                if (mode === "preview") setMode("write");
                if (selectedEditorText && !selectedEditorText.includes("\n") && selectedEditorText.length <= 80) {
                  setFindSeedQuery(selectedEditorText);
                }
                setFindFocusSeq((n) => n + 1);
              }
              setFindOpen((v) => !v);
            }}
          >
            <KnowledgeIcon name="search" size={12} />
            <span>Find</span>
          </button>
          {!isRawMode && (
            <button
              type="button"
              className={styles.tinyBtn}
              title={
                isPreviewMode
                  ? "Switch to Write or Split to rewrite with AI"
                  : "Rewrite selection or current paragraph with Tina (⌘K)"
              }
              aria-pressed={Boolean(aiInlineState)}
              disabled={isPreviewMode || !editorValue.trim()}
              data-testid="editor-toolbar-ai-edit"
              onClick={() => {
                if (aiInlineState) setAiInlineState(null);
                else openAiInlineEdit();
              }}
            >
              <KnowledgeIcon name="sparkleSmall" size={12} weight="duotone" />
              <span>Edit with AI</span>
            </button>
          )}
          {devView && (
            <button
              type="button"
              className={styles.tinyBtn}
              title={isPreviewMode ? "Switch to Write or Split to edit" : "Inline code"}
              disabled={isPreviewMode}
              onClick={() => wrapSelection("`", "`", "code")}
            >
              {"</>"}
            </button>
          )}
        </div>

        <div className={styles.railHeadActions}>
          {isDirty && (
            <>
              <span className={styles.unsavedBadge}>● Unsaved</span>
              <button
                type="button"
                className={styles.tinyBtn}
                onClick={() => {
                  setAiInlineState(null);
                  onDraftChange(initialContent);
                  setTitleInput(parseDocumentClean(initialContent, path).displayTitle);
                  setSelectionRange({ start: 0, end: 0 });
                  setCursorPos(0);
                }}
              >
                Revert
              </button>
            </>
          )}
          <div className={styles.editorModeTabs}>
            <LucianSlidingTabs<EditorMode>
              ariaLabel="Editor view mode"
              value={mode}
              onChange={(nextMode) => {
                setMode(nextMode);
                if (nextMode === "preview") setLinkPickerOpen(false);
              }}
              tabs={modeTabs}
            />
          </div>
        </div>
      </div>

      {findOpen && mode !== "preview" && (
        <LucianFindReplaceBar
          text={editorValue}
          initialQuery={findSeedQuery}
          focusSeq={findFocusSeq}
          onSelectRange={(range) => {
            // Highlight matched range in textarea WITHOUT stealing focus from the Find input or triggering #140 formatting bar
            const ta = taRef.current;
            if (ta) {
              ta.setSelectionRange(range.start, range.end);
              setCursorPos(range.start);
            }
          }}
          onReplaceText={(nextText, nextMatchRange) => {
            setEditorText(nextText);
            if (nextMatchRange) {
              window.requestAnimationFrame(() => {
                const ta = taRef.current;
                if (ta) {
                  ta.setSelectionRange(nextMatchRange.start, nextMatchRange.end);
                  setCursorPos(nextMatchRange.start);
                }
              });
            }
          }}
          onClose={() => {
            setFindOpen(false);
            taRef.current?.focus({ preventScroll: true });
          }}
        />
      )}

      {aiInlineState && !isPreviewMode && !isRawMode && (
        <OkfAiInlineEdit
          open={true}
          selectedText={aiInlineState.text}
          mode={aiInlineState.mode ?? "rewrite"}
          initialInstruction={aiInlineState.initialInstruction}
          autoRun={aiInlineState.autoRun}
          docPath={path}
          docTitle={parsed.displayTitle}
          slug={slug}
          surroundingBefore={editorValue.slice(0, aiInlineState.start)}
          surroundingAfter={editorValue.slice(aiInlineState.end)}
          onApply={(replacement) => {
            let applyStart = aiInlineState.start;
            let applyEnd = aiInlineState.end;
            if (aiInlineState.text && editorValue.slice(applyStart, applyEnd) !== aiInlineState.text) {
              const relocated = editorValue.indexOf(aiInlineState.text);
              if (relocated < 0) {
                throw new Error("The selected passage changed while editing — close and retry ⌘K.");
              }
              applyStart = relocated;
              applyEnd = relocated + aiInlineState.text.length;
            }
            const next = `${editorValue.slice(0, applyStart)}${replacement}${editorValue.slice(applyEnd)}`;
            const nextEnd = applyStart + replacement.length;
            setEditorText(next);
            setCursorPos(nextEnd);
            setSelectionRange({ start: applyStart, end: nextEnd });
            window.requestAnimationFrame(() => {
              taRef.current?.focus({ preventScroll: true });
              taRef.current?.setSelectionRange(applyStart, nextEnd);
            });
          }}
          onUndoApplied={() => {
            setEditorText(aiInlineState.previousEditorValue);
            window.requestAnimationFrame(() => {
              taRef.current?.focus({ preventScroll: true });
              taRef.current?.setSelectionRange(aiInlineState.start, aiInlineState.end);
            });
          }}
          onClose={() => {
            const range = { start: aiInlineState.start, end: aiInlineState.end };
            setAiInlineState(null);
            window.requestAnimationFrame(() => {
              taRef.current?.focus({ preventScroll: true });
              taRef.current?.setSelectionRange(range.start, range.end);
            });
          }}
          testId="editor-ai-inline-edit"
        />
      )}

      {/* ── Writing / Preview Canvas ── */}
      <div className={`${styles.editorGrid} ${mode === "split" ? styles.editorGridSplit : ""}`}>
        {mode !== "preview" && (
          <div ref={editorPaneColRef} className={styles.editorPaneCol}>
            {mode === "split" && (
              <div className={styles.editorPaneLabel}>{isRawMode ? "Raw Markdown" : "Markdown"}</div>
            )}
            <LucianSelectionFormatting
              selectedText={selectedEditorText}
              onWrap={(prefix, suffix, placeholder) => {
                wrapSelection(prefix, suffix, placeholder);
              }}
              onAiEdit={!isRawMode ? openAiInlineEdit : undefined}
            />
            <textarea
              ref={taRef}
              className={`${styles.editorTextarea} ${mode === "split" ? styles.editorTextareaSplit : ""} ${isRawMode ? styles.editorTextareaRaw : styles.editorTextareaClean}`}
              aria-label={isRawMode ? "Raw Markdown editor" : "Page content editor"}
              placeholder={
                isRawMode
                  ? "Write Markdown and YAML frontmatter…"
                  : "Start writing… Type / for blocks, or [[ / @ to link a page."
              }
              value={editorValue}
              onFocus={() => setEditorFocused(true)}
              onChange={(e) => {
                setEditorFocused(true);
                setEditorText(e.target.value);
                syncSelection(e.currentTarget);
                setAcIndex(0);
              }}
              onScroll={handleEditorScroll}
              onSelect={(e) => syncSelection(e.currentTarget)}
              onMouseUp={(e) => syncSelection(e.currentTarget)}
              onClick={(e) => {
                setEditorFocused(true);
                syncSelection(e.currentTarget);
              }}
              onKeyUp={(e) => syncSelection(e.currentTarget)}
              onBlur={(e) => {
                const next = e.relatedTarget as HTMLElement | null;
                if (next?.closest?.(".u140-bar")) return;
                setEditorFocused(false);
                setSelectionRange({ start: 0, end: 0 });
              }}
              onKeyDown={handleKeyDown}
            />
            <OkfEditorMentionMenu
              open={mentionMenuOpen}
              trigger={activeTrigger?.kind === "mention" ? activeTrigger.trigger : "[["}
              query={activeTrigger?.kind === "mention" ? activeTrigger.query : ""}
              candidates={mentionMatches}
              activeIndex={acIndex}
              anchor={caretAnchor}
              devView={devView}
              onHoverIndex={setAcIndex}
              onSelect={applyMentionChoice}
            />
            <OkfEditorSlashMenu
              open={slashMenuOpen}
              query={activeTrigger?.kind === "slash" ? activeTrigger.query : ""}
              commands={slashFiltered.flat}
              sections={slashFiltered.sections}
              activeIndex={acIndex}
              anchor={caretAnchor}
              onHoverIndex={setAcIndex}
              onSelect={applySlashCommand}
            />
          </div>
        )}

        {mode !== "write" && mode !== "raw" && (
          <div className={styles.editorPaneCol}>
            {mode === "split" && <div className={styles.editorPaneLabel}>Preview</div>}
            <ScrollArea
              viewportRef={previewPaneRef}
              className={`${styles.editorPreviewPane} ${mode === "split" ? styles.editorPreviewPaneSplit : ""}`}
              viewportClassName={styles.editorPreviewPaneViewport}
            >
              <div className={styles.docProse}>
                <DocNavContext.Provider value={onNavigateDoc}>
                  <DocMetaContext.Provider value={{ path, slug }}>
                    <MdxDoc>{parsed.bodyWithoutLeadingH1}</MdxDoc>
                  </DocMetaContext.Provider>
                </DocNavContext.Provider>
              </div>
            </ScrollArea>
          </div>
        )}
      </div>

      {/* ── Save Bar (clean by default; Git commit options revealed in Developer view) ── */}
      <div className={styles.editorBar}>
        {devView ? (
          <div className={styles.inlineForm}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={commitOnSave}
                onChange={(e) => onCommitOnSaveChange(e.target.checked)}
              />
              <span>Commit to Git history</span>
            </label>
            {commitOnSave && (
              <input
                type="text"
                className={styles.input}
                style={{ maxWidth: 280 }}
                placeholder={`Update ${path}`}
                aria-label="Commit message"
                value={commitMsg}
                onChange={(e) => onCommitMsgChange(e.target.value)}
              />
            )}
          </div>
        ) : (
          <span className={styles.cardSub} style={{ fontSize: 12 }}>
            Changes are automatically saved to version history.
          </span>
        )}
        <div className={styles.inlineForm}>
          <button type="button" className={styles.btn} onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={busy}
            onClick={onSave}
          >
            <KnowledgeIcon name="check" size={13} weight="bold" />
            <span>{busy ? "Saving…" : "Save changes"}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
