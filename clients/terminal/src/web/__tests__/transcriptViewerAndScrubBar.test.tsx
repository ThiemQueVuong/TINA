import { describe, it, expect, vi, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  formatScrubTime,
  ScrubBarContainer,
  ScrubBarProgress,
  ScrubBarThumb,
  ScrubBarTimeLabel,
  ScrubBarTrack,
} from "../ScrubBar";
import {
  computeSegmentPlaybackState,
  TranscriptViewerContainer,
  TranscriptViewerToolbar,
  TranscriptViewerWords,
  type TranscriptPlaybackClock,
} from "../TranscriptViewer";
import { MeetingSidePanel } from "../MeetingSidePanel";
import { MeetingBottomPlayer } from "../MeetingBottomPlayer";
import { computeSegmentAudioSeeks } from "../MeetingDetailView";
import type { TranscriptLine } from "../../surfaces/meetingModel";
import type { MeetingAudioFragment } from "../../canvas/MeetingAudioPlayer";

function makeClock(initial: number | undefined): TranscriptPlaybackClock & { set: (v: number | undefined) => void } {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    subscribe: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    set: (v) => {
      current = v;
      for (const cb of listeners) cb();
    },
  };
}

describe("ScrubBar & TranscriptViewer (ElevenLabs UI pattern)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("formats timestamps cleanly across sub-hour, hour+, and invalid inputs", () => {
    expect(formatScrubTime(0)).toBe("00:00");
    expect(formatScrubTime(65.8)).toBe("01:05");
    expect(formatScrubTime(3661)).toBe("1:01:01");
    expect(formatScrubTime(-5)).toBe("00:00");
    expect(formatScrubTime(Number.NaN)).toBe("00:00");
  });

  it("supports pointer drag scrubbing, hover tooltip, and keyboard arrow/Page/Home/End shortcuts in ScrubBar", () => {
    const onScrub = vi.fn();
    const onScrubStart = vi.fn();
    const onScrubEnd = vi.fn();

    render(
      <ScrubBarContainer
        duration={120}
        value={30}
        bufferedPct={60}
        ariaLabel="Test scrub"
        tooltipTestId="test-scrub-tip"
        onScrub={onScrub}
        onScrubStart={onScrubStart}
        onScrubEnd={onScrubEnd}
      >
        <ScrubBarTimeLabel time={30} />
        <ScrubBarTrack variant="inline">
          <ScrubBarProgress />
          <ScrubBarThumb alwaysVisible />
        </ScrubBarTrack>
        <ScrubBarTimeLabel time={90} remaining />
      </ScrubBarContainer>,
    );

    expect(screen.getByText("00:30")).toBeTruthy();
    expect(screen.getByText("-01:30")).toBeTruthy();

    const slider = screen.getByRole("slider", { name: "Test scrub" });
    expect(slider.getAttribute("aria-valuetext")).toBe("00:30 of 02:00");
    const trackWrap = slider.parentElement!;
    vi.spyOn(trackWrap, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 240,
      height: 20,
      right: 240,
      bottom: 20,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Pointer drag from 25% (30s) -> 75% (90s) -> release (suppresses duplicate native range onChange while dragging)
    fireEvent.pointerDown(trackWrap, { button: 0, clientX: 60, pointerId: 1 });
    expect(onScrubStart).toHaveBeenCalledTimes(1);
    expect(onScrub).toHaveBeenCalledTimes(1);
    expect(onScrub).toHaveBeenLastCalledWith(30);
    expect(screen.getByTestId("test-scrub-tip").textContent).toBe("00:30");

    fireEvent.change(slider, { target: { value: "31" } });
    expect(onScrub).toHaveBeenCalledTimes(1);

    fireEvent.pointerMove(trackWrap, { clientX: 180, pointerId: 1 });
    expect(onScrub).toHaveBeenLastCalledWith(90);
    expect(screen.getByTestId("test-scrub-tip").textContent).toBe("01:30");

    fireEvent.pointerUp(trackWrap, { clientX: 180, pointerId: 1 });
    expect(onScrubEnd).toHaveBeenCalledWith(90);

    // Native change still works when not pointer-dragging (e.g. assistive tech)
    fireEvent.change(slider, { target: { value: "42" } });
    expect(onScrub).toHaveBeenLastCalledWith(42);

    // Keyboard shortcuts: ArrowRight (+5s), ArrowLeft (-5s), PageUp (+15s), Home (0), End (120)
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(onScrub).toHaveBeenLastCalledWith(35);
    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    expect(onScrub).toHaveBeenLastCalledWith(25);
    fireEvent.keyDown(slider, { key: "PageUp" });
    expect(onScrub).toHaveBeenLastCalledWith(45);
    fireEvent.keyDown(slider, { key: "Home" });
    expect(onScrub).toHaveBeenLastCalledWith(0);
    fireEvent.keyDown(slider, { key: "End" });
    expect(onScrub).toHaveBeenLastCalledWith(120);
  });

  it("computes spoken/current/unspoken/idle segment playback states accurately", () => {
    expect(
      computeSegmentPlaybackState({ isActive: false, isAudioPlaying: false, rowStartSec: 0, rowEndSec: 5, currentSec: 10 }),
    ).toBe("idle");
    expect(
      computeSegmentPlaybackState({ isActive: true, isAudioPlaying: true, rowStartSec: 5, rowEndSec: 12, currentSec: 8 }),
    ).toBe("current");
    expect(
      computeSegmentPlaybackState({ isActive: false, isAudioPlaying: true, rowStartSec: 0, rowEndSec: 5, currentSec: 8 }),
    ).toBe("spoken");
    expect(
      computeSegmentPlaybackState({ isActive: false, isAudioPlaying: true, rowStartSec: 15, rowEndSec: 22, currentSec: 8 }),
    ).toBe("unspoken");
  });

  it("omits redundant TranscriptViewerToolbar in MeetingSidePanel while preserving spoken/current/unspoken row playback states and live word sync", () => {
    const ORIGIN = 1_797_528_340_000;
    const fragments: MeetingAudioFragment[] = [
      { src: "/api/recordings/42/media/master.webm", duration: 90, audioStartMs: ORIGIN, sessionUid: "s1" },
    ];
    const lines: TranscriptLine[] = [
      { id: "seg-1", t: "00:00", speaker: "Lan", text: "Chào mọi người bắt đầu họp.", tsMs: ORIGIN, endTsMs: ORIGIN + 10_000, completed: true, sessionUid: "s1" },
      { id: "seg-2", t: "00:12", speaker: "Minh", text: "Hôm nay chốt lịch phát hành phiên bản mới.", tsMs: ORIGIN + 12_000, endTsMs: ORIGIN + 24_000, completed: true, sessionUid: "s1" },
      { id: "seg-3", t: "00:30", speaker: "Quang", text: "Cần kiểm tra lại Redis failover trước khi ship.", tsMs: ORIGIN + 30_000, endTsMs: ORIGIN + 42_000, completed: true, sessionUid: "s1" },
    ];
    const seeks = computeSegmentAudioSeeks(lines, fragments);
    const clock = makeClock(18);

    render(
      <MeetingSidePanel
        meetingId="42"
        firstName="Quang"
        meetingsOnly={false}
        sideTab="transcript"
        onSideTabChange={() => {}}
        lines={lines}
        processedNotes={[]}
        voiceReplies={[]}
        meetingStartMs={ORIGIN}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={() => {}}
        speakerFilter=""
        trackerFilter=""
        onClearSpeaker={() => {}}
        onClearTracker={() => {}}
        playableSegmentIds={new Set(seeks.keys())}
        segmentAudioSpans={seeks}
        activeSegmentId="seg-2"
        isAudioPlaying={true}
        hasAudio={true}
        audioDurationSec={90}
        playbackClock={clock}
        onSegmentClick={() => {}}
        onSeekVirtualSec={() => {}}
        onToggleAudioPlay={() => {}}
        pendingPrompt={null}
        onConsumePendingPrompt={() => {}}
      />,
    );

    // Inline audio toolbar is intentionally omitted in Transcript panel (bottom player owns scrubbing)
    expect(screen.queryByTestId("transcript-viewer-toolbar")).toBeNull();

    // Segment playback states: seg-1 spoken, seg-2 current, seg-3 unspoken
    expect(document.querySelector('[data-segment-id="seg-1"]')?.getAttribute("data-playback-state")).toBe("spoken");
    expect(document.querySelector('[data-segment-id="seg-2"]')?.getAttribute("data-playback-state")).toBe("current");
    expect(document.querySelector('[data-segment-id="seg-3"]')?.getAttribute("data-playback-state")).toBe("unspoken");
  });

  it("renders standalone TranscriptViewerToolbar synced to PlaybackClock with speaker hover cue, play/pause, and remaining toggle", async () => {
    const clock = makeClock(18);
    const onSeekVirtual = vi.fn();
    const onTogglePlay = vi.fn();

    render(
      <TranscriptViewerContainer
        hasAudio={true}
        durationSec={90}
        isPlaying={true}
        activeSegmentId="seg-2"
        playbackClock={clock}
        segmentCues={[
          { startSec: 0, endSec: 10, speaker: "Lan" },
          { startSec: 12, endSec: 24, speaker: "Minh" },
          { startSec: 30, endSec: 42, speaker: "Quang" },
        ]}
        onTogglePlay={onTogglePlay}
        onSeekVirtualSec={onSeekVirtual}
      >
        <TranscriptViewerToolbar />
      </TranscriptViewerContainer>,
    );

    const toolbar = screen.getByTestId("transcript-viewer-toolbar");
    expect(toolbar.textContent).toContain("00:18");
    expect(toolbar.textContent).toContain("01:30");

    act(() => clock.set(21));
    expect(toolbar.textContent).toContain("00:21");

    fireEvent.click(screen.getByRole("button", { name: "Pause transcript audio" }));
    expect(onTogglePlay).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Show remaining transcript time" }));
    expect(toolbar.textContent).toContain("-01:09");

    const scrubSlider = screen.getByRole("slider", { name: "Scrub transcript audio" });
    const wrap = scrubSlider.parentElement!;
    vi.spyOn(wrap, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 180,
      height: 20,
      right: 180,
      bottom: 20,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    fireEvent.pointerMove(wrap, { clientX: 70 });
    const tip = await screen.findByTestId("transcript-scrub-tooltip");
    expect(tip.textContent).toContain("00:35");
    expect(tip.textContent).toContain("Quang");

    fireEvent.pointerDown(wrap, { button: 0, clientX: 70, pointerId: 2 });
    expect(onSeekVirtual).toHaveBeenCalledWith(35);
  });

  it("renders redesigned Hallmark MeetingBottomPlayer with speed popover, volume slider, 10s icons, chapter pass state, and no copy transcript button", async () => {
    const onCopyTranscript = vi.fn();
    const { container } = render(
      <MeetingBottomPlayer
        fragments={[{ src: "/api/recordings/42/media/master.webm", duration: 335 }]}
        audioLoading={false}
        audioMessage=""
        isLive={false}
        fallbackDurationSec={335}
        copiedTranscript={false}
        chapters={[
          { id: "c1", title: "Intro", time: "00:00", seconds: 0 },
          { id: "c2", title: "Goals", time: "02:00", seconds: 120 },
        ]}
        nowPlayingLabel="Quang Thanh · Sprint Goal"
        onCopyTranscript={onCopyTranscript}
      />,
    );

    const footer = screen.getByRole("contentinfo", { name: "Meeting recording player" });
    expect(footer).toBeTruthy();
    expect(screen.getByText("00:00")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show remaining time" }).textContent).toBe("05:35");
    expect(screen.queryByTestId("player-now-playing")).toBeNull();
    // Copy transcript moved out of bottom audio player into Transcript panel header
    expect(screen.queryByRole("button", { name: "Copy transcript" })).toBeNull();

    // 1-click speed popover menu selects 1.5x cleanly and marks data-active
    const speedBtn = screen.getByRole("button", { name: "Playback speed 1x" });
    expect(speedBtn.getAttribute("data-active")).toBeNull();
    expect(speedBtn.querySelector("svg")).toBeNull();
    fireEvent.click(speedBtn);
    const opt15 = await screen.findByRole("menuitemradio", { name: "1.5×" });
    fireEvent.click(opt15);
    expect(screen.getByRole("button", { name: "Playback speed 1.5x" }).getAttribute("data-active")).toBe("true");

    // Inline volume slider persists level and toggles muted state cleanly
    const volSlider = screen.getByRole("slider", { name: "Recording volume" }) as HTMLInputElement;
    expect(volSlider.value).toBe("1");
    fireEvent.change(volSlider, { target: { value: "0.4" } });
    expect(window.localStorage.getItem("tina.web.audioPlayer.volume")).toBe("0.4");
    fireEvent.change(volSlider, { target: { value: "0" } });
    expect(screen.getByRole("button", { name: "Unmute recording" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Unmute recording" }));
    expect(volSlider.value).toBe("0.4");

    // Balanced wings: Speed + Mute/Volume live in player-left; center transport has strictly 3 symmetrical buttons with 10s icons
    const leftWing = screen.getByTestId("player-left");
    expect(leftWing.contains(screen.getByRole("button", { name: "Playback speed 1.5x" }))).toBe(true);
    expect(leftWing.contains(screen.getByRole("button", { name: "Mute recording" }))).toBe(true);
    expect(leftWing.contains(volSlider)).toBe(true);

    // Chapter ticks distinguish unplayed vs played segments cleanly
    const ticks = container.querySelectorAll('[class*="chapterTick"]');
    expect(ticks.length).toBe(2);

    // Full-width inline scrub bar sits directly above the centered 3-button transport row
    const timeline = screen.getByTestId("player-timeline");
    const transport = screen.getByTestId("player-transport");
    expect(timeline.compareDocumentPosition(transport) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(timeline.querySelector('[class*="trackInline"]')).toBeTruthy();
    expect(transport.querySelectorAll("button").length).toBe(3);
    expect(transport.querySelector('button[aria-label="Rewind 10 seconds"] svg rect')).toBeTruthy();
    expect(transport.querySelector('button[aria-label="Forward 10 seconds"] svg rect')).toBeTruthy();
    expect(container.querySelector('[class*="playerLiveDot"]')).toBeNull();
  });

  it("renders Copy transcript button inside MeetingSidePanel Transcript header", () => {
    const onCopyTranscript = vi.fn();
    render(
      <MeetingSidePanel
        meetingId="42"
        firstName="Quang"
        meetingsOnly={false}
        sideTab="transcript"
        onSideTabChange={() => {}}
        lines={[{ id: "seg-1", t: "00:00", speaker: "Lan", text: "Hello", tsMs: 0, completed: true }]}
        processedNotes={[]}
        voiceReplies={[]}
        meetingStartMs={0}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={() => {}}
        speakerFilter=""
        trackerFilter=""
        onClearSpeaker={() => {}}
        onClearTracker={() => {}}
        playableSegmentIds={new Set()}
        activeSegmentId={null}
        copiedTranscript={false}
        onCopyTranscript={onCopyTranscript}
        pendingPrompt={null}
        onConsumePendingPrompt={() => {}}
      />,
    );

    const copyBtn = screen.getByRole("button", { name: "Copy transcript" });
    fireEvent.click(copyBtn);
    expect(onCopyTranscript).toHaveBeenCalledTimes(1);
  });

  it("renders accurate multi-range buffered segments without bogus 0%-anchored bar", () => {
    const { container } = render(
      <ScrubBarContainer
        duration={100}
        value={55}
        bufferedRanges={[
          { startPct: 42, endPct: 68 },
          { startPct: 80, endPct: 95 },
        ]}
        ariaLabel="Multi-range scrub"
      >
        <ScrubBarTrack variant="inline">
          <ScrubBarProgress />
          <ScrubBarThumb alwaysVisible />
        </ScrubBarTrack>
      </ScrubBarContainer>,
    );

    const buffered = Array.from(container.querySelectorAll<HTMLElement>("[data-buffered-range]"));
    expect(buffered).toHaveLength(2);
    expect(buffered[0].style.left).toBe("42%");
    expect(buffered[0].style.width).toBe("26%");
    expect(buffered[1].style.left).toBe("80%");
    expect(buffered[1].style.width).toBe("15%");
  });

  it("hides TranscriptViewerToolbar when meeting has no audio and renders crisp TranscriptViewerWords when paused", () => {
    const clock = makeClock(10);
    render(
      <TranscriptViewerContainer
        hasAudio={false}
        durationSec={0}
        isPlaying={false}
        activeSegmentId={null}
        playbackClock={clock}
        segmentCues={[]}
      >
        <TranscriptViewerToolbar />
        <TranscriptViewerWords
          text="Plain crisp prose when paused."
          textClassName="sample"
          rowStartSec={0}
          rowDurationSec={10}
          isPlaying={false}
          playbackClock={clock}
          highlighted={false}
        />
      </TranscriptViewerContainer>,
    );
    expect(screen.queryByTestId("transcript-viewer-toolbar")).toBeNull();
    expect(screen.getByText("Plain crisp prose when paused.")).toBeTruthy();
  });
});
