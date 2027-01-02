/** Authenticated, same-origin cached favicon proxy for OKF Company records. */
import { createHash } from "node:crypto";
import type { NextRequest } from "next/server";
import { cookies } from "next/headers";
import { AUTH_COOKIE, validateAuthToken } from "../auth/adminApi";
import { canUseWorkspacePilot } from "../auth/workspacePilot";
import { meetingsOnly, workspacePilotMode } from "../../mode";
import {
  getOrFetchLogoEntry,
  normalizePublicCompanyDomain,
  readVerifiedLogoTokenCache,
  writeVerifiedLogoTokenCache,
} from "./companyLogoHelper";

export const dynamic = "force-dynamic";

async function validateCachedToken(token: string): Promise<boolean> {
  const hash = createHash("sha256").update(token).digest("hex");
  const now = Date.now();
  if (readVerifiedLogoTokenCache(hash, now)) return true;

  const validated = await validateAuthToken(token);
  if (!validated.ok) return false;

  writeVerifiedLogoTokenCache(hash, now);
  return true;
}

async function isAuthorizedLogoCaller(): Promise<boolean> {
  let cookieToken: string | undefined;
  try {
    cookieToken = (await cookies()).get(AUTH_COOKIE)?.value;
  } catch {
    cookieToken = undefined;
  }

  if (cookieToken) {
    return validateCachedToken(cookieToken);
  }

  const adminUrl = process.env.TINA_ADMIN_API_URL?.trim();
  const internalSecret = process.env.TINA_INTERNAL_API_SECRET?.trim();
  const bakedApiKey = process.env.TINA_API_KEY?.trim();

  if (adminUrl) {
    // In zero-login single-key self-hosted mode (e.g. TINA Lite), validate the configured
    // TINA_API_KEY through admin-api. Never accept TINA_BOT_API_KEY or fail open when
    // TINA_INTERNAL_API_SECRET is missing.
    if (internalSecret && bakedApiKey) {
      return validateCachedToken(bakedApiKey);
    }
    return false;
  }

  return Boolean(bakedApiKey || process.env.TINA_BOT_API_KEY?.trim());
}

function makeLogoResponse(bytes: Uint8Array, contentType: string): Response {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Response(copy.buffer, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "private, max-age=86400, stale-while-revalidate=604800",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    },
  });
}

function makeMissResponse(cacheControl = "private, max-age=300"): Response {
  return new Response(null, {
    status: 404,
    headers: {
      "Cache-Control": cacheControl,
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

  if (workspacePilotMode()) {
    if (!(await canUseWorkspacePilot("workspace/okf/status", "GET"))) {
      return new Response(JSON.stringify({ error: "not_found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
  } else if (!(await isAuthorizedLogoCaller())) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (process.env.TINA_DISABLE_EXTERNAL_LOGOS === "1") {
    return makeMissResponse("no-store");
  }

  const domain = normalizePublicCompanyDomain(req.nextUrl.searchParams.get("domain"));
  if (!domain) {
    return new Response(JSON.stringify({ error: "invalid_domain" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const entry = await getOrFetchLogoEntry(domain);
  return entry.kind === "hit"
    ? makeLogoResponse(entry.bytes, entry.contentType)
    : makeMissResponse();
}
