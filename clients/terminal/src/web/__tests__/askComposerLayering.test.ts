import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

function extractRuleZIndex(css: string, selector: string): number {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, "m");
  const match = css.match(pattern);
  if (!match) {
    throw new Error(`Selector not found in tina-web.css: ${selector}`);
  }
  const zMatch = match[1].match(/\bz-index\s*:\s*(\d+)\s*;/);
  if (!zMatch) {
    throw new Error(`z-index declaration missing in rule: ${selector}`);
  }
  return Number.parseInt(zMatch[1], 10);
}

describe("Ask Tina composer popover stacking order", () => {
  const cssPath = resolve(__dirname, "..", "tina-web.css");
  const css = readFileSync(cssPath, "utf8");

  it("layers .tina-web-ask-form above footer fade mask and jump-to-latest pill so scope/mention/slash popovers never clip", () => {
    const fadeZ = extractRuleZIndex(
      css,
      ".tina-web-ask-main:not([data-empty]):not([data-home-panel]) .tina-web-ask-footer::before",
    );
    const scrollDownZ = extractRuleZIndex(css, ".tina-web-ask-scroll-down");
    const formZ = extractRuleZIndex(css, ".tina-web-ask-form");

    expect(formZ).toBeGreaterThan(fadeZ);
    expect(formZ).toBeGreaterThan(scrollDownZ);
  });

  it("keeps .tina-web-ask-footer above topbar yet below session history drawer backdrop", () => {
    const topbarZ = extractRuleZIndex(css, ".tina-web-ask-topbar");
    const footerZ = extractRuleZIndex(css, ".tina-web-ask-footer");
    const backdropZ = extractRuleZIndex(css, ".tina-web-ask-sessions-backdrop");

    expect(footerZ).toBeGreaterThan(topbarZ);
    expect(footerZ).toBeLessThan(backdropZ);
  });
});
