/** Tests for the upgraded MdxDoc document reader (syntax-highlighted CodeBlock,
 *  GFM table toolbar, custom task checkboxes, instant preview without "rendering…" flash). */
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { MdxDoc } from "../MdxDoc";

describe("MdxDoc upgraded reader", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders immediate content while compiling instead of a blank 'rendering…' flash", async () => {
    const doc = [
      "## Summary",
      "",
      "- Bullet one",
      "- Bullet two",
      "",
      "- [x] Done **API** task with `config.json`",
      "- [ ] Open task",
      "",
      "| Source | Type |",
      "| --- | --- |",
      "| QĐ 1671 | Gov |",
      "| ICT 2.0 | Doc |",
      "",
      "```ts",
      "const answer = 42;",
      "```",
    ].join("\n");

    const { container } = render(<MdxDoc>{doc}</MdxDoc>);

    // Synchronous first frame renders real content immediately — never "rendering…"
    expect(screen.queryByText("rendering…")).toBeNull();
    expect(screen.getByText("Summary")).toBeTruthy();

    // After async MDX compile completes, data-mdx-compiling clears and rich blocks stay active
    await waitFor(() => {
      expect(container.querySelector("[data-mdx-compiling]")).toBeNull();
    });

    expect(screen.getByTestId("markdown-code-block").getAttribute("data-lang")).toBe("js");
    expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();

    const tableWrap = screen.getByTestId("markdown-table");
    await waitFor(() => {
      expect(tableWrap.textContent).toContain("2 rows · 2 cols");
    });
    expect(screen.getByRole("button", { name: "Copy table as CSV" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy table as Markdown" })).toBeTruthy();

    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes.length).toBe(2);
    expect(checkboxes[0]?.getAttribute("aria-checked")).toBe("true");
    expect(checkboxes[0]?.getAttribute("aria-label")).toBe("Completed task");
    expect(checkboxes[1]?.getAttribute("aria-checked")).toBe("false");
    expect(checkboxes[1]?.getAttribute("aria-label")).toBe("Open task");

    expect(container.querySelector("h2[data-md-heading='2']")).not.toBeNull();
  });

  it("compiles <CardGroup cols={2}>, <Note>, <Steps>, <Tabs> (with tabpanel ARIA), and clickable inline entity paths without fallback", async () => {
    const doc = [
      "<Note>",
      "  Synced from **latest call**. See `kg/entities/person/jane-liu.md`.",
      "</Note>",
      "",
      "<CardGroup cols={2}>",
      '  <Card title="Open tasks" icon="tasks" href="kg/entities/project/alpha.md">Blocked on review.</Card>',
      '  <Card title="Notes" icon="cal" href="kg/entities/meeting/sync.md">Weekly decisions.</Card>',
      "</CardGroup>",
      "",
      "<Tabs>",
      '  <Tab title="Background">Leads platform org.</Tab>',
      '  <Tab title="History">Joined in 2025.</Tab>',
      "</Tabs>",
    ].join("\n");

    const { container } = render(<MdxDoc>{doc}</MdxDoc>);

    await waitFor(() => {
      expect(container.querySelector("[data-mdx-compiling]")).toBeNull();
    });

    // Never fell back to simplified rendering — real MDX components mounted
    expect(screen.queryByText(/simplified rendering/i)).toBeNull();
    expect(screen.getByText("Open tasks")).toBeTruthy();
    expect(screen.getByText("Notes")).toBeTruthy();

    // Tabs expose proper tablist + tab + tabpanel ARIA and keyboard switching
    const tab1 = screen.getByRole("tab", { name: "Background" });
    const tab2 = screen.getByRole("tab", { name: "History" });
    expect(tab1.getAttribute("aria-selected")).toBe("true");
    const panel = screen.getByRole("tabpanel");
    expect(panel.textContent).toContain("Leads platform org.");
    expect(tab1.getAttribute("aria-controls")).toBe(panel.id);

    fireEvent.keyDown(tab1, { key: "ArrowRight" });
    expect(tab2.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel").textContent).toContain("Joined in 2025.");

    // Inline workspace entity path renders as clickable EntityPathChip (role="link") instead of static <code>
    expect(screen.getByRole("link", { name: /jane-liu\.md/i })).toBeTruthy();
  });

  it("still rejects executable JSX expressions inside CardGroup cols={alert(1)}", async () => {
    render(<MdxDoc>{'<CardGroup cols={alert(1)}><Card title="X" /></CardGroup>'}</MdxDoc>);
    expect(await screen.findByText(/simplified rendering \(MDX failed:/i)).toBeTruthy();
    expect(screen.getByText(/expression-valued JSX attributes/i)).toBeTruthy();
  });

  it("falls back loudly with notice when MDX syntax is forbidden (executable JS)", async () => {
    render(<MdxDoc>{"Hello {1 + 1}"}</MdxDoc>);
    expect(await screen.findByText(/simplified rendering \(MDX failed:/i)).toBeTruthy();
    expect(screen.getByText(/executable MDX/i)).toBeTruthy();
  });
});
