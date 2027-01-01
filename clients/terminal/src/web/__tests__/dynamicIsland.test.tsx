// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebTopBar } from "../TopBar";
import type { MeetingMock } from "../../surfaces/meetingModel";

function makeLiveMeeting(overrides: Partial<MeetingMock> = {}): MeetingMock {
  return {
    id: "m-1",
    title: "Google Meet · jzg-hykf-jts",
    when: "Now",
    status: "live",
    live_status: "active",
    start_time: new Date(Date.now() - 125_000).toISOString(),
    platform: "Google Meet",
    participants: [
      { name: "Quang Thanh", role: "Host", initials: "QT" },
      { name: "Linh", role: "Member", initials: "L" },
    ],
    mentioned: [],
    actions: [],
    transcript: [],
    insights: [],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe("Centered TopBar Dynamic Island (#459 upgrade)", () => {
  it("centers Dynamic Island in TopBar 3-column slot, strips duplicate platform prefix in compact pill, and shows warn state for joining meetings", () => {
    const onOpenMeeting = vi.fn();
    const { rerender } = render(
      <WebTopBar
        title="Home"
        liveMeetings={[makeLiveMeeting()]}
        wsConnected={true}
        onOpenMobileNav={vi.fn()}
        onOpenSearch={vi.fn()}
        onOpenMeeting={onOpenMeeting}
        onOpenCalendarSettings={vi.fn()}
        captureOpen={false}
        onOpenCapture={vi.fn()}
        onCloseCapture={vi.fn()}
      />,
    );

    const header = document.querySelector("header.tina-web-topbar") as HTMLElement;
    expect(header.getAttribute("data-has-live")).toBe("true");
    const center = header.querySelector(".tina-web-topbar-center") as HTMLElement;
    expect(center).toBeTruthy();

    const island = within(center).getByTestId("lucian-dynamic-island");
    expect(island.getAttribute("data-tone")).toBe("live");
    // Compact pill removes redundant "Google Meet · " prefix since the Meet icon is rendered beside it
    expect(island.querySelector(".u459-cp-title")?.textContent).toBe("jzg-hykf-jts");
    expect(island.querySelector(".u459-eq")).toBeTruthy();

    // Joining status switches tone to amber warn and hides fake audio equalizer
    rerender(
      <WebTopBar
        title="Home"
        liveMeetings={[makeLiveMeeting({ live_status: "joining" })]}
        wsConnected={true}
        onOpenMobileNav={vi.fn()}
        onOpenSearch={vi.fn()}
        onOpenMeeting={onOpenMeeting}
        onOpenCalendarSettings={vi.fn()}
        captureOpen={false}
        onOpenCapture={vi.fn()}
        onCloseCapture={vi.fn()}
      />,
    );
    expect(island.getAttribute("data-tone")).toBe("warn");
    expect(island.querySelector(".u459-ct")?.textContent).toBe("Joining");
    expect(island.querySelector(".u459-eq")).toBeNull();
  });

  it("lists multiple live meetings in the expanded centered card and supports 1-click jump & Escape focus return", () => {
    const onOpenMeeting = vi.fn();
    render(
      <WebTopBar
        title="Meetings"
        liveMeetings={[
          makeLiveMeeting({ id: "m-1", title: "Sprint Planning", platform: "Google Meet" }),
          makeLiveMeeting({ id: "m-2", title: "Design Critique", platform: "Zoom", live_status: "awaiting_admission" }),
        ]}
        wsConnected={true}
        onOpenMobileNav={vi.fn()}
        onOpenSearch={vi.fn()}
        onOpenMeeting={onOpenMeeting}
        onOpenCalendarSettings={vi.fn()}
        captureOpen={false}
        onOpenCapture={vi.fn()}
        onCloseCapture={vi.fn()}
      />,
    );

    const island = screen.getByTestId("lucian-dynamic-island");
    expect(island.querySelector(".u459-count")?.textContent).toBe("+1");

    const trigger = screen.getByRole("button", { name: /Live meeting: Sprint Planning/i });
    fireEvent.click(trigger);

    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const details = document.getElementById(trigger.getAttribute("aria-controls")!) as HTMLElement;
    expect(details).toBeTruthy();
    expect(details.textContent).toContain("2 participants");
    expect(details.textContent).toContain("Also live");

    // Clicking another live meeting in "Also live" jumps straight into it
    const otherBtn = within(details).getByRole("button", { name: /Design Critique/i });
    fireEvent.click(otherBtn);
    expect(onOpenMeeting).toHaveBeenCalledWith("m-2");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    // Reopen, cycle to second meeting via pager, then Escape returns focus to trigger
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Next live meeting" }));
    expect(screen.getByRole("button", { name: /Live meeting: Design Critique/i })).toBeTruthy();
    const openBtn = screen.getByRole("button", { name: "Open live meeting" });
    openBtn.focus();
    fireEvent.keyDown(openBtn, { key: "Escape" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });
});
