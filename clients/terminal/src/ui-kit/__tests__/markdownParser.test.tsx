import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Markdown } from "../Markdown";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Upgraded Markdown CommonMark + GFM parser", () => {
  it("renders headings H1-H6 and strips optional closing ATX hashes", () => {
    const md = [
      "# One #",
      "## Two ##",
      "##### Five",
      "###### Six ######",
    ].join("\n");

    const { container } = render(<Markdown>{md}</Markdown>);
    expect(container.querySelector('h1[data-md-heading="1"]')?.textContent).toBe("One");
    expect(container.querySelector('h2[data-md-heading="2"]')?.textContent).toBe("Two");
    expect(container.querySelector('h5[data-md-heading="5"]')?.textContent).toBe("Five");
    expect(container.querySelector('h6[data-md-heading="6"]')?.textContent).toBe("Six");
  });

  it("recursively parses nested blockquotes, lists/code inside quotes, and GitHub Alert callouts", () => {
    const md = [
      "> Outer paragraph",
      ">",
      "> > Nested quote",
      ">",
      "> - Quoted item 1",
      "> - Quoted item 2",
      "",
      "> [!WARNING]",
      "> Contract expires in **14 days**.",
      "> - Notify legal",
    ].join("\n");

    const { container } = render(<Markdown>{md}</Markdown>);
    const outerQuote = container.querySelector("blockquote");
    expect(outerQuote).toBeTruthy();
    expect(outerQuote?.querySelector("blockquote")?.textContent).toContain("Nested quote");
    expect(outerQuote?.querySelectorAll("ul > li")).toHaveLength(2);

    const alert = container.querySelector('aside[data-alert-kind="warning"]');
    expect(alert).toBeTruthy();
    expect(alert?.textContent).toContain("Warning");
    expect(alert?.querySelector("strong")?.textContent).toBe("14 days");
    expect(alert?.querySelectorAll("ul > li")).toHaveLength(1);
  });

  it("supports + bullets, loose ordered lists without resetting numbering, custom <ol start>, and continuation lines", () => {
    const md = [
      "3. Third step",
      "   continuation detail",
      "",
      "4. Fourth step",
      "",
      "5. Fifth step",
      "",
      "+ Alpha item",
      "+ Beta item",
    ].join("\n");

    const { container } = render(<Markdown>{md}</Markdown>);
    const ols = container.querySelectorAll("ol");
    expect(ols).toHaveLength(1);
    expect(ols[0]?.getAttribute("start")).toBe("3");
    const olItems = ols[0]?.querySelectorAll(":scope > li");
    expect(olItems).toHaveLength(3);
    expect(olItems?.[0]?.textContent).toContain("Third step");
    expect(olItems?.[0]?.textContent).toContain("continuation detail");

    const uls = container.querySelectorAll("ul");
    expect(uls).toHaveLength(1);
    expect(uls[0]?.querySelectorAll("li")).toHaveLength(2);
  });

  it("handles backtick-protected pipes, 1-dash separators, 1-column tables, and inline <br> cells cleanly", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const md = [
      "| Expr | Meaning |",
      "| - | - |",
      "| `a | b` | Union<br>type |",
      "",
      "| SingleCol |",
      "| --- |",
      "| Only cell |",
    ].join("\n");

    const { container } = render(<Markdown>{md}</Markdown>);
    const tables = screen.getAllByTestId("markdown-table");
    expect(tables).toHaveLength(2);

    // Table 1 keeps `a | b` intact in column 1 and renders <br> in column 2
    const firstTableCells = Array.from(tables[0].querySelectorAll("tbody td"));
    expect(firstTableCells).toHaveLength(2);
    expect(firstTableCells[0]?.querySelector("code")?.textContent).toBe("a | b");
    expect(firstTableCells[1]?.querySelector("br")).toBeTruthy();

    fireEvent.click(tables[0].querySelector('button[aria-label="Copy table as CSV"]') as HTMLElement);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText).toHaveBeenLastCalledWith("Expr,Meaning\n`a | b`,Union type");

    // Table 2 parses 1-column table cleanly
    expect(tables[1].textContent).toContain("1 row · 1 col");
    expect(container.querySelectorAll("table")).toHaveLength(2);
  });

  it("handles multi-backtick code spans, ***bold italic***, backslash escapes, autolinks, and safe images", () => {
    const md = [
      "Use `` `a` and `b` `` with ***strong emphasis*** and \\*literal stars\\*.",
      "",
      "Docs: <https://docs.tina.ai/guide> and (https://example.com/a_(b)).",
      "",
      "![Architecture](https://example.com/arch.png)",
      "![Blocked](javascript:alert(1))",
    ].join("\n");

    const { container } = render(<Markdown>{md}</Markdown>);
    expect(container.querySelector("code")?.textContent).toBe("`a` and `b`");
    expect(container.querySelector("strong > em")?.textContent).toBe("strong emphasis");
    expect(container.textContent).toContain("*literal stars*");

    const links = Array.from(container.querySelectorAll("a"));
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "https://docs.tina.ai/guide",
      "https://example.com/a_(b)",
    ]);
    // Outer closing paren + period remain plain text outside the bare URL link
    expect(container.textContent).toContain("(https://example.com/a_(b)).");

    const imgs = container.querySelectorAll("img");
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute("src")).toBe("https://example.com/arch.png");
    expect(imgs[0]?.getAttribute("alt")).toBe("Architecture");
    expect(container.textContent).toContain("Blocked");
  });

  it("never emits nested interactive elements inside link labels", () => {
    const sources = [{ url: "https://cited.example", title: "Cited", host: "cited.example" }];
    const md = [
      "[https://inner.example](https://outer.example)",
      "",
      "[See **[[Acme Corp]]** and [1]](https://docs.example)",
    ].join("\n");

    const { container } = render(<Markdown sources={sources}>{md}</Markdown>);
    const anchors = Array.from(container.querySelectorAll("a"));
    expect(anchors).toHaveLength(2);
    expect(anchors[0]?.getAttribute("href")).toBe("https://outer.example");
    expect(anchors[0]?.querySelector("a, button, [role='link']")).toBeNull();
    expect(anchors[0]?.textContent).toBe("https://inner.example");
    expect(anchors[1]?.getAttribute("href")).toBe("https://docs.example");
    expect(anchors[1]?.querySelector("a, button, [role='link']")).toBeNull();
  });

  it("preserves escaped characters inside bare URLs without truncating them", () => {
    const { container } = render(
      <Markdown>{"Visit https://example.com/foo\\_bar\\. Done."}</Markdown>,
    );
    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://example.com/foo_bar");
    expect(link?.textContent).toBe("https://example.com/foo_bar");
    expect(container.textContent).toContain("Done.");
  });

  it("terminates lists on spaced horizontal rules (- - - / * * *) and respects block math inside list items", () => {
    const md = [
      "- First item",
      "- Second item",
      "- - -",
      "- After rule",
      "",
      "1. Derive",
      "   $$x^2 + 1$$",
      "   Done.",
    ].join("\n");

    const { container } = render(<Markdown enableMath>{md}</Markdown>);
    expect(container.querySelectorAll("hr")).toHaveLength(1);
    expect(container.querySelectorAll("ul")).toHaveLength(2);
    expect(container.querySelectorAll("ul")[0]?.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelectorAll("ul")[1]?.querySelectorAll("li")).toHaveLength(1);
    expect(screen.getByTestId("math-block")).toBeTruthy();
  });

  it("splits table cells cleanly when a literal backslash precedes a pipe (\\\\|)", () => {
    const md = [
      "| Path | Label |",
      "| --- | --- |",
      "| C:\\\\ | Drive |",
      "| a \\| b | Union |",
    ].join("\n");

    const { container } = render(<Markdown>{md}</Markdown>);
    const cells = Array.from(container.querySelectorAll("tbody td")).map((td) => td.textContent);
    expect(cells).toEqual(["C:\\", "Drive", "a | b", "Union"]);
  });
});
