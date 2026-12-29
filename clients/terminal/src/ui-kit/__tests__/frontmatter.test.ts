import { describe, expect, it } from "vitest";
import {
  formatYamlDisplayValue,
  parseFrontmatterDocument,
  parseYamlFrontmatter,
  patchYamlFrontmatterField,
  splitFrontmatter,
  yamlAsLowerMap,
  yamlAsLowerMapList,
  yamlAsString,
  yamlAsStringList,
} from "../frontmatter";
import { extractFrontmatterTitles } from "../docLinks";
import { parseDocumentClean } from "../../web/knowledgeFriendly";
import { buildWorkspaceGraph } from "../../surfaces/workspaceGraphModel";
import { isExampleNote, stripYamlFrontmatter } from "../../surfaces/briefNote";

describe("Unified YAML 1.2 frontmatter engine", () => {
  it("handles UTF-8 BOM, CRLF, empty frontmatter, and `...` closing delimiters cleanly", () => {
    const bomDotEnd = "\uFEFF---\r\ntitle: Bom Doc\r\nexample: true # seeded\r\n...\r\n\r\n# Body\r\n";
    const env = splitFrontmatter(bomDotEnd);
    expect(env.hasFrontmatter).toBe(true);
    expect(env.bom).toBe("\uFEFF");
    expect(env.eol).toBe("\r\n");
    expect(env.closingMarker).toBe("...");
    expect(env.body).toBe("\r\n# Body\r\n");

    expect(isExampleNote(bomDotEnd)).toBe(true);
    expect(stripYamlFrontmatter(bomDotEnd)).toBe("# Body\r\n");

    const emptyFm = "---\n---\n\nJust body";
    const emptyParsed = parseFrontmatterDocument(emptyFm);
    expect(emptyParsed.hasFrontmatter).toBe(true);
    expect(emptyParsed.fields).toEqual([]);
    expect(emptyParsed.body).toBe("\nJust body");
  });

  it("parses PyYAML wrapped double-quoted Vietnamese escapes, single-quoted multiline, and literal/folded block scalars", () => {
    const raw = [
      "---",
      'title: "C\\u1EADp nh\\u1EADt v\\xE0 ki\\u1EC3m tra \\',
      '  tri\\u1EC3n khai Floci"',
      "subtitle: 'It''s line one",
      "  line two'",
      "plain_wrap: First part",
      "  second part",
      "summary: >-",
      "  Smart city AI",
      "  architecture overview.",
      "",
      "  Second paragraph.",
      "notes: |",
      "  Line A",
      "",
      "  Line B",
      "indented_code: |2",
      "    keep two leading spaces",
      "folded_clip: >",
      "  Alpha",
      "  beta",
      "---",
      "",
      "Body text.",
    ].join("\n");

    const parsed = parseFrontmatterDocument(raw);
    expect(yamlAsString(parsed.dataLower.title)).toBe("Cập nhật và kiểm tra triển khai Floci");
    expect(yamlAsString(parsed.dataLower.subtitle)).toBe("It's line one line two");
    expect(yamlAsString(parsed.dataLower.plain_wrap)).toBe("First part second part");
    expect(yamlAsString(parsed.dataLower.summary)).toBe("Smart city AI architecture overview.\nSecond paragraph.");
    expect(yamlAsString(parsed.dataLower.notes)).toBe("Line A\n\nLine B\n");
    expect(yamlAsString(parsed.dataLower.indented_code)).toBe("  keep two leading spaces\n");
    expect(yamlAsString(parsed.dataLower.folded_clip)).toBe("Alpha beta\n");

    // KnowledgeView's parseDocumentClean now decodes PyYAML wrapped titles directly too
    const cleanDoc = parseDocumentClean(raw, "notes/floci.md");
    expect(cleanDoc.displayTitle).toBe("Cập nhật và kiểm tra triển khai Floci");
  });

  it("parses multiline flow collections, PyYAML column-0 sequences, URLs in lists, nested maps, and quoted vs unquoted null", () => {
    const fm = [
      'id: "project/smart-city"',
      "type: project",
      "tags: [",
      '  "ai, ml",',
      '  "Vi\\u1EC7t Nam",',
      "]",
      "links:",
      "- https://example.com/docs",
      "- http://localhost:23000/test",
      "generated:",
      "  by: tina-agent/0.12",
      '  at: "null"',
      "  x-meta:",
      '    at: "2020-01-01T00:00:00Z"',
      "stale_after: null # none",
      "verified:",
      "- by: human:7",
      '  at: "2026-06-25T10:00:00Z"',
      "  x-audit:",
      "    by: process:override",
    ].join("\n");

    const parsed = parseYamlFrontmatter(fm);
    expect(yamlAsStringList(parsed.dataLower.tags)).toEqual(["ai, ml", "Việt Nam"]);
    expect(yamlAsStringList(parsed.dataLower.links)).toEqual([
      "https://example.com/docs",
      "http://localhost:23000/test",
    ]);

    const gen = yamlAsLowerMap(parsed.dataLower.generated);
    expect(gen?.by).toBe("tina-agent/0.12");
    // Quoted "null" stays string "null" while unquoted null is JS null
    expect(gen?.at).toBe("null");
    expect(parsed.dataLower.stale_after).toBeNull();

    const verified = yamlAsLowerMapList(parsed.dataLower.verified);
    expect(verified).toHaveLength(1);
    expect(verified[0].by).toBe("human:7");
    expect(yamlAsLowerMap(verified[0]["x-audit"])?.by).toBe("process:override");
    expect(formatYamlDisplayValue(parsed.dataLower.tags)).toBe("[ai, ml, Việt Nam]");
  });

  it("patches multiline block scalars with blank lines and column-0 sequences losslessly without leaving orphan lines", () => {
    const raw = [
      "\uFEFF---",
      "# Leading comment preserved",
      "id: note/1",
      "title: |-",
      "  Old line 1",
      "",
      "  Old line 2",
      "tags:",
      "- old-a",
      "- old-b",
      "status: draft # inline comment stays",
      "...",
      "",
      "# Body",
    ].join("\r\n");

    const updatedTitle = patchYamlFrontmatterField(raw, "title", "New clean title");
    expect(updatedTitle.startsWith("\uFEFF---\r\n")).toBe(true);
    expect(updatedTitle).toContain("# Leading comment preserved\r\n");
    expect(updatedTitle).toContain("title: New clean title\r\n");
    expect(updatedTitle).not.toContain("Old line 1");
    expect(updatedTitle).not.toContain("Old line 2");
    expect(updatedTitle).toContain("status: draft # inline comment stays\r\n...\r\n\r\n# Body");

    const removedTags = patchYamlFrontmatterField(updatedTitle, "tags", "");
    expect(removedTags).not.toContain("old-a");
    expect(removedTags).not.toContain("old-b");
    expect(removedTags).toContain("id: note/1\r\n");
  });

  it("prevents OKF nested sources.id from clobbering top-level entity id in WorkspaceGraph and decodes aliases in docLinks", () => {
    const doc = [
      "---",
      "id: decision/adopt-okf",
      "type: decision",
      'title: "Quy\\u1EBFt \\u0111\\u1ECBnh \\',
      '  OKF v0.3"',
      "aliases:",
      '- "OKF, v0.3"',
      "- Adopt OKF",
      "sources:",
      "- id: mtg-101-abcdef12",
      "  resource: /meetings/101",
      "---",
      "",
      "Body text.",
    ].join("\n");

    expect(extractFrontmatterTitles(doc)).toEqual(["Quyết định OKF v0.3", "OKF, v0.3", "Adopt OKF"]);
    const graph = buildWorkspaceGraph([{ path: "kg/entities/decision/adopt-okf.md", content: doc }]);
    expect(graph.nodes).toEqual([
      {
        path: "kg/entities/decision/adopt-okf.md",
        id: "decision/adopt-okf",
        title: "Quyết định OKF v0.3",
        type: "decision",
      },
    ]);
  });

  it("blocks prototype hijack keys (__proto__, constructor, prototype) in block and flow maps", () => {
    const raw = [
      "---",
      "__proto__:",
      "  admin: true",
      "constructor:",
      "  polluted: yes",
      "role: user",
      "meta: { \"__proto__\": { hacked: true }, prototype: bad, ok: yes }",
      "---",
      "",
      "Body.",
    ].join("\n");

    const parsed = parseFrontmatterDocument(raw);
    expect(Object.getPrototypeOf(parsed.data)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(parsed.dataLower)).toBe(Object.prototype);
    expect((parsed.data as Record<string, unknown>).admin).toBeUndefined();
    expect((parsed.dataLower as Record<string, unknown>).admin).toBeUndefined();
    expect(parsed.dataLower.role).toBe("user");
    expect(({} as Record<string, unknown>).admin).toBeUndefined();

    const meta = yamlAsLowerMap(parsed.dataLower.meta);
    expect(meta && Object.getPrototypeOf(meta)).toBe(Object.prototype);
    expect(meta?.hacked).toBeUndefined();
    expect(meta?.prototype).toBeUndefined();
    expect(meta?.ok).toBe("yes");
  });

  it("fails closed on unclosed or trailing-junk flow collections without swallowing following keys or truncating [WIP] titles", () => {
    const raw = [
      "---",
      "title: [WIP] Sprint Plan",
      "tags: [a, b",
      "status: deprecated",
      'generated: { by: "human:7", at: "2026-06-25T10:00:00Z"',
      'verified: [{ by: "human:7", at: "2026-06-25T10:00:00Z" }] extra',
      "---",
      "",
      "Body.",
    ].join("\n");

    const parsed = parseFrontmatterDocument(raw);
    expect(parsed.dataLower.title).toBe("[WIP] Sprint Plan");
    expect(parsed.dataLower.status).toBe("deprecated");
    expect(typeof parsed.dataLower.tags).toBe("string");
    expect(typeof parsed.dataLower.generated).toBe("string");
    expect(typeof parsed.dataLower.verified).toBe("string");
    expect(yamlAsLowerMapList(parsed.dataLower.verified)).toEqual([]);
  });

  it("computes continuation column width properly when a sequence dash is followed by a tab", () => {
    const fm = [
      "verified:",
      "-\tby: human:7",
      '   at: "2026-06-25T10:00:00Z"',
    ].join("\n");
    const parsed = parseYamlFrontmatter(fm);
    const items = yamlAsLowerMapList(parsed.dataLower.verified);
    expect(items).toEqual([{ by: "human:7", at: "2026-06-25T10:00:00Z" }]);
  });
});
