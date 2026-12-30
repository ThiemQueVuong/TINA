import { describe, it, expect, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import GenUiGalleryPage from "../genui-gallery/page";

afterEach(() => {
  cleanup();
});

describe("/genui-gallery", () => {
  it("scopes under .tina-web, switches 4 theme presets in memory, restores prior attributes on unmount, filters sections, and intercepts navigation chips", () => {
    const html = document.documentElement;
    html.setAttribute("data-theme", "light");
    html.setAttribute("data-ui-theme", "default");

    const { container, unmount } = render(<GenUiGalleryPage />);
    expect(container.querySelector(".tina-web")).toBeTruthy();
    expect(html.getAttribute("data-theme")).toBe("dark");
    expect(html.getAttribute("data-ui-theme")).toBe("default");

    // Switch to Tết Light preset
    fireEvent.click(screen.getByRole("button", { name: "Tết Light" }));
    expect(html.getAttribute("data-theme")).toBe("light");
    expect(html.getAttribute("data-ui-theme")).toBe("tet-2027");

    // Click inline meeting tag -> intercepted and logged in status bar
    fireEvent.click(screen.getByRole("button", { name: "Open Sprint Sync (04:12)" }));
    expect(screen.getByTestId("gallery-event-log").textContent).toContain('open-meeting {"meetingId":"122","seekMs":252000,"autoPlay":true}');

    // Filter to Viz only -> Inline section hides while Viz stays visible
    fireEvent.click(screen.getByRole("button", { name: "Viz" }));
    expect(screen.queryByRole("heading", { name: "Inline Semantic Tags" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Visualization Cards" })).toBeTruthy();

    // Unmount restores original document theme attributes
    unmount();
    expect(html.getAttribute("data-theme")).toBe("light");
    expect(html.getAttribute("data-ui-theme")).toBe("default");
  });
});
