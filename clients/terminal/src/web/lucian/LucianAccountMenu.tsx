// Lucian UX/UI Prompt #408 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#408
"use client";

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  ReducedMotionConfig,
  blur,
  scale,
  spring,
  transition as motionTransition,
  useShouldReduceMotion,
  useTempoTransition,
} from "@animate-ui/react/utils/motion";
import { Check, ChevronDown, Palette, Sparkles } from "lucide-react";
import { UI_THEMES, useTetEffects, useUiTheme, type UiThemeId } from "../../app/theme";
import { WebIcon } from "../Icons";
import { TetBrandLogo, TetLanternIcon } from "../tet/TetIcons";
import type { WebUser } from "../useWebIdentity";
import { LucianThemeToggle } from "./LucianThemeToggle";
import "./lucian-408.css";

export interface AccountMenuRequest {
  anchor: HTMLButtonElement;
  focusAt?: "first" | "last";
}

function ThemesDisclosure({
  open,
  onToggle,
  onPickTheme,
  onOpenThemeSettings,
  onCloseWithFocus,
}: {
  open: boolean;
  onToggle: () => void;
  onPickTheme: (id: UiThemeId) => void;
  onOpenThemeSettings?: () => void;
  onCloseWithFocus: () => void;
}) {
  const [uiTheme] = useUiTheme();
  const [effectsEnabled, setEffectsEnabled] = useTetEffects();
  const reduce = useShouldReduceMotion();
  const press = useTempoTransition(spring.press);
  const disclosure = useTempoTransition(motionTransition.disclosure);
  const swap = useTempoTransition(motionTransition.swap);
  const checkPop = useTempoTransition(spring.checkPop);
  const popOut = useTempoTransition(motionTransition.popOut);
  const [moving, setMoving] = useState(false);

  const currentTheme = UI_THEMES.find((item) => item.id === uiTheme) ?? UI_THEMES[0]!;
  const isTet = uiTheme === "tet-2027";
  const collapsed = { height: 0, opacity: 0, filter: blur.disclosure };
  const expanded = {
    height: "auto",
    opacity: 1,
    filter: "blur(0px)",
    transitionEnd: { filter: "none" },
  };
  const edgeMask = moving
    ? "linear-gradient(to bottom, #000 calc(100% - 16px), transparent)"
    : undefined;

  return (
    <>
      <motion.button
        type="button"
        className={`u408-it u408-theme-trigger${open ? " is-expanded" : ""}`}
        role="menuitem"
        tabIndex={-1}
        aria-expanded={open}
        style={{ "--i": 1 } as CSSProperties}
        initial={false}
        animate={{ scale: 1 }}
        whileTap={{ scale: reduce ? 1 : scale.press }}
        transition={press}
        onClick={onToggle}
      >
        <span className="u408-theme-lead" aria-hidden="true">
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span
              key={isTet ? "tet" : "default"}
              className="u408-theme-lead-inner"
              initial={{ opacity: 0, scale: scale.icon, filter: blur.icon }}
              animate={{ opacity: 1, scale: 1, filter: "blur(0px)", transitionEnd: { filter: "none" } }}
              exit={{ opacity: 0, scale: scale.icon, filter: blur.icon }}
              transition={swap}
            >
              {isTet ? <TetLanternIcon size={17} /> : <Palette size={17} strokeWidth={1.65} />}
            </motion.span>
          </AnimatePresence>
        </span>
        <span>Themes</span>
        <span className="u408-theme-pill">
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span
              key={currentTheme.id}
              className="u408-theme-pill-text"
              initial={{ opacity: 0, filter: blur.icon }}
              animate={{ opacity: 1, filter: "blur(0px)", transitionEnd: { filter: "none" } }}
              exit={{ opacity: 0, filter: blur.icon }}
              transition={swap}
            >
              {currentTheme.shortName}
            </motion.span>
          </AnimatePresence>
        </span>
        <motion.span
          className="u408-theme-chevron"
          aria-hidden="true"
          animate={{ rotate: open ? 180 : 0 }}
          transition={disclosure}
        >
          <ChevronDown size={13.5} strokeWidth={1.9} />
        </motion.span>
      </motion.button>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="themes-disclosure"
            className="u408-theme-disclosure"
            initial={collapsed}
            animate={expanded}
            exit={collapsed}
            transition={disclosure}
            inert={!open || undefined}
            onAnimationStart={() => setMoving(true)}
            onAnimationComplete={() => setMoving(false)}
            style={{
              overflow: "hidden",
              maskImage: edgeMask,
              WebkitMaskImage: edgeMask,
              pointerEvents: open ? "auto" : "none",
            }}
          >
            <div className="u408-theme-list" role="group" aria-label="UI Themes">
              {UI_THEMES.map((item) => {
                const active = item.id === uiTheme;
                const itemTet = item.id === "tet-2027";
                return (
                  <motion.button
                    key={item.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    tabIndex={-1}
                    initial={false}
                    animate={{ scale: 1 }}
                    whileTap={{ scale: reduce ? 1 : scale.choice }}
                    transition={press}
                    className={`u408-theme-item${itemTet ? " is-tet" : ""}${active ? " is-active" : ""}`}
                    onClick={() => onPickTheme(item.id)}
                  >
                    <span className="u408-theme-emblem" aria-hidden="true">
                      {itemTet ? (
                        <TetBrandLogo size={15} />
                      ) : (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src="/tina-logo.svg" width={15} height={15} alt="" draggable={false} />
                      )}
                    </span>
                    <span className="u408-theme-name">{item.name}</span>
                    <AnimatePresence initial={false}>
                      {active && (
                        <motion.span
                          key="check"
                          className="u408-theme-check-wrap"
                          aria-hidden="true"
                          initial={{ opacity: 0, scale: scale.icon, filter: blur.icon }}
                          animate={{ opacity: 1, scale: 1, filter: "blur(0px)", transition: checkPop, transitionEnd: { filter: "none" } }}
                          exit={{ opacity: 0, scale: scale.icon, filter: blur.icon, transition: popOut }}
                        >
                          <Check size={13} strokeWidth={2.3} className="u408-theme-check" />
                        </motion.span>
                      )}
                    </AnimatePresence>
                  </motion.button>
                );
              })}
              <AnimatePresence initial={false}>
                {isTet && (
                  <motion.div
                    key="tet-effects"
                    initial={collapsed}
                    animate={expanded}
                    exit={collapsed}
                    transition={disclosure}
                    style={{ overflow: "hidden" }}
                  >
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={effectsEnabled}
                      tabIndex={-1}
                      className="u408-theme-item u408-theme-effects"
                      onClick={() => setEffectsEnabled(!effectsEnabled)}
                    >
                      <Sparkles size={13} strokeWidth={1.7} aria-hidden="true" />
                      <span className="u408-theme-name">Hoa rơi &amp; lồng đèn</span>
                      <span className="u219-track" aria-hidden="true" />
                    </button>
                  </motion.div>
                )}
              </AnimatePresence>
              {onOpenThemeSettings && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="u408-theme-more"
                  onClick={() => { onCloseWithFocus(); onOpenThemeSettings(); }}
                >
                  Tùy chỉnh trong Settings →
                </button>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

export function LucianAccountMenu({
  id, request, user, extensionStoreUrl, terminalHref, onOpenThemeSettings, onDownloadExtension, onSignOut, onClose,
}: {
  id: string;
  request: AccountMenuRequest | null;
  user: WebUser;
  extensionStoreUrl: string | null;
  terminalHref?: string;
  onOpenThemeSettings?: () => void;
  onDownloadExtension: () => void;
  onSignOut: () => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<CSSProperties>();
  const [side, setSide] = useState<"top" | "bottom">("bottom");
  const [themesOpen, setThemesOpen] = useState(false);
  const [, setUiTheme] = useUiTheme();
  const items = () =>
    Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]',
      ) ?? [],
    ).filter((el) => !el.closest("[inert]"));

  useLayoutEffect(() => {
    if (!request) return;
    const place = () => {
      const anchor = request.anchor.getBoundingClientRect();
      const center = anchor.left + anchor.width / 2;
      const width = Math.min(232, window.innerWidth - 24);
      const left = Math.max(12, Math.min(center - width / 2, window.innerWidth - width - 12));
      const estimatedHeight = menuRef.current?.offsetHeight || 260;
      const spaceBelow = window.innerHeight - anchor.bottom - 12;
      const spaceAbove = anchor.top - 12;
      const openAbove = spaceBelow < estimatedHeight + 12 && spaceAbove > spaceBelow;
      const arrowX = Math.max(20, Math.min(width - 20, center - left));
      setSide(openAbove ? "top" : "bottom");
      const nextStyle: CSSProperties & { "--u408-anchor": string } = {
        left,
        top: openAbove ? "auto" : anchor.bottom + 12,
        bottom: openAbove ? Math.max(12, window.innerHeight - anchor.top + 12) : "auto",
        "--u408-anchor": `${arrowX}px`,
      };
      setPosition(nextStyle);
    };
    place();
    if (request.focusAt) {
      const entries = items();
      (request.focusAt === "first" ? entries[0] : entries.at(-1))?.focus({ preventScroll: true });
    }
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [request]);

  useEffect(() => {
    if (!request) {
      setThemesOpen(false);
      return;
    }
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!request.anchor.contains(target) && !menuRef.current?.contains(target)) onClose();
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [request, onClose]);

  const pickTheme = (themeId: UiThemeId) => {
    setUiTheme(themeId);
    setThemesOpen(false);
  };

  function closeWithFocus() {
    request?.anchor.focus({ preventScroll: true });
    onClose();
  }

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
      closeWithFocus();
      return;
    }
    const entries = items();
    const index = entries.indexOf(document.activeElement as HTMLElement);
    const last = entries.length - 1;
    const next = event.key === "Home" ? 0 : event.key === "End" ? last
      : event.key === "ArrowDown" ? (index + 1) % entries.length
      : event.key === "ArrowUp" ? (index <= 0 ? last : index - 1) : null;
    if (next === null) return;
    event.preventDefault();
    entries[next]?.focus();
  }

  return (
    <div className={`ux u408${request ? " is-open" : ""}`}>
      <div ref={menuRef} id={id} className="u408-m" data-side={side} role="menu" aria-label="Account menu"
        aria-hidden={!request} inert={!request} style={position} onKeyDown={handleKey}>
        <div className="u408-hd" style={{ "--i": 0 } as CSSProperties}>
          <b>{user.name}</b>
          {user.email && <span>{user.email}</span>}
        </div>
        <ReducedMotionConfig>
          <ThemesDisclosure
            open={themesOpen}
            onToggle={() => setThemesOpen((cur) => !cur)}
            onPickTheme={pickTheme}
            onOpenThemeSettings={onOpenThemeSettings}
            onCloseWithFocus={closeWithFocus}
          />
        </ReducedMotionConfig>
        <LucianThemeToggle />
        {extensionStoreUrl ? (
          <a href={extensionStoreUrl} target="_blank" rel="noopener noreferrer" className="u408-it" role="menuitem"
            tabIndex={-1} style={{ "--i": 3 } as CSSProperties} onClick={closeWithFocus}>
            <WebIcon name="puzzle" size={18} /><span>MeetTINA Extension</span><WebIcon name="externalLink" size={13} />
          </a>
        ) : (
          <button type="button" className="u408-it" role="menuitem" tabIndex={-1}
            style={{ "--i": 3 } as CSSProperties} onClick={() => { closeWithFocus(); onDownloadExtension(); }}>
            <WebIcon name="puzzle" size={18} /><span>MeetTINA Extension</span><WebIcon name="download" size={13} />
          </button>
        )}
        {terminalHref && (
          <a href={terminalHref} className="u408-it" role="menuitem" tabIndex={-1}
            style={{ "--i": 4 } as CSSProperties} onClick={closeWithFocus}>
            <WebIcon name="terminal" size={18} /><span>Open TINA Terminal</span>
          </a>
        )}
        <div className="u408-hr" role="separator" style={{ "--i": terminalHref ? 5 : 4 } as CSSProperties} />
        <button type="button" className="u408-it is-out" role="menuitem" tabIndex={-1}
          style={{ "--i": terminalHref ? 6 : 5 } as CSSProperties} onClick={() => { closeWithFocus(); onSignOut(); }}>
          <WebIcon name="logout" size={18} /><span>Log out</span>
        </button>
      </div>
    </div>
  );
}
