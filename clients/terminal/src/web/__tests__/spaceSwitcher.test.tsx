// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LucianSpaceSwitcher,
  type SpaceSwitcherSection,
} from "../lucian/LucianSpaceSwitcher";

afterEach(() => {
  cleanup();
});

function buildSections(spaceCount: number, onSelect: (id: string) => void = vi.fn()): SpaceSwitcherSection[] {
  const spaces = Array.from({ length: spaceCount }, (_, i) => ({
    id: `ws-${i + 1}`,
    label: i === 0 ? "My Space" : `Team Space ${i}`,
    title: i === 0 ? "My Space" : `Team Space ${i} · Owner`,
    active: i === 0,
    tag: i === 0 ? undefined : i === 2 ? "Paused" : "Owner",
    tagTone: i === 0 || i === 2 ? ("default" as const) : ("shared" as const),
    onSelect: () => onSelect(`ws-${i + 1}`),
  }));

  return [
    {
      id: "private",
      title: "Private",
      filterable: true,
      items: spaces.slice(0, 1),
    },
    ...(spaces.length > 1
      ? [
          {
            id: "team",
            title: "Team spaces",
            filterable: true,
            items: spaces.slice(1),
          },
        ]
      : []),
    {
      id: "manage",
      dividerBefore: true,
      items: [
        {
          id: "action:settings",
          label: "Space settings",
          tone: "muted",
          onSelect: () => onSelect("action:settings"),
        },
      ],
    },
    {
      id: "create",
      dividerBefore: true,
      items: [
        {
          id: "action:create",
          label: "Create new space",
          tone: "accent",
          onSelect: () => onSelect("action:create"),
        },
      ],
    },
  ];
}

function Harness({
  spaceCount,
  initialOpen = false,
  onSelect = vi.fn(),
}: {
  spaceCount: number;
  initialOpen?: boolean;
  onSelect?: (id: string) => void;
}) {
  const [open, setOpen] = useState(initialOpen);
  const [activeId, setActiveId] = useState("ws-1");
  const sections = buildSections(spaceCount, (id) => {
    onSelect(id);
    if (id.startsWith("ws-")) {
      setActiveId(id);
      setOpen(false);
    }
  });
  return (
    <LucianSpaceSwitcher
      open={open}
      onOpenChange={setOpen}
      activeId={activeId}
      activeName={activeId === "ws-1" ? "My Space" : activeId}
      activeMeta="Private"
      activeKind="personal"
      sections={sections}
      triggerIcon={<span>★</span>}
    />
  );
}

describe("LucianSpaceSwitcher Gói 3", () => {
  it("hides the inline filter when total filterable spaces < 6 even with action items", () => {
    render(<Harness spaceCount={5} initialOpen />);
    expect(screen.queryByRole("textbox", { name: "Filter spaces" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Space settings" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Create new space" })).toBeTruthy();
  });

  it("shows and auto-focuses the filter when spaces >= 6, filters spaces, keeps actions, and supports Enter/Clear/Escape", () => {
    const onSelect = vi.fn();
    render(<Harness spaceCount={6} onSelect={onSelect} />);

    const trigger = screen.getByRole("button", { name: /Switch space/i });
    fireEvent.click(trigger);

    const input = screen.getByRole("textbox", { name: "Filter spaces" }) as HTMLInputElement;
    expect(document.activeElement).toBe(input);

    // Home/End stay in the input while typing
    fireEvent.keyDown(input, { key: "Home" });
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "End" });
    expect(document.activeElement).toBe(input);

    // Filter narrows spaces while keeping actions visible
    fireEvent.change(input, { target: { value: "space 4" } });
    expect(screen.getByRole("menuitem", { name: /Team Space 4/i })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "My Space" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Space settings" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Create new space" })).toBeTruthy();

    // Empty state + clear button restores focus and list
    fireEvent.change(input, { target: { value: "nonexistent" } });
    expect(screen.getByRole("status").textContent).toContain("No spaces match");
    expect(screen.getByRole("menuitem", { name: "Create new space" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(screen.getByRole("menuitem", { name: "My Space" })).toBeTruthy();

    // Enter selects the first matching space
    fireEvent.change(input, { target: { value: "paused" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("ws-3");

    // Reopen resets query and Escape restores trigger focus
    fireEvent.click(trigger);
    expect((screen.getByRole("textbox", { name: "Filter spaces" }) as HTMLInputElement).value).toBe("");
    fireEvent.keyDown(screen.getByTestId("lucian-space-switcher"), { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
  });

  it("moves focus from filter input into menu items on ArrowDown", () => {
    render(<Harness spaceCount={6} initialOpen />);
    const input = screen.getByRole("textbox", { name: "Filter spaces" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(document.activeElement?.getAttribute("role")).toBe("menuitem");
    expect(document.activeElement?.textContent).toContain("My Space");
  });

  it("uses calm 160ms ease badge animation without rotate bounce or CSS overshoot curve", () => {
    const animateSpy = vi.fn(() => ({ cancel: vi.fn() }));
    const origAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = animateSpy as unknown as typeof HTMLElement.prototype.animate;
    try {
      const onSelect = vi.fn();
      render(<Harness spaceCount={6} initialOpen onSelect={onSelect} />);
      fireEvent.click(screen.getByRole("menuitem", { name: /Team Space 2/i }));
      expect(animateSpy).toHaveBeenCalledTimes(1);
      const [keyframes, timing] = animateSpy.mock.calls[0] as unknown as [
        Keyframe[],
        KeyframeAnimationOptions,
      ];
      expect(JSON.stringify(keyframes)).not.toContain("rotate");
      expect(timing.duration).toBe(160);
      expect(timing.easing).toBe("ease");
    } finally {
      HTMLElement.prototype.animate = origAnimate;
    }

    const css = readFileSync(
      resolve(__dirname, "../lucian/lucian-037.css"),
      "utf-8",
    );
    expect(css).not.toContain("linear(");
    expect(css).not.toContain("--ux-spring");
    expect(css).not.toContain("rotate(-20deg)");
  });
});
