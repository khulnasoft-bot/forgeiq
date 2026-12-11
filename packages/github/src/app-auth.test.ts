import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import {
  createGitHubAppJwt,
  createGitHubInstallationToken,
  GitHubAppAuthError,
  type GitHubTokenFetch
} from "./app-auth.js";

const fixedNow = new Date("2026-12-11T00:00:00.000Z");

function makeKeyPair(): { privateKey: string; publicKey: string } {
  const pair = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" }
  });
  return pair;
}

test("creates a verifiable short-lived RS256 GitHub App JWT", () => {
  const pair = makeKeyPair();
  const jwt = createGitHubAppJwt("123456", pair.privateKey, fixedNow);
  const [header, payload, signature] = jwt.split(".");
  assert.ok(header && payload && signature);
  const message = `${header}.${payload}`;
  assert.equal(verify("RSA-SHA256", Buffer.from(message), pair.publicKey, Buffer.from(signature, "base64url")), true);
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString("utf8")), { alg: "RS256", typ: "JWT" });
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { iss: string; iat: number; exp: number };
  assert.equal(claims.iss, "123456");
  assert.equal(claims.exp - claims.iat, 600);
});

test("exchanges the app JWT for an installation token", async () => {
  const pair = makeKeyPair();
  let requestUrl = "";
  let authorization = "";
  const fakeFetch: GitHubTokenFetch = async (url, init) => {
    requestUrl = url;
    authorization = init.headers.Authorization ?? "";
    return {
      ok: true,
      status: 201,
      json: async () => ({
        token: "ghs_test_installation_token",
        expires_at: "2026-12-11T01:00:00Z",
        permissions: { contents: "read", pull_requests: "read" }
      })
    };
  };
  const result = await createGitHubInstallationToken({
    appId: "123456",
    privateKey: pair.privateKey,
    installationId: 987,
    apiBaseUrl: "https://api.example.test",
    fetch: fakeFetch,
    now: fixedNow
  });
  assert.equal(requestUrl, "https://api.example.test/app/installations/987/access_tokens");
  assert.match(authorization, /^Bearer [A-Za-z0-9_.-]+$/);
  assert.equal(result.token, "ghs_test_installation_token");
  assert.equal(result.permissions.contents, "read");
});

test("rejects invalid app credentials and failed token exchanges", async () => {
  const pair = makeKeyPair();
  assert.throws(() => createGitHubAppJwt("not-an-id", pair.privateKey, fixedNow), /app id/i);
  const failedFetch: GitHubTokenFetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
  await assert.rejects(
    createGitHubInstallationToken({ appId: "123", privateKey: pair.privateKey, installationId: 1, fetch: failedFetch, now: fixedNow }),
    (error: unknown) => error instanceof GitHubAppAuthError && error.status === 401
  );
});
