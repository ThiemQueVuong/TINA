// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsrFlywheelPanel } from "../AsrFlywheelPanel";

describe("AsrFlywheelPanel", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders candidates with safety badges, promotes passing rule, dispatches glossary sync, and supports undo", async () => {
    let promoted = false;
    const glossaryEvents: Event[] = [];
    const onGlossary = (ev: Event) => glossaryEvents.push(ev);
    window.addEventListener("tina:glossary-updated", onGlossary);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/meetings")) {
        return new Response(
          JSON.stringify({
            meetings: [{ id: 10, platform: "teams", title: "Weekly Sync" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/asr-flywheel/status") {
        return new Response(
          JSON.stringify({
            version: promoted ? 1 : 0,
            candidates: promoted
              ? []
              : [
                  {
                    id: "asr-k8s",
                    heard: "kê tám ét",
                    canonical: "K8s",
                    status: "candidate",
                    occurrences: 3,
                    meeting_ids: [10, 12],
                    samples: [
                      {
                        meeting_id: 10,
                        segment_id: "s1",
                        raw_text: "Kiểm tra kê tám ét nhé",
                        corrected_text: "Kiểm tra K8s nhé",
                      },
                    ],
                    kenlm_tokens: ["k8s"],
                    last_eval: {
                      passed: true,
                      metrics: { wer_before_pct: 25.0, wer_after_pct: 0.0, wer_delta_pct: -25.0, regressions: 0 },
                    },
                  },
                  {
                    id: "asr-bad",
                    heard: "công tác",
                    canonical: "tóm tắt",
                    status: "candidate",
                    occurrences: 1,
                    meeting_ids: [10],
                    samples: [],
                    kenlm_tokens: [],
                    last_eval: {
                      passed: false,
                      block_reasons: ["holdout_regression:công tác->tóm tắt(1)"],
                      metrics: { regressions: 1, holdouts_tested: 12 },
                    },
                  },
                ],
            promoted: promoted
              ? [
                  {
                    id: "asr-k8s",
                    heard: "kê tám ét",
                    canonical: "K8s",
                    status: "promoted",
                    occurrences: 3,
                    meeting_ids: [10, 12],
                    samples: [],
                    kenlm_tokens: ["k8s"],
                    last_eval: {
                      passed: true,
                      sha256_receipt: "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
                      metrics: { wer_before_pct: 25.0, wer_after_pct: 0.0, wer_delta_pct: -25.0, regressions: 0 },
                    },
                  },
                ]
              : [],
            summary: {
              promoted_count: promoted ? 1 : 0,
              candidate_count: promoted ? 0 : 2,
              kenlm_tokens: promoted ? ["k8s"] : [],
              kenlm_token_count: promoted ? 1 : 0,
              last_wer_delta_pct: promoted ? -25.0 : null,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/asr-flywheel/promote" && init?.method === "POST") {
        promoted = true;
        return new Response(
          JSON.stringify({
            version: 1,
            promoted: [{ id: "asr-k8s", heard: "kê tám ét", canonical: "K8s", status: "promoted" }],
            evaluation: { metrics: { wer_before_pct: 25.0, wer_after_pct: 0.0, wer_delta_pct: -25.0, regressions: 0 } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/asr-flywheel/rules/asr-k8s/rollback" && init?.method === "POST") {
        promoted = false;
        return new Response(JSON.stringify({ version: 2, rule: { id: "asr-k8s", status: "rolled_back" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      render(<AsrFlywheelPanel />);
      await waitFor(() => expect(screen.getByText("K8s")).toBeTruthy());

      // Passing rule can be promoted; blocked rule's approve button is disabled.
      const approveBtns = screen.getAllByRole("button", { name: "Approve & Activate" }) as HTMLButtonElement[];
      expect(approveBtns.length).toBe(2);
      expect(approveBtns[0].disabled).toBe(false);
      expect(approveBtns[1].disabled).toBe(true);
      expect(screen.getByText("Safe to activate")).toBeTruthy();
      expect(screen.getByText("Blocked by safety check")).toBeTruthy();

      fireEvent.click(approveBtns[0]);
      await waitFor(() => expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy());
      expect(glossaryEvents.length).toBe(1);
      expect(screen.getByText(/SHA-256 abcdef123456/)).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      await waitFor(() => expect(glossaryEvents.length).toBe(2));
    } finally {
      window.removeEventListener("tina:glossary-updated", onGlossary);
    }
  });

  it("supports quick manual fix activation and 1-click scanning of recent meetings", async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, body });

      if (url.startsWith("/api/meetings")) {
        return Response.json({
          meetings: [
            { id: 31, platform: "teams", title: "Product Review" },
            { id: 30, platform: "google_meet", title: "Sprint Sync" },
          ],
        });
      }
      if (url === "/api/asr-flywheel/status") {
        return Response.json({
          version: 0,
          candidates: [],
          promoted: [],
          summary: { promoted_count: 0, candidate_count: 0, kenlm_token_count: 0 },
        });
      }
      if (url === "/api/asr-flywheel/promote" && init?.method === "POST") {
        return Response.json({
          version: 1,
          promoted: [{ id: "asr-tina", heard: "ti na", canonical: "TINA", status: "promoted" }],
          evaluation: { metrics: { holdouts_tested: 12, regressions: 0 } },
        });
      }
      if (url === "/api/asr-flywheel/harvest" && init?.method === "POST") {
        return Response.json({
          meeting_ids: [31, 30],
          candidates: [{ id: "asr-1" }],
        });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<AsrFlywheelPanel />);
    await screen.findByRole("button", { name: "Scan meetings" });

    fireEvent.change(screen.getByLabelText("Misheard phrase"), { target: { value: "ti na" } });
    fireEvent.change(screen.getByLabelText("Correct term"), { target: { value: "TINA" } });
    fireEvent.click(screen.getByRole("button", { name: "Test & Activate" }));

    await waitFor(() =>
      expect(calls).toContainEqual({
        url: "/api/asr-flywheel/promote",
        body: { heard: "ti na", canonical: "TINA" },
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Scan meetings" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        url: "/api/asr-flywheel/harvest",
        body: { meeting_ids: [31, 30] },
      }),
    );
  });

  it("chunks bulk approve-all-safe requests into batches of at most 32 rule_ids", async () => {
    const batches: string[][] = [];
    const manyCandidates = Array.from({ length: 35 }, (_, idx) => ({
      id: `asr-${idx + 1}`,
      heard: `heard ${idx + 1}`,
      canonical: `Canon${idx + 1}`,
      status: "candidate",
      occurrences: 2,
      meeting_ids: [31],
      samples: [],
      kenlm_tokens: [`canon${idx + 1}`],
      last_eval: { passed: true, metrics: { wer_delta_pct: -0.5, regressions: 0 } },
    }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("/api/meetings")) return Response.json({ meetings: [] });
        if (url === "/api/asr-flywheel/status") {
          return Response.json({
            version: 1,
            candidates: manyCandidates,
            promoted: [],
            summary: { promoted_count: 0, candidate_count: manyCandidates.length, kenlm_token_count: 0 },
          });
        }
        if (url === "/api/asr-flywheel/promote" && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body)) as { rule_ids: string[] };
          batches.push(parsed.rule_ids);
          return Response.json({
            version: 2,
            promoted: [],
            evaluation: { metrics: { wer_delta_pct: -0.5, regressions: 0 } },
          });
        }
        return new Response("not found", { status: 404 });
      }),
    );

    render(<AsrFlywheelPanel />);
    const approveBtn = await screen.findByRole("button", { name: /Approve all safe \(35\)/i });
    fireEvent.click(approveBtn);

    await waitFor(() => expect(batches.length).toBe(2));
    expect(batches[0].length).toBe(32);
    expect(batches[1].length).toBe(3);
  });
});
