import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { OPEN_ENTITY_EVENT, OPEN_MEETING_EVENT } from "../../../canvas/actions";
import { Markdown } from "../../../ui-kit/Markdown";
import { ChatMarkdown } from "../ChatMarkdown";
import { openuiToMarkdown } from "../openuiGuard";
import { parseSemanticInlineTag, parseTimestampToSeekMs } from "../inlineEntityTags";

afterEach(() => {
  cleanup();
});

describe("inline semantic tags (<meeting>, <task>, <note>)", () => {
  it("parses valid tags strictly and rejects unsafe paths, bad ids, malformed timestamps, and bad workspaces", () => {
    expect(parseTimestampToSeekMs("04:12")).toBe(252_000);
    expect(parseTimestampToSeekMs("1:02:03")).toBe(3_723_000);
    expect(parseTimestampToSeekMs("04:60")).toBeUndefined();
    expect(parseTimestampToSeekMs("25:00:00")).toBeUndefined();

    expect(parseSemanticInlineTag("meeting", ' id="122" ts="04:12" seg="seg-7" label="Sprint Sync"')).toEqual({
      kind: "meeting",
      meetingId: "122",
      label: "Sprint Sync",
      ts: "04:12",
      seekMs: 252_000,
      segmentId: "seg-7",
    });
    expect(parseSemanticInlineTag("meeting", ' id="0"')).toBeNull();
    expect(parseSemanticInlineTag("meeting", ' id="-5"')).toBeNull();
    expect(parseSemanticInlineTag("meeting", ' id="abc"')).toBeNull();
    expect(parseSemanticInlineTag("meeting", ' id=122')).toBeNull();

    expect(parseSemanticInlineTag("task", ' path="kg/entities/task/ship-api.md" ws="team-alpha" label="Ship API"')).toEqual({
      kind: "task",
      path: "kg/entities/task/ship-api.md",
      workspace: "team-alpha",
      label: "Ship API",
    });
    expect(parseSemanticInlineTag("task", ' path="kg/entities/task/seed-task.md" ws="seed" label="Evaluate worker"')).toEqual({
      kind: "task",
      path: "kg/entities/task/seed-task.md",
      workspace: "seed",
      label: "Evaluate worker",
    });
    expect(parseSemanticInlineTag("note", ' path="notes/q1-plan.md" ws="personal"')).toEqual({
      kind: "note",
      path: "notes/q1-plan.md",
      label: "Q1 Plan",
    });
    expect(parseSemanticInlineTag("note", ' path="../etc/passwd.md"')).toBeNull();
    expect(parseSemanticInlineTag("note", ' path="/abs/secret.md"')).toBeNull();
    expect(parseSemanticInlineTag("note", ' path="_system/identity.md"')).toBeNull();
    expect(parseSemanticInlineTag("task", ' path="notes/a.txt"')).toBeNull();
    expect(parseSemanticInlineTag("task", ' path="kg/entities/task/a.md" ws="123"')).toBeNull();
  });

  it("renders clickable chips in ChatMarkdown and dispatches validated navigation events", () => {
    const meetingEvents: CustomEvent[] = [];
    const entityEvents: CustomEvent[] = [];
    const onMeeting = (e: Event) => meetingEvents.push(e as CustomEvent);
    const onEntity = (e: Event) => entityEvents.push(e as CustomEvent);
    window.addEventListener(OPEN_MEETING_EVENT, onMeeting);
    window.addEventListener(OPEN_ENTITY_EVENT, onEntity);
    try {
      render(
        <ChatMarkdown>
          {
            'Reviewed in <meeting id="122" ts="04:12" label="Sprint Sync" />, tracked by <task path="kg/entities/task/ship-api.md" ws="team-alpha" label="Ship API" /> and <note path="notes/q1-plan.md" label="Q1 Plan" />.'
          }
        </ChatMarkdown>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Open Sprint Sync (04:12)" }));
      expect(meetingEvents).toHaveLength(1);
      expect(meetingEvents[0].detail).toEqual({ meetingId: "122", seekMs: 252_000, autoPlay: true });

      fireEvent.click(screen.getByRole("button", { name: "Open task Ship API (team-alpha)" }));
      fireEvent.click(screen.getByRole("button", { name: "Open note Q1 Plan" }));
      expect(entityEvents).toHaveLength(2);
      expect(entityEvents[0].detail).toEqual({ path: "kg/entities/task/ship-api.md", slug: "team-alpha" });
      expect(entityEvents[1].detail).toEqual({ path: "notes/q1-plan.md" });
    } finally {
      window.removeEventListener(OPEN_MEETING_EVENT, onMeeting);
      window.removeEventListener(OPEN_ENTITY_EVENT, onEntity);
    }
  });

  it("keeps chips inert when allowEntityNavigation=false, never executes inside code/links, and leaves static Markdown untouched", () => {
    const spy = vi.fn();
    window.addEventListener(OPEN_MEETING_EVENT, spy);
    try {
      const { container } = render(
        <ChatMarkdown allowEntityNavigation={false}>
          {
            'Inert <meeting id="5" label="Demo" /> · code `<meeting id="6" label="Code" />` · link [prefix <meeting id="7" label="LinkChip" />](https://example.com) · partial <meeting id="8'
          }
        </ChatMarkdown>,
      );
      expect(screen.queryByRole("button")).toBeNull();
      expect(container.querySelector('[data-inline-tag="meeting"]')?.textContent).toContain("Demo");
      expect(container.querySelector("code")?.textContent).toBe('<meeting id="6" label="Code" />');
      const link = screen.getByRole("link");
      expect(link.querySelector("button")).toBeNull();
      expect(link.textContent).toBe("prefix LinkChip");
      expect(spy).not.toHaveBeenCalled();

      cleanup();
      const { container: staticMd } = render(
        <Markdown>{'Static <meeting id="9" label="IgnoreMe" />'}</Markdown>,
      );
      expect(staticMd.querySelector('[data-inline-tag="meeting"]')).toBeNull();
      expect(screen.queryByRole("button")).toBeNull();
    } finally {
      window.removeEventListener(OPEN_MEETING_EVENT, spy);
    }
  });

  it("works inside tables and lists, and converts tags to readable Markdown in openuiToMarkdown", () => {
    render(
      <ChatMarkdown>
        {[
          '- Follow-up from <meeting id="42" ts="01:05" label="Design Review" />',
          "",
          "| Item | Source |",
          "| --- | --- |",
          '| API | <task path="kg/entities/task/api.md" label="API Task" /> |',
        ].join("\n")}
      </ChatMarkdown>,
    );
    expect(screen.getByRole("button", { name: "Open Design Review (01:05)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open task API Task" })).toBeTruthy();

    const md = openuiToMarkdown(
      [
        'See <meeting id="42" ts="01:05" label="Design Review" /> and <task path="kg/entities/task/api.md" label="API Task" />.',
        'Code: `<meeting id="99" label="Keep" />`',
        "```md",
        '<note path="notes/raw.md" label="KeepRaw" />',
        "```",
      ].join("\n"),
    );
    expect(md).toContain("See Design Review (01:05) and API Task.");
    expect(md).toContain('`<meeting id="99" label="Keep" />`');
    expect(md).toContain('<note path="notes/raw.md" label="KeepRaw" />');
  });

  it("handles line-start inline multi-backtick spans, escaped tags, and strict ws/ts validation", () => {
    const md = openuiToMarkdown(
      [
        '```openui``` is an inline triple-backtick code span.',
        'Next line has <meeting id="42" ts="01:05" label="Sync" /> and <note path="notes/a.md" ws="team-a" label="Doc A" />.',
        'Bad ts <meeting id="42" ts="99:00:00" label="Sync" /> and bad ws <note path="notes/a.md" ws="../evil" label="Evil" />.',
      ].join("\n"),
    );
    expect(md).toContain("Next line has Sync (01:05) and Doc A (team-a).");
    expect(md).toContain("Bad ts Sync and bad ws <note path=\"notes/a.md\" ws=\"../evil\" label=\"Evil\" />.");

    const { container } = render(
      <ChatMarkdown>{'Escaped \\<meeting id="42" label="NoChip" /> and link [see [[<meeting id="42" label="InLink" />]]](https://example.com)'}</ChatMarkdown>,
    );
    expect(container.querySelector('[data-inline-tag="meeting"]')).toBeNull();
    expect(container.querySelector("a button")).toBeNull();
  });
});
