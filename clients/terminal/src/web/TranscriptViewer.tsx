"use client";
/** TranscriptViewer — Composable synchronized transcript viewer primitives inspired by ElevenLabs UI
 *  Transcript Viewer (TranscriptViewerContainer, useTranscriptViewerContext,
 *  TranscriptViewerPlayPauseButton, TranscriptViewerScrubBar, TranscriptViewerWords,
 *  TranscriptViewerToolbar). Subscribes directly to TINA's ref-backed PlaybackClock so 60fps audio
 *  sync and word highlighting never trigger parent tree re-renders. */
import {
  createContext,
  memo,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Pause, Play } from "lucide-react";
import {
  formatScrubTime,
  ScrubBarContainer,
  ScrubBarProgress,
  ScrubBarThumb,
  ScrubBarTimeLabel,
  ScrubBarTrack,
} from "./ScrubBar";
import { LucianReadAloud } from "./lucian/LucianReadAloud";
import styles from "./transcriptViewer.module.css";

const NOOP_SUBSCRIBE = () => () => undefined;

export interface TranscriptPlaybackClock {
  get: () => number | undefined;
  subscribe: (listener: () => void) => () => void;
}

export interface TranscriptViewerSegmentCue {
  startSec: number;
  endSec?: number;
  speaker: string;
}

export interface TranscriptViewerContextValue {
  hasAudio: boolean;
  durationSec: number;
  isPlaying: boolean;
  activeSegmentId: string | null;
  playbackClock?: TranscriptPlaybackClock;
  fallbackAudioVirtualSec?: number;
  segmentCues: ReadonlyArray<TranscriptViewerSegmentCue>;
  onTogglePlay?: () => void;
  onSeekVirtualSec?: (seconds: number) => void;
}

const TranscriptViewerContext = createContext<TranscriptViewerContextValue | null>(null);

export function useTranscriptViewerContext(): TranscriptViewerContextValue {
  const ctx = useContext(TranscriptViewerContext);
  if (!ctx) {
    throw new Error("TranscriptViewer components must be rendered within <TranscriptViewerContainer>.");
  }
  return ctx;
}

export function TranscriptViewerContainer({
  hasAudio,
  durationSec,
  isPlaying,
  activeSegmentId,
  playbackClock,
  fallbackAudioVirtualSec,
  segmentCues = [],
  onTogglePlay,
  onSeekVirtualSec,
  children,
}: TranscriptViewerContextValue & { children: ReactNode }) {
  const value = useMemo<TranscriptViewerContextValue>(
    () => ({
      hasAudio,
      durationSec,
      isPlaying,
      activeSegmentId,
      playbackClock,
      fallbackAudioVirtualSec,
      segmentCues,
      onTogglePlay,
      onSeekVirtualSec,
    }),
    [
      activeSegmentId,
      durationSec,
      fallbackAudioVirtualSec,
      hasAudio,
      isPlaying,
      onSeekVirtualSec,
      onTogglePlay,
      playbackClock,
      segmentCues,
    ],
  );

  return <TranscriptViewerContext.Provider value={value}>{children}</TranscriptViewerContext.Provider>;
}

function useLiveVirtualSec(
  playbackClock?: TranscriptPlaybackClock,
  fallbackAudioVirtualSec?: number,
): number | undefined {
  return useSyncExternalStore(
    playbackClock ? playbackClock.subscribe : NOOP_SUBSCRIBE,
    () => (playbackClock ? playbackClock.get() : fallbackAudioVirtualSec),
    () => fallbackAudioVirtualSec,
  );
}

export function computeSegmentPlaybackState({
  isActive,
  isAudioPlaying,
  rowStartSec,
  rowEndSec,
  currentSec,
}: {
  isActive: boolean;
  isAudioPlaying: boolean;
  rowStartSec?: number;
  rowEndSec?: number;
  currentSec?: number;
}): "current" | "spoken" | "unspoken" | "idle" {
  if (!isAudioPlaying) return "idle";
  if (isActive) return "current";
  if (typeof currentSec !== "number" || !Number.isFinite(currentSec)) return "idle";
  if (typeof rowEndSec === "number" && Number.isFinite(rowEndSec) && rowEndSec <= currentSec) {
    return "spoken";
  }
  if (typeof rowStartSec === "number" && Number.isFinite(rowStartSec)) {
    return rowStartSec < currentSec ? "spoken" : "unspoken";
  }
  return "idle";
}

export function TranscriptViewerPlayPauseButton({ className }: { className?: string }) {
  const { hasAudio, isPlaying, onTogglePlay } = useTranscriptViewerContext();
  return (
    <button
      type="button"
      className={className ? `${styles.playPauseBtn} ${className}` : styles.playPauseBtn}
      disabled={!hasAudio || !onTogglePlay}
      aria-label={isPlaying ? "Pause transcript audio" : "Play transcript audio"}
      title={isPlaying ? "Pause" : "Play"}
      onClick={() => onTogglePlay?.()}
    >
      {isPlaying ? (
        <Pause size={12} strokeWidth={2} fill="currentColor" aria-hidden="true" />
      ) : (
        <Play size={12} strokeWidth={2} fill="currentColor" className={styles.playIconNudge} aria-hidden="true" />
      )}
    </button>
  );
}

