"use client";
/** MeetingBottomPlayer — Studio-style docked bottom audio transport bar wired to TINA's real
 *  multi-fragment recording streams (`/api/recordings/{id}/master?type=audio`), with playback speed,
 *  ±10s jump, scrubber, loop region, chapter rail, download, and copy transcript. */
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { Popover } from "@base-ui/react/popover";
import {
  Check,
  Download,
  ListVideo,
  Pause,
  Play,
  Repeat,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { LucianChapterRail, type ChapterRailItem } from "./lucian/LucianChapterRail";
import { LucianAudioLoopRegion } from "./lucian/LucianAudioLoopRegion";
import {
  formatScrubTime,
  ScrubBarContainer,
  ScrubBarProgress,
  ScrubBarThumb,
  ScrubBarTrack,
  type ScrubBarRange,
} from "./ScrubBar";
import type { MeetingAudioFragment, MeetingAudioPlayerHandle, MeetingAudioPosition } from "../canvas/MeetingAudioPlayer";
import styles from "./meetingDetail.module.css";

const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;
const SPEED_STORAGE_KEY = "tina.web.audioPlayer.speed";
const MUTED_STORAGE_KEY = "tina.web.audioPlayer.muted";
const VOLUME_STORAGE_KEY = "tina.web.audioPlayer.volume";

function SkipBack10Icon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
      <path d="M8.6 11.1 9.9 10v5.5" strokeWidth="1.6" />
      <rect x="12.6" y="10" width="3.5" height="5.5" rx="1.75" strokeWidth="1.6" />
    </svg>
  );
}

function SkipForward10Icon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M8.6 11.1 9.9 10v5.5" strokeWidth="1.6" />
      <rect x="12.6" y="10" width="3.5" height="5.5" rx="1.75" strokeWidth="1.6" />
    </svg>
  );
}

function mergeBufferedRanges(ranges: ScrubBarRange[]): ScrubBarRange[] {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a.startPct - b.startPct);
  const merged: ScrubBarRange[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1];
    const next = sorted[i];
    if (next.startPct <= prev.endPct + 0.1) {
      prev.endPct = Math.max(prev.endPct, next.endPct);
    } else {
      merged.push({ ...next });
    }
  }
  return merged;
}

function sameBufferedRanges(a: ScrubBarRange[], b: ScrubBarRange[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (Math.abs(a[i].startPct - b[i].startPct) > 0.05 || Math.abs(a[i].endPct - b[i].endPct) > 0.05) {
      return false;
    }
  }
  return true;
}

function readStoredSpeed(): (typeof SPEEDS)[number] | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = Number(window.localStorage.getItem(SPEED_STORAGE_KEY));
    return SPEEDS.includes(raw as (typeof SPEEDS)[number]) ? (raw as (typeof SPEEDS)[number]) : null;
  } catch {
    return null;
  }
}

function readStoredMuted(): boolean | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(MUTED_STORAGE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
    return null;
  } catch {
    return null;
  }
}

function readStoredVolume(): number | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(VOLUME_STORAGE_KEY);
    if (raw === null) return null;
    const num = Number(raw);
    return Number.isFinite(num) && num >= 0 && num <= 1 ? num : null;
  } catch {
    return null;
  }
}

export interface PlayerSentimentMarker {
  id: string;
  seconds: number;
  time: string;
  polarity: "positive" | "negative";
  reason: string;
  segmentId?: string;
}

export interface MeetingBottomPlayerHandle extends MeetingAudioPlayerHandle {
  togglePlay(): void;
  seekVirtual?(seconds: number, autoPlay?: boolean): void;
}

export const MeetingBottomPlayer = forwardRef<
  MeetingBottomPlayerHandle,
  {
    fragments: MeetingAudioFragment[];
    audioLoading: boolean;
    audioMessage: string;
    isLive: boolean;
    fallbackDurationSec: number;
    copiedTranscript?: boolean;
    chapters?: ChapterRailItem[];
    sentimentMarkers?: PlayerSentimentMarker[];
    nowPlayingLabel?: string;
    onSelectChapter?: (chapter: ChapterRailItem) => void;
    onSelectSentimentMarker?: (marker: PlayerSentimentMarker) => void;
    onCopyTranscript?: () => void;
    onPositionChange?: (position: MeetingAudioPosition) => void;
    onClockTick?: (virtualTime: number) => void;
    onDurationChange?: (durationSec: number) => void;
    onPlayingChange?: (playing: boolean) => void;
  }
