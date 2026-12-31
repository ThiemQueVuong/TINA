import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { AgentComposerBeam } from "../AgentComposerBeam";
import { applyTheme, applyUiTheme } from "../../app/theme";

describe("AgentComposerBeam (Option B — state-aware, off when idle)", () => {
  afterEach(() => {
    cleanup();
    applyTheme("dark");
    applyUiTheme("default");
  });

  it("stays completely off while idle and switches style across busy, input, and approval states", () => {
    const { container, rerender } = render(
      <AgentComposerBeam borderRadius={16} mode="idle">
        <form aria-label="Agent chat">
          <textarea aria-label="Prompt" />
        </form>
      </AgentComposerBeam>,
    );

    const beam = screen.getByTestId("agent-composer-beam");
    expect(beam.getAttribute("data-beam")).toBeTruthy();
    expect(beam.getAttribute("data-beam-mode")).toBe("idle");
    expect(beam.hasAttribute("data-active")).toBe(false);
    expect(beam.hasAttribute("data-fading")).toBe(false);
    expect(container.querySelector("style")?.textContent).toContain("overflow: visible;");

    // Busy: full traveling border beam (md, colorful, strength 0.75, 2.4s)
    rerender(
      <AgentComposerBeam borderRadius={16} mode="busy">
        <form aria-label="Agent chat">
          <textarea aria-label="Prompt" />
        </form>
      </AgentComposerBeam>,
    );
    expect(beam.hasAttribute("data-active")).toBe(true);
    expect(beam.getAttribute("data-beam-mode")).toBe("busy");
    expect(beam.getAttribute("data-busy")).toBe("true");
    expect(beam.style.getPropertyValue("--beam-strength")).toBe("0.75");
    expect(container.querySelector("style")?.textContent).toContain("2.4s");

    // Input (voice/upload): subtle bottom traveling line (line, ocean, strength 0.6)
    rerender(
      <AgentComposerBeam borderRadius={16} mode="input">
        <form aria-label="Agent chat">
          <textarea aria-label="Prompt" />
        </form>
      </AgentComposerBeam>,
    );
    expect(beam.hasAttribute("data-active")).toBe(true);
    expect(beam.getAttribute("data-beam-mode")).toBe("input");
    expect(beam.hasAttribute("data-busy")).toBe(false);
    expect(beam.style.getPropertyValue("--beam-strength")).toBe("0.6");
    expect(container.querySelector("style")?.textContent).toContain("beam-travel-");
    expect(container.querySelector("style")?.textContent).toContain("rgb(100, 80, 220)");

    // Approval (HITL): calm breathing pulse-inner with sunset palette (no border-beam double-comma bug)
    rerender(
      <AgentComposerBeam borderRadius={16} mode="approval">
        <form aria-label="Agent chat">
          <textarea aria-label="Prompt" />
        </form>
      </AgentComposerBeam>,
    );
    expect(beam.hasAttribute("data-active")).toBe(true);
    expect(beam.getAttribute("data-beam-mode")).toBe("approval");
    expect(beam.style.getPropertyValue("--beam-strength")).toBe("0.72");
    expect(container.querySelector("style")?.textContent).not.toContain(",,");
    expect(container.querySelector("style")?.textContent).toContain("isolation: isolate");

    // Returning to idle starts smooth fade-out while keeping the approval shape during fade
    rerender(
      <AgentComposerBeam borderRadius={16} mode="idle">
        <form aria-label="Agent chat">
          <textarea aria-label="Prompt" />
        </form>
      </AgentComposerBeam>,
    );
    expect(beam.hasAttribute("data-active")).toBe(false);
    expect(beam.hasAttribute("data-fading")).toBe(true);
    expect(container.querySelector("style")?.textContent).toContain("isolation: isolate");
  });

  it("adapts active busy state to light theme and Tết skin and stays off when active is false", () => {
    applyTheme("light");
    applyUiTheme("tet-2027");

    const { container, rerender } = render(
      <AgentComposerBeam borderRadius={14} mode="busy">
        <div>Composer</div>
      </AgentComposerBeam>,
    );

    const beam = screen.getByTestId("agent-composer-beam");
    expect(beam.hasAttribute("data-active")).toBe(true);
    const css = container.querySelector("style")?.textContent ?? "";
    expect(css).toContain("rgb(255, 80, 50)");
    expect(css).toContain("rgba(0, 0, 0, 0.55)");
    expect(css).not.toContain(",,");

    rerender(
      <AgentComposerBeam borderRadius={14} mode="busy" active={false}>
        <div>Disabled composer</div>
      </AgentComposerBeam>,
    );
    expect(beam.getAttribute("data-beam-mode")).toBe("idle");
    expect(beam.hasAttribute("data-active")).toBe(false);
  });
});
