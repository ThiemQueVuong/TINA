import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MeetingGuardSettingsPanel } from "../MeetingGuardSettingsPanel";
import { SettingsView } from "../SettingsView";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

describe("MeetingGuardSettingsPanel & SettingsView integration", () => {
  it("renders Firewall & Decision Drift in SettingsView using LucianSelectListbox and saves default prefs to /api/user/voice", async () => {
    const putCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/user/voice" && method === "GET") {
          return Response.json({
            prepare_new_bots: null,
            speech_voice: "auto",
            pronunciations: {},
            audience_mode: "internal",
            whisper_enabled: false,
            decision_drift_enabled: true,
          });
        }
        if (url === "/api/user/voice" && method === "PUT") {
          const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
          putCalls.push({ url, body });
          return Response.json({
            prepare_new_bots: null,
            speech_voice: "auto",
            pronunciations: {},
            audience_mode: body.audience_mode ?? "internal",
            whisper_enabled: body.whisper_enabled ?? false,
            decision_drift_enabled: body.decision_drift_enabled ?? true,
          });
        }
        if (url.startsWith("/api/meetings")) {
          return Response.json({ meetings: [] });
        }
        if (url === "/api/workspace/decisions") {
          return Response.json({ decisions: [] });
        }
        if (url === "/api/person-settings") {
          return Response.json({ mail_minutes: true, mail_rsvp: true });
        }
        return Response.json({});
      }),
    );

    render(<SettingsView />);
    const navBtn = screen.getByRole("button", { name: /Firewall & Decision Drift/i });
    fireEvent.click(navBtn);

    const modeTrigger = (await screen.findByRole("button", { name: /Default room mode/i })) as HTMLButtonElement;
    await waitFor(() => expect(modeTrigger.disabled).toBe(false));

    fireEvent.click(modeTrigger);
    const externalOption = await screen.findByRole("option", { name: /External — Dual-Channel Firewall/i });
    fireEvent.click(externalOption);

    await waitFor(() =>
      expect(putCalls).toContainEqual({
        url: "/api/user/voice",
        body: { audience_mode: "external", whisper_enabled: true },
      }),
    );

    const driftSwitch = screen.getByRole("switch", { name: "Automatic drift detection" }) as HTMLInputElement;
    await waitFor(() => expect(driftSwitch.disabled).toBe(false));
    fireEvent.click(driftSwitch);
    await waitFor(() =>
      expect(putCalls).toContainEqual({
        url: "/api/user/voice",
        body: { decision_drift_enabled: false },
      }),
    );
  });

  it("edits active live meeting firewall & private documents with LucianSelectListbox and runs on-demand Decision Drift scan", async () => {
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, method, body });

        if (url === "/api/user/voice") {
          return Response.json({
            audience_mode: "internal",
            whisper_enabled: false,
            decision_drift_enabled: true,
          });
        }
        if (url.startsWith("/api/meetings?limit=20")) {
          return Response.json({
            meetings: [
              { id: 29, platform: "teams", title: "Weekly Sync", status: "active" },
            ],
          });
        }
        if (url === "/api/meetings/29/voice-assistant" && method === "GET") {
          return Response.json({
            policy: {
              enabled: true,
              include_transcript: true,
              documents: ["docs/cost-sheet.md"],
              private_documents: [],
              audience_mode: "internal",
              whisper_enabled: false,
              revision: 1,
            },
          });
        }
        if (url === "/api/meetings/29/voice-assistant" && method === "PUT") {
          return Response.json({ policy: { ...(body as Record<string, unknown>), revision: 2 } });
        }
        if (url === "/api/workspace/meeting-knowledge/29" && method === "GET") {
          return Response.json({
            documents: [{ path: "docs/cost-sheet.md", title: "Cost Sheet" }],
          });
        }
        if (url === "/api/workspace/decisions" && method === "GET") {
          return Response.json({
            decisions: [{ id: "dec-1", title: "Release API v2", value: "Friday", platform: "google_meet", meeting_id: 10 }],
          });
        }
        if (url === "/api/workspace/decisions" && method === "POST") {
          return Response.json({
            decision: { id: "dec-2", title: (body as Record<string, unknown>).title, value: (body as Record<string, unknown>).value },
          }, { status: 201 });
        }
        if (url === "/api/workspace/meeting-knowledge/29/detect-drift" && method === "POST") {
          return Response.json({ alerts: [] });
        }
        return Response.json({});
      }),
    );

    render(<MeetingGuardSettingsPanel />);

    const liveModeTrigger = (await screen.findByRole("button", { name: /Active meeting room mode/i })) as HTMLButtonElement;
    fireEvent.click(liveModeTrigger);
    const liveListbox = screen.getByRole("listbox", { name: "Active meeting room mode" });
    const externalOption = within(liveListbox).getByRole("option", { name: /External — Dual-Channel Firewall/i });
    fireEvent.click(externalOption);

    const privateDocCheckbox = await screen.findByLabelText(/Private \(Whisper only\): Cost Sheet/i);
    fireEvent.click(privateDocCheckbox);

    fireEvent.click(screen.getByRole("button", { name: "Apply to active meeting" }));
    await waitFor(() =>
      expect(
        requests.some(
          (r) =>
            r.url === "/api/meetings/29/voice-assistant" &&
            r.method === "PUT" &&
            (r.body as Record<string, unknown>).audience_mode === "external" &&
            (r.body as Record<string, unknown>).whisper_enabled === true &&
            Array.isArray((r.body as Record<string, unknown>).private_documents) &&
            ((r.body as Record<string, unknown>).private_documents as string[]).includes("docs/cost-sheet.md") &&
            ((r.body as Record<string, unknown>).documents as string[]).length === 0,
        ),
      ).toBe(true),
    );

    expect(screen.getByText(/Tracking 1 canonical decision/)).toBeTruthy();

    // Quick inline "+ Record decision" flow
    fireEvent.click(screen.getByRole("button", { name: "+ Record decision" }));
    fireEvent.change(screen.getByLabelText("Decision title"), { target: { value: "Freeze Q2 Budget" } });
    fireEvent.change(screen.getByLabelText("Agreed value"), { target: { value: "$15,000" } });
    fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
    await waitFor(() =>
      expect(
        requests.some(
          (r) =>
            r.url === "/api/workspace/decisions" &&
            r.method === "POST" &&
            (r.body as Record<string, unknown>).title === "Freeze Q2 Budget" &&
            (r.body as Record<string, unknown>).value === "$15,000" &&
            (r.body as Record<string, unknown>).meeting_id === 29,
        ),
      ).toBe(true),
    );

    fireEvent.click(screen.getByRole("button", { name: "Scan for decision conflicts" }));
    await screen.findByText(/No contradictions found against your Git Decision Ledger/);
    expect(
      requests.some((r) => r.url === "/api/workspace/meeting-knowledge/29/detect-drift" && r.method === "POST"),
    ).toBe(true);
  });

  it("shows initial live policy load errors with Retry instead of hiding them behind livePolicy", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/user/voice") {
          return Response.json({ audience_mode: "internal", whisper_enabled: false, decision_drift_enabled: true });
        }
        if (url.startsWith("/api/meetings?limit=")) {
          return Response.json({
            meetings: [{ id: 44, platform: "google_meet", status: "active", data: { title: "External Demo" } }],
          });
        }
        if (url === "/api/workspace/decisions") {
          return Response.json({ decisions: [] });
        }
        if (url === "/api/meetings/44/voice-assistant") {
          return new Response("boom", { status: 503 });
        }
        return Response.json({});
      }),
    );

    render(<MeetingGuardSettingsPanel />);
    await screen.findByText(/Could not load firewall policy for the active meeting/i);
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});
