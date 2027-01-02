# `ui-kit/arc` — Official Free Arc UI (`uiarc.dev`) Registry Components

This directory contains official Free components imported from the [Arc UI](https://uiarc.dev/components) registry (`https://uiarc.dev/r/*.json`) and bridged to TINA's `--tw-*` Dark & Light semantic tokens via `arcTokens.css`:

- `motion-tokens.ts` — `@uiarc/arc-motion-tokens` (`https://uiarc.dev/r/arc-motion-tokens.json`)
- `button.tsx` + `button.module.css` — `@uiarc/button` (`https://uiarc.dev/r/button.json`)
- `resizable-panels.tsx` + `resizable-panels.module.css` — `@uiarc/resizable-panels` (`https://uiarc.dev/r/resizable-panels.json`, icons mapped to `@phosphor-icons/react/ssr`)
- `hover-card.tsx` + `hover-card.module.css` — `@uiarc/hover-card` (`https://uiarc.dev/r/hover-card.json`, powered by `@radix-ui/react-popover` + `motion/react`)
- `inline-edit.tsx` + `inline-edit.module.css` — `@uiarc/inline-edit` (`https://uiarc.dev/r/inline-edit.json`, React 19.1-safe + `@phosphor-icons/react/ssr`)
- `confirm-morph.tsx` + `confirm-morph.module.css` — `@uiarc/confirm-morph` (`https://uiarc.dev/r/confirm-morph.json`, `@phosphor-icons/react/ssr` + controlled/test hooks)
- `context-menu.tsx` + `context-menu.module.css` — `@uiarc/context-menu` (`https://uiarc.dev/r/context-menu.json`, `@phosphor-icons/react/ssr` + shared `ContextMenuPortal` for table rows)
- `filter-toolbar.tsx` + `filter-toolbar.module.css` — `@uiarc/filter-toolbar` (`https://uiarc.dev/r/filter-toolbar.json`, `@phosphor-icons/react/ssr` + optional compact/bareTrigger modes)
- `tag-input.tsx` + `tag-input.module.css` — `@uiarc/tag-input` (`https://uiarc.dev/r/tag-input.json`, `@phosphor-icons/react/ssr` + compact inline & tag-suggestion support)
- `mention-input.tsx` + `mention-input.module.css` — `@uiarc/mention-input` (`https://uiarc.dev/r/mention-input.json`, `@phosphor-icons/react/ssr` + offline-safe initials & custom avatar/glyph renderers)
- `arcTokens.css` — Lightweight CSS custom property bridge from Arc tokens (`--surface-raised`, `--border`, `--foreground`, `--danger`, `--success`, etc.) to TINA's semantic `--tw-*` theme ladder.
