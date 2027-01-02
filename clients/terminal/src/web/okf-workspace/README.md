# okf-workspace

Twenty-style OKF v0.3 Object Workspace components for TINA's Knowledge & Memory surface (`/?nav=knowledge`).

## Responsibilities
- `okfWorkspaceModel.ts`: Pure data model mapping OKF v0.3 frontmatter & `/kg/entities/<type>/` paths into dynamic Objects (built-in + custom folders), Object-specific table columns, Saved Views, deterministic filtering/sorting with reconciled totals, and Kanban lifecycle grouping.
- `KnowledgeIcon.tsx`: Unified Phosphor (`@phosphor-icons/react/ssr`) icon primitive for all Knowledge & Memory surfaces with native `regular` → `duotone` active/hero weight shifts.
- `OkfBrandMarks.tsx` & `okfBrandMarks.module.css`: Domain-backed `<CompanyLogo>` (via same-origin `/api/company-logo`, with Dark-mode contrast backing and instant square monogram fallback) plus inline air-gapped-safe `<SourceBrandMark>` SVGs for Google Meet, Zoom, Microsoft Teams, Slack, GitHub, Discord, Jitsi, Notion, Linear, and Calendar.
- `OkfObjectSidebar.tsx`: Left Objects navigation rail (`Workspace`, dynamic `/kg` `Objects`, `Memory Inbox`, `Activity & Settings`).
- `OkfViewToolbar.tsx`: Top View switcher, Filter/Sort/Columns controls, Table/Board layout toggle, and reconciled record counter.
- `OkfObjectTable.tsx`: Sticky-column dense spreadsheet table with multi-row selection, bulk OKF actions, and keyboard navigation.
- `OkfObjectBoard.tsx`: Lifecycle Kanban board (`Draft`, `Unverified`, `Human-reviewed`, `Contested`, `Deprecated`).
- `OkfRecordDrawer.tsx`: Slide-over right record drawer with OKF properties grid, 1-click Verify / Edit / Deprecate, Markdown reader/editor, Sources, History, and Full-Page expand.
- `OkfMemoryInbox.tsx`: Strands Memory Inbox with per-fact checkboxes, 1-click Promote to OKF v0.3 draft, private-only protection, and deletion.
- `OkfResizeHandle.tsx` & `OkfHoverCard.tsx`: Resizable pane bridges and entity preview hover cards backed by official Free `@uiarc/*` primitives.
- `OkfRecordContextMenu.tsx`: Shared right-click and keyboard (`ContextMenu` / `Shift+F10`) record actions menu for Table rows and Kanban Board cards backed by official Free `@uiarc/context-menu`.
- `OkfEditorMenus.tsx` & `okfEditorMenus.module.css`: Caret-anchored `[[` / `@` Object Mention Menu (with CompanyLogo, 3D pearl Person orbs, and Phosphor object icons) and 2-pane `/` Slash Command Menu with live visual block previews and Tina AI inline drafting.
- `OkfUndoToast.tsx`: Countdown-ring undo toast (`Cmd/Ctrl+Z`) for real OKF restore on deprecate, delete, and AI inline edits.
- `okfAiDiff.ts`, `OkfAiEditCard.tsx`, & `OkfAiInlineEdit.tsx`: Word-level LCS diff engine, AI Side Panel proposal review cards (Apply/Discard/Undo), and scoped `Cmd/Ctrl+K` streaming inline AI rewrite with hunk-by-hunk accept/reject.
- `okfEnrichColumn.ts` & `OkfEnrichCell.tsx`: Concurrency-capped AI Enrich Column runner, object-tailored presets, prompt editor, shimmer/done/retry cell states, and OKF frontmatter write-back.
- `OkfObjectWorkspace.tsx`: Composable workspace shell uniting the sidebar, toolbar, table/board, Memory Inbox, and Slide-over Record Drawer.

## Design & Backend Contracts
- Reads enriched `/api/workspace/okf/status` + `/api/workspace/tree` without altering OKF v0.3 Markdown files or frontmatter contracts.
- Uses TINA's semantic `--tw-*` CSS tokens for automatic Light/Dark theme parity and `ScrollFade` on internal vertical scroll regions.
