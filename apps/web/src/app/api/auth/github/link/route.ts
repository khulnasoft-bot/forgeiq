import { NextResponse } from "next/server";
import { completeGitHubOAuth } from "@/lib/forgeiq/oauth";
import { routeHandler } from "@/lib/forgeiq/http";

export const dynamic = "force-dynamic";

/** Links a GitHub account to the currently signed-in ForgeIQ user. */
export const POST = routeHandler(async ({ request }) => {
  const result = await completeGitHubOAuth(request);

  const response = NextResponse.json({ ok: true, redirectTo: result.redirectTo });
  response.cookies.set("forgeiq_session", result.token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: result.expiresAt ? Math.max(0, Math.floor((new Date(result.expiresAt).getTime() - Date.now()) / 1000)) : undefined,
  });
  return response;
});
