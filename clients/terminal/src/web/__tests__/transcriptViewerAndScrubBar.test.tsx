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

  it("renders TranscriptViewerToolbar synced to PlaybackClock with speaker hover cue, play/pause, remaining toggle, and spoken/current/unspoken rows in MeetingSidePanel", async () => {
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
    const onSeekVirtual = vi.fn();
    const onTogglePlay = vi.fn();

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
        onSeekVirtualSec={onSeekVirtual}
        onToggleAudioPlay={onTogglePlay}
        pendingPrompt={null}
        onConsumePendingPrompt={() => {}}
      />,
    );

    // Inline TranscriptViewerToolbar renders with play/pause, elapsed/total labels, and live clock sync
    const toolbar = screen.getByTestId("transcript-viewer-toolbar");
    expect(toolbar.textContent).toContain("00:18");
    expect(toolbar.textContent).toContain("01:30");

    // Live clock update reflects immediately inside TranscriptViewerScrubBar
    act(() => clock.set(21));
    expect(toolbar.textContent).toContain("00:21");

    // Play/Pause button dispatches onToggleAudioPlay
    fireEvent.click(screen.getByRole("button", { name: "Pause transcript audio" }));
    expect(onTogglePlay).toHaveBeenCalledTimes(1);

    // Remaining time toggle switches 01:30 -> -01:09
    fireEvent.click(screen.getByRole("button", { name: "Show remaining transcript time" }));
    expect(toolbar.textContent).toContain("-01:09");

    // Hovering inline scrub bar previews timestamp + speaker cue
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
    // 70px / 180px * 90s = 35s -> Quang (starts at 30s)
    fireEvent.pointerMove(wrap, { clientX: 70 });
    const tip = await screen.findByTestId("transcript-scrub-tooltip");
    expect(tip.textContent).toContain("00:35");
    expect(tip.textContent).toContain("Quang");

    // Dragging inline scrub bar seeks virtual time without forcing autoPlay
    fireEvent.pointerDown(wrap, { button: 0, clientX: 70, pointerId: 2 });
    expect(onSeekVirtual).toHaveBeenCalledWith(35);

    // Segment playback states: seg-1 spoken, seg-2 current, seg-3 unspoken
    expect(document.querySelector('[data-segment-id="seg-1"]')?.getAttribute("data-playback-state")).toBe("spoken");
    expect(document.querySelector('[data-segment-id="seg-2"]')?.getAttribute("data-playback-state")).toBe("current");
    expect(document.querySelector('[data-segment-id="seg-3"]')?.getAttribute("data-playback-state")).toBe("unspoken");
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
