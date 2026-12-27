import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("../auth/adminApi", () => ({
  AUTH_COOKIE: "tina-token",
  validateAuthToken: vi.fn(async () => ({ ok: true, userId: 7 })),
}));
vi.mock("../auth/workspacePilot", () => ({
  canUseWorkspacePilot: vi.fn(async () => true),
  pilotMode: vi.fn(() => false),
}));
vi.mock("../auth/session", () => ({
  apiKeyForRequest: vi.fn(async () => "tina-test-api-key"),
}));
vi.mock("../gatewayBase", () => ({
  gatewayBase: vi.fn(() => "http://gateway.test"),
}));

import { GET } from "../[...path]/route";

describe("catch-all API proxy Cache-Control preservation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("preserves upstream Cache-Control: no-store on Private Whisper JSON and defaults other JSON to no-cache", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/voice-assistant")) {
        return new Response(JSON.stringify({ whisper: { note: "secret floor price" } }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }
      return new Response(JSON.stringify({ meetings: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const whisperResp = await GET(new NextRequest("http://localhost:3000/api/meetings/7/voice-assistant"), {
      params: Promise.resolve({ path: ["meetings", "7", "voice-assistant"] }),
    });
    expect(whisperResp.status).toBe(200);
    expect(whisperResp.headers.get("cache-control")).toBe("no-store");

    const listResp = await GET(new NextRequest("http://localhost:3000/api/meetings"), {
      params: Promise.resolve({ path: ["meetings"] }),
    });
    expect(listResp.status).toBe(200);
    expect(listResp.headers.get("cache-control")).toBe("no-cache");
  });
});
