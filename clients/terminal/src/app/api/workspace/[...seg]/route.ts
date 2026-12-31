/** Read proxy for the workspace knowledge graph → agent-api /api/workspace/* (host stays server-side). */
import type { NextRequest } from "next/server";
import { resolveApiKey } from "../../proxyAuth";
import { meetingsOnly } from "../../../mode";
import { canUseWorkspacePilot } from "../../auth/workspacePilot";

export const dynamic = "force-dynamic";

const OKF_GET_ROUTES = new Set(["status", "validate", "export", "search", "memory"]);
const OKF_POST_ROUTES = new Set(["upgrade-bundle", "import", "memory-promote", "memory-delete"]);
const BINARY_ZIP_MIME_RE = /^application\/(?:zip|x-zip-compressed|octet-stream)(?:\s*;|$)/i;

/** Meetings-only mode: the workspace KG is an agent surface — refused at the edge (404). */
async function refusedResponse(seg: string[], method?: string): Promise<Response | null> {
  if (!meetingsOnly() && !seg.some(part => !part || part === "." || part === ".." || /[/%\\?#]/.test(part))) {
    if (seg[0] === "okf") {
      const m = (method || "GET").toUpperCase();
      if (seg.length !== 2) {
        return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "Content-Type": "application/json" } });
      }
      const action = seg[1];
      if (OKF_GET_ROUTES.has(action)) {
        if (m !== "GET") {
          return new Response(JSON.stringify({ error: "method_not_allowed" }), {
            status: 405,
            headers: { "Content-Type": "application/json", Allow: "GET" },
          });
        }
      } else if (OKF_POST_ROUTES.has(action)) {
        if (m !== "POST") {
          return new Response(JSON.stringify({ error: "method_not_allowed" }), {
            status: 405,
            headers: { "Content-Type": "application/json", Allow: "POST" },
          });
        }
      } else {
        return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "Content-Type": "application/json" } });
      }
    }
    if (await canUseWorkspacePilot(["workspace", ...seg].join("/"), method)) return null;
  }
  return new Response(JSON.stringify({ error: "not_found", detail: "agent endpoints are disabled in meetings mode" }), { status: 404, headers: { "Content-Type": "application/json" } });
}

// One authenticated edge: workspace KG reads go through the gateway (which injects X-User-Id), not agent-api directly.
const GATEWAY_URL = (process.env.GATEWAY_URL || "http://127.0.0.1:18056").replace(/\/$/, "");

export async function GET(req: NextRequest, ctx: { params: Promise<{ seg: string[] }> }) {
  const { seg } = await ctx.params;
  const refused = await refusedResponse(seg, "GET");
  if (refused) return refused;
  try {
    const apiKey = await resolveApiKey();
    const reqHeaders: Record<string, string> = { "Accept-Encoding": "identity" };
    if (apiKey) reqHeaders["X-API-Key"] = apiKey;
    const upstream = await fetch(`${GATEWAY_URL}/agent/workspace/${seg.join("/")}${req.nextUrl.search}`, {
      headers: reqHeaders,
      cache: "no-store",
    });
    const contentType = upstream.headers.get("Content-Type") || "";
    if (upstream.ok && BINARY_ZIP_MIME_RE.test(contentType)) {
      const headers = new Headers();
      headers.set("Content-Type", contentType || "application/zip");
      headers.set("Cache-Control", "no-store");
      headers.set("X-Content-Type-Options", "nosniff");
      const hasEncoding = Boolean(upstream.headers.get("Content-Encoding"));
      for (const h of [
        "Content-Disposition",
        "X-OKF-Export-Count",
        "X-OKF-Export-Truncated",
        ...(hasEncoding ? [] : ["Content-Length"]),
      ]) {
        const val = upstream.headers.get(h);
        if (val) headers.set(h, val);
      }
      return new Response(upstream.body, {
        status: upstream.status,
        headers,
      });
    }
    return new Response(await upstream.text(), {
      status: upstream.status,
      headers: { "Content-Type": upstream.headers.get("Content-Type") || "application/json" },
    });
  } catch (err) {
    console.error("[terminal-api] workspace read proxy failed", err);
    return new Response(JSON.stringify({ error: "upstream_unavailable" }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  }
}

async function forwardWrite(req: NextRequest, seg: string[], method: "POST" | "PUT" | "DELETE") {
  const refused = await refusedResponse(seg, method);
  if (refused) return refused;
  try {
    const apiKey = await resolveApiKey();
    const headers: Record<string, string> = apiKey ? { "X-API-Key": apiKey } : {};
    const init: RequestInit & { duplex?: "half" } = { method, headers, cache: "no-store" };
    if (method !== "DELETE") {
      headers["Content-Type"] = req.headers.get("Content-Type") ?? "";
      init.body = req.body;
      init.duplex = "half";
    }
    const upstream = await fetch(`${GATEWAY_URL}/agent/workspace/${seg.join("/")}${req.nextUrl.search}`, init);
    if (upstream.status === 204 || upstream.status === 205 || upstream.status === 304) {
      return new Response(null, { status: upstream.status, headers: { "Cache-Control": "no-cache" } });
    }
    return new Response(await upstream.text(), {
      status: upstream.status,
      headers: { "Content-Type": upstream.headers.get("Content-Type") || "application/json" },
    });
  } catch (err) {
    console.error("[terminal-api] workspace write proxy failed", err);
    return new Response(JSON.stringify({ error: "upstream_unavailable" }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  }
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ seg: string[] }> }) {
  const { seg } = await ctx.params;
  return forwardWrite(req, seg, "POST");
}

export async function PUT(req: NextRequest, ctx: { params: Promise<{ seg: string[] }> }) {
  const { seg } = await ctx.params;
  return forwardWrite(req, seg, "PUT");
}

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ seg: string[] }> }) {
  const { seg } = await ctx.params;
  return forwardWrite(req, seg, "DELETE");
}
