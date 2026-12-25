import { NextResponse } from "next/server";
import { createGitHubAuthorizationRequest } from "@/lib/forgeiq/oauth";
import { routeHandler } from "@/lib/forgeiq/http";

export const dynamic = "force-dynamic";

/** Starts the GitHub OAuth sign-in flow. Sets a signed, short-lived state cookie. */
export const GET = routeHandler(async ({ request }) => {
  const result = createGitHubAuthorizationRequest(request, { mode: "login" });
  const response = NextResponse.redirect(result.url);
  response.cookies.set("forgeiq_oauth_state", result.stateCookie, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/api/auth/github",
    maxAge: result.cookieMaxAge,
  });
  return response;
});
