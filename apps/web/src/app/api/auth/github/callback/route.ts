import { NextResponse } from "next/server";
import { completeGitHubOAuth } from "@/lib/forgeiq/oauth";
import { routeHandler } from "@/lib/forgeiq/http";

export const dynamic = "force-dynamic";

/** Completes the GitHub OAuth callback: creates a server session and redirects. */
export const GET = routeHandler(async ({ request }) => {
  const result = await completeGitHubOAuth(request);

  const response = NextResponse.redirect(new URL(result.redirectTo, request.url));
  response.cookies.set("forgeiq_session", result.token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: result.expiresAt ? Math.max(0, Math.floor((new Date(result.expiresAt).getTime() - Date.now()) / 1000)) : undefined,
  });
  return response;
});
