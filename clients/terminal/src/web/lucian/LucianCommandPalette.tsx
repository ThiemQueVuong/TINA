"use client";
// Lucian UX/UI Prompt #046 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#046
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { WebIcon, type WebIconName } from "../Icons";
import { ScrollArea } from "../../ui-kit/ScrollArea";
import "./lucian-046.css";

export interface LucianCommandItem {
  id: string;
  group: string;
  label: string;
  detail?: string;
  meta?: string;
  actionLabel?: string;
  icon: WebIconName;
  /** Optional custom visual replacing the icon tile (e.g. meeting platform brand logo). */
  iconNode?: ReactNode;
  shortcut?: string;
  run: () => void;
}

export interface LucianCommandScope {
  id: string;
  label: string;
  count?: number;
}

function renderMatch(text: string, query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q);
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark>{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

export function LucianCommandPalette({
  query,
  onQueryChange,
  items,
  scopes,
  activeScope,
  onScopeChange,
  emptyTitle,
  emptyBody,
  onClose,
}: {
  query: string;
  onQueryChange: (next: string) => void;
  items: LucianCommandItem[];
  scopes?: ReadonlyArray<LucianCommandScope>;
  activeScope?: string;
  onScopeChange?: (scopeId: string) => void;
  emptyTitle?: string;
  emptyBody?: string;
  onClose: () => void;
}) {
  const uid = useId();
  const [activeIdx, setActiveIdx] = useState(0);
  const [topFade, setTopFade] = useState(0);
  const [bottomFade, setBottomFade] = useState(0);
  const bodyRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const hlRef = useRef<HTMLSpanElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLLIElement | null>>([]);
  const firstMeasureRef = useRef(true);

  const syncScrollFades = useCallback(() => {
    const body = bodyRef.current;
    if (!body) return;
    const maxScroll = Math.max(0, body.scrollHeight - body.clientHeight);
    setTopFade(Math.min(1, Math.max(0, body.scrollTop / 24)));
    setBottomFade(maxScroll <= 1 ? 0 : Math.min(1, Math.max(0, (maxScroll - body.scrollTop) / 24)));
  }, []);

  useEffect(() => {
    setActiveIdx(0);
    firstMeasureRef.current = true;
  }, [query, activeScope, items.length]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const safeIdx = items.length > 0 ? Math.min(Math.max(activeIdx, 0), items.length - 1) : -1;
  const activeItem = safeIdx >= 0 ? items[safeIdx] : undefined;
  const hasScopes = Boolean(scopes && scopes.length >= 2 && onScopeChange);

  useLayoutEffect(() => {
    const hl = hlRef.current;
    const body = bodyRef.current;
    if (!hl || !body) return;
    const opt = safeIdx >= 0 ? optionRefs.current[safeIdx] : null;
    if (!opt) {
      hl.style.opacity = "0";
      syncScrollFades();
      return;
    }
    const instant = firstMeasureRef.current;
    firstMeasureRef.current = false;
    if (instant) hl.style.transition = "none";
    const listTop = listRef.current?.offsetTop ?? 0;
    const top = listTop + opt.offsetTop;
    const h = opt.offsetHeight || 40;
    hl.style.opacity = "1";
    hl.style.height = `${h}px`;
    hl.style.setProperty("--y", `${top}px`);
    if (instant) {
      void hl.offsetWidth;
      hl.style.transition = "";
    }
    if (typeof body.scrollTo === "function") {
      if (top + h > body.scrollTop + body.clientHeight - 8) {
        body.scrollTo({ top: top + h - body.clientHeight + 10, behavior: instant ? "auto" : "smooth" });
      } else if (top < body.scrollTop + 28) {
        body.scrollTo({ top: safeIdx === 0 ? 0 : Math.max(0, top - 28), behavior: instant ? "auto" : "smooth" });
      }
    }
    syncScrollFades();
  }, [safeIdx, items, syncScrollFades]);

  const executeItem = (idx: number) => {
    const item = items[idx];
    if (!item) return;
    const opt = optionRefs.current[idx];
    if (opt && typeof opt.animate === "function") {
      opt.animate([{ transform: "scale(.988)" }, { transform: "none" }], { duration: 180, easing: "ease-out" });
    }
    item.run();
  };

  const cycleScope = (delta: number) => {
    if (!hasScopes || !scopes || !onScopeChange) return;
    const curIdx = Math.max(
      0,
      scopes.findIndex((s) => s.id === activeScope),
    );
    const next = scopes[(curIdx + delta + scopes.length) % scopes.length];
    if (next) onScopeChange(next.id);
    inputRef.current?.focus();
  };

  let lastGroup = "";
  const trimmedQuery = query.trim();

  return (
    <div className="ux u046" data-testid="lucian-command-palette" onClick={(e) => e.stopPropagation()}>
      <div className="u046-pal">
        <label className="u046-field">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="11" cy="11" r="6.5" />
            <path d="M16 16l4.5 4.5" />
          </svg>
          <input
            ref={inputRef}
            className="u046-in"
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls={`${uid}-list`}
            aria-activedescendant={safeIdx >= 0 ? `${uid}-opt-${safeIdx}` : undefined}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                if (items.length === 0) return;
                setActiveIdx((cur) => (cur + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
              } else if (e.key === "Tab" && hasScopes) {
                e.preventDefault();
                cycleScope(e.shiftKey ? -1 : 1);
              } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (safeIdx >= 0) executeItem(safeIdx);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              }
            }}
            placeholder="Search meetings, knowledge, or run a command…"
            aria-label="Search query"
          />
          <button type="button" className="u046-close" aria-label="Close search" onClick={onClose}>
            <kbd className="u046-kbd">Esc</kbd>
          </button>
        </label>

        {hasScopes && scopes && onScopeChange && (
          <div className="u046-scopes" role="tablist" aria-label="Search scope">
            {scopes.map((s) => {
              const selected = s.id === activeScope;
              return (
                <button
                  key={s.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  className="u046-scopeBtn"
                  onClick={() => {
                    onScopeChange(s.id);
                    inputRef.current?.focus();
                  }}
                >
                  <span>{s.label}</span>
                  {typeof s.count === "number" && <span className="u046-scopeCount">{s.count}</span>}
                </button>
              );
            })}
          </div>
        )}

        <div className="u046-bodyWrap">
          <div
            className="u046-fade u046-fadeTop"
            aria-hidden="true"
            style={{ opacity: topFade }}
          />
          <ScrollArea
            viewportRef={bodyRef}
            className="u046-body"
            contentClassName="u046-body-content"
            onScroll={syncScrollFades}
          >
            <span ref={hlRef} className="u046-hl" aria-hidden="true" />
            <ul ref={listRef} id={`${uid}-list`} className="u046-list" role="listbox" aria-label="Search results and commands">
              {items.map((item, idx) => {
                const showGroup = item.group !== lastGroup;
                lastGroup = item.group;
                const selected = idx === safeIdx;
                return (
                  <Fragment key={item.id}>
                    {showGroup && (
                      <li className="u046-g" role="presentation">
                        {item.group}
                      </li>
                    )}
                    <li
                      ref={(el) => {
                        optionRefs.current[idx] = el;
                      }}
                      id={`${uid}-opt-${idx}`}
                      role="option"
                      aria-selected={selected}
                      className={`u046-op${item.detail ? " has-detail" : ""}`}
                      style={{ "--i": Math.min(idx, 10) } as React.CSSProperties}
                      onPointerMove={() => {
                        if (activeIdx !== idx) setActiveIdx(idx);
                      }}
                      onClick={() => executeItem(idx)}
                    >
                      {item.iconNode ? (
                        item.iconNode
                      ) : (
                        <span className="u046-ic" aria-hidden="true">
                          <WebIcon name={item.icon} size={14} />
                        </span>
                      )}
                      <span className="u046-copy">
                        <span className="u046-title">{renderMatch(item.label, query)}</span>
                        {item.detail && <span className="u046-detail">{item.detail}</span>}
                      </span>
                      {item.meta && <span className="u046-meta">{item.meta}</span>}
                      {item.shortcut ? (
                        <kbd className="u046-kbd">{item.shortcut}</kbd>
                      ) : (
                        <span className="u046-enter" aria-hidden="true">
                          ↵
                        </span>
                      )}
                    </li>
                  </Fragment>
                );
              })}

              {items.length === 0 && (
                <li className="u046-empty" role="presentation">
                  <b>{emptyTitle || (trimmedQuery ? `No results for “${trimmedQuery}”` : "No items found")}</b>
                  {emptyBody || "Try another meeting title, document, or command."}
                </li>
              )}
            </ul>
          </ScrollArea>
          <div
            className="u046-fade u046-fadeBottom"
            aria-hidden="true"
            style={{ opacity: bottomFade }}
          />
        </div>

        <div className="u046-foot" aria-hidden="true">
          <span>
            <kbd className="u046-kbd">↑↓</kbd>Move
          </span>
          {hasScopes && (
            <span>
              <kbd className="u046-kbd">Tab</kbd>Filter
            </span>
          )}
          {activeItem && (
            <span>
              <kbd className="u046-kbd">↵</kbd>
              {activeItem.actionLabel || "Run"}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
