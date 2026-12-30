import { describe, expect, it, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MeetingSovereignControls, MeetingVoiceWhisperCard } from "../MeetingSovereignControls";
import { DecisionDriftPanel } from "../../surfaces/DecisionDriftPanel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("MeetingSovereignControls & MeetingVoiceWhisperCard (Production Web UI)", () => {
  it("renders Private Whisper card with audit badge, withheld quotes, and safe transcript clip audio", () => {
    render(
      <MeetingVoiceWhisperCard
        whisper={{
          audience_mode: "external",
          note: "Đã chủ động giữ kín không đọc ra loa phòng họp.",
          withheld_count: 1,
          withheld_sources: [
            {
              kind: "document",
              path: "docs/internal/cost-sheet.md",
              quote: "Giá vốn nội bộ 115 triệu VND.",
              withheld_reason: "explicit_private_document",
            },
            {
              kind: "transcript",
              meeting_id: 42,
              segment_id: "seg:1",
              speaker_name: "Nam",
              quote: "Chốt bí mật nội bộ.",
              withheld_reason: "firewall_blocked",
            },
          ],
          public_sources: [],
          leak_audit: { clean: true, checked_private_sources: 2, firewall_blocked: false, blocked_reasons: [] },
        }}
      />,
    );
    expect(screen.getByLabelText("Private Whisper riêng tư")).toBeTruthy();
    expect(screen.getByText(/0% Leak/)).toBeTruthy();
    expect(screen.getByText("Giá vốn nội bộ 115 triệu VND.")).toBeTruthy();
    const audio = document.querySelector("audio");
    expect(audio?.getAttribute("src")).toBe("/api/transcripts/by-id/42/segments/seg%3A1/audio");
  });

  it("issues zero fetches on mount and drives OTR, Scrub 60s, Handoff, and Dual-Channel Firewall save", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/off-the-record") && init?.method === "POST") {
        const body = JSON.parse(init.body as string);
        if (body.scrub_last_seconds) {
          return Response.json({
            active: false,
            receipts: [{ redaction_id: "r-scrub", marker: "[09:10–09:11 · Redacted off-the-record]" }],
          });
        }
        return Response.json({ active: Boolean(body.active), receipts: [] });
      }
      if (url.endsWith("/summon-voice") && init?.method === "POST") {
        return Response.json({ capture_mode: "live_voice_bot", handoff_watermark_ms: 1780000000000 });
      }
      if (url.includes("/api/workspace/meeting-knowledge/42")) {
        return Response.json({
          documents: [
            { path: "docs/public/brief.md", title: "Public Brief" },
            { path: "docs/q4-deal-memo.md", title: "Q4 Deal Memo" },
          ],
        });
      }
      if (url.endsWith("/voice-assistant") && init?.method === "PUT") {
        return Response.json({ policy: { ...JSON.parse(init.body as string), revision: 2 } });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const onMutated = vi.fn();

    render(
      <MeetingSovereignControls
        meetingId="42"
        isLive={true}
        isVoiceCapablePlatform={true}
        onVoiceMutated={onMutated}
        voiceSnapshot={{
          available: true,
          policy: {
            enabled: true,
            include_transcript: true,
            documents: ["docs/public/brief.md"],
            private_documents: [],
            audience_mode: "internal",
            whisper_enabled: false,
            revision: 1,
          },
          off_the_record: { active: false, receipts: [] },
          capture_mode: { capture_mode: "bot_free_desktop", voice_assistant_capable: false },
        }}
      />,
    );

    // Zero network requests on mount
    expect(fetchMock).not.toHaveBeenCalled();

    // 1. Toggle Off-the-Record
    fireEvent.click(screen.getByRole("button", { name: "Off-the-Record" }));
    expect(await screen.findByRole("button", { name: "Đang Off-the-Record · Bấm để ghi lại" })).toBeTruthy();

    // 2. Retroactive scrub 60s
    fireEvent.click(screen.getByRole("button", { name: "Xóa 60s vừa nói" }));
    expect(await screen.findByText(/\[09:10–09:11 · Redacted off-the-record\]/)).toBeTruthy();

    // 3. Summon Voice Bot
    fireEvent.click(screen.getByRole("button", { name: "Summon Voice Bot" }));
    expect(await screen.findByRole("button", { name: "Về chế độ Bot-Free" })).toBeTruthy();

    // 4. Lazy-open Dual-Channel Firewall disclosure, flip to External + mark Q4 Deal Memo private, and save
    fireEvent.click(screen.getByRole("button", { name: "Tường lửa 2 kênh" }));
    const privateBox = (await screen.findByLabelText("Riêng tư (chỉ Whisper): Q4 Deal Memo")) as HTMLInputElement;
    const modeSelect = screen.getByLabelText("Chế độ phòng họp") as HTMLSelectElement;
    fireEvent.change(modeSelect, { target: { value: "external" } });
    fireEvent.click(privateBox);
    fireEvent.click(screen.getByRole("button", { name: "Lưu Tường lửa 2 kênh" }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
    const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT")!;
    expect(JSON.parse(putCall[1]!.body as string)).toMatchObject({
      audience_mode: "external",
      whisper_enabled: true,
      private_documents: ["docs/q4-deal-memo.md"],
    });
    expect(onMutated).toHaveBeenCalled();
  });

  it("renders Off-the-Record and Scrub 60s with zero mount fetches on live Zoom/Discord meetings without voiceSnapshot", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/off-the-record") && init?.method === "POST") {
        const body = JSON.parse(init.body as string);
        return Response.json({ active: Boolean(body.active), receipts: [] });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MeetingSovereignControls
        meetingId="77"
        isLive={true}
        isVoiceCapablePlatform={false}
        voiceSnapshot={null}
      />,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Off-the-Record" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Xóa 60s vừa nói" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Summon Voice Bot/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Tường lửa/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Off-the-Record" }));
    expect(await screen.findByRole("button", { name: "Đang Off-the-Record · Bấm để ghi lại" })).toBeTruthy();
  });

  it("hides live-only controls on ended meetings while preserving read-only receipts and remembers bot_free_extension return mode", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/summon-voice")) return Response.json({ capture_mode: "live_voice_bot" });
      if (url.endsWith("/dismiss-voice")) return Response.json({ capture_mode: "bot_free_extension" });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    // 1. Ended meeting with receipts shows ONLY read-only receipt status (no dead scrub/OTR/firewall buttons)
    const { unmount } = render(
      <MeetingSovereignControls
        meetingId="88"
        isLive={false}
        isVoiceCapablePlatform={true}
        voiceSnapshot={{
          available: true,
          policy: { enabled: true, audience_mode: "external", revision: 1 },
          off_the_record: { active: false, receipts: [{ redaction_id: "r1", marker: "[10:00–10:02 · Redacted off-the-record]" }] },
          capture_mode: { capture_mode: "bot_free_desktop" },
        }}
      />,
    );
    expect(screen.getByText(/\[10:00–10:02 · Redacted off-the-record\]/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Xóa 60s vừa nói" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Tường lửa/i })).toBeNull();
    unmount();

    // 2. Starting in bot_free_extension -> Summon -> Dismiss returns return_mode: "bot_free_extension"
    render(
      <MeetingSovereignControls
        meetingId="89"
        isLive={true}
        isVoiceCapablePlatform={true}
        voiceSnapshot={{
          available: true,
          policy: { enabled: true, audience_mode: "internal", revision: 1 },
          off_the_record: { active: false, receipts: [] },
          capture_mode: { capture_mode: "bot_free_extension" },
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Summon Voice Bot" }));
    const dismissBtn = await screen.findByRole("button", { name: "Về chế độ Bot-Free" });
    fireEvent.click(dismissBtn);
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith("/dismiss-voice"))).toBe(true));
    const dismissCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith("/dismiss-voice"))!;
    expect(JSON.parse(dismissCall[1]!.body as string)).toEqual({ return_mode: "bot_free_extension" });
  });

  it("DecisionDriftPanel translates 404 proxy error to Vietnamese Wiki guidance and blocks non-canonical audio URLs", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ detail: "agent endpoints are disabled in meetings mode" }, { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DecisionDriftPanel
        meetingId="205"
        segmentCount={5}
        initialAlerts={[
          {
            alert_id: "a1",
            fingerprint: "fp-1",
            decision_id: "dec-1",
            decision_title: "Release API v2",
            conflict_kind: "schedule_shift",
            confidence: 0.92,
            summary: "Đổi lịch release",
            prior_value: "thứ Sáu",
            current_value: "thứ Ba",
            cross_platform: true,
            original_audio_url: "javascript:alert(1)",
            current_audio_url: "/api/transcripts/by-id/205/segments/seg-1/audio",
            prior_evidence: {
              meeting_id: 101,
              platform: "google_meet",
              speaker: "Nam",
              start_ms: 0,
              end_ms: 5000,
              quote: "Chốt thứ Sáu",
              fingerprint: "a".repeat(64),
            },
            current_evidence: {
              meeting_id: 205,
              platform: "teams",
              speaker: "An",
              start_ms: 0,
              end_ms: 5000,
              quote: "Dời sang thứ Ba",
              fingerprint: "b".repeat(64),
            },
          },
        ]}
      />,
    );

    // Unsafe javascript: URL is rejected client-side; canonical current URL renders
    const audios = Array.from(document.querySelectorAll("audio"));
    expect(audios).toHaveLength(1);
    expect(audios[0].getAttribute("src")).toBe("/api/transcripts/by-id/205/segments/seg-1/audio");

    // 404 proxy error shows clear Vietnamese Wiki workspace guidance
    fireEvent.click(screen.getByRole("button", { name: "Cập nhật Decision Log (Git Commit)" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Cập nhật Decision Log trong Git cần bật chế độ Wiki workspace.");
  });

  it("scrubLast60s dispatches tina:transcript-corrected and live controls render even when voiceSnapshot is null", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/off-the-record")) {
        return Response.json({
          meeting_id: 205,
          active: false,
          scrubbed_segments: ["seg-1"],
          receipt: { redaction_id: "r-60", marker: "[10:00–10:01 · Redacted off-the-record]" },
          receipts: [{ redaction_id: "r-60", marker: "[10:00–10:01 · Redacted off-the-record]" }],
        });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const correctedEvents: Array<Record<string, unknown>> = [];
    const listener = (ev: Event) => correctedEvents.push((ev as CustomEvent).detail);
    window.addEventListener("tina:transcript-corrected", listener);
    try {
      const onVoiceMutated = vi.fn();
      // Even when voiceSnapshot is null on a live Google Meet (e.g. initial load or transient 503),
      // OTR and Scrub controls stay available.
      render(
        <MeetingSovereignControls
          meetingId="205"
          isLive={true}
          isVoiceCapablePlatform={true}
          voiceSnapshot={null}
          onVoiceMutated={onVoiceMutated}
        />,
      );
      const scrubBtn = screen.getByRole("button", { name: "Xóa 60s vừa nói" });
      fireEvent.click(scrubBtn);
      await waitFor(() => expect(onVoiceMutated).toHaveBeenCalledTimes(1));
      expect(correctedEvents).toEqual([{ meetingId: "205", redacted: true }]);
    } finally {
      window.removeEventListener("tina:transcript-corrected", listener);
    }
  });

  it("DecisionDriftPanel threads shared workspace slug and preserves genuine Decision not found 404 detail", async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/detect-drift")) {
        return Response.json({ alerts: [] });
      }
      return Response.json({ detail: "Decision not found" }, { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <DecisionDriftPanel
        meetingId="205"
        slug="team-eng"
        segmentCount={5}
        initialAlerts={[
          {
            alert_id: "a-slug",
            fingerprint: "fp-slug",
            decision_id: "dec-missing",
            decision_title: "Release API v2",
            conflict_kind: "schedule_shift",
            confidence: 0.9,
            summary: "Đổi lịch",
            prior_value: "thứ Sáu",
            current_value: "thứ Ba",
            cross_platform: true,
            prior_evidence: {
              meeting_id: 101,
              platform: "google_meet",
              speaker: "Nam",
              start_ms: 0,
              end_ms: 5000,
              quote: "Chốt thứ Sáu",
              fingerprint: "a".repeat(64),
            },
            current_evidence: {
              meeting_id: 205,
              platform: "teams",
              speaker: "An",
              start_ms: 0,
              end_ms: 5000,
              quote: "Dời thứ Ba",
              fingerprint: "b".repeat(64),
            },
          },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Quét lại mâu thuẫn quyết định" }));
    await waitFor(() => expect(requestedUrls.some((u) => u.endsWith("/detect-drift?slug=team-eng"))).toBe(true));

    // Re-render with alert to verify resolve-drift passes ?slug=team-eng AND preserves real 404 detail
    cleanup();
    render(
      <DecisionDriftPanel
        meetingId="205"
        slug="team-eng"
        segmentCount={5}
        initialAlerts={[
          {
            alert_id: "a-slug",
            fingerprint: "fp-slug",
            decision_id: "dec-missing",
            decision_title: "Release API v2",
            conflict_kind: "schedule_shift",
            confidence: 0.9,
            summary: "Đổi lịch",
            prior_value: "thứ Sáu",
            current_value: "thứ Ba",
            cross_platform: true,
            prior_evidence: {
              meeting_id: 101,
              platform: "google_meet",
              speaker: "Nam",
              start_ms: 0,
              end_ms: 5000,
              quote: "Chốt thứ Sáu",
              fingerprint: "a".repeat(64),
            },
            current_evidence: {
              meeting_id: 205,
              platform: "teams",
              speaker: "An",
              start_ms: 0,
              end_ms: 5000,
              quote: "Dời thứ Ba",
              fingerprint: "b".repeat(64),
            },
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Cập nhật Decision Log (Git Commit)" }));
    const alert = await screen.findByRole("alert");
    expect(requestedUrls.some((u) => u.endsWith("/decisions/dec-missing/resolve-drift?slug=team-eng"))).toBe(true);
    expect(alert.textContent).toBe("Decision not found");
  });

  it("syncs new revision after Summon onto a dirty draft and offers 1-click 409 recovery", async () => {
    let putCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/summon-voice")) {
        return Response.json({ capture_mode: "live_voice_bot" });
      }
      if (url.endsWith("/voice-assistant") && init?.method === "PUT") {
        putCount++;
        if (putCount === 1) {
          return Response.json({ detail: "Policy changed concurrently" }, { status: 409 });
        }
        return Response.json({ policy: { ...JSON.parse(init.body as string), revision: 3 } });
      }
      return Response.json({ documents: [] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const baseSnap = {
      available: true,
      policy: {
        enabled: true,
        include_transcript: true,
        documents: [],
        private_documents: [],
        audience_mode: "internal" as const,
        whisper_enabled: false,
        revision: 1,
      },
      off_the_record: { active: false, receipts: [] },
      capture_mode: { capture_mode: "bot_free_desktop" as const, voice_assistant_capable: false },
    };

    const { rerender } = render(
      <MeetingSovereignControls
        meetingId="42"
        isLive={true}
        isVoiceCapablePlatform={true}
        voiceSnapshot={baseSnap}
      />,
    );

    // Open firewall, make draft dirty, then Summon Voice Bot (which bumps server revision to 2)
    fireEvent.click(screen.getByRole("button", { name: "Tường lửa 2 kênh" }));
    fireEvent.change(screen.getByLabelText("Chế độ phòng họp"), { target: { value: "external" } });
    fireEvent.click(screen.getByRole("button", { name: "Summon Voice Bot" }));
    await screen.findByRole("button", { name: "Về chế độ Bot-Free" });

    // Parent poll delivers bumped revision: 2 -> component syncs revision into dirty draft
    rerender(
      <MeetingSovereignControls
        meetingId="42"
        isLive={true}
        isVoiceCapablePlatform={true}
        voiceSnapshot={{
          ...baseSnap,
          policy: { ...baseSnap.policy, revision: 2 },
          capture_mode: { capture_mode: "live_voice_bot", voice_assistant_capable: true },
        }}
      />,
    );

    // First Save returns 409 -> verify sent revision was synced to 2 AND 1-click reload button appears
    fireEvent.click(screen.getByRole("button", { name: "Lưu Tường lửa 2 kênh" }));
    await screen.findByRole("button", { name: "Tải lại cấu hình mới" });
    const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT")!;
    expect(JSON.parse(putCall[1]!.body as string).revision).toBe(2);

    // Clicking "Tải lại cấu hình mới" clears conflict & error cleanly without needing F5
    fireEvent.click(screen.getByRole("button", { name: "Tải lại cấu hình mới" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("Phase 4C: DecisionDriftPanel renders OKF Human-reviewed/Stale badges, deep link, and supersede_decision flow", async () => {
    const resolvePayloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/resolve-drift")) {
          resolvePayloads.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
          return Response.json({
            resolved: true,
            action: "supersede_decision",
            replacement_path: "kg/entities/decision/dec-release-api-v2-m205.md",
            replacement_decision: {
              id: "dec-release-api-v2-m205",
              title: "Release API v2",
            },
            log_updated: true,
            history: [],
          });
        }
        return Response.json({});
      }),
    );

    render(
      <DecisionDriftPanel
        meetingId="205"
        slug="team-eng"
        segmentCount={5}
        initialAlerts={[
          {
            alert_id: "a-4c",
            fingerprint: "fp-4c",
            decision_id: "dec-release-api-v2",
            decision_title: "Release API v2",
            decision_path: "kg/entities/decision/dec-release-api-v2.md",
            decision_trust_tier: "human-reviewed",
            decision_stale: true,
            conflict_kind: "schedule_shift",
            confidence: 0.92,
            summary: "Đổi lịch release",
            prior_value: "thứ Sáu",
            current_value: "thứ Ba",
            cross_platform: true,
            prior_evidence: {
              meeting_id: 101,
              platform: "google_meet",
              speaker: "Nam",
              start_ms: 0,
              end_ms: 5000,
              quote: "Chốt thứ Sáu",
              fingerprint: "a".repeat(64),
            },
            current_evidence: {
              meeting_id: 205,
              platform: "teams",
              speaker: "An",
              start_ms: 0,
              end_ms: 5000,
              quote: "Dời thứ Ba",
              fingerprint: "b".repeat(64),
            },
          },
        ]}
      />,
    );

    expect(screen.getByText("Human-reviewed")).toBeTruthy();
    expect(screen.getByText("Stale")).toBeTruthy();
    const origLink = screen.getByRole("link", { name: "Mở trang gốc" });
    expect(origLink.getAttribute("href")).toBe(
      "/?nav=knowledge&doc=kg%2Fentities%2Fdecision%2Fdec-release-api-v2.md&ws=team-eng",
    );

    fireEvent.click(screen.getByRole("button", { name: "Tạo bản thay thế (Supersede)" }));
    const repLink = await screen.findByRole("link", { name: "Mở bản thay thế" });
    expect(resolvePayloads).toHaveLength(1);
    expect(resolvePayloads[0]).toMatchObject({
      action: "supersede_decision",
      new_value: "thứ Ba",
      alert_fingerprint: "fp-4c",
    });
    expect(repLink.getAttribute("href")).toBe(
      "/?nav=knowledge&doc=kg%2Fentities%2Fdecision%2Fdec-release-api-v2-m205.md&ws=team-eng",
    );
    expect(origLink.getAttribute("target")).toBe("_blank");
    expect(resolvePayloads[0].new_title).toBe("Release API v2 → thứ Ba");
  });

  it("Phase 4C review regressions: Needs re-review badge, unsafe path rejection, concurrent lock, in-app nav, and contested link", async () => {
    const resolveGate: { release: (() => void) | null } = { release: null };
    const resolvePayloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/detect-drift")) {
          return new Response("Bad Gateway", { status: 502, headers: { "Content-Type": "text/plain" } });
        }
        if (url.includes("/resolve-drift")) {
          const payload = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
          resolvePayloads.push(payload);
          if (payload.action === "mark_contested") {
            await new Promise<void>((resolve) => {
              resolveGate.release = resolve;
            });
            return Response.json({
              resolved: true,
              action: "mark_contested",
              decision: { id: "dec-1", path: "kg/entities/decision/dec-1.md" },
              history: [],
            });
          }
        }
        return Response.json({});
      }),
    );

    const onOpenDocument = vi.fn();
    render(
      <DecisionDriftPanel
        meetingId="205"
        slug="team-eng"
        segmentCount={4}
        onOpenDocument={onOpenDocument}
        initialAlerts={[
          {
            alert_id: "a-1",
            fingerprint: "fp-1",
            decision_id: "dec-1",
            decision_title: "Release API v2 vào thứ Sáu",
            decision_path: "kg/entities/decision/dec-1.md",
            decision_trust_tier: "unverified",
            decision_verified_before_last_change: true,
            conflict_kind: "schedule_shift",
            confidence: 0.9,
            summary: "Đổi lịch release 1",
            prior_value: "thứ Sáu",
            current_value: "thứ Ba",
            cross_platform: true,
            prior_evidence: {
              meeting_id: 101,
              platform: "google_meet",
              speaker: "Nam",
              start_ms: 0,
              end_ms: 5000,
              quote: "Chốt thứ Sáu",
              fingerprint: "a".repeat(64),
            },
            current_evidence: {
              meeting_id: 205,
              platform: "teams",
              speaker: "An",
              start_ms: 0,
              end_ms: 5000,
              quote: "Dời thứ Ba",
              fingerprint: "b".repeat(64),
            },
          },
          {
            alert_id: "a-2",
            fingerprint: "fp-2",
            decision_id: "dec-2",
            decision_title: "Ngân sách 500 triệu",
            decision_path: "kg/entities/decision/index.md",
            decision_trust_tier: "unverified",
            conflict_kind: "budget_or_number_change",
            confidence: 0.85,
            summary: "Đổi ngân sách",
            prior_value: "500 triệu",
            current_value: "800 triệu",
            cross_platform: false,
            prior_evidence: {
              meeting_id: 101,
              platform: "google_meet",
              speaker: "Nam",
              start_ms: 0,
              end_ms: 5000,
              quote: "500 triệu",
              fingerprint: "c".repeat(64),
            },
            current_evidence: {
              meeting_id: 205,
              platform: "google_meet",
              speaker: "An",
              start_ms: 0,
              end_ms: 5000,
              quote: "800 triệu",
              fingerprint: "d".repeat(64),
            },
          },
        ]}
      />,
    );

    // 1. Needs re-review badge renders when unverified & verified_before_last_change
    expect(screen.getByText("Needs re-review")).toBeTruthy();

    // 2. Reserved decision path `index.md` is rejected -> only 1 "Mở trang gốc" link renders, and uses in-app handler
    const origLinks = screen.getAllByRole("link", { name: "Mở trang gốc" });
    expect(origLinks).toHaveLength(1);
    expect(origLinks[0].getAttribute("target")).toBeNull();
    fireEvent.click(origLinks[0]);
    expect(onOpenDocument).toHaveBeenCalledWith("kg/entities/decision/dec-1.md", "team-eng");

    // 3. Concurrent lock: starting mark_contested on alert 1 disables alert 2 buttons and Scan button
    const contestButtons = screen.getAllByRole("button", { name: "Đánh dấu tranh chấp" });
    fireEvent.click(contestButtons[0]);
    const scanBtn = screen.getByRole("button", { name: "Quét lại mâu thuẫn quyết định" }) as HTMLButtonElement;
    expect(scanBtn.disabled).toBe(true);
    expect((contestButtons[1] as HTMLButtonElement).disabled).toBe(true);

    // Finish first resolve -> contested confirmation banner with link renders
    resolveGate.release?.();
    const reviewLink = await screen.findByRole("link", { name: "Mở trang để duyệt" });
    expect(reviewLink.getAttribute("href")).toBe(
      "/?nav=knowledge&doc=kg%2Fentities%2Fdecision%2Fdec-1.md&ws=team-eng",
    );

    // 4. Non-JSON 502 error from scan() surfaces clean Vietnamese fallback without SyntaxError crash
    fireEvent.click(scanBtn);
    const errEl = await screen.findByRole("alert");
    expect(errEl.textContent).toBe("Không kiểm tra được Decision Drift.");
  });
});