>(function MeetingBottomPlayer(
  {
    fragments,
    audioLoading,
    audioMessage,
    isLive,
    fallbackDurationSec,
    chapters = [],
    sentimentMarkers = [],
    onSelectChapter,
    onSelectSentimentMarker,
    onPositionChange,
    onClockTick,
    onDurationChange,
    onPlayingChange,
  },
  ref,
) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const chaptersBtnRef = useRef<HTMLButtonElement>(null);
  const loopBtnRef = useRef<HTMLButtonElement>(null);
  const pendingSeek = useRef<number | null>(null);
  const playAfterLoad = useRef(false);
  const wantPlayingRef = useRef(false);
  const switchingFragmentRef = useRef(false);
  const playGenRef = useRef(0);
  const lastNonZeroVolumeRef = useRef(1);

  const [fragmentIndex, setFragmentIndex] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [durations, setDurations] = useState<number[]>(() => fragments.map((f) => f.duration || 0));
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const [speedMenuOpen, setSpeedMenuOpen] = useState(false);
  const [error, setError] = useState("");
  const [openDrawer, setOpenDrawer] = useState<"chapters" | "loop" | null>(null);
  const [activeChapterIdx, setActiveChapterIdx] = useState(0);
  const [loopActive, setLoopActive] = useState(false);
  const [loopStartPct, setLoopStartPct] = useState(20);
  const [loopEndPct, setLoopEndPct] = useState(65);
  const [bufferedRanges, setBufferedRanges] = useState<ScrubBarRange[]>([]);
  const [showRemaining, setShowRemaining] = useState(false);

  useEffect(() => {
    const storedSpeed = readStoredSpeed();
    if (storedSpeed != null) setSpeed(storedSpeed);
    const storedMuted = readStoredMuted();
    if (storedMuted != null) setMuted(storedMuted);
    const storedVolume = readStoredVolume();
    if (storedVolume != null) {
      setVolume(storedVolume);
      if (storedVolume > 0.01) lastNonZeroVolumeRef.current = storedVolume;
    }
  }, []);

  useEffect(() => {
    pendingSeek.current = null;
    playAfterLoad.current = false;
    wantPlayingRef.current = false;
    switchingFragmentRef.current = false;
    playGenRef.current++;
    if (audioRef.current) {
      audioRef.current.pause();
    }
    setFragmentIndex(0);
    setCurrentTime(0);
    setPlaying(false);
    setLoading(false);
    setLoopActive(false);
    setActiveChapterIdx(0);
    setBufferedRanges([]);
    setError("");
    setDurations(fragments.map((f) => f.duration || 0));
  }, [fragments]);

  const onPlayingChangeRef = useRef(onPlayingChange);
  onPlayingChangeRef.current = onPlayingChange;

  useEffect(() => {
    onPlayingChange?.(playing);
  }, [onPlayingChange, playing]);

  useEffect(() => {
    return () => {
      playGenRef.current++;
      wantPlayingRef.current = false;
      playAfterLoad.current = false;
      switchingFragmentRef.current = false;
      onPlayingChangeRef.current?.(false);
      const audio = audioRef.current;
      if (audio) {
        audio.pause();
        audio.removeAttribute("src");
        try {
          audio.load();
        } catch {
          /* ignore media teardown error */
        }
      }
    };
  }, []);

  const fragment = fragments[fragmentIndex];
  const src = fragment?.src ?? "";
  const hasAudio = fragments.length > 0 && !!src;

  const offset = useMemo(
    () => durations.slice(0, fragmentIndex).reduce((sum, d) => sum + d, 0),
    [durations, fragmentIndex],
  );
  const totalDuration = useMemo(() => {
    const sum = durations.reduce((acc, d) => acc + d, 0);
    return sum > 0 ? sum : fallbackDurationSec;
  }, [durations, fallbackDurationSec]);

  const virtualTime = offset + currentTime;

  const onDurationChangeRef = useRef(onDurationChange);
  onDurationChangeRef.current = onDurationChange;
  useEffect(() => {
    onDurationChangeRef.current?.(totalDuration);
  }, [totalDuration]);

  // Smooth 60fps clock tick while audio is playing (drives word highlighting & inline Transcript ScrubBar
  // without causing parent React re-renders; falls back cleanly under prefers-reduced-motion).
  const onClockTickRef = useRef(onClockTick);
  onClockTickRef.current = onClockTick;
  useEffect(() => {
    if (!playing || !hasAudio || !onClockTickRef.current) return;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced || typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      return;
    }
    let raf = 0;
    const tick = () => {
      const audio = audioRef.current;
      if (audio && !switchingFragmentRef.current && Number.isFinite(audio.currentTime)) {
        onClockTickRef.current?.(offset + audio.currentTime);
      }
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [playing, hasAudio, offset]);

  const syncBuffered = (
    audio: HTMLAudioElement | null,
    fragIdx = fragmentIndex,
    durationsList = durations,
    totalDur = totalDuration,
  ) => {
    if (!audio || !audio.buffered || totalDur <= 0) return;
    const base = durationsList.slice(0, fragIdx).reduce((sum, d) => sum + d, 0);
    const raw: ScrubBarRange[] = [];
    for (let i = 0; i < audio.buffered.length; i += 1) {
      const start = audio.buffered.start(i);
      const end = audio.buffered.end(i);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
      const startPct = Math.min(100, Math.max(0, ((base + start) / totalDur) * 100));
      const endPct = Math.min(100, Math.max(0, ((base + end) / totalDur) * 100));
      if (endPct > startPct) {
        raw.push({ startPct, endPct });
      }
    }
    const next = mergeBufferedRanges(raw);
    setBufferedRanges((cur) => (sameBufferedRanges(cur, next) ? cur : next));
  };

  useEffect(() => {
    setBufferedRanges([]);
  }, [fragmentIndex]);

  useEffect(() => {
    if (!openDrawer) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const modal = document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]');
      if (modal instanceof HTMLElement && !modal.closest('[hidden], [aria-hidden="true"], [inert]')) return;
      e.preventDefault();
      const returnBtn = openDrawer === "chapters" ? chaptersBtnRef.current : loopBtnRef.current;
      setOpenDrawer(null);
      window.requestAnimationFrame(() => returnBtn?.focus({ preventScroll: true }));
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [openDrawer]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = speed;
  }, [speed, fragmentIndex, hasAudio]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.muted = muted;
  }, [muted, fragmentIndex, hasAudio]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = volume;
  }, [volume, fragmentIndex, hasAudio]);

  const reportPosition = (index: number, seconds: number) => {
    const base = durations.slice(0, index).reduce((sum, d) => sum + d, 0);
    onPositionChange?.({ fragmentIndex: index, secondsInFragment: seconds, virtualTime: base + seconds });
  };

  const playElement = (audio: HTMLAudioElement) => {
    const gen = ++playGenRef.current;
    wantPlayingRef.current = true;
    setError("");
    audio.playbackRate = speed;
    audio.muted = muted;
    audio.volume = volume;
    void audio
      .play()
      .then(() => {
        if (gen !== playGenRef.current) return;
        setPlaying(true);
      })
      .catch((err: unknown) => {
        if (gen !== playGenRef.current) return;
        // Rapid scrub / fragment switch / pause aborts the previous play() promise — not an error.
        if ((err instanceof DOMException || err instanceof Error) && err.name === "AbortError") {
          if (!switchingFragmentRef.current && audio.paused) {
            wantPlayingRef.current = false;
            setPlaying(false);
          }
          return;
        }
        wantPlayingRef.current = false;
        setPlaying(false);
        setError("Audio playback was blocked or unavailable.");
      });
  };

  const seekToFragment = (index: number, seconds: number) => {
    const audio = audioRef.current;
    if (!audio || index < 0 || index >= fragments.length || !Number.isFinite(seconds) || seconds < 0) return;
    const limit = durations[index] > 0 ? Math.max(0, durations[index] - 0.05) : seconds;
    const target = Math.min(seconds, limit);
    setError("");
    wantPlayingRef.current = true;
    reportPosition(index, target);
    if (index !== fragmentIndex) {
      pendingSeek.current = target;
      playAfterLoad.current = true;
      switchingFragmentRef.current = true;
      setLoading(true);
      setFragmentIndex(index);
      return;
    }
    if (audio.readyState < HTMLMediaElement.HAVE_METADATA) {
      pendingSeek.current = target;
      playAfterLoad.current = true;
      setLoading(true);
      if (audio.error || audio.networkState === HTMLMediaElement.NETWORK_EMPTY) {
        try {
          audio.load();
        } catch {
          /* ignore media reload error */
        }
      }
      return;
    }
    audio.currentTime = target;
    setCurrentTime(target);
    playElement(audio);
  };

  const seekVirtual = (rawValue: number, autoPlay?: boolean) => {
    if (!hasAudio) return;
    const audio = audioRef.current;
    if (!audio) return;
    const shouldPlay = autoPlay ?? wantPlayingRef.current;
    if (autoPlay !== undefined) wantPlayingRef.current = autoPlay;

    const clamped = Math.min(totalDuration > 0 ? totalDuration : rawValue, Math.max(0, rawValue));
    const hasKnownDurations = durations.some((d) => d > 0);
    let targetIndex = fragmentIndex;
    let target = clamped;

    if (hasKnownDurations) {
      let remaining = clamped;
      targetIndex = durations.length - 1;
      for (let index = 0; index < durations.length; index++) {
        const dur = durations[index] > 0 ? durations[index] : 0;
        if (index === durations.length - 1) {
          targetIndex = index;
          target = dur > 0 ? Math.min(Math.max(0, remaining), Math.max(0, dur - 0.05)) : Math.max(0, remaining);
          break;
        }
        if (dur > 0 && remaining < dur) {
          targetIndex = index;
          target = Math.max(0, remaining);
          break;
        }
        remaining -= dur;
      }
    }

    reportPosition(targetIndex, target);
    if (targetIndex !== fragmentIndex) {
      pendingSeek.current = target;
      playAfterLoad.current = shouldPlay;
      switchingFragmentRef.current = true;
      setCurrentTime(target);
      setFragmentIndex(targetIndex);
      setLoading(true);
    } else if (audio.readyState < HTMLMediaElement.HAVE_METADATA) {
      pendingSeek.current = target;
      playAfterLoad.current = shouldPlay;
      setLoading(true);
      if (audio.error || audio.networkState === HTMLMediaElement.NETWORK_EMPTY) {
        try {
          audio.load();
        } catch {
          /* ignore media reload error */
        }
      }
    } else {
      audio.currentTime = target;
      setCurrentTime(target);
      if (shouldPlay && audio.paused) {
        playElement(audio);
      }
    }
  };

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio || !hasAudio) return;
    if (playing || wantPlayingRef.current || playAfterLoad.current) {
      wantPlayingRef.current = false;
      playAfterLoad.current = false;
      switchingFragmentRef.current = false;
      playGenRef.current++;
      audio.pause();
      setPlaying(false);
      setLoading(false);
    } else {
      playElement(audio);
    }
  };

  useImperativeHandle(
    ref,
    () => ({ seekToFragment, seekVirtual, togglePlay }),
    [fragmentIndex, fragments, durations, playing, hasAudio, speed, muted, totalDuration, onPositionChange],
  );

  const onLoadedMetadata = (event: SyntheticEvent<HTMLAudioElement>) => {
    const audio = event.currentTarget;
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    if (duration > 0) {
      setDurations((cur) => cur.map((val, i) => (i === fragmentIndex ? duration : val)));
    }
    audio.playbackRate = speed;
    audio.muted = muted;
    audio.volume = volume;
    switchingFragmentRef.current = false;
    setLoading(false);
    setError("");
    if (pendingSeek.current !== null) {
      const rawTarget = pendingSeek.current;
      pendingSeek.current = null;
      const target = duration > 0 ? Math.min(Math.max(0, rawTarget), Math.max(0, duration - 0.05)) : Math.max(0, rawTarget);
      audio.currentTime = target;
      setCurrentTime(target);
      reportPosition(fragmentIndex, target);
      if (playAfterLoad.current) {
        playAfterLoad.current = false;
        if (wantPlayingRef.current) {
          playElement(audio);
        }
      }
    }
  };

  const selectSpeed = (next: (typeof SPEEDS)[number]) => {
    setSpeed(next);
    setSpeedMenuOpen(false);
    try {
      window.localStorage.setItem(SPEED_STORAGE_KEY, String(next));
    } catch {
      /* ignore storage errors */
    }
  };

  const persistMuted = (next: boolean) => {
    setMuted(next);
    if (audioRef.current) audioRef.current.muted = next;
    try {
      window.localStorage.setItem(MUTED_STORAGE_KEY, String(next));
    } catch {
      /* ignore storage errors */
    }
  };

  const handleToggleMute = () => {
    if (!hasAudio) return;
    if (muted || volume === 0) {
      const restored = lastNonZeroVolumeRef.current > 0.01 ? lastNonZeroVolumeRef.current : 1;
      if (volume === 0) {
        setVolume(restored);
        if (audioRef.current) audioRef.current.volume = restored;
        try {
          window.localStorage.setItem(VOLUME_STORAGE_KEY, String(restored));
        } catch {
          /* ignore storage errors */
        }
      }
      persistMuted(false);
    } else {
      persistMuted(true);
    }
  };

  const handleVolumeChange = (raw: number) => {
    const next = Math.min(1, Math.max(0, raw));
    setVolume(next);
    if (audioRef.current) audioRef.current.volume = next;
    if (next > 0.01) {
      lastNonZeroVolumeRef.current = next;
      if (muted) persistMuted(false);
    } else if (!muted) {
      persistMuted(true);
    }
    try {
      window.localStorage.setItem(VOLUME_STORAGE_KEY, String(next));
    } catch {
      /* ignore storage errors */
    }
  };

  const displayVolume = muted ? 0 : volume;
  const progressPct = totalDuration > 0 ? Math.min(100, Math.max(0, (virtualTime / totalDuration) * 100)) : 0;

  const statusNote = error
    ? error
    : isLive
      ? "Recording in progress"
      : audioLoading
        ? "Preparing recording…"
        : !hasAudio
          ? audioMessage || "No audio recording"
          : "";

  return (
    <footer className={styles.playerBar} aria-label="Meeting recording player">
      {hasAudio && (
        <audio
          ref={audioRef}
          src={src}
          muted={muted}
          preload="metadata"
          onLoadedMetadata={(e) => {
            const dur = Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0;
            const nextDurations = dur > 0 ? durations.map((val, i) => (i === fragmentIndex ? dur : val)) : durations;
            const sum = nextDurations.reduce((acc, d) => acc + d, 0);
            const nextTotal = sum > 0 ? sum : fallbackDurationSec;
            onLoadedMetadata(e);
            syncBuffered(e.currentTarget, fragmentIndex, nextDurations, nextTotal);
          }}
          onProgress={(e) => syncBuffered(e.currentTarget, fragmentIndex)}
          onSeeked={(e) => syncBuffered(e.currentTarget, fragmentIndex)}
          onTimeUpdate={(e) => {
            if (switchingFragmentRef.current) return;
            syncBuffered(e.currentTarget, fragmentIndex);
            const sec = e.currentTarget.currentTime;
            const nextVirtual = offset + sec;
            if (loopActive && totalDuration > 0) {
              const loopStartSec = (loopStartPct / 100) * totalDuration;
              const loopEndSec = (loopEndPct / 100) * totalDuration;
              if (nextVirtual >= loopEndSec && loopEndSec > loopStartSec) {
                seekVirtual(loopStartSec, true);
                return;
              }
            }
            setCurrentTime(sec);
            reportPosition(fragmentIndex, sec);
            if (chapters.length > 0) {
              let idx = 0;
              for (let i = 0; i < chapters.length; i++) {
                if (nextVirtual >= chapters[i].seconds) idx = i;
              }
              setActiveChapterIdx(idx);
            }
          }}
          onCanPlay={(e) => {
            setLoading(false);
            setError("");
            syncBuffered(e.currentTarget, fragmentIndex);
          }}
          onWaiting={() => setLoading(true)}
          onStalled={() => setLoading(false)}
          onPlaying={() => {
            setLoading(false);
            setPlaying(true);
          }}
          onPlay={() => setPlaying(true)}
          onPause={(e) => {
            setPlaying(false);
            if (!switchingFragmentRef.current) {
              wantPlayingRef.current = false;
              const sec = e.currentTarget.currentTime;
              if (Number.isFinite(sec)) {
                setCurrentTime(sec);
                onClockTickRef.current?.(offset + sec);
              }
            }
          }}
          onEnded={() => {
            if (loopActive && totalDuration > 0 && loopEndPct > loopStartPct) {
              const fragDur = durations[fragmentIndex] || audioRef.current?.duration || 0;
              const fragmentEndVirtual = offset + (Number.isFinite(fragDur) ? fragDur : 0);
              const loopEndSec = (loopEndPct / 100) * totalDuration;
              if (fragmentIndex === fragments.length - 1 || fragmentEndVirtual >= loopEndSec - 0.1) {
                seekVirtual((loopStartPct / 100) * totalDuration, true);
                return;
              }
            }
            if (fragmentIndex < fragments.length - 1) {
              pendingSeek.current = 0;
              playAfterLoad.current = true;
              wantPlayingRef.current = true;
              switchingFragmentRef.current = true;
              setCurrentTime(0);
              setLoading(true);
              setFragmentIndex((i) => i + 1);
            } else {
              wantPlayingRef.current = false;
              setPlaying(false);
            }
          }}
          onError={() => {
            pendingSeek.current = null;
            playAfterLoad.current = false;
            wantPlayingRef.current = false;
            switchingFragmentRef.current = false;
            setLoading(false);
            setPlaying(false);
            setError("Recording could not be loaded.");
          }}
        />
      )}

      {openDrawer && (
        <div className={styles.playerDrawer} role="region" aria-label={openDrawer === "chapters" ? "Meeting chapter rail" : "Audio loop region editor"}>
          <div className={styles.playerDrawerHead}>
            <span className={styles.playerDrawerTitle}>
              {openDrawer === "chapters" ? (
                <ListVideo size={14} strokeWidth={1.65} aria-hidden="true" />
              ) : (
                <Repeat size={14} strokeWidth={1.7} aria-hidden="true" />
              )}
              <span>
                {openDrawer === "chapters"
                  ? chapters.length > 0 && sentimentMarkers.length > 0
                    ? `Chapters (${chapters.length}) · Hotspots (${sentimentMarkers.length})`
                    : chapters.length > 0
                      ? `Chapters (${chapters.length})`
                      : `Sentiment Hotspots (${sentimentMarkers.length})`
                  : "Audio loop region"}
              </span>
            </span>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label="Close audio drawer"
              onClick={() => setOpenDrawer(null)}
            >
              <X size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
          {openDrawer === "chapters" ? (
            <>
              {chapters.length > 0 && (
                <LucianChapterRail
                  chapters={chapters}
                  activeIndex={activeChapterIdx}
                  onSelect={(chapter, idx) => {
                    setActiveChapterIdx(idx);
                    if (onSelectChapter) {
                      onSelectChapter(chapter);
                    } else if (hasAudio) {
                      seekVirtual(chapter.seconds);
                    }
                  }}
                />
              )}
              {sentimentMarkers.length > 0 && (
                <div className={styles.playerMomentsBlock} aria-label="Sentiment hotspots">
                  {chapters.length > 0 && <span className={styles.playerMomentsTitle}>Sentiment hotspots</span>}
                  <div className={styles.playerMomentsList}>
                    {sentimentMarkers.map((mk) => (
                      <button
                        key={mk.id}
                        type="button"
                        className={`${styles.playerMomentChip} ${mk.polarity === "positive" ? styles.playerMomentChipPos : styles.playerMomentChipNeg}`}
                        title={`${mk.polarity === "positive" ? "Positive" : "Negative"} · ${mk.reason}`}
                        onClick={() => {
                          if (onSelectSentimentMarker) {
                            onSelectSentimentMarker(mk);
                          } else if (hasAudio) {
                            seekVirtual(mk.seconds, true);
                          }
                        }}
                      >
                        <span
                          className={`${styles.sentimentDot} ${mk.polarity === "positive" ? styles.sentimentDotPos : styles.sentimentDotNeg}`}
                          aria-hidden="true"
                        />
                        <b>{mk.time || formatScrubTime(mk.seconds)}</b>
                        <span>{mk.reason}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <LucianAudioLoopRegion
              durationSec={totalDuration}
              currentSec={virtualTime}
              hasAudio={hasAudio}
              loopActive={loopActive}
              startPct={loopStartPct}
              endPct={loopEndPct}
              onChangeRange={(s, e) => {
                setLoopStartPct(s);
                setLoopEndPct(e);
              }}
              onToggleLoop={() => {
                const next = !loopActive;
                setLoopActive(next);
                if (next && hasAudio && totalDuration > 0) {
                  const startSec = (loopStartPct / 100) * totalDuration;
                  seekVirtual(startSec, true);
                }
              }}
            />
          )}
        </div>
      )}

      {/* Row 1 (full width): Wide inline ScrubBar framed by tabular timestamps */}
      <div className={styles.playerTimeline} data-testid="player-timeline">
        <span className={styles.playerTimeElapsed}>{formatScrubTime(virtualTime)}</span>

        <ScrubBarContainer
          className={styles.scrubberWrap}
          duration={totalDuration}
          value={virtualTime}
          bufferedRanges={bufferedRanges}
          disabled={!hasAudio || !totalDuration}
          ariaLabel="Seek in meeting recording"
          showTooltip={!openDrawer && hasAudio && totalDuration > 0}
          tooltipTestId="scrubber-hover-tooltip"
          renderTooltip={(info) => {
            let chapterTitle: string | undefined;
            for (let i = 0; i < chapters.length; i += 1) {
              if (info.seconds >= chapters[i].seconds) chapterTitle = chapters[i].title;
            }
            return (
              <>
                <b>{formatScrubTime(info.seconds)}</b>
                {chapterTitle && <span>{chapterTitle}</span>}
              </>
            );
          }}
          onScrub={(sec) => seekVirtual(sec)}
        >
          <ScrubBarTrack
            variant="inline"
            overlay={
              totalDuration > 0 && sentimentMarkers.length > 0 ? (
                <div className={styles.scrubberMarkers} aria-hidden="true">
                  {sentimentMarkers.map((mk) => {
                    const pct = Math.min(99, Math.max(1, (mk.seconds / totalDuration) * 100));
                    return (
                      <span
                        key={mk.id}
                        data-sentiment-marker={mk.polarity}
                        className={`${styles.sentimentTick} ${mk.polarity === "positive" ? styles.sentimentTickPos : styles.sentimentTickNeg}`}
                        style={{ left: `${pct}%` }}
                      />
                    );
                  })}
                </div>
              ) : undefined
            }
          >
            <ScrubBarProgress />
            {totalDuration > 0 &&
              chapters.map((ch) => {
                const pct = Math.min(99, Math.max(1, (ch.seconds / totalDuration) * 100));
                return (
                  <span
                    key={ch.id}
                    className={styles.chapterTick}
                    data-passed={pct <= progressPct ? "true" : undefined}
                    style={{ left: `${pct}%` }}
                  />
                );
              })}
            <ScrubBarThumb alwaysVisible />
          </ScrubBarTrack>
        </ScrubBarContainer>

        <button
          type="button"
          className={styles.playerTotalBtn}
          disabled={!totalDuration}
          aria-label={showRemaining ? "Show total duration" : "Show remaining time"}
          title={showRemaining ? "Click to show total duration" : "Click to show remaining time"}
          onClick={() => setShowRemaining((v) => !v)}
        >
          {showRemaining && totalDuration > 0
            ? `-${formatScrubTime(Math.max(0, totalDuration - virtualTime))}`
            : formatScrubTime(totalDuration)}
        </button>
      </div>

      {/* Row 2, Left: 1-click speed menu + Mute & Volume slider (+ status note when active) */}
      <div className={styles.playerLeft} data-has-status={statusNote ? "true" : undefined} data-testid="player-left">
        <Popover.Root open={speedMenuOpen} onOpenChange={(open) => setSpeedMenuOpen(open)}>
          <Popover.Trigger
            type="button"
            className={styles.speedBtn}
            data-active={speed !== 1 ? "true" : undefined}
            disabled={!hasAudio}
            aria-label={`Playback speed ${speed}x`}
            title="Playback speed"
          >
            <span>{speed}×</span>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner side="top" align="start" sideOffset={8} className={styles.speedPopoverPos}>
              <Popover.Popup className={styles.speedPopover} aria-label="Playback speed options">
                <div role="menu" aria-label="Playback speed" className={styles.speedMenu}>
                  {SPEEDS.map((opt) => {
                    const active = opt === speed;
                    return (
                      <button
                        key={opt}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        className={styles.speedMenuItem}
                        data-active={active ? "true" : undefined}
                        onClick={() => selectSpeed(opt)}
                      >
                        <span>{opt}×</span>
                        {active && <Check size={13} strokeWidth={2.2} aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>

        <div className={styles.volumeControl}>
          <button
            type="button"
            className={`${styles.iconBtn} ${muted || volume === 0 ? styles.iconBtnActive : ""}`}
            disabled={!hasAudio}
            aria-label={muted || volume === 0 ? "Unmute recording" : "Mute recording"}
            title={muted || volume === 0 ? "Unmute" : "Mute"}
            onClick={handleToggleMute}
          >
            {muted || volume === 0 ? (
              <VolumeX size={15} strokeWidth={1.7} aria-hidden="true" />
            ) : volume < 0.5 ? (
              <Volume1 size={15} strokeWidth={1.7} aria-hidden="true" />
            ) : (
              <Volume2 size={15} strokeWidth={1.7} aria-hidden="true" />
            )}
          </button>

          <div className={styles.volumeSliderWrap} data-disabled={!hasAudio ? "true" : undefined}>
            <div className={styles.volumeTrack} aria-hidden="true">
              <span className={styles.volumeFill} style={{ width: `${displayVolume * 100}%` }} />
              <span className={styles.volumeThumb} style={{ left: `${displayVolume * 100}%` }} />
            </div>
            <input
              type="range"
              className={styles.volumeInput}
              min={0}
              max={1}
              step={0.05}
              value={displayVolume}
              disabled={!hasAudio}
              aria-label="Recording volume"
              aria-valuetext={`${Math.round(displayVolume * 100)}%`}
              onChange={(e) => handleVolumeChange(Number(e.currentTarget.value))}
            />
          </div>
        </div>

        {statusNote ? (
          <span
            className={styles.playerStatus}
            data-tone={error ? "error" : undefined}
            role="status"
          >
            {statusNote}
          </span>
        ) : null}
      </div>

      {/* Row 2, Center: Symmetrical 3-button transport trio */}
      <div className={styles.playerTransport} data-testid="player-transport">
        <button
          type="button"
          className={styles.transportBtn}
          disabled={!hasAudio}
          aria-label="Rewind 10 seconds"
          title="Rewind 10 seconds"
          onClick={() => seekVirtual(virtualTime - 10)}
        >
          <SkipBack10Icon />
        </button>

        <button
          type="button"
          className={styles.playBtn}
          disabled={!hasAudio || (loading && !playing)}
          aria-label={loading && !playing ? "Loading recording" : playing ? "Pause recording" : "Play recording"}
          onClick={togglePlay}
        >
          {loading && !playing ? (
            <span className={styles.playSpinner} aria-hidden="true" />
          ) : playing ? (
            <Pause size={13} strokeWidth={2} fill="currentColor" aria-hidden="true" />
          ) : (
            <Play size={13} strokeWidth={2} fill="currentColor" className={styles.playGlyph} aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          className={styles.transportBtn}
          disabled={!hasAudio}
          aria-label="Forward 10 seconds"
          title="Forward 10 seconds"
          onClick={() => seekVirtual(virtualTime + 10)}
        >
          <SkipForward10Icon />
        </button>
      </div>

      {/* Row 2, Right: Audio drawers | Download */}
      <div className={styles.playerRight} data-testid="player-right">
        {(chapters.length > 0 || sentimentMarkers.length > 0) && (
          <button
            ref={chaptersBtnRef}
            type="button"
            className={`${styles.iconBtn} ${openDrawer === "chapters" ? styles.iconBtnActive : ""}`}
            aria-label={chapters.length > 0 ? "Toggle chapter rail" : "Toggle sentiment hotspots"}
            aria-expanded={openDrawer === "chapters"}
            title={
              chapters.length > 0 && sentimentMarkers.length > 0
                ? "Chapters & sentiment hotspots"
                : chapters.length > 0
                  ? "Chapters"
                  : "Sentiment hotspots"
            }
            onClick={() => setOpenDrawer((cur) => (cur === "chapters" ? null : "chapters"))}
          >
            <ListVideo size={15} strokeWidth={1.7} aria-hidden="true" />
          </button>
        )}

        <button
          ref={loopBtnRef}
          type="button"
          className={`${styles.iconBtn} ${openDrawer === "loop" || loopActive ? styles.iconBtnActive : ""}`}
          aria-label="Audio loop region"
          aria-expanded={openDrawer === "loop"}
          title={loopActive ? "Audio loop active" : "Loop audio region"}
          onClick={() => setOpenDrawer((cur) => (cur === "loop" ? null : "loop"))}
        >
          <Repeat size={15} strokeWidth={1.7} aria-hidden="true" />
        </button>

        <span className={styles.playerDivider} aria-hidden="true" />

        {hasAudio ? (
          <a
            href={src}
            download
            className={styles.iconBtn}
            aria-label="Download recording audio"
            title="Download recording"
          >
            <Download size={15} strokeWidth={1.7} aria-hidden="true" />
          </a>
        ) : (
          <button
            type="button"
            className={styles.iconBtn}
            disabled
            aria-label="Download recording unavailable"
          >
            <Download size={15} strokeWidth={1.7} aria-hidden="true" />
          </button>
        )}
      </div>
    </footer>
  );
});
