"use client";
/** Right-rail Brief Assistant chat extracted from `MeetingPrepWorkspace`, upgraded to match
 *  `MeetingSidePanel` with flat agent prose, ScrollFade top edge softening, Lucian `@`/`/`
 *  composer pickers, actionable `Brief updated` pills, and contextual follow-up suggestions. */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type SetStateAction,
} from "react";
import { useUiTheme } from "../app/theme";
import { ScrollFade, useScrollFade } from "../ui-kit/ScrollFade";
import { TinaPetAvatar, deriveTinaPetState } from "../ui-kit/TinaPetAvatar";
import { TetBrandLogo } from "./tet/TetIcons";
import { WebIcon } from "./Icons";
import { ChatAmbientGlow } from "./ChatAmbientGlow";
import { AgentActivitySteps } from "./AgentActivitySteps";
import { CopilotFollowUpBar } from "./copilotSuggestions";
import { ToolStepGenUiCards } from "./TinaCopilotProvider";
import { hasValidSources, SourcesBarDrawer, SourcesBarTrigger } from "./SourcesBar";
import { ResponseStoppedBanner } from "./ResponseStoppedBanner";
import {
  compileMentionContext,
  LucianMentionPopover,
  LucianMentionTriggerButton,
  type MentionTarget,
} from "./lucian/LucianMentionPicker";
import { LucianMentionMirror } from "./lucian/LucianMentionMirror";
import {
  compileSlashPrompt,
  LucianSlashChip,
  LucianSlashPopover,
  LucianSlashTriggerButton,
  type SlashCommandId,
} from "./lucian/LucianSlashPicker";
import { useChatComposerPickers } from "./lucian/useChatComposerPickers";
import { LucianThinkingText } from "./lucian/LucianThinkingText";
import { LucianToolApprovalCard } from "./lucian/LucianToolApprovalCard";
import { emitWebToast } from "./lucian/webToast";
import { ChatMarkdown } from "./openui/ChatMarkdown";
import { openuiToMarkdown } from "./openui/openuiGuard";
import { browserTz } from "../surfaces/chatContext";
import type { ChatPhase, ChatSource, ChatUsage, ToolStepRecord } from "../surfaces/chatStream";
import type { ToolApprovalDecision, ToolApprovalState } from "../workbench/toolApproval";
import styles from "./meetingPrepWorkspace.module.css";

const BRIEF_SLASH_IDS: readonly SlashCommandId[] = [
  "prep",
  "research",
  "tasks",
  "draft",
  "ui",
];

export interface PrepChatMessage {
  id: string;
  role: "user" | "agent";
  text: string;
  displayText?: string;
  thinking?: string;
  thinkingDurationSec?: number;
  ops?: string[];
  toolSteps?: ToolStepRecord[];
  sources?: ChatSource[];
  usage?: ChatUsage;
  model?: string;
  provider?: string;
  approvals?: ToolApprovalState[];
  commit?: string;
  error?: string;
  stopped?: boolean;
}

export interface BriefSubmitOptions {
  displayText?: string;
  raw?: boolean;
}

function shortWorkspaceLabel(workspaceId: string): string {
  return workspaceId.replace(/-[0-9a-f]{4,}$/i, "");
}

function BriefTinaBrandMark({ size = 24 }: { size?: number }) {
  const [uiTheme] = useUiTheme();
  if (uiTheme === "tet-2027") {
    return <TetBrandLogo size={size} className="tina-web-brand-mark" />;
  }
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 104 112"
      aria-hidden="true"
      className="tina-web-brand-mark"
    >
      <g fill="#176B5B">
        <path d="M22 12h52c10 0 18 8 18 18v34c0 10-8 18-18 18H42L22 98V82C12 82 4 74 4 64V30c0-10 8-18 18-18Z" />
      </g>
      <g stroke="#FFFFFF">
        <path d="M29 35h38M48 35v30" fill="none" strokeWidth="9" strokeLinecap="round" />
      </g>
    </svg>
  );
}

