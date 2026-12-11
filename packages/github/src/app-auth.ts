import { createSign } from "node:crypto";

interface GitHubTokenResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type GitHubTokenFetch = (url: string, init: {
  method: "POST";
  headers: Record<string, string>;
}) => Promise<GitHubTokenResponse>;

export interface CreateGitHubInstallationTokenOptions {
  appId: string;
  privateKey: string;
  installationId: number;
  apiBaseUrl?: string;
  fetch?: GitHubTokenFetch;
  now?: Date;
}

export interface GitHubInstallationToken {
  token: string;
  expiresAt: string;
  permissions: Record<string, string>;
}

export class GitHubAppAuthError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "GitHubAppAuthError";
  }
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function normalizePrivateKey(privateKey: string): string {
  return privateKey.replaceAll("\\n", "\n").replaceAll("\r\n", "\n").trim();
}

function validateApiBase(apiBaseUrl: string): string {
  const base = new URL(apiBaseUrl);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new Error("GitHub API base URL must use HTTPS and must not contain credentials, query parameters or a fragment.");
  }
  return base.toString().replace(/\/$/, "");
}

/** Creates the short-lived RS256 JWT used to authenticate as a GitHub App. */
export function createGitHubAppJwt(appId: string, privateKey: string, now = new Date()): string {
  if (!/^\d{1,20}$/.test(appId)) throw new Error("GitHub App ID must contain 1–20 digits.");
  const normalizedKey = normalizePrivateKey(privateKey);
  if (!normalizedKey.includes("-----BEGIN") || !normalizedKey.includes("PRIVATE KEY-----")) {
    throw new Error("A PEM-encoded GitHub App private key is required.");
  }

  const issuedAt = Math.floor(now.getTime() / 1000) - 60;
  const expiresAt = issuedAt + 600;
  const unsigned = `${base64UrlJson({ alg: "RS256", typ: "JWT" })}.${base64UrlJson({ iat: issuedAt, exp: expiresAt, iss: appId })}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(normalizedKey).toString("base64url");
  return `${unsigned}.${signature}`;
}

const defaultFetch: GitHubTokenFetch = async (url, init) => globalThis.fetch(url, init);

/** Exchanges a GitHub App JWT for a short-lived installation access token. */
export async function createGitHubInstallationToken(
  options: CreateGitHubInstallationTokenOptions
): Promise<GitHubInstallationToken> {
  if (!Number.isSafeInteger(options.installationId) || options.installationId < 1) {
    throw new Error("GitHub installationId must be a positive integer.");
  }
  const apiBase = validateApiBase(options.apiBaseUrl ?? "https://api.github.com/");
  const jwt = createGitHubAppJwt(options.appId, options.privateKey, options.now);
  const endpoint = `${apiBase}/app/installations/${options.installationId}/access_tokens`;
  const response = await (options.fetch ?? defaultFetch)(endpoint, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${jwt}`,
      "X-GitHub-Api-Version": "2022-11-28"
    }
  });
  if (!response.ok) throw new GitHubAppAuthError(`GitHub installation-token exchange failed (${response.status}).`, response.status);
  const payload: unknown = await response.json();
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new GitHubAppAuthError("GitHub returned an invalid installation-token response.");
  }
  const record = payload as Record<string, unknown>;
  if (typeof record.token !== "string" || record.token.trim().length === 0
    || typeof record.expires_at !== "string" || !Number.isFinite(Date.parse(record.expires_at))) {
    throw new GitHubAppAuthError("GitHub installation-token response is missing a valid token or expiration timestamp.");
  }
  const permissions: Record<string, string> = {};
  if (typeof record.permissions === "object" && record.permissions !== null && !Array.isArray(record.permissions)) {
    for (const [permission, access] of Object.entries(record.permissions)) {
      if (typeof access === "string") permissions[permission] = access;
    }
  }
  return { token: record.token, expiresAt: record.expires_at, permissions };
}
