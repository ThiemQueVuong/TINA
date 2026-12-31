import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { WordListCard } from "../WordListCard";

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WordListCard", () => {
  it("loads saved terms, adds atomically via POST /terms, preserves draft on error, removes chips, and saves bulk edits", async () => {
    let store = ["TINA", "ECS Fargate"];
    let failNextPost = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/translation-glossary/terms" && init?.method === "POST") {
        if (failNextPost) {
          failNextPost = false;
          return { ok: false, status: 502, json: async () => ({ error: "Temporary error" }) };
        }
        const body = JSON.parse(init.body as string) as { terms: string[] };
        const before = store.length;
        for (const t of body.terms) {
          if (!store.some((s) => s.toLowerCase() === t.toLowerCase())) store = [...store, t];
        }
        return {
          ok: true,
          json: async () => ({ terms: store, max_terms: 64, updated_at: 1700000001, added: store.length - before }),
        };
      }
      expect(url).toBe("/api/translation-glossary");
      if (init?.method === "PUT") {
        const body = JSON.parse(init.body as string) as { terms: string[] };
        store = body.terms;
      }
      return {
        ok: true,
        json: async () => ({ terms: store, max_terms: 64, updated_at: 1700000000 }),
      };
    });

    render(<WordListCard />);
    await screen.findByText("TINA");
    expect(screen.getByText("ECS Fargate")).toBeTruthy();
    expect(screen.getByText("2 / 64")).toBeTruthy();

    // 1-char term gives explicit validation hint without issuing network call
    const input = screen.getByLabelText("Add glossary term") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Add term" }));
    expect(screen.getByText("Enter a term with 2–64 characters.")).toBeTruthy();
    expect(input.value).toBe("x");

    // Failed POST preserves typed draft
    failNextPost = true;
    fireEvent.change(input, { target: { value: "Ti na -> TINA" } });
    fireEvent.click(screen.getByRole("button", { name: "Add term" }));
    await screen.findByText("Temporary error");
    expect(input.value).toBe("Ti na -> TINA");

    // Retry succeeds via atomic POST /terms and clears draft
    fireEvent.click(screen.getByRole("button", { name: "Add term" }));
    await screen.findByText("Ti na -> TINA");
    expect(input.value).toBe("");
    expect(screen.getByText("3 / 64")).toBeTruthy();

    // Remove a chip
    fireEvent.click(screen.getByRole("button", { name: "Remove ECS Fargate" }));
    await waitFor(() => expect(screen.queryByText("ECS Fargate")).toBeNull());
    expect(screen.getByText("2 / 64")).toBeTruthy();

    // Bulk save
    fireEvent.change(screen.getByLabelText("Bulk Word List"), { target: { value: "TINA\nBedrockNova\nMinh Anh" } });
    fireEvent.click(screen.getByRole("button", { name: "Save word list" }));
    await screen.findByText("BedrockNova");
    expect(screen.getByText("Minh Anh")).toBeTruthy();
    expect(screen.getByText("3 / 64")).toBeTruthy();
  });

  it("supports Lucian #029 Enter/comma commit and double-Backspace arm-then-remove", async () => {
    let store = ["TINA", "ECS Fargate"];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/translation-glossary/terms" && init?.method === "POST") {
        const body = JSON.parse(init.body as string) as { terms: string[] };
        const before = store.length;
        for (const t of body.terms) {
          if (!store.some((s) => s.toLowerCase() === t.toLowerCase())) store = [...store, t];
        }
        return {
          ok: true,
          json: async () => ({ terms: store, max_terms: 64, updated_at: 1700000002, added: store.length - before }),
        };
      }
      if (init?.method === "PUT") {
        const body = JSON.parse(init.body as string) as { terms: string[] };
        store = body.terms;
      }
      return {
        ok: true,
        json: async () => ({ terms: store, max_terms: 64, updated_at: 1700000001 }),
      };
    });

    render(<WordListCard />);
    await screen.findByText("ECS Fargate");

    const input = screen.getByLabelText("Add glossary term") as HTMLInputElement;

    // Pressing comma commits the typed term immediately
    fireEvent.change(input, { target: { value: "MeetTina" } });
    fireEvent.keyDown(input, { key: "," });
    await screen.findByText("MeetTina");
    expect(input.value).toBe("");
    expect(screen.getByText("3 / 64")).toBeTruthy();

    // First Backspace on empty input arms the last tag without issuing PUT yet
    fireEvent.keyDown(input, { key: "Backspace" });
    expect(screen.getByText(/Press Backspace again to remove “MeetTina”/)).toBeTruthy();
    const armedChip = screen.getByText("MeetTina").closest('[role="listitem"]');
    expect(armedChip?.className).toContain("armed");

    // Second Backspace removes the armed tag via PUT /api/translation-glossary
    fireEvent.keyDown(input, { key: "Backspace" });
    await waitFor(() => expect(screen.queryByText("MeetTina")).toBeNull());
    expect(screen.getByText("2 / 64")).toBeTruthy();
  });

  it("P1-12: Retry re-runs failed bulk PUT without wiping edits, preserves dirty bulk on chip add, and merges concurrent terms on chip remove", async () => {
    let store = ["TINA", "ECS Fargate"];
    let failFirstPut = true;
    let simulateConcurrentTerm = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/translation-glossary/terms" && init?.method === "POST") {
        const body = JSON.parse(init.body as string) as { terms: string[] };
        for (const t of body.terms) {
          if (!store.some((s) => s.toLowerCase() === t.toLowerCase())) store = [...store, t];
        }
        return { ok: true, json: async () => ({ terms: store, max_terms: 64, added: body.terms.length }) };
      }
      if (init?.method === "PUT") {
        if (failFirstPut) {
          failFirstPut = false;
          return { ok: false, status: 503, json: async () => ({ error: "Save failed" }) };
        }
        const body = JSON.parse(init.body as string) as { terms: string[] };
        store = body.terms;
        return { ok: true, json: async () => ({ terms: store, max_terms: 64 }) };
      }
      if (simulateConcurrentTerm) {
        simulateConcurrentTerm = false;
        if (!store.includes("AddedInOtherTab")) store = [...store, "AddedInOtherTab"];
      }
      return { ok: true, json: async () => ({ terms: store, max_terms: 64 }) };
    });

    render(<WordListCard />);
    await screen.findByText("TINA");

    // 1. Dirty bulk textarea survives adding a single chip via input.
    const bulkArea = screen.getByLabelText("Bulk Word List") as HTMLTextAreaElement;
    fireEvent.change(bulkArea, { target: { value: "TINA\nCustomDraftLine\nx" } });
    const input = screen.getByLabelText("Add glossary term") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "TinyASR" } });
    fireEvent.click(screen.getByRole("button", { name: "Add term" }));
    await screen.findByText("TinyASR");
    expect(bulkArea.value).toBe("TINA\nCustomDraftLine\nx");

    // 2. Failed bulk PUT + clicking Retry preserves bulk text, retries PUT, and reports skipped invalid entry `x`.
    fireEvent.click(screen.getByRole("button", { name: "Save word list" }));
    await screen.findByText("Save failed");
    expect(bulkArea.value).toBe("TINA\nCustomDraftLine\nx");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("CustomDraftLine");
    expect(screen.getByText(/1 duplicate, invalid, or excess entry skipped/)).toBeTruthy();

    // 3. Removing one chip fetches fresh server state first so a term added in another tab is NOT clobbered.
    simulateConcurrentTerm = true;
    fireEvent.click(screen.getByRole("button", { name: "Remove TINA" }));
    await screen.findByText("AddedInOtherTab");
    expect(screen.queryByText("TINA")).toBeNull();
  });

  it("R2 P1-13: locks saving during pre-delete GET and Retry uses latest edited bulkText instead of stale closure", async () => {
    let store = ["TINA", "ECS Fargate"];
    let resolvePreDeleteGet: (() => void) | null = null;
    let failNextPut = true;
    let putPayloads: string[][] = [];
    let getCount = 0;

    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        const body = JSON.parse(init.body as string) as { terms: string[] };
        putPayloads.push(body.terms);
        if (failNextPut) {
          failNextPut = false;
          return { ok: false, status: 503, json: async () => ({ error: "Temporary outage" }) };
        }
        store = body.terms;
        return { ok: true, json: async () => ({ terms: store, max_terms: 64 }) };
      }
      getCount += 1;
      if (getCount === 2) {
        await new Promise<void>((resolve) => { resolvePreDeleteGet = resolve; });
      }
      return { ok: true, json: async () => ({ terms: store, max_terms: 64 }) };
    });

    render(<WordListCard />);
    await screen.findByText("TINA");

    // 1. Trigger a failed bulk PUT, then edit bulkText BEFORE clicking Retry -> Retry must submit the NEW text.
    const bulkArea = screen.getByLabelText("Bulk Word List") as HTMLTextAreaElement;
    fireEvent.change(bulkArea, { target: { value: "OldDraftTerm" } });
    fireEvent.click(screen.getByRole("button", { name: "Save word list" }));
    await screen.findByText("Temporary outage");
    fireEvent.change(bulkArea, { target: { value: "UpdatedTermAfterError\nECS Fargate" } });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("UpdatedTermAfterError");
    expect(putPayloads.at(-1)).toEqual(["UpdatedTermAfterError", "ECS Fargate"]);

    // 2. Clicking Remove acquires saving lock immediately BEFORE pre-delete GET finishes,
    //    so clicking a second Remove button while the first pre-delete GET is in flight is ignored.
    fireEvent.click(screen.getByRole("button", { name: "Remove UpdatedTermAfterError" }));
    await waitFor(() => expect(resolvePreDeleteGet).not.toBeNull());
    const removeSecond = screen.getByRole("button", { name: "Remove ECS Fargate" }) as HTMLButtonElement;
    expect(removeSecond.disabled).toBe(true);
    fireEvent.click(removeSecond);
    resolvePreDeleteGet!();
    await waitFor(() => expect(screen.queryByText("UpdatedTermAfterError")).toBeNull());
    expect(screen.getByRole("button", { name: "Remove ECS Fargate" })).toBeTruthy();
  });
});
