/** Authenticated, same-origin cached favicon proxy for OKF Company records. */
import type { NextRequest } from "next/server";
import { resolveApiKey } from "../proxyAuth";
import { meetingsOnly } from "../../mode";
import {
  NEGATIVE_TTL_MS,
  POSITIVE_TTL_MS,
  fetchPublicFavicon,
  normalizePublicCompanyDomain,
  readLogoCache,
  writeLogoCache,
} from "./companyLogoHelper";

export const dynamic = "force-dynamic";

function makeLogoResponse(bytes: Uint8Array, contentType: string): Response {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Response(copy.buffer, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    },
  });
}

function makeMissResponse(): Response {
  return new Response(null, {
    status: 404,
    headers: {
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function GET(req: NextRequest): Promise<Response> {
  if (meetingsOnly()) {
    return new Response(JSON.stringify({ error: "not_found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }

  const apiKey = await resolveApiKey();
  if (!apiKey) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (process.env.TINA_DISABLE_EXTERNAL_LOGOS === "1") {
    return makeMissResponse();
  }

  const domain = normalizePublicCompanyDomain(req.nextUrl.searchParams.get("domain"));
  if (!domain) {
    return new Response(JSON.stringify({ error: "invalid_domain" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const now = Date.now();
  const cached = readLogoCache(domain, now);
  if (cached) {
    return cached.kind === "hit"
      ? makeLogoResponse(cached.bytes, cached.contentType)
      : makeMissResponse();
  }

  try {
    const fetched = await fetchPublicFavicon(domain);
    if (!fetched) {
      writeLogoCache(domain, { kind: "miss", expiresAt: now + NEGATIVE_TTL_MS });
      return makeMissResponse();
    }
    writeLogoCache(domain, {
      kind: "hit",
      bytes: fetched.bytes,
      contentType: fetched.contentType,
      expiresAt: now + POSITIVE_TTL_MS,
    });
    return makeLogoResponse(fetched.bytes, fetched.contentType);
  } catch {
    writeLogoCache(domain, { kind: "miss", expiresAt: now + NEGATIVE_TTL_MS });
    return makeMissResponse();
  }
}
