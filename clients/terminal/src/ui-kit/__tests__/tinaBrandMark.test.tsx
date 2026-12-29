// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { applyUiTheme } from "../../app/theme";
import { TinaBrandMark } from "../TinaBrandMark";
import { useLiveFavicon } from "../useLiveFavicon";

function LiveFaviconHarness({ live }: { live: boolean }) {
  useLiveFavicon(live);
  return null;
}

describe("TinaBrandMark (V2 Arched Pro + 4 States + Hover + Live Favicon)", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.setAttribute("data-theme", "dark");
    document.documentElement.setAttribute("data-ui-theme", "default");
    document.head.querySelectorAll('link[rel="icon"], link[rel="shortcut icon"]').forEach((el) => el.remove());
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    document.head.querySelectorAll('link[rel="icon"], link[rel="shortcut icon"]').forEach((el) => el.remove());
  });

  it("renders the V2 Arched Pro 5-bar acoustic wave T mark in idle state by default", () => {
    const { container } = render(<TinaBrandMark size={22} interactive className="tina-web-brand-logo" />);
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("viewBox")).toBe("0 0 64 64");
    expect(svg?.getAttribute("width")).toBe("22");
    expect(svg?.getAttribute("height")).toBe("22");
    expect(svg?.getAttribute("data-brand-mark")).toBe("tina-v2");
    expect(svg?.getAttribute("data-state")).toBe("idle");
    expect(svg?.getAttribute("data-live")).toBe("false");
    expect(svg?.getAttribute("data-animating")).toBe("false");
    // 5 main acoustic wave bars + 5 shadow bars
    expect(svg?.querySelectorAll("rect").length).toBe(10);
  });

  it("supports all 4 semantic states (idle, live, thinking, approval) and pauses cleanly when tab is hidden", () => {
    const { container, rerender } = render(<TinaBrandMark size={22} state="idle" />);
    const getSvg = () => container.querySelector("svg")!;

    expect(getSvg().getAttribute("data-state")).toBe("idle");
    expect(getSvg().getAttribute("data-animating")).toBe("false");

    rerender(<TinaBrandMark size={22} state="live" />);
    expect(getSvg().getAttribute("data-state")).toBe("live");
    expect(getSvg().getAttribute("data-live")).toBe("true");
    expect(getSvg().getAttribute("data-animating")).toBe("true");

    rerender(<TinaBrandMark size={22} state="thinking" />);
    expect(getSvg().getAttribute("data-state")).toBe("thinking");
    expect(getSvg().getAttribute("data-live")).toBe("false");
    expect(getSvg().getAttribute("data-animating")).toBe("true");

    rerender(<TinaBrandMark size={22} state="approval" live />);
    expect(getSvg().getAttribute("data-state")).toBe("approval");
    expect(getSvg().getAttribute("data-live")).toBe("true");
    expect(getSvg().getAttribute("data-animating")).toBe("true");
    // Approval shifts outer gradient accent to warm amber
    expect(getSvg().innerHTML).toContain("#F59E0B");

    // Simulate background tab visibility change
    const desc = Object.getOwnPropertyDescriptor(document, "hidden");
    try {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(getSvg().getAttribute("data-animating")).toBe("false");

      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(getSvg().getAttribute("data-animating")).toBe("true");
    } finally {
      if (desc) Object.defineProperty(document, "hidden", desc);
      else delete (document as unknown as { hidden?: boolean }).hidden;
    }
  });

  it("switches to TetBrandLogo with matching 64x64 V2 geometry while respecting themeAware=false", () => {
    applyUiTheme("tet-2027");
    const { container, rerender } = render(<TinaBrandMark size={24} state="live" />);
    const getSvg = () => container.querySelector("svg")!;
    expect(getSvg().getAttribute("data-brand-mark")).toBe("tet-2027");
    expect(getSvg().getAttribute("viewBox")).toBe("0 0 64 64");
    expect(getSvg().getAttribute("data-state")).toBe("live");
    expect(getSvg().getAttribute("data-animating")).toBe("true");
    expect(getSvg().querySelectorAll("rect").length).toBe(10);

    // Theme picker Default swatch uses themeAware={false} to keep emerald V2 mark
    rerender(<TinaBrandMark size={15} themeAware={false} />);
    expect(getSvg().getAttribute("data-brand-mark")).toBe("tina-v2");
  });

  it("swaps browser tab favicon to /icon-live.svg during live meetings and restores original href when idle or unmounted", () => {
    const link = document.createElement("link");
    link.rel = "icon";
    link.href = "/icon.svg?hash123";
    document.head.appendChild(link);

    const { rerender, unmount } = render(<LiveFaviconHarness live={false} />);
    expect(link.getAttribute("href")).toBe("/icon.svg?hash123");

    rerender(<LiveFaviconHarness live />);
    expect(link.getAttribute("href")).toBe("/icon-live.svg");
    expect(link.getAttribute("data-tina-live-favicon")).toBe("true");

    rerender(<LiveFaviconHarness live={false} />);
    expect(link.getAttribute("href")).toBe("/icon.svg?hash123");
    expect(link.getAttribute("data-tina-live-favicon")).toBeNull();

    // Also restores on unmount if still live
    rerender(<LiveFaviconHarness live />);
    expect(link.getAttribute("href")).toBe("/icon-live.svg");
    unmount();
    expect(link.getAttribute("href")).toBe("/icon.svg?hash123");
  });
});
