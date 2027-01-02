import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const resolveApiKeyMock = vi.fn(async () => "tina-test-api-key");

vi.mock("../proxyAuth", () => ({
  resolveApiKey: () => resolveApiKeyMock(),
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
    resolveApiKeyMock.mockReset();
    resolveApiKeyMock.mockResolvedValue("tina-test-api-key");
    delete process.env.NEXT_PUBLIC_TERMINAL_MODE;
    delete process.env.TINA_DISABLE_EXTERNAL_LOGOS;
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

  it("enforces authentication, meetings-only mode, and TINA_DISABLE_EXTERNAL_LOGOS", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    resolveApiKeyMock.mockResolvedValueOnce("");
    const unauth = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=stripe.com"));
    expect(unauth.status).toBe(401);

    process.env.NEXT_PUBLIC_TERMINAL_MODE = "meetings";
    const meetingsResp = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=stripe.com"));
    expect(meetingsResp.status).toBe(404);
    delete process.env.NEXT_PUBLIC_TERMINAL_MODE;

    process.env.TINA_DISABLE_EXTERNAL_LOGOS = "1";
    const disabledResp = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=stripe.com"));
    expect(disabledResp.status).toBe(404);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches raster logo via Google Favicon V2, sets hardening headers, and caches hits", async () => {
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

    const r1 = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=https://www.stripe.com"));
    expect(r1.status).toBe(200);
    expect(r1.headers.get("content-type")).toBe("image/png");
    expect(r1.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r1.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect((await r1.arrayBuffer()).byteLength).toBe(256);

    // Second request hits in-memory LRU cache without touching upstream fetch
    const r2 = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=stripe.com"));
    expect(r2.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects SVG responses, unsafe non-Google redirects, and caches negative misses", async () => {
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
      );
    vi.stubGlobal("fetch", fetchMock);

    const svgMiss = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=svgcorp.io"));
    expect(svgMiss.status).toBe(404);
    // Negative cache avoids re-fetching immediately
    const svgMissCached = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=svgcorp.io"));
    expect(svgMissCached.status).toBe(404);

    const redirectMiss = await GET(new NextRequest("http://localhost:3000/api/company-logo?domain=redir.io"));
    expect(redirectMiss.status).toBe(404);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
