"use client";
// Lucian UX/UI Prompt #037 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#037
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { WebIcon, type WebIconName } from "../Icons";
import { ScrollArea } from "../../ui-kit/ScrollArea";
import "./lucian-037.css";

const FILTER_SPACE_THRESHOLD = 6;

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export interface SpaceSwitcherEntry {
  id: string;
  label: string;
  title?: string;
  active?: boolean;
  dotKind?: "mounted" | "paused" | "global";
  icon?: WebIconName;
  iconNode?: ReactNode;
  tag?: string;
  tagTone?: "default" | "shared" | "global";
  tone?: "default" | "muted" | "accent" | "danger";
  onSelect: () => void;
}

export interface SpaceSwitcherSection {
  id: string;
  title?: string;
  dividerBefore?: boolean;
  filterable?: boolean;
  items: ReadonlyArray<SpaceSwitcherEntry>;
}

export interface LucianSpaceSwitcherProps {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  activeName: string;
  activeMeta: string;
  activeKind: "personal" | "extra" | "shared" | "global";
  activeId: string;
  sections: ReadonlyArray<SpaceSwitcherSection>;
  triggerIcon: ReactNode;
  testId?: string;
}

export function LucianSpaceSwitcher({
  open,
  onOpenChange,
  activeName,
  activeMeta,
  activeKind,
  activeId,
  sections,
  triggerIcon,
  testId = "lucian-space-switcher",
}: LucianSpaceSwitcherProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const chipRef = useRef<HTMLButtonElement>(null);
  const badgeRef = useRef<HTMLSpanElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);
  const prevActiveIdRef = useRef<string>(activeId);
  const focusTimerRef = useRef<number>(0);
  const openedViaKeyRef = useRef(false);
  const [query, setQuery] = useState("");

  const totalSpaceCount = useMemo(
    () => sections.reduce((sum, s) => (s.filterable ? sum + s.items.length : sum), 0),
    [sections],
  );
  const showFilter = totalSpaceCount >= FILTER_SPACE_THRESHOLD;
  const normalizedQuery = showFilter ? query.trim().toLowerCase() : "";

  const filteredSections = useMemo(() => {
    if (!normalizedQuery) return sections;
    return sections.map((section) => {
      if (!section.filterable) return section;
      return {
        ...section,
        items: section.items.filter((item) => {
          const hay = [item.label, item.title, item.tag].filter(Boolean).join(" ").toLowerCase();
          return hay.includes(normalizedQuery);
        }),
      };
    });
  }, [sections, normalizedQuery]);

  const matchedSpaceCount = useMemo(
    () => filteredSections.reduce((sum, s) => (s.filterable ? sum + s.items.length : sum), 0),
    [filteredSections],
  );

  const firstMatchedSpace = useMemo(() => {
    if (!normalizedQuery) return null;
    for (const section of filteredSections) {
      if (section.filterable && section.items.length > 0) return section.items[0];
    }
    return null;
  }, [filteredSections, normalizedQuery]);

  // Subtle badge feedback whenever the active space changes
  useEffect(() => {
    if (prevActiveIdRef.current !== activeId) {
      prevActiveIdRef.current = activeId;
      const badge = badgeRef.current;
      if (badge?.animate && !prefersReducedMotion()) {
        const anim = badge.animate(
          [{ transform: "scale(0.92)", opacity: 0.72 }, { transform: "none", opacity: 1 }],
          { duration: 160, easing: "ease" },
        );
        return () => anim.cancel();
      }
    }
  }, [activeId]);

  useEffect(() => {
    return () => {
      if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current);
    };
  }, []);

  // Reset filter, gliding highlight, and pending focus timer when menu closes; focus filter when opened by click
  useEffect(() => {
    if (!open) {
      openedViaKeyRef.current = false;
      setQuery("");
      if (focusTimerRef.current) {
        window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = 0;
      }
      const root = rootRef.current;
      if (!root) return;
      root.querySelectorAll<HTMLElement>(".u037-list.is-hl").forEach((l) => l.classList.remove("is-hl"));
      return;
    }
    if (showFilter && !openedViaKeyRef.current) {
      filterInputRef.current?.focus({ preventScroll: true });
    }
  }, [open, showFilter]);

  // Clear highlight bar when filter query changes so it never sits at a stale offset
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    root.querySelectorAll<HTMLElement>(".u037-list.is-hl").forEach((l) => l.classList.remove("is-hl"));
  }, [normalizedQuery]);

  // Escape, Enter (in filter), ArrowUp/ArrowDown, and Home/End roving focus across menu items
  useEffect(() => {
    if (!open) return;
    const root = rootRef.current;
    if (!root) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onOpenChange(false);
        chipRef.current?.focus({ preventScroll: true });
        return;
      }

      const inFilterInput =
        filterInputRef.current !== null && document.activeElement === filterInputRef.current;
      if (inFilterInput) {
        if (e.key === "Home" || e.key === "End") return;
        if (e.key === "Enter" && firstMatchedSpace) {
          e.preventDefault();
          firstMatchedSpace.onSelect();
          return;
        }
      }

      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
        const items = Array.from(root.querySelectorAll<HTMLButtonElement>(".u037-it"));
        if (items.length === 0) return;
        e.preventDefault();
        if (e.key === "Home") {
          items[0]?.focus({ preventScroll: true });
          return;
        }
        if (e.key === "End") {
          items[items.length - 1]?.focus({ preventScroll: true });
          return;
        }
        const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx = curIdx < 0 ? (delta > 0 ? 0 : items.length - 1) : (curIdx + delta + items.length) % items.length;
        items[nextIdx]?.focus({ preventScroll: true });
      }
    };

    root.addEventListener("keydown", onKeyDown);
    return () => root.removeEventListener("keydown", onKeyDown);
  }, [firstMatchedSpace, onOpenChange, open]);

  const scheduleFocusItem = (which: "first" | "last") => {
    if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current);
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = 0;
      const root = rootRef.current;
      if (!root || !root.classList.contains("is-open")) return;
      const items = Array.from(root.querySelectorAll<HTMLButtonElement>(".u037-it"));
      const target = which === "last" ? items[items.length - 1] : items[0];
      target?.focus({ preventScroll: true });
    }, 60);
  };

  const highlightItem = (btn: HTMLButtonElement) => {
    const root = rootRef.current;
    const list = btn.closest<HTMLElement>(".u037-list");
    if (!root || !list) return;
    root.querySelectorAll<HTMLElement>(".u037-list").forEach((l) => {
      if (l !== list) l.classList.remove("is-hl");
    });
    const bar = list.querySelector<HTMLElement>(".u037-hl");
    const li = btn.parentElement;
    if (bar && li) {
      bar.style.setProperty("--y", `${li.offsetTop}px`);
      bar.style.setProperty("--h", `${btn.offsetHeight || 34}px`);
      list.classList.add("is-hl");
    }
  };

  const clearHighlights = () => {
    const root = rootRef.current;
    if (!root) return;
    root.querySelectorAll<HTMLElement>(".u037-list.is-hl").forEach((l) => l.classList.remove("is-hl"));
  };

  return (
    <div
      ref={rootRef}
      className={["ux", "u037-wrap", open && "is-open"].filter(Boolean).join(" ")}
      onClick={(e) => e.stopPropagation()}
      data-testid={testId}
    >
      <button
        ref={chipRef}
        type="button"
        className="u037-chip"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Switch space, current space ${activeName}`}
        title={activeMeta ? `${activeName} · ${activeMeta}` : activeName}
        onClick={() => {
          openedViaKeyRef.current = false;
          onOpenChange(!open);
        }}
        onKeyDown={(e) => {
          if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !open) {
            e.preventDefault();
            openedViaKeyRef.current = true;
            onOpenChange(true);
            scheduleFocusItem(e.key === "ArrowUp" ? "last" : "first");
          }
        }}
      >
        <span
          ref={badgeRef}
          className={[
            "u037-ws",
            activeKind === "shared" && "is-shared",
            activeKind === "global" && "is-global",
          ]
            .filter(Boolean)
            .join(" ")}
          aria-hidden="true"
        >
          {triggerIcon}
        </span>
        <span className="u037-chip-text">
          <b>{activeName}</b>
          {activeKind === "global" && activeMeta ? (
            <span className="u037-chip-meta">{activeMeta}</span>
          ) : null}
        </span>
        <svg className="u037-car" viewBox="0 0 20 20" aria-hidden="true">
          <path d="M6 8l4 4 4-4" />
        </svg>
      </button>

      <div
        className="u037-menu"
        role="menu"
        aria-label="Spaces menu"
        aria-hidden={!open}
        inert={!open || undefined}
        onPointerLeave={clearHighlights}
      >
        {showFilter && (
          <div className="u037-filter">
            <span className="u037-filter-ic" aria-hidden="true">
              <WebIcon name="search" size={14} />
            </span>
            <input
              ref={filterInputRef}
              type="text"
              className="u037-filter-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter spaces…"
              aria-label="Filter spaces"
              autoComplete="off"
              spellCheck={false}
              tabIndex={open ? 0 : -1}
            />
            {query.length > 0 && (
              <button
                type="button"
                className="u037-filter-clear"
                aria-label="Clear filter"
                tabIndex={open ? 0 : -1}
                onClick={() => {
                  setQuery("");
                  filterInputRef.current?.focus({ preventScroll: true });
                }}
              >
                <WebIcon name="close" size={12} />
              </button>
            )}
          </div>
        )}
        <ScrollArea className="u037-menu-scroll" contentClassName="u037-menu-content">
        {normalizedQuery && matchedSpaceCount === 0 && (
          <p className="u037-empty" role="status">
            No spaces match &ldquo;{query.trim()}&rdquo;
          </p>
        )}
        {filteredSections.map((section) => {
          if (section.items.length === 0) return null;
          return (
            <div key={section.id}>
              {section.dividerBefore && <div className="u037-sep" role="separator" />}
              {section.title && <p className="u037-sec">{section.title}</p>}
              <ul className="u037-list">
                <li className="u037-hl" role="presentation" aria-hidden="true" />
                {section.items.map((item) => (
                    <li key={item.id} role="none">
                      <button
                        type="button"
                        role="menuitem"
                        tabIndex={open ? 0 : -1}
                        title={item.title}
                        aria-current={item.active ? "true" : undefined}
                        className={[
                          "u037-it",
                          item.tone === "muted" && "is-muted",
                          item.tone === "accent" && "is-accent",
                          item.tone === "danger" && "out",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        onPointerEnter={(e) => {
                          if (e.pointerType !== "touch") highlightItem(e.currentTarget);
                        }}
                        onFocus={(e) => highlightItem(e.currentTarget)}
                        onClick={() => item.onSelect()}
                      >
                        {item.iconNode ? (
                          <span className="u037-ic" aria-hidden="true">{item.iconNode}</span>
                        ) : item.icon ? (
                          <span className="u037-ic" aria-hidden="true">
                            <WebIcon name={item.icon} size={14} />
                          </span>
                        ) : item.dotKind ? (
                          <span
                            className={[
                              "u037-dot",
                              item.dotKind === "mounted" && "is-mounted",
                              item.dotKind === "paused" && "is-paused",
                              item.dotKind === "global" && "is-global",
                            ]
                              .filter(Boolean)
                              .join(" ")}
                            aria-hidden="true"
                          />
                        ) : null}
                        <span className="u037-name">{item.label}</span>
                        {item.tag && (
                          <span
                            className={[
                              "u037-tag",
                              item.tagTone === "shared" && "is-shared",
                              item.tagTone === "global" && "is-global",
                            ]
                              .filter(Boolean)
                              .join(" ")}
                          >
                            {item.tag}
                          </span>
                        )}
                        {item.active && (
                          <svg className="u037-ck" viewBox="0 0 18 18" aria-hidden="true">
                            <path d="M4 9.5l3.5 3.5L14 6" />
                          </svg>
                        )}
                      </button>
                    </li>
                ))}
              </ul>
            </div>
          );
        })}
        </ScrollArea>
      </div>
    </div>
  );
}
