import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const cookieGetMock = vi.fn((name: string) =>
  name === "tina-token" ? { value: "valid-user-token" } : undefined,
);
const validateAuthTokenMock = vi.fn(async (token: string) =>
  token === "valid-user-token"
    ? { ok: true as const, userId: "42", email: "user@example.com", isAdmin: false }
    : { ok: false as const, status: 401, error: "Invalid token" },
);
const canUseWorkspacePilotMock = vi.fn(async (_path?: string, _method?: string) => true);

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => cookieGetMock(name),
  }),
}));

vi.mock("../auth/adminApi", () => ({
  AUTH_COOKIE: "tina-token",
  validateAuthToken: (token: string) => validateAuthTokenMock(token),
}));

vi.mock("../auth/workspacePilot", () => ({
  canUseWorkspacePilot: (path?: string, method?: string) => canUseWorkspacePilotMock(path, method),
}));

import { GET } from "../company-logo/route";
import {
  normalizePublicCompanyDomain,
  resetCompanyLogoProxyCache,
} from "../company-logo/companyLogoHelper";

function makePngBytes(size = 128): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  return bytes;
}

describe("GET /api/company-logo — safe same-origin favicon proxy", () => {
  afterEach(() => {
    resetCompanyLogoProxyCache();
    vi.unstubAllGlobals();
    cookieGetMock.mockReset();
    cookieGetMock.mockImplementation((name: string) =>
      name === "tina-token" ? { value: "valid-user-token" } : undefined,
    );
    validateAuthTokenMock.mockReset();
    validateAuthTokenMock.mockImplementation(async (token: string) =>
      token === "valid-user-token"
        ? { ok: true as const, userId: "42", email: "user@example.com", isAdmin: false }
        : { ok: false as const, status: 401, error: "Invalid token" },
    );
    canUseWorkspacePilotMock.mockReset();
    canUseWorkspacePilotMock.mockResolvedValue(true);
    delete process.env.NEXT_PUBLIC_TERMINAL_MODE;
    delete process.env.TINA_DISABLE_EXTERNAL_LOGOS;
    delete process.env.TINA_WORKSPACE_PILOT_STAGE;
    delete process.env.TINA_ADMIN_API_URL;
    delete process.env.TINA_INTERNAL_API_SECRET;
    delete process.env.TINA_API_KEY;
    delete process.env.TINA_BOT_API_KEY;
  });

  it("normalizes public domains and rejects private, local, IP, and malformed hosts", () => {
    expect(normalizePublicCompanyDomain("https://www.Stripe.com/pricing?a=1")).toBe("stripe.com");
    expect(normalizePublicCompanyDomain("anthropic.com")).toBe("anthropic.com");
    expect(normalizePublicCompanyDomain("sub.acme.co.uk")).toBe("sub.acme.co.uk");

    expect(normalizePublicCompanyDomain("")).toBeNull();
    expect(normalizePublicCompanyDomain("localhost")).toBeNull();
    expect(normalizePublicCompanyDomain("intranet.local")).toBeNull();
    expect(normalizePublicCompanyDomain("db.internal")).toBeNull();
    expect(normalizePublicCompanyDomain("127.0.0.1")).toBeNull();
    expect(normalizePublicCompanyDomain("169.254.169.254")).toBeNull();
    expect(normalizePublicCompanyDomain("acme.example")).toBeNull();
    expect(normalizePublicCompanyDomain("user:pass@stripe.com")).toBeNull();
    expect(normalizePublicCompanyDomain("javascript:alert(1)")).toBeNull();
  });

  it("enforces verified auth (rejects forged/missing cookies), pilot gate, meetings-only mode, and TINA_DISABLE_EXTERNAL_LOGOS", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // Missing cookie -> 401
    cookieGetMock.mockReturnValueOnce(undefined);
    const unauth = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=stripe.com"));
    expect(unauth.status).toBe(401);

    // Forged cookie -> 401 even when TINA_BOT_API_KEY is configured
    process.env.TINA_BOT_API_KEY = "baked-bot-key";
    cookieGetMock.mockReturnValueOnce({ value: "forged-token" });
    const forged = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=stripe.com"));
    expect(forged.status).toBe(401);

    // Missing cookie with admin oracle configured -> 401 even when TINA_BOT_API_KEY is configured
    process.env.TINA_ADMIN_API_URL = "http://admin-api:8001";
    process.env.TINA_INTERNAL_API_SECRET = "secret";
    cookieGetMock.mockReturnValueOnce(undefined);
    const noCookieWithOracle = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=stripe.com"));
    expect(noCookieWithOracle.status).toBe(401);

    // Misconfigured admin URL without internal secret must fail closed even with TINA_BOT_API_KEY
    delete process.env.TINA_INTERNAL_API_SECRET;
    cookieGetMock.mockReturnValueOnce(undefined);
    const noSecretOracle = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=stripe.com"));
    expect(noSecretOracle.status).toBe(401);

    // Zero-login TINA Lite mode: verified TINA_API_KEY succeeds while forged TINA_API_KEY is rejected
    process.env.TINA_INTERNAL_API_SECRET = "secret";
    process.env.TINA_API_KEY = "invalid-lite-key";
    cookieGetMock.mockReturnValueOnce(undefined);
    const badLiteKey = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=stripe.com"));
    expect(badLiteKey.status).toBe(401);

    delete process.env.TINA_API_KEY;
    delete process.env.TINA_BOT_API_KEY;
    delete process.env.TINA_ADMIN_API_URL;
    delete process.env.TINA_INTERNAL_API_SECRET;

    // Pilot mode denied -> 404
    process.env.NEXT_PUBLIC_TERMINAL_MODE = "workspace-pilot";
    canUseWorkspacePilotMock.mockResolvedValueOnce(false);
    const pilotDenied = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=stripe.com"));
    expect(pilotDenied.status).toBe(404);
    delete process.env.NEXT_PUBLIC_TERMINAL_MODE;

    process.env.NEXT_PUBLIC_TERMINAL_MODE = "meetings";
    const meetingsResp = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=stripe.com"));
    expect(meetingsResp.status).toBe(404);
    delete process.env.NEXT_PUBLIC_TERMINAL_MODE;

    process.env.TINA_DISABLE_EXTERNAL_LOGOS = "1";
    const disabledResp = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=stripe.com"));
    expect(disabledResp.status).toBe(404);
    expect(disabledResp.headers.get("cache-control")).toBe("no-store");

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches raster logo via Google Favicon V2, sets private + hardening headers, coalesces concurrent requests, and caches hits", async () => {
    const png = makePngBytes(256);
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      const target = String(url);
      expect(target.startsWith("https://t2.gstatic.com/faviconV2?")).toBe(true);
      expect(target).toContain(encodeURIComponent("https://stripe.com"));
      return new Response(new Uint8Array(png).buffer, {
        status: 200,
        headers: { "Content-Type": "image/png; charset=binary" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const [r1, r1Concurrent] = await Promise.all([
      GET(new NextRequest("http://localhost:3000/api/company-logo?domain=https://www.stripe.com")),
      GET(new NextRequest("http://localhost:3000/api/company-logo?domain=stripe.com")),
    ]);
    expect(r1.status).toBe(200);
    expect(r1Concurrent.status).toBe(200);
    expect(r1.headers.get("content-type")).toBe("image/png");
    expect(r1.headers.get("cache-control")).toContain("private");
    expect(r1.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r1.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect((await r1.arrayBuffer()).byteLength).toBe(256);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second request hits in-memory LRU cache without touching upstream fetch
    const r2 = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=stripe.com"));
    expect(r2.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects SVG, magic-byte mismatches, oversized streams, unsafe redirects, and caches negative misses", async () => {
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(makePngBytes(70 * 1024));
        controller.enqueue(new Uint8Array(70 * 1024));
        controller.close();
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("<svg><script>alert(1)</script></svg>", {
          status: 200,
          headers: { "Content-Type": "image/svg+xml" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { Location: "https://evil.attacker.org/logo.png" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("<html>not really a png payload at all, definitely longer than sixty-four bytes</html>", {
          status: 200,
          headers: { "Content-Type": "image/png" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(oversizedStream, {
          status: 200,
          headers: { "Content-Type": "image/png" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { Location: "https://user:pass@www.google.com/s2/favicons?domain=x.io" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const svgMiss = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=svgcorp.io"));
    expect(svgMiss.status).toBe(404);
    expect(svgMiss.headers.get("cache-control")).toContain("private");
    // Negative cache avoids re-fetching immediately
    const svgMissCached = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=svgcorp.io"));
    expect(svgMissCached.status).toBe(404);

    const redirectMiss = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=redir.io"));
    expect(redirectMiss.status).toBe(404);

    const spoofedMimeMiss = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=spoof.io"));
    expect(spoofedMimeMiss.status).toBe(404);

    const oversizedMiss = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=huge.io"));
    expect(oversizedMiss.status).toBe(404);

    const credRedirectMiss = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=credredir.io"));
    expect(credRedirectMiss.status).toBe(404);

    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});
