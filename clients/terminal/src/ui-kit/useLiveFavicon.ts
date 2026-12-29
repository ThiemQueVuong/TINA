"use client";

import { useEffect, useRef } from "react";

const LIVE_FAVICON_HREF = "/icon-live.svg";
const FALLBACK_IDLE_FAVICON_HREF = "/tina-logo.svg";

/**
 * Dynamically swaps the browser tab favicon to `/icon-live.svg` (V2 Arched mark
 * with a high-contrast Live REC beacon) while at least one meeting bot is live,
 * and cleanly restores the original Next.js favicon href when idle or unmounted.
 */
export function useLiveFavicon(live: boolean): void {
  const originalHrefRef = useRef<string | null>(null);
  const createdElRef = useRef<HTMLLinkElement | null>(null);

  useEffect(() => {
    if (typeof document === "undefined") return;

    const findIconLink = (): HTMLLinkElement | null =>
      document.querySelector<HTMLLinkElement>('link[rel="icon"], link[rel="shortcut icon"]');

    if (live) {
      let link = findIconLink();
      if (!link) {
        link = document.createElement("link");
        link.rel = "icon";
        link.type = "image/svg+xml";
        document.head.appendChild(link);
        createdElRef.current = link;
        if (originalHrefRef.current === null) {
          originalHrefRef.current = FALLBACK_IDLE_FAVICON_HREF;
        }
      } else if (originalHrefRef.current === null) {
        originalHrefRef.current = link.getAttribute("href") ?? FALLBACK_IDLE_FAVICON_HREF;
      }
      if (link.getAttribute("href") !== LIVE_FAVICON_HREF) {
        link.setAttribute("href", LIVE_FAVICON_HREF);
      }
      link.setAttribute("data-tina-live-favicon", "true");
      return;
    }

    const link = findIconLink();
    if (link && originalHrefRef.current !== null) {
      link.setAttribute("href", originalHrefRef.current);
      link.removeAttribute("data-tina-live-favicon");
    }
  }, [live]);

  useEffect(() => {
    return () => {
      if (typeof document === "undefined") return;
      if (createdElRef.current) {
        createdElRef.current.remove();
        createdElRef.current = null;
        return;
      }
      const link = document.querySelector<HTMLLinkElement>('link[data-tina-live-favicon="true"]');
      if (link && originalHrefRef.current !== null) {
        link.setAttribute("href", originalHrefRef.current);
        link.removeAttribute("data-tina-live-favicon");
      }
    };
  }, []);
}
