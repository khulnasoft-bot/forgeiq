import { afterEach, describe, expect, it, vi } from "vitest";
import {
  signOAuthState,
  verifyOAuthState,
  sanitizeNextPath,
  createGitHubAuthorizationRequest,
  type OAuthStatePayload,
} from "../oauth";
import { ForgeIQServiceError } from "../errors";

const ORIGINAL_ENV = { ...process.env };

function restoreEnv() {
  for (const key of Object.keys(ORIGINAL_ENV)) {
    if (process.env[key] === undefined && ORIGINAL_ENV[key] !== undefined) delete process.env[key];
    else if (process.env[key] !== ORIGINAL_ENV[key]) process.env[key] = ORIGINAL_ENV[key];
  }
  // Ensure OAuth-related env is cleared unless set by a test.
  for (const key of [
    "FORGEIQ_GITHUB_OAUTH_CLIENT_ID",
    "FORGEIQ_GITHUB_OAUTH_CLIENT_SECRET",
    "FORGEIQ_SESSION_SECRET",
  ]) {
    if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL_ENV[key];
  }
}

afterEach(restoreEnv);

describe("OAuth state signing", () => {
  const basePayload: OAuthStatePayload = {
    nonce: "nonce1234567890abcdef",
    mode: "login",
    next: "/app/pull-requests",
    issuedAt: 1_000_000,
    expiresAt: 2_000_000,
  };

  it("signs and verifies a state payload", () => {
    process.env.FORGEIQ_SESSION_SECRET = "0123456789abcdef0123456789abcdef";
    const signed = signOAuthState(basePayload);
    expect(typeof signed).toBe("string");
    expect(signed.split(".").length).toBe(2);
    const verified = verifyOAuthState(signed, new Date(1_500_000 * 1000));
    expect(verified).toMatchObject({ nonce: basePayload.nonce, mode: "login", next: "/app/pull-requests" });
  });

  it("rejects a tampered signature", () => {
    process.env.FORGEIQ_SESSION_SECRET = "0123456789abcdef0123456789abcdef";
    const signed = signOAuthState(basePayload);
    const tampered = signed.split(".")[0] + ".tampered-signature";
    expect(verifyOAuthState(tampered, new Date(1_500_000 * 1000))).toBeNull();
  });

  it("rejects an expired state", () => {
    process.env.FORGEIQ_SESSION_SECRET = "0123456789abcdef0123456789abcdef";
    const signed = signOAuthState(basePayload);
    expect(verifyOAuthState(signed, new Date(3_000_000 * 1000))).toBeNull();
  });

  it("rejects null or malformed state", () => {
    process.env.FORGEIQ_SESSION_SECRET = "0123456789abcdef0123456789abcdef";
    expect(verifyOAuthState(null)).toBeNull();
    expect(verifyOAuthState("not-a-state", new Date())).toBeNull();
    expect(verifyOAuthState("abc", new Date())).toBeNull();
  });
});

describe("sanitizeNextPath", () => {
  it("allows relative paths", () => {
    expect(sanitizeNextPath("/app/pull-requests")).toBe("/app/pull-requests");
    expect(sanitizeNextPath("/app?x=1")).toBe("/app?x=1");
  });

  it("rejects absolute URLs, protocol-relative paths, and backslashes", () => {
    expect(sanitizeNextPath("https://evil.com/")).toBe("/app");
    expect(sanitizeNextPath("//evil.com/")).toBe("/app");
    expect(sanitizeNextPath("\\\\evil\\")).toBe("/app");
    expect(sanitizeNextPath(null as unknown as string)).toBe("/app");
    expect(sanitizeNextPath("")).toBe("/app");
  });
});

describe("createGitHubAuthorizationRequest", () => {
  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000_000_000_000);

  afterEach(() => {
    nowSpy.mockRestore();
  });

  it("builds the GitHub authorization URL and state cookie when configured", () => {
    process.env.FORGEIQ_GITHUB_OAUTH_CLIENT_ID = "client-id";
    process.env.FORGEIQ_GITHUB_OAUTH_CLIENT_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    process.env.FORGEIQ_SESSION_SECRET = "0123456789abcdef0123456789abcdef";

    const request = new Request("https://forgeiq.example/api/auth/github");
    const result = createGitHubAuthorizationRequest(request, { mode: "login", next: "/app" });

    expect(result.url).toContain("https://github.com/login/oauth/authorize");
    expect(new URL(result.url).searchParams.get("client_id")).toBe("client-id");
    expect(new URL(result.url).searchParams.get("scope")).toBe("read:user user:email");
    expect(new URL(result.url).searchParams.get("state")).toBeDefined();
    expect(result.stateCookie).toBeDefined();
    expect(result.cookieMaxAge).toBe(600);
  });

  it("throws AUTH_NOT_CONFIGURED when OAuth is not configured", () => {
    delete process.env.FORGEIQ_GITHUB_OAUTH_CLIENT_ID;
    delete process.env.FORGEIQ_GITHUB_OAUTH_CLIENT_SECRET;
    const request = new Request("https://forgeiq.example/api/auth/github");
    expect(() => createGitHubAuthorizationRequest(request, { mode: "login" })).toThrow(ForgeIQServiceError);
    expect(() => createGitHubAuthorizationRequest(request, { mode: "login" })).toThrow(
      "GitHub OAuth sign-in is not configured."
    );
  });
});
