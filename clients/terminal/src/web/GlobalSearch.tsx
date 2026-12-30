"use client";
import { useEffect, useMemo, useState } from "react";
import { applyTheme, getTheme } from "../app/theme";
import {
  LucianCommandPalette,
  type LucianCommandItem,
  type LucianCommandScope,
} from "./lucian/LucianCommandPalette";
import { emitWebToast } from "./lucian/webToast";
import { friendlyPageTitle } from "./knowledgeFriendly";
import { MeetingPlatformIcon } from "./MeetingPlatformIcon";
import { TinaPetAvatar } from "../ui-kit/TinaPetAvatar";
import { stripPlatformTitlePrefix } from "../surfaces/meetingId";
import { meetingPhase, type MeetingMock } from "../surfaces/meetingModel";
import { searchWorkspaceContent, type WorkspaceSearchHit } from "../surfaces/workspaceApi";
import type { WebNavView } from "./Sidebar";

type SearchScopeId = "all" | "meetings" | "knowledge" | "commands";

export function WebGlobalSearch({
  open,
  meetings,
  meetingsOnly,
  canOpenTerminal,
  terminalHref,
  onClose,
  onOpenMeeting,
  onOpenKnowledgeDoc,
  onNavigate,
  onOpenCapture,
}: {
  open: boolean;
  meetings: MeetingMock[];
  meetingsOnly: boolean;
  canOpenTerminal: boolean;
  terminalHref: string;
  onClose: () => void;
  onOpenMeeting: (meetingId: string) => void;
  onOpenKnowledgeDoc?: (docPath: string, wsSlug?: string) => void;
  onNavigate: (view: Exclude<WebNavView, "meeting">) => void;
  onOpenCapture: () => void;
}) {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<SearchScopeId>("all");
  const [wikiHits, setWikiHits] = useState<Array<WorkspaceSearchHit & { wsSlug?: string; wsLabel: string }>>([]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setScope("all");
      setWikiHits([]);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (meetingsOnly && scope === "knowledge") {
      setScope("all");
    }
  }, [meetingsOnly, scope]);

  useEffect(() => {
    if (!open || meetingsOnly) {
      setWikiHits([]);
      return;
    }
    const q = query.trim();
    if (q.length < 2) {
      setWikiHits([]);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      void Promise.all([
        searchWorkspaceContent(q)
          .then((r) => r.hits.map((h) => ({ ...h, wsSlug: undefined, wsLabel: "My Space" })))
          .catch(() => []),
        searchWorkspaceContent(q, { slug: "_global" })
          .then((r) => r.hits.map((h) => ({ ...h, wsSlug: "_global", wsLabel: "Templates & Guides" })))
          .catch(() => []),
      ]).then(([own, glob]) => {
        if (!alive) return;
        const dedup = new Map<string, WorkspaceSearchHit & { wsSlug?: string; wsLabel: string }>();
        for (const h of [...own, ...glob]) {
          const key = `${h.wsSlug || ""}:${h.path}`;
          if (!dedup.has(key)) dedup.set(key, h);
        }
        setWikiHits([...dedup.values()].slice(0, 8));
      });
    }, 180);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [open, meetingsOnly, query]);

  const { knowledgeHits, meetingHits, actions, visibleItems, scopes } = useMemo(() => {
    const q = query.trim().toLowerCase();

    const knowledge: LucianCommandItem[] = wikiHits.map((h) => ({
      id: `kb:${h.wsSlug || "personal"}:${h.path}:${h.line}`,
      group: "Knowledge",
      label: friendlyPageTitle(h.path),
      detail: `${h.wsLabel} · ${h.text}`,
      actionLabel: "Open",
      icon: "bookOpen",
      run: () => {
        if (onOpenKnowledgeDoc) onOpenKnowledgeDoc(h.path, h.wsSlug);
        else onNavigate("knowledge");
        onClose();
      },
    }));

    const matchedMeetings = meetings.filter((m) => {
      if (!q) return true;
      return `${m.title} ${m.title_custom ?? ""} ${m.native_id ?? ""} ${m.platform}`.toLowerCase().includes(q);
    });

    const allLimit = !q && scope === "all" ? 5 : 12;
    const isCappedRecent = !q && scope === "all" && matchedMeetings.length > allLimit;
    const meetingGroupLabel = !q && scope === "all"
      ? isCappedRecent
        ? `Recent meetings (${allLimit} of ${matchedMeetings.length})`
        : "Recent meetings"
      : "Meetings";
    const meetingItems: LucianCommandItem[] = matchedMeetings.slice(0, allLimit).map((m) => {
      const phase = meetingPhase(m);
      const rawTitle = (m.title_custom || m.title || "").trim();
      const hasCustomTitle = Boolean(m.title_custom?.trim());
      const displayTitle = hasCustomTitle ? rawTitle : stripPlatformTitlePrefix(rawTitle) || rawTitle;
      return {
        id: `m:${m.id}`,
        group: meetingGroupLabel,
        label: displayTitle,
        meta: m.when,
        actionLabel: "Open",
        icon: "video",
        iconNode: (
          <MeetingPlatformIcon
            platform={m.platform}
            phase={phase}
            size={26}
            live={phase === "live"}
          />
        ),
        run: () => {
          onOpenMeeting(m.id);
          onClose();
        },
      };
    });

    const rawActions: LucianCommandItem[] = [
      {
        id: "act:capture",
        group: "Commands",
        label: "Capture or schedule a meeting",
        detail: "Send TINA bot to Google Meet, Zoom, Teams, Jitsi, or Discord",
        actionLabel: "Run",
        icon: "capture",
        run: () => {
          onClose();
          onOpenCapture();
        },
      },
      ...(!meetingsOnly
        ? [
            {
              id: "act:ask",
              group: "Commands",
              label: "Ask Tina",
              detail: "Chat across meetings and workspace knowledge",
              actionLabel: "Open",
              icon: "tinaAsk" as const,
              iconNode: (
                <span className="u046-ic" aria-hidden="true">
                  <TinaPetAvatar size={20} state="idle" animated={false} interactive={false} />
                </span>
              ),
              run: () => {
                onNavigate("ask");
                onClose();
              },
            },
            {
              id: "act:knowledge",
              group: "Commands",
              label: "Open Knowledge",
              detail: "My Space, Team Spaces, Templates & Guides, and Connections Map",
              actionLabel: "Open",
              icon: "bookOpen" as const,
              run: () => {
                onNavigate("knowledge");
                onClose();
              },
            },
            {
              id: "act:tasks",
              group: "Commands",
              label: "Open Tasks",
              detail: "Workspace action items and task files",
              actionLabel: "Open",
              icon: "listChecks" as const,
              run: () => {
                onNavigate("tasks");
                onClose();
              },
            },
            {
              id: "act:routines",
              group: "Commands",
              label: "Open Routines",
              detail: "Scheduled autonomous agents",
              actionLabel: "Open",
              icon: "skills" as const,
              run: () => {
                onNavigate("routines");
                onClose();
              },
            },
          ]
        : []),
      {
        id: "act:theme",
        group: "Commands",
        label: "Toggle light / dark mode",
        detail: "Switch between Obsidian Dark and Porcelain Light themes",
        actionLabel: "Run",
        icon: "sparkleSmall",
        run: () => {
          const next = getTheme() === "dark" ? "light" : "dark";
          applyTheme(next);
          emitWebToast(`Switched to ${next} mode`);
          onClose();
        },
      },
      {
        id: "act:settings",
        group: "Commands",
        label: "Open Settings",
        detail: "Models, transcription ASR, calendars, tokens, and voice",
        actionLabel: "Open",
        icon: "settings",
        run: () => {
          onNavigate("settings");
          onClose();
        },
      },
      ...(canOpenTerminal
        ? [
            {
              id: "act:terminal",
              group: "Commands",
              label: "Open TINA Terminal (Dev Workbench)",
              detail: terminalHref,
              actionLabel: "Open",
              icon: "terminal" as const,
              run: () => {
                window.location.href = terminalHref;
              },
            },
          ]
        : []),
    ];

    const filteredActions = rawActions.filter((a) => !q || `${a.label} ${a.detail ?? ""}`.toLowerCase().includes(q));
    const allItems = [...knowledge, ...meetingItems, ...filteredActions];
    const nextVisible =
      scope === "meetings"
        ? meetingItems
        : scope === "knowledge"
          ? knowledge
          : scope === "commands"
            ? filteredActions
            : allItems;

    const nextScopes: LucianCommandScope[] = [
      { id: "all", label: "All", count: knowledge.length + matchedMeetings.length + filteredActions.length },
      { id: "meetings", label: "Meetings", count: matchedMeetings.length },
      ...(!meetingsOnly ? [{ id: "knowledge", label: "Knowledge", count: knowledge.length }] : []),
      { id: "commands", label: "Commands", count: filteredActions.length },
    ];

    return {
      knowledgeHits: knowledge,
      meetingHits: meetingItems,
      actions: filteredActions,
      visibleItems: nextVisible,
      scopes: nextScopes,
    };
  }, [
    query,
    scope,
    meetings,
    wikiHits,
    meetingsOnly,
    canOpenTerminal,
    terminalHref,
    onOpenMeeting,
    onOpenKnowledgeDoc,
    onClose,
    onOpenCapture,
    onNavigate,
  ]);

  if (!open) return null;

  const trimmedQuery = query.trim();
  const emptyTitle =
    scope === "knowledge" && trimmedQuery.length < 2
      ? "Search workspace Knowledge"
      : undefined;
  const emptyBody =
    scope === "knowledge" && trimmedQuery.length < 2
      ? "Type at least 2 characters to search pages and notes."
      : scope === "meetings" && meetingHits.length === 0 && !trimmedQuery
        ? "No meetings recorded yet."
        : scope === "commands" && actions.length === 0
          ? "No matching commands."
          : scope === "knowledge" && knowledgeHits.length === 0
            ? "No matching pages in My Space or Templates & Guides."
            : undefined;

  return (
    <div className="tina-web-backdrop" role="dialog" aria-modal="true" aria-label="Search" onClick={onClose}>
      <LucianCommandPalette
        query={query}
        onQueryChange={setQuery}
        items={visibleItems}
        scopes={scopes}
        activeScope={scope}
        onScopeChange={(next) => setScope(next as SearchScopeId)}
        emptyTitle={emptyTitle}
        emptyBody={emptyBody}
        onClose={onClose}
      />
    </div>
  );
}
