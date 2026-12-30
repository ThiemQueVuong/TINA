import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { cleanSessionDisplayTitle } from "../AskTinaView";
import { LucianSessionHighlight } from "../lucian/LucianSessionHighlight";

describe("Ask Tina session sidebar polish", () => {
  afterEach(() => cleanup());

  it("strips Markdown backticks and shortens relative file paths without mangling URLs", () => {
    expect(cleanSessionDisplayTitle("Xóa `notes/research/2026-12-30-f6b1189bc9a0.md` giúp tôi.")).toBe(
      "Xóa 2026-12-30-f6b1189bc9a0.md giúp tôi.",
    );
    expect(cleanSessionDisplayTitle("Check `kg/meetings/weekly-sync.md` summary")).toBe(
      "Check weekly-sync.md summary",
    );
    expect(cleanSessionDisplayTitle("Inspect https://example.com/docs/guide.md now")).toBe(
      "Inspect https://example.com/docs/guide.md now",
    );
  });

  it("applies u417-pl-quiet only when variant='quiet' so Settings rail keeps default style", () => {
    function Harness({ variant }: { variant?: "default" | "quiet" }) {
      const ref = useRef<HTMLDivElement>(null);
      return (
        <div ref={ref}>
          <LucianSessionHighlight containerRef={ref} activeId={null} layoutKey="k" variant={variant} />
        </div>
      );
    }

    const { rerender } = render(<Harness variant="quiet" />);
    expect(screen.getByTestId("lucian-session-highlight").classList.contains("u417-pl-quiet")).toBe(true);

    rerender(<Harness />);
    expect(screen.getByTestId("lucian-session-highlight").classList.contains("u417-pl-quiet")).toBe(false);
  });
});
