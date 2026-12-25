import { NextResponse } from "next/server";
import { getRequestCookie, SESSION_COOKIE, revokeSessionByToken } from "@/lib/forgeiq/sessions";
import { requirePool } from "@/lib/forgeiq/db";
import { routeHandler } from "@/lib/forgeiq/http";

export const dynamic = "force-dynamic";

/** Revokes the current server session and clears the session cookies. */
export const POST = routeHandler(async ({ request }) => {
  const pool = requirePool();
  const token = getRequestCookie(request, SESSION_COOKIE);
  if (token) {
    await revokeSessionByToken(pool, token).catch(() => {
      // Best-effort revocation; the cookies are cleared regardless.
    });
  }
  const response = NextResponse.json({ ok: true });
  response.cookies.set("forgeiq_session", "", { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 0 });
  response.cookies.set("forgeiq_org", "", { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 0 });
  return response;
});