export function BriefAssistantRail({
  meetingId,
  workspaceId,
  firstName,
  headline,
  hasOwnBrief,
  hasSharedBrief,
  readOnly,
  busyAction,
  chatBusy,
  chatPhase,
  messages,
  draft,
  mentionCatalog = [],
  onEnsureMentionDocs,
  onJumpToBrief,
  onDraftChange,
  onStartPrimaryBrief,
  onResearchAttendees,
  onSuggestAgenda,
  onSubmitReply,
  onFollowUp,
  onWorkspaceMutated,
  onStop,
  onRetryPrompt,
  onApprovalDecision,
}: {
  meetingId: string;
  workspaceId?: string;
  firstName: string;
  headline: string;
  hasOwnBrief: boolean;
  hasSharedBrief: boolean;
  readOnly: boolean;
  busyAction: boolean;
  chatBusy: boolean;
  chatPhase: ChatPhase | null;
  messages: PrepChatMessage[];
  draft: string;
  mentionCatalog?: MentionTarget[];
  onEnsureMentionDocs?: () => void;
  onJumpToBrief?: () => void;
  onDraftChange: (value: string) => void;
  onStartPrimaryBrief: () => void;
  onResearchAttendees: () => void;
  onSuggestAgenda: () => void;
  onSubmitReply: (text: string, options?: BriefSubmitOptions) => void | boolean | Promise<boolean | void>;
  onFollowUp?: (prompt: string) => void | boolean | Promise<boolean | void>;
  onWorkspaceMutated?: () => void;
  onStop: () => void;
  onRetryPrompt: (prompt: string, displayText?: string) => void;
  onApprovalDecision: (approvalId: string, decision: ToolApprovalDecision) => void;
}) {
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [openSourcesIds, setOpenSourcesIds] = useState<Record<string, boolean>>({});
  const [mentionedItems, setMentionedItems] = useState<MentionTarget[]>([]);
  const toggleSourcesFor = (msgId: string) => {
    setOpenSourcesIds((prev) => ({ ...prev, [msgId]: !prev[msgId] }));
  };
  const chatBodyRef = useRef<HTMLDivElement>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const chatFollowingRef = useRef(true);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const prevMsgCountRef = useRef(messages.length);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const { progress: scrollFadeProgress, syncScrollFade } = useScrollFade(
    chatBodyRef,
    `${meetingId}:${messages.length}`,
  );

  const setDraftValue: Dispatch<SetStateAction<string>> = useCallback(
    (next) => {
      const resolved = typeof next === "function" ? next(draftRef.current) : next;
      draftRef.current = resolved;
      onDraftChange(resolved);
    },
    [onDraftChange],
  );

  const submitComposedRef = useRef<() => void>(() => {});
  const pickers = useChatComposerPickers({
    value: draft,
    setValue: setDraftValue,
    textareaRef: composerRef,
    mentionCatalog,
    mentionLimit: 10,
    allowedSlashIds: BRIEF_SLASH_IDS,
    mentionedTargets: mentionedItems,
    setMentionedTargets: setMentionedItems,
    onInstantSlash: () => {},
    onSubmit: () => submitComposedRef.current(),
  });
  const closePickersRef = useRef(pickers.closePickers);
  closePickersRef.current = pickers.closePickers;
  const clearActiveSlashRef = useRef(pickers.clearActiveSlash);
  clearActiveSlashRef.current = pickers.clearActiveSlash;

  useEffect(() => {
    chatFollowingRef.current = true;
    prevMsgCountRef.current = 0;
    setOpenSourcesIds({});
    setMentionedItems([]);
    closePickersRef.current();
    clearActiveSlashRef.current();
  }, [meetingId]);

  useEffect(() => {
    // Re-engage auto-scroll whenever a new message turn is appended (e.g. user submits a reply).
    if (messages.length > prevMsgCountRef.current) {
      chatFollowingRef.current = true;
    }
    prevMsgCountRef.current = messages.length;
    if (!chatFollowingRef.current) return;
    if (chatBodyRef.current) {
      chatBodyRef.current.scrollTop = chatBodyRef.current.scrollHeight;
    } else {
      chatEndRef.current?.scrollIntoView?.({ behavior: chatBusy ? "auto" : "smooth", block: "end" });
    }
    syncScrollFade();
  }, [chatBusy, messages, chatPhase, syncScrollFade]);

  const copyMessage = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(openuiToMarkdown(text));
      setCopiedMsgId(id);
      emitWebToast("Copied response to clipboard");
      window.setTimeout(() => setCopiedMsgId((cur) => (cur === id ? null : cur)), 1800);
    } catch {
      /* ignore clipboard error */
    }
  };

  const submitComposed = useCallback(() => {
    if (chatBusy || readOnly) return;
    const rawDraft = draftRef.current;
    const combined = pickers.composeSlashPrompt(rawDraft);
    if (!combined) return;

    const hasSlash = Boolean(pickers.activeSlash) || /^\/[a-zA-Z0-9_-]+(?:\s|$)/.test(combined);
    const hasMentions = mentionedItems.length > 0;

    if (!hasSlash && !hasMentions) {
      onSubmitReply(rawDraft);
      return;
    }

    const compiled = hasSlash
      ? compileSlashPrompt(combined, {
          tz: browserTz() || "UTC",
          meetingTitle: headline,
        })
      : {
          kind: "prompt" as const,
          wirePrompt: combined,
          displayPrompt: combined,
          research: false,
        };

    if (compiled.kind === "error") {
      emitWebToast({ message: compiled.message, tone: "error" });
      return;
    }
    if (compiled.kind === "instant") return;

    const mentionCtx = compileMentionContext(mentionedItems);
    const wirePrompt = mentionCtx.contextBlock
      ? `${compiled.wirePrompt}\n\n${mentionCtx.contextBlock}`
      : compiled.wirePrompt;
    const displayText = hasMentions
      ? (rawDraft.trim() || compiled.displayPrompt)
      : compiled.displayPrompt;
    const isRawPassthrough = compiled.research || /^\/ui(?:\s|$)/i.test(combined);

    setMentionedItems([]);
    pickers.clearActiveSlash();
    pickers.closePickers();
    void onSubmitReply(wirePrompt, {
      displayText,
      ...(isRawPassthrough ? { raw: true } : {}),
    });
  }, [chatBusy, headline, mentionedItems, onSubmitReply, pickers, readOnly]);

  submitComposedRef.current = submitComposed;

  const handleChatSubmit = (e: FormEvent) => {
    e.preventDefault();
    submitComposed();
  };

  return (
    <aside className={styles.chatRail} aria-label="Brief Assistant chat">
      <ChatAmbientGlow
        variant="drawer"
        mode={messages.length === 0 ? "idle" : "quiet"}
        active={chatBusy}
      />
      <div className={styles.chatHead}>
        <div className={styles.chatHeadTitle}>
          <BriefTinaBrandMark size={24} />
          <div className={styles.chatHeadText}>
            <div className={styles.chatHeadLine}>
              <strong>Brief Assistant</strong>
            </div>
            <span>
              {workspaceId
                ? `Team brief · ${shortWorkspaceLabel(workspaceId)}`
                : "Private brief · My Space"}
            </span>
          </div>
        </div>
        {(hasOwnBrief || hasSharedBrief) && (
          <span className={styles.detectedPill}>
            <WebIcon name="check" size={11} />
            <span>Brief ready</span>
          </span>
        )}
      </div>

      <div className={styles.chatScrollWrap}>
        <ScrollFade progress={scrollFadeProgress} />
        <div
          className={styles.chatBody}
          ref={chatBodyRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            chatFollowingRef.current = el.scrollHeight - el.clientHeight - el.scrollTop < 64;
            syncScrollFade();
          }}
        >
          {messages.length === 0 ? (
            <div className={styles.chatHero}>
              <span className={styles.chatHeroIcon} aria-hidden="true">
                <TinaPetAvatar size={36} state={chatBusy ? "thinking" : "idle"} animated />
              </span>
              <h3>Prep with TINA, {firstName}</h3>
              <p>
                Answer a few quick questions and watch your meeting brief appear live on the left.
              </p>
              <div className={styles.starterList}>
                <button
                  type="button"
                  className={`${styles.starterBtn} ${styles.starterBtnPrimary}`}
                  disabled={busyAction || chatBusy || readOnly}
                  onClick={onStartPrimaryBrief}
                >
                  <WebIcon name="tinaAsk" size={14} />
                  <span>
                    {workspaceId
                      ? hasSharedBrief
                        ? "Update the team brief"
                        : "Draft the team brief"
                      : hasOwnBrief
                        ? "Update this brief"
                        : "Start brief interview"}
                  </span>
                </button>
                <button
                  type="button"
                  className={styles.starterBtn}
                  disabled={chatBusy}
                  onClick={onResearchAttendees}
                >
                  <WebIcon name="users" size={14} />
                  <span>Research attendees</span>
                </button>
                <button
                  type="button"
                  className={styles.starterBtn}
                  disabled={chatBusy}
                  onClick={onSuggestAgenda}
                >
                  <WebIcon name="listChecks" size={14} />
                  <span>Suggest a focused agenda</span>
                </button>
              </div>
            </div>
          ) : (
            messages.map((msg, idx) => {
              const isStreamingThis = chatBusy && msg.role === "agent" && idx === messages.length - 1;
              const retryPrev = () => {
                if (chatBusy) return;
                for (let i = idx - 1; i >= 0; i--) {
                  const prev = messages[i];
                  if (prev?.role === "user") {
                    onRetryPrompt(prev.text, prev.displayText);
                    return;
                  }
                }
              };

              if (msg.role === "user") {
                return (
                  <div key={msg.id} className={`${styles.chatBubble} ${styles.chatBubbleUser}`}>
                    {msg.displayText || msg.text}
                  </div>
                );
              }

              const hasSources = hasValidSources(msg.sources);
              const sourcesOpen = Boolean(openSourcesIds[msg.id]);
              const sourcesListId = `brief-sources-${msg.id}`;

              return (
                <div key={msg.id} className={`${styles.chatBubble} ${styles.chatBubbleAgent}`}>
                  <div className={styles.bubbleHead}>
                    <span className={styles.agentAvatarWrap} aria-hidden="true">
                      <TinaPetAvatar
                        size={28}
                        state={deriveTinaPetState({
                          streaming: isStreamingThis,
                          hasError: Boolean(msg.error),
                          hasText: Boolean(msg.text),
                          isCommitted: Boolean(msg.commit),
                        })}
                        animated={idx === messages.length - 1}
                      />
                    </span>
                    <span>Tina AI</span>
                    {msg.commit && (
                      <button
                        type="button"
                        className={styles.commitPill}
                        aria-label="Brief updated — jump to brief"
                        title="Jump to brief document"
                        onClick={() => onJumpToBrief?.()}
                      >
                        <WebIcon name="check" size={10} />
                        <span>Brief updated</span>
                      </button>
                    )}
                  </div>

                  <div className={styles.bubbleBody}>
                    {((msg.ops && msg.ops.length > 0) ||
                      (msg.toolSteps && msg.toolSteps.length > 0) ||
                      Boolean(msg.thinking?.trim())) && (
                      <AgentActivitySteps
                        ops={msg.ops}
                        toolSteps={msg.toolSteps}
                        thinking={msg.thinking}
                        thinkingDurationSec={msg.thinkingDurationSec}
                        sources={msg.sources}
                        streaming={isStreamingThis}
                        hasAnswerText={Boolean(msg.text)}
                        compact
                      />
                    )}

                    {msg.text ? (
                      <div className={styles.bubbleProse}>
                        <ChatMarkdown
                          sources={msg.sources}
                          hideWebSourcesBlock={Boolean(msg.sources && msg.sources.length > 0) || isStreamingThis}
                          isStreaming={isStreamingThis}
                          interactive={!chatBusy && !readOnly && !busyAction}
                          allowFollowUp={Boolean(onFollowUp) && idx === messages.length - 1}
                          canSave={!chatBusy && !readOnly && !busyAction && workspaceId !== "_global"}
                          canMutate={!chatBusy && !readOnly && !busyAction && workspaceId !== "_global"}
                          tainted
                          saveSlug={workspaceId && workspaceId !== "_global" ? workspaceId : undefined}
                          onCanvasSaved={onWorkspaceMutated}
                          onWorkspaceMutated={onWorkspaceMutated}
                          onFollowUp={onFollowUp}
                        >
                          {msg.text}
                        </ChatMarkdown>
                      </div>
                    ) : isStreamingThis &&
                      !msg.error &&
                      !msg.thinking?.trim() &&
                      !(msg.ops && msg.ops.length > 0) &&
                      !(msg.toolSteps && msg.toolSteps.length > 0) &&
                      !msg.approvals?.some((a) => a.status === "pending" || a.status === "submitting") ? (
                      <LucianThinkingText
                        compact
                        label={
                          chatPhase === "reconnecting"
                            ? "Reconnecting…"
                            : chatPhase === "stalled"
                              ? "Still working…"
                              : chatPhase === "connecting"
                                ? "Reading meeting context…"
                                : "Drafting brief…"
                        }
                        lines={[
                          `Preparing brief for ${headline}`,
                          "Checking past meetings, people & workspace notes",
                        ]}
                      />
                    ) : null}

                    {!isStreamingThis && msg.stopped && !msg.error && (
                      <ResponseStoppedBanner
                        compact
                        disabled={chatBusy}
                        canContinue={
                          !readOnly &&
                          !busyAction &&
                          idx === messages.length - 1 &&
                          Boolean(msg.text.trim())
                        }
                        onContinue={() => void onSubmitReply("Continue from where you left off.")}
                        onRetry={retryPrev}
                      />
                    )}

                    {msg.toolSteps && msg.toolSteps.length > 0 && (() => {
                      let nextUserAnswer: string | undefined;
                      for (let k = idx + 1; k < messages.length; k += 1) {
                        if (messages[k]?.role === "user") {
                          nextUserAnswer = messages[k].displayText || messages[k].text;
                          break;
                        }
                      }
                      const hasPendingApproval = Boolean(
                        msg.approvals?.some((a) => a.status === "pending" || a.status === "submitting"),
                      );
                      return (
                        <ToolStepGenUiCards
                          toolSteps={msg.toolSteps}
                          streaming={isStreamingThis}
                          hasAnswerText={Boolean(msg.text.trim())}
                          answerText={msg.text}
                          hasActivitySteps
                          hasPendingApproval={hasPendingApproval}
                          onMutated={onWorkspaceMutated}
                          onHitlAnswer={(answer) => onSubmitReply(answer)}
                          hitlDisabled={chatBusy || readOnly || busyAction}
                          isLatestAgentTurn={idx === messages.length - 1 && nextUserAnswer === undefined}
                          nextUserAnswer={nextUserAnswer}
                        />
                      );
                    })()}

                    {msg.approvals && msg.approvals.length > 0 && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 4 }}>
                        {msg.approvals.map((approval) => (
                          <LucianToolApprovalCard
                            key={approval.approval_id}
                            approval={approval}
                            onDecision={onApprovalDecision}
                          />
                        ))}
                      </div>
                    )}

                    {msg.error && (
                      <div
                        className={styles.errorAlert}
                        role="alert"
                        style={{ padding: "8px 10px", ...(msg.text ? { marginTop: 4 } : {}) }}
                      >
                        <WebIcon name="alertTriangle" size={14} />
                        <span style={{ flex: 1 }}>{msg.error}</span>
                        {!chatBusy && (
                          <button type="button" className={styles.btnGhost} onClick={retryPrev}>
                            Retry
                          </button>
                        )}
                      </div>
                    )}

                    {(msg.text || hasSources) && !isStreamingThis && (
                      <div className={styles.bubbleFooterWrap}>
                        <div className={styles.bubbleFooter} role="group" aria-label="Response actions">
                          {msg.text && (
                            <>
                              <button
                                type="button"
                                className={styles.bubbleActionBtn}
                                aria-label="Copy response"
                                onClick={() => void copyMessage(msg.id, msg.text)}
                              >
                                <WebIcon name={copiedMsgId === msg.id ? "check" : "copy"} size={12} />
                                <span>{copiedMsgId === msg.id ? "Copied" : "Copy"}</span>
                              </button>
                              <button
                                type="button"
                                className={styles.bubbleActionBtn}
                                aria-label="Retry response"
                                disabled={chatBusy}
                                onClick={retryPrev}
                              >
                                <WebIcon name="refresh" size={12} />
                                <span>Retry</span>
                              </button>
                            </>
                          )}
                          {hasSources && (
                            <>
                              {msg.text && <span className={styles.bubbleActionSep} aria-hidden="true" />}
                              <SourcesBarTrigger
                                sources={msg.sources}
                                open={sourcesOpen}
                                listId={sourcesListId}
                                inline
                                compact
                                onToggle={() => toggleSourcesFor(msg.id)}
                              />
                            </>
                          )}
                        </div>
                        {hasSources && (
                          <SourcesBarDrawer
                            sources={msg.sources}
                            open={sourcesOpen}
                            listId={sourcesListId}
                            compact
                          />
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
          <div ref={chatEndRef} />
        </div>
      </div>

      <div className={styles.chatFoot}>
        {messages.length > 0 && (
          <CopilotFollowUpBar
            messages={messages}
            active={!readOnly}
            disabled={chatBusy || busyAction}
            isReadOnly={readOnly}
            surface="meeting"
            onSelect={(promptText) => void onSubmitReply(promptText, { displayText: promptText })}
          />
        )}
        <form className={styles.composer} onSubmit={handleChatSubmit}>
          <LucianMentionPopover
            open={pickers.mentionOpen}
            listboxId={pickers.mentionListboxId}
            query={pickers.mentionMatch?.query ?? ""}
            items={pickers.filteredMentions}
            activeIndex={pickers.mentionActiveIdx}
            onHoverIndex={pickers.setMentionActiveIdx}
            onPick={pickers.pickMention}
            onFilterKind={pickers.setMentionFilterPrefix}
          />
          <LucianSlashPopover
            open={pickers.slashOpen}
            listboxId={pickers.slashListboxId}
            query={pickers.slashMatch?.query ?? ""}
            items={pickers.filteredSlashCommands}
            activeIndex={pickers.slashActiveIdx}
            onHoverIndex={pickers.setSlashActiveIdx}
            onPick={pickers.pickSlashCommand}
          />
          <div className="ux u451-inline-row">
            <LucianMentionMirror
              value={draft}
              mentions={mentionedItems}
              textareaRef={composerRef}
              leading={
                pickers.activeSlash ? (
                  <LucianSlashChip command={pickers.activeSlash} onRemove={pickers.clearActiveSlash} />
                ) : null
              }
            >
              <textarea
                ref={composerRef}
                rows={1}
                value={draft}
                disabled={readOnly}
                readOnly={chatBusy}
                spellCheck={mentionedItems.length === 0}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={pickers.mentionOpen || pickers.slashOpen}
                aria-controls={
                  pickers.mentionOpen
                    ? pickers.mentionListboxId
                    : pickers.slashOpen
                      ? pickers.slashListboxId
                      : undefined
                }
                aria-activedescendant={pickers.activeDescendantId}
                aria-busy={chatBusy || undefined}
                aria-label="Reply to Brief Assistant"
                placeholder={
                  readOnly
                    ? "Read-only meeting — you cannot edit this brief"
                    : pickers.activeSlash?.placeholder ??
                      "Share goals, attendees, or edits… (@ mention, / commands)"
                }
                onFocus={() => {
                  if (!readOnly) onEnsureMentionDocs?.();
                }}
                onChange={(e) => {
                  if (chatBusy) return;
                  const next = e.target.value;
                  draftRef.current = next;
                  onDraftChange(next);
                  pickers.syncPickers(next, e.target.selectionStart ?? next.length);
                }}
                onClick={(e) => {
                  if (!chatBusy) {
                    pickers.syncPickers(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
                  }
                }}
                onKeyUp={(e) => {
                  if (!chatBusy && /^(ArrowLeft|ArrowRight|Home|End)$/.test(e.key)) {
                    pickers.syncPickers(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
                  }
                }}
                onBlur={pickers.handleBlur}
                onKeyDown={(e) => {
                  if (chatBusy) return;
                  pickers.handleKeyDown(e);
                }}
              />
            </LucianMentionMirror>
          </div>
          <div className={styles.composerBar}>
            <div className={styles.composerTools}>
              <LucianMentionTriggerButton
                onClick={() => {
                  onEnsureMentionDocs?.();
                  pickers.triggerMention();
                }}
                disabled={readOnly || chatBusy}
                expanded={pickers.mentionOpen}
              />
              <LucianSlashTriggerButton
                onClick={pickers.triggerSlash}
                disabled={readOnly || chatBusy}
                expanded={pickers.slashOpen}
              />
            </div>
            {chatBusy ? (
              <button
                type="button"
                className={styles.stopBtn}
                aria-label="Stop generating"
                onClick={onStop}
              >
                <WebIcon name="stop" size={11} />
                <span>Stop</span>
              </button>
            ) : (
              <button
                type="submit"
                className={styles.sendBtn}
                disabled={readOnly || (!draft.trim() && !pickers.activeSlash)}
                aria-label="Send message to Brief Assistant"
              >
                <WebIcon name="sendUp" size={14} />
              </button>
            )}
          </div>
        </form>
      </div>
    </aside>
  );
}
