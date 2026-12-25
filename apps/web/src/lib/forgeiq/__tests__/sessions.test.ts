import { describe, expect, it } from "vitest";
import {
  hashOpaqueToken,
  generateOpaqueToken,
  parseCookieHeader,
  getRequestCookie,
  sessionCookieOptions,
  clearSessionCookieOptions,
  SESSION_COOKIE,
  ACTIVE_ORGANIZATION_COOKIE,
  OAUTH_STATE_COOKIE,
} from "../sessions";

describe("opaque session tokens", () => {
  it("hashes a token deterministically to a SHA-256 hex string", () => {
    const token = generateOpaqueToken();
    const hash = hashOpaqueToken(token);
    expect(hash).toBe(hashOpaqueToken(token));
    expect(hash.length).toBe(64);
    expect(/^[0-9a-f]{64}$/.test(hash)).toBe(true);
  });

  it("generates distinct tokens", () => {
    const a = generateOpaqueToken();
    const b = generateOpaqueToken();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThan(0);
  });

  it("generates a token of the requested byte length", () => {
    expect(generateOpaqueToken(16).length).toBe(generateOpaqueToken(16).length);
    expect(generateOpaqueToken(64).length).toBeGreaterThan(generateOpaqueToken(16).length);
  });
});

describe("cookie parsing", () => {
  it("parses a cookie header into name/value pairs", () => {
    expect(parseCookieHeader("forgeiq_session=abc; forgeiq_org=org_1")).toEqual({
      forgeiq_session: "abc",
      forgeiq_org: "org_1",
    });
  });

  it("handles empty and malformed cookie headers", () => {
    expect(parseCookieHeader(null)).toEqual({});
    expect(parseCookieHeader("")).toEqual({});
    expect(parseCookieHeader("=value; forged=")).toEqual({ forged: "" });
  });

  it("getRequestCookie returns a single cookie or null", () => {
    const req = new Request("http://localhost/", { headers: { cookie: "forgeiq_session=token-123" } });
    expect(getRequestCookie(req, SESSION_COOKIE)).toBe("token-123");
    expect(getRequestCookie(req, "missing")).toBeNull();
  });
});

describe("session cookie options", () => {
  it("returns HttpOnly, SameSite=Lax session cookie options", () => {
    const opts = sessionCookieOptions();
    expect(opts.httpOnly).toBe(true);
    expect(opts.sameSite).toBe("lax");
    expect(opts.path).toBe("/");
    expect(opts.maxAge).toBeGreaterThan(0);
  });

  it("returns clear options with maxAge 0", () => {
    const opts = clearSessionCookieOptions();
    expect(opts.maxAge).toBe(0);
    expect(opts.httpOnly).toBe(true);
    expect(opts.sameSite).toBe("lax");
  });

  it("exposes the expected cookie names", () => {
    expect(SESSION_COOKIE).toBe("forgeiq_session");
    expect(ACTIVE_ORGANIZATION_COOKIE).toBe("forgeiq_org");
    expect(OAUTH_STATE_COOKIE).toBe("forgeiq_oauth_state");
  });
});
