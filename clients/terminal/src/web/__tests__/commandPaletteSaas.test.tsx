import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { WebGlobalSearch } from "../GlobalSearch";
import type { MeetingMock } from "../../surfaces/meetingModel";

function makeMeeting(id: string, platform: string, title: string, when: string): MeetingMock {
  return {
    id,
    native_id: `id-${id}`,
    platform,
    title,
    when,
    status: "past",
    live_status: "completed",
    start_time: new Date().toISOString(),
    participants: [],
    mentioned: [],
    actions: [],
    transcript: [],
    insights: [],
  };
}

describe("WebGlobalSearch SaaS command palette", () => {
  afterEach(() => cleanup());

  it("deduplicates platform prefixes, puts timestamps on the right, caps empty-query meetings to 5, and exposes Tab scope filtering", () => {
    const meetings = [
      makeMeeting("1", "Zoom", "Zoom · 89866783217", "Dec 30, 01:50 PM"),
      makeMeeting("2", "Microsoft Teams", "Microsoft Teams · 9326252912771", "Dec 30, 01:43 PM"),
      makeMeeting("3", "Google Meet", "Google Meet · gnh-kwvq-jcn", "Dec 30, 09:21 AM"),
      makeMeeting("4", "Google Meet", "[Scrum] Sprint Planning", "Dec 28, 04:36 PM"),
      makeMeeting("5", "Google Meet", "Google Meet · nqm-edgq-wxs", "Dec 25, 10:00 PM"),
      makeMeeting("6", "Google Meet", "Google Meet · mzw-hhbo-sxn", "Dec 25, 01:30 AM"),
    ];

    render(
      <WebGlobalSearch
        open
        meetings={meetings}
        meetingsOnly={false}
        canOpenTerminal={false}
        terminalHref="/terminal"
        onClose={vi.fn()}
        onOpenMeeting={vi.fn()}
        onNavigate={vi.fn()}
        onOpenCapture={vi.fn()}
      />,
    );

    const palette = screen.getByTestId("lucian-command-palette");
    // Meeting titles strip duplicated platform prefix and render timestamp cleanly in meta column
    const listbox = within(palette).getByRole("listbox");
    const firstOpt = within(listbox).getAllByRole("option")[0];
    expect(firstOpt.textContent).toContain("89866783217");
    expect(firstOpt.textContent).not.toContain("Zoom ·");
    expect(firstOpt.textContent).toContain("Dec 30, 01:50 PM");

    // Empty-query view caps recent meetings to 5 (with reconciled count) so Commands appear above the fold
    expect(within(listbox).getByText("Recent meetings (5 of 6)")).toBeTruthy();
    expect(within(listbox).getByText("Commands")).toBeTruthy();
    expect(within(palette).getByRole("tab", { name: /All\s*13/i })).toBeTruthy();
    expect(within(listbox).queryByText("mzw-hhbo-sxn")).toBeNull();
    // No fake "Bot" shortcut badge in <kbd>
    expect(within(palette).queryByText("Bot")).toBeNull();
    // Footer shows Open for meeting row and Esc is capitalized
    expect(within(palette).getByText("Esc")).toBeTruthy();
    expect(palette.querySelector(".u046-foot")?.textContent).toContain("Open");

    // Tab cycles scopes cleanly: All -> Meetings (shows 6th meeting) -> Knowledge (empty hint) -> Commands (footer says Run)
    const input = within(palette).getByRole("combobox", { name: "Search query" });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(within(palette).getByRole("tab", { name: /Meetings/i }).getAttribute("aria-selected")).toBe("true");
    expect(within(listbox).getByText("mzw-hhbo-sxn")).toBeTruthy();

    fireEvent.keyDown(input, { key: "Tab" });
    expect(within(palette).getByRole("tab", { name: /Knowledge/i }).getAttribute("aria-selected")).toBe("true");
    expect(within(palette).getByText("Search workspace Knowledge")).toBeTruthy();

    fireEvent.keyDown(input, { key: "Tab" });
    expect(within(palette).getByRole("tab", { name: /Commands/i }).getAttribute("aria-selected")).toBe("true");
    expect(palette.querySelector(".u046-foot")?.textContent).toContain("Run");

    const askOption = within(listbox).getByRole("option", { name: /Ask Tina/i });
    expect(askOption.querySelector('svg[shape-rendering="crispEdges"]')).toBeTruthy();
    expect(askOption.querySelector(".lucide-moon-star")).toBeNull();
  });
});
