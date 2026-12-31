# okf-workspace

Twenty-style OKF v0.3 Object Workspace components for TINA's Knowledge & Memory surface (`/?nav=knowledge`).

## Responsibilities
- `okfWorkspaceModel.ts`: Pure data model mapping OKF v0.3 frontmatter & `/kg/entities/<type>/` paths into dynamic Objects (built-in + custom folders), Object-specific table columns, Saved Views, deterministic filtering/sorting with reconciled totals, and Kanban lifecycle grouping.
- `OkfObjectSidebar.tsx`: Left Objects navigation rail (`Workspace`, dynamic `/kg` `Objects`, `Memory Inbox`, `Activity & Settings`).
- `OkfViewToolbar.tsx`: Top View switcher, Filter/Sort/Columns controls, Table/Board layout toggle, and reconciled record counter.
- `OkfObjectTable.tsx`: Sticky-column dense spreadsheet table with multi-row selection, bulk OKF actions, and keyboard navigation.
- `OkfObjectBoard.tsx`: Lifecycle Kanban board (`Draft`, `Unverified`, `Human-reviewed`, `Contested`, `Deprecated`).
- `OkfRecordDrawer.tsx`: Slide-over right record drawer with OKF properties grid, 1-click Verify / Edit / Deprecate, Markdown reader/editor, Sources, History, and Full-Page expand.
- `OkfMemoryInbox.tsx`: Strands Memory Inbox with per-fact checkboxes, 1-click Promote to OKF v0.3 draft, private-only protection, and deletion.
- `OkfObjectWorkspace.tsx`: Composable workspace shell uniting the sidebar, toolbar, table/board, Memory Inbox, and Slide-over Record Drawer.

## Design & Backend Contracts
- Reads enriched `/api/workspace/okf/status` + `/api/workspace/tree` without altering OKF v0.3 Markdown files or frontmatter contracts.
- Uses TINA's semantic `--tw-*` CSS tokens for automatic Light/Dark theme parity and `ScrollFade` on internal vertical scroll regions.
