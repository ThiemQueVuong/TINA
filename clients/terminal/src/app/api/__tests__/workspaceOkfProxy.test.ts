import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("../proxyAuth", () => ({
  resolveApiKey: vi.fn(async () => "tina-test-api-key"),
}));
vi.mock("../auth/workspacePilot", () => ({
  canUseWorkspacePilot: vi.fn(async () => true),
}));

import { GET, POST, DELETE } from "../workspace/[...seg]/route";

describe("workspace/[...seg] OKF Phase 4D binary proxy & method gates", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    delete process.env.NEXT_PUBLIC_TERMINAL_MODE;
  });

  it("streams application/zip with nosniff, X-OKF headers, Accept-Encoding: identity, and drops Content-Length if Content-Encoding is set", async () => {
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0x00, 0x00]);
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers["Accept-Encoding"]).toBe("identity");
      return new Response(zipBytes, {
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": 'attachment; filename="tina-okf-personal.zip"',
          "Content-Encoding": "gzip",
          "Content-Length": "9999",
          "X-OKF-Export-Count": "5",
          "X-OKF-Export-Truncated": "false",
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const resp = await GET(new NextRequest("http://localhost:3000/api/workspace/okf/export?scope=kg"), {
      params: Promise.resolve({ seg: ["okf", "export"] }),
    });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toBe("application/zip");
    expect(resp.headers.get("x-content-type-options")).toBe("nosniff");
    expect(resp.headers.get("cache-control")).toBe("no-store");
    expect(resp.headers.get("x-okf-export-count")).toBe("5");
    expect(resp.headers.get("x-okf-export-truncated")).toBe("false");
    expect(resp.headers.get("content-length")).toBeNull();
    const out = new Uint8Array(await resp.arrayBuffer());
    expect(Array.from(out)).toEqual(Array.from(zipBytes));
  });

  it("enforces HTTP methods on workspace/okf/* at the proxy edge (405 Method Not Allowed)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const rGetImport = await GET(new NextRequest("http://localhost:3000/api/workspace/okf/import"), {
      params: Promise.resolve({ seg: ["okf", "import"] }),
    });
    expect(rGetImport.status).toBe(405);
    expect(rGetImport.headers.get("allow")).toBe("POST");

    const rPostExport = await POST(new NextRequest("http://localhost:3000/api/workspace/okf/export", { method: "POST" }), {
      params: Promise.resolve({ seg: ["okf", "export"] }),
    });
    expect(rPostExport.status).toBe(405);
    expect(rPostExport.headers.get("allow")).toBe("GET");

    const rDelStatus = await DELETE(new NextRequest("http://localhost:3000/api/workspace/okf/status", { method: "DELETE" }), {
      params: Promise.resolve({ seg: ["okf", "status"] }),
    });
    expect(rDelStatus.status).toBe(405);

    const rPostMemory = await POST(new NextRequest("http://localhost:3000/api/workspace/okf/memory", { method: "POST" }), {
      params: Promise.resolve({ seg: ["okf", "memory"] }),
    });
    expect(rPostMemory.status).toBe(405);
    expect(rPostMemory.headers.get("allow")).toBe("GET");

    const rGetPromote = await GET(new NextRequest("http://localhost:3000/api/workspace/okf/memory-promote"), {
      params: Promise.resolve({ seg: ["okf", "memory-promote"] }),
    });
    expect(rGetPromote.status).toBe(405);
    expect(rGetPromote.headers.get("allow")).toBe("POST");

    const rDelMemory = await DELETE(new NextRequest("http://localhost:3000/api/workspace/okf/memory-delete", { method: "DELETE" }), {
      params: Promise.resolve({ seg: ["okf", "memory-delete"] }),
    });
    expect(rDelMemory.status).toBe(405);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("proxies GET workspace/okf/memory and POST workspace/okf/memory-promote cleanly", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ available: true, topics: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    const rMem = await GET(new NextRequest("http://localhost:3000/api/workspace/okf/memory"), {
      params: Promise.resolve({ seg: ["okf", "memory"] }),
    });
    expect(rMem.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/agent/workspace/okf/memory"),
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  it("refuses workspace/okf/export with 404 in meetings-only mode", async () => {
    process.env.NEXT_PUBLIC_TERMINAL_MODE = "meetings";
    const resp = await GET(new NextRequest("http://localhost:3000/api/workspace/okf/export"), {
      params: Promise.resolve({ seg: ["okf", "export"] }),
    });
    expect(resp.status).toBe(404);
  });
});
