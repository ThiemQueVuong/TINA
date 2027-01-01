import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScrollArea } from "../ScrollArea";

function setMetrics(
  el: HTMLElement,
  metrics: Partial<{
    clientHeight: number;
    scrollHeight: number;
    clientWidth: number;
    scrollWidth: number;
    offsetHeight: number;
    offsetWidth: number;
  }>,
) {
  for (const [k, v] of Object.entries(metrics)) {
    Object.defineProperty(el, k, { configurable: true, value: v });
  }
}

describe("ScrollArea (Affect UI scroll-area-clean)", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("sets data-scroll-y, tabIndex=0, thumb geometry, and fades data-scrolling after idle", () => {
    vi.useFakeTimers();
    const onScroll = vi.fn();
    let capturedViewport: HTMLDivElement | null = null;

    const { container } = render(
      <ScrollArea
        orientation="vertical"
        fade
        aria-label="Scrollable feed"
        viewportRef={(el) => {
          capturedViewport = el;
        }}
        overlaySlot={<div data-testid="overlay-slot" />}
        onScroll={onScroll}
      >
        <div>Long content</div>
      </ScrollArea>,
    );

    const root = container.querySelector<HTMLDivElement>(".ui-sac")!;
    const viewport = container.querySelector<HTMLDivElement>(".ui-sac__viewport")!;
    const barY = container.querySelector<HTMLDivElement>('.ui-sac__bar[data-axis="y"]')!;
    const thumbY = barY.querySelector<HTMLDivElement>(".ui-sac__thumb")!;

    expect(capturedViewport).toBe(viewport);
    expect(container.querySelector('[data-testid="overlay-slot"]')).toBeTruthy();
    expect(viewport.getAttribute("role")).toBe("region");
    expect(viewport.getAttribute("aria-label")).toBe("Scrollable feed");
    // Before overflow metrics, it should not be a Tab stop.
    expect(viewport.getAttribute("tabindex")).toBeNull();

    // Simulate vertical overflow and a scroll event.
    setMetrics(viewport, { clientHeight: 200, scrollHeight: 800, clientWidth: 300, scrollWidth: 300 });
    setMetrics(barY, { clientHeight: 196, offsetHeight: 196 });
    viewport.scrollTop = 120;

    act(() => {
      fireEvent.scroll(viewport);
    });

    expect(onScroll).toHaveBeenCalledTimes(1);
    expect(root.hasAttribute("data-scroll-y")).toBe(true);
    expect(root.hasAttribute("data-scroll-x")).toBe(false);
    expect(root.hasAttribute("data-scrolling")).toBe(true);
    expect(viewport.getAttribute("tabindex")).toBe("0");
    // Thumb height = round(196 * 200 / 800) = 49px
    expect(thumbY.style.height).toBe("49px");
    expect(thumbY.style.transform).toContain("translate3d(0,");

    act(() => {
      vi.advanceTimersByTime(850);
    });
    expect(root.hasAttribute("data-scrolling")).toBe(false);
  });

  it("supports horizontal dragging on the overlay thumb for 2D/horizontal scrollbars", () => {
    const { container } = render(
      <ScrollArea orientation="both" viewportProps={{ "data-testid": "okf-vp" }}>
        <div>Wide table</div>
      </ScrollArea>,
    );

    const root = container.querySelector<HTMLDivElement>(".ui-sac")!;
    const viewport = container.querySelector<HTMLDivElement>('[data-testid="okf-vp"]')!;
    const barX = container.querySelector<HTMLDivElement>('.ui-sac__bar[data-axis="x"]')!;
    const thumbX = barX.querySelector<HTMLDivElement>(".ui-sac__thumb")!;

    setMetrics(viewport, { clientHeight: 200, scrollHeight: 200, clientWidth: 400, scrollWidth: 1200 });
    setMetrics(barX, { clientWidth: 400, offsetWidth: 400 });
    barX.getBoundingClientRect = () =>
      ({ width: 400, height: 10, top: 0, left: 0, right: 400, bottom: 10, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    act(() => {
      fireEvent.scroll(viewport);
    });

    expect(root.hasAttribute("data-scroll-x")).toBe(true);
    expect(thumbX.style.width).toBe("133px");
    setMetrics(thumbX, { offsetWidth: 133 });

    fireEvent.pointerDown(thumbX, { button: 0, clientX: 50, pointerId: 1 });
    expect(root.hasAttribute("data-dragging")).toBe(true);

    fireEvent.pointerMove(thumbX, { clientX: 150, pointerId: 1 });
    expect(viewport.scrollLeft).toBeGreaterThan(250);

    fireEvent.pointerUp(thumbX, { pointerId: 1 });
    expect(root.hasAttribute("data-dragging")).toBe(false);
  });
});