export const TranscriptViewerScrubBar = memo(function TranscriptViewerScrubBar({
  className,
}: {
  className?: string;
}) {
  const {
    hasAudio,
    durationSec,
    playbackClock,
    fallbackAudioVirtualSec,
    segmentCues,
    onSeekVirtualSec,
  } = useTranscriptViewerContext();
  const [showRemaining, setShowRemaining] = useState(false);
  const liveVirtualSec = useLiveVirtualSec(playbackClock, fallbackAudioVirtualSec);
  const currentSec = typeof liveVirtualSec === "number" && Number.isFinite(liveVirtualSec) ? liveVirtualSec : 0;

  const speakerAt = (sec: number): string | undefined => {
    if (!segmentCues.length) return undefined;
    let best: TranscriptViewerSegmentCue | undefined;
    for (let i = 0; i < segmentCues.length; i += 1) {
      const cue = segmentCues[i];
      if (cue.startSec <= sec + 0.25) best = cue;
      else break;
    }
    return best?.speaker;
  };

  return (
    <div className={className ? `${styles.scrubGroup} ${className}` : styles.scrubGroup}>
      <ScrubBarTimeLabel time={currentSec} className={styles.timeElapsed} />
      <ScrubBarContainer
        duration={durationSec}
        value={currentSec}
        disabled={!hasAudio || durationSec <= 0 || !onSeekVirtualSec}
        ariaLabel="Scrub transcript audio"
        tooltipTestId="transcript-scrub-tooltip"
        renderTooltip={(info) => {
          const speaker = speakerAt(info.seconds);
          return (
            <>
              <b>{formatScrubTime(info.seconds)}</b>
              {speaker && <span>{speaker}</span>}
            </>
          );
        }}
        onScrub={(sec) => onSeekVirtualSec?.(sec)}
      >
        <ScrubBarTrack variant="inline">
          <ScrubBarProgress />
          <ScrubBarThumb alwaysVisible />
        </ScrubBarTrack>
      </ScrubBarContainer>
      <button
        type="button"
        className={styles.timeTotalBtn}
        disabled={durationSec <= 0}
        aria-label={showRemaining ? "Show total transcript duration" : "Show remaining transcript time"}
        title={showRemaining ? "Show total duration" : "Show remaining time"}
        onClick={() => setShowRemaining((v) => !v)}
      >
        <ScrubBarTimeLabel
          time={showRemaining ? Math.max(0, durationSec - currentSec) : durationSec}
          remaining={showRemaining}
          className={styles.timeTotal}
        />
      </button>
    </div>
  );
});

export function TranscriptViewerToolbar({ className }: { className?: string }) {
  const { hasAudio, durationSec, isPlaying } = useTranscriptViewerContext();
  if (!hasAudio || durationSec <= 0) return null;
  return (
    <div
      className={className ? `${styles.toolbar} ${className}` : styles.toolbar}
      role="region"
      aria-label="Transcript audio controls"
      data-playing={isPlaying ? "true" : undefined}
      data-testid="transcript-viewer-toolbar"
    >
      <TranscriptViewerPlayPauseButton />
      <TranscriptViewerScrubBar />
    </div>
  );
}

export const TranscriptViewerWords = memo(function TranscriptViewerWords({
  text,
  textClassName,
  rowStartSec,
  rowDurationSec,
  isPlaying,
  playbackClock,
  fallbackAudioVirtualSec,
  onSeekVirtualSec,
  highlighted,
}: {
  text: string;
  textClassName: string;
  rowStartSec: number;
  rowDurationSec: number;
  isPlaying: boolean;
  playbackClock?: TranscriptPlaybackClock;
  fallbackAudioVirtualSec?: number;
  onSeekVirtualSec?: (seconds: number) => void;
  highlighted: boolean;
}) {
  const virtualSec = useLiveVirtualSec(playbackClock, fallbackAudioVirtualSec);
  // Render crisp full-contrast prose when paused or without a live audio clock so unread text is never dimmed.
  if (!isPlaying || typeof virtualSec !== "number" || !Number.isFinite(virtualSec)) {
    return (
      <p className={`${textClassName} u220-s ${highlighted ? "is-hl" : ""}`}>
        {text}
      </p>
    );
  }
  const safeDuration = Math.max(0.5, rowDurationSec);
  const progress = Math.max(0, Math.min(1, (virtualSec - rowStartSec) / safeDuration));
  return (
    <LucianReadAloud
      text={text}
      textClassName={textClassName}
      showControls={false}
      externalProgress={progress}
      isExternallyPlaying={isPlaying}
      onExternalWordSeek={
        onSeekVirtualSec
          ? (ratio) => onSeekVirtualSec(Math.max(0, rowStartSec + ratio * safeDuration))
          : undefined
      }
      highlighted={highlighted}
    />
  );
});
