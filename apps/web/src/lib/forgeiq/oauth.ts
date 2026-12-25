import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  getGitHubOAuthConfig,
  getSessionTtlSeconds,
  getStateSigningSecret,
  isProductionRuntime,
  type GitHubOAuthConfig,
} from "./config";
import { asDatabaseError, requirePool, withTransaction } from "./db";
import { ForgeIQServiceError } from "./errors";
import {
  createSession,
  generateOpaqueToken,
  getRequestCookie,
  OAUTH_STATE_COOKIE,
  resolveRequestSession,
  type SessionUser,
} from "./sessions";

const STATE_TTL_SECONDS = 600;
const PROVIDER = "github";

export interface OAuthStatePayload {
  nonce: string;
  mode: "login" | "link";
  userId?: string;
  next: string;
  issuedAt: number;
  expiresAt: number;
}

export interface GitHubIdentityProfile {
  subject: string;
  login: string;
  name: string | null;
  email: string;
  avatarUrl: string | null;
  profile: Record<string, unknown>;
}

function base64UrlEncode(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function base64UrlDecode(value: string): string {
  return Buffer.from(value, "base64url").toString("utf8");
}

export function sanitizeNextPath(value: string | null | undefined): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/app";
  try {
    const base = "https://forgeiq.invalid";
    const resolved = new URL(value, base);
    if (resolved.origin !== base) return "/app";
    return `${resolved.pathname}${resolved.search}`;
  } catch {
    return "/app";
  }
}

export function signOAuthState(payload: OAuthStatePayload, secret = getStateSigningSecret()): string {
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const signature = createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

export function verifyOAuthState(raw: string | null, now = new Date(), secret = getStateSigningSecret()): OAuthStatePayload | null {
  if (!raw) return null;
  const separator = raw.indexOf(".");
  if (separator < 1 || separator === raw.length - 1) return null;
  const encoded = raw.slice(0, separator);
  const providedSignature = raw.slice(separator + 1);
  const expectedSignature = createHmac("sha256", secret).update(encoded).digest("base64url");
  const providedBuffer = Buffer.from(providedSignature, "utf8");
  const expectedBuffer = Buffer.from(expectedSignature, "utf8");
  if (providedBuffer.length !== expectedBuffer.length || !timingSafeEqual(providedBuffer, expectedBuffer)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(base64UrlDecode(encoded)) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.nonce !== "string" || record.nonce.length < 16
    || (record.mode !== "login" && record.mode !== "link")
    || typeof record.issuedAt !== "number" || typeof record.expiresAt !== "number"
    || typeof record.next !== "string"
    || (record.mode === "link" && typeof record.userId !== "string")
  ) {
    return null;
  }
  if (record.expiresAt <= now.getTime() / 1000 || record.issuedAt > now.getTime() / 1000 + 60) return null;
  return {
    nonce: record.nonce,
    mode: record.mode,
    ...(typeof record.userId === "string" ? { userId: record.userId } : {}),
    next: sanitizeNextPath(record.next),
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
  };
}

export function oauthStateCookieOptions(): {
  httpOnly: true;
  sameSite: "lax";
  secure: boolean;
  path: string;
  maxAge: number;
} {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: isProductionRuntime(),
    path: "/api/auth/github",
    maxAge: STATE_TTL_SECONDS,
  };
}

export function oauthCallbackUrl(request: Request, config: GitHubOAuthConfig): string {
  if (config.redirectUri) return config.redirectUri;
  return new URL("/api/auth/github/callback", request.url).toString();
}

export function createGitHubAuthorizationRequest(
  request: Request,
  options: { mode: "login" | "link"; userId?: string; next?: string | null }
): { url: string; stateCookie: string; cookieMaxAge: number } {
  const config = getGitHubOAuthConfig();
  if (!config) {
    throw new ForgeIQServiceError("AUTH_NOT_CONFIGURED", "GitHub OAuth sign-in is not configured.");
  }
  const now = Math.floor(Date.now() / 1000);
  const payload: OAuthStatePayload = {
    nonce: generateOpaqueToken(24),
    mode: options.mode,
    ...(options.mode === "link" && options.userId ? { userId: options.userId } : {}),
    next: sanitizeNextPath(options.next),
    issuedAt: now,
    expiresAt: now + STATE_TTL_SECONDS,
  };
  const stateCookie = signOAuthState(payload);
  const url = new URL(config.authorizeUrl);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", oauthCallbackUrl(request, config));
  url.searchParams.set("scope", "read:user user:email");
  url.searchParams.set("state", payload.nonce);
  url.searchParams.set("allow_signup", "true");
  return { url: url.toString(), stateCookie, cookieMaxAge: STATE_TTL_SECONDS };
}

interface GitHubTokenResponse {
  access_token?: unknown;
  token_type?: unknown;
  error?: unknown;
  error_description?: unknown;
}

async function exchangeGitHubCode(config: GitHubOAuthConfig, code: string, redirectUri: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(config.tokenUrl, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "forgeiq-web",
      },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: redirectUri,
      }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new ForgeIQServiceError("SERVICE_UNAVAILABLE", "GitHub sign-in is temporarily unavailable.");
  }
  if (!response.ok) {
    throw new ForgeIQServiceError("SERVICE_UNAVAILABLE", "GitHub sign-in token exchange failed.");
  }
  let payload: GitHubTokenResponse;
  try {
    payload = (await response.json()) as GitHubTokenResponse;
  } catch {
    throw new ForgeIQServiceError("SERVICE_UNAVAILABLE", "GitHub returned an invalid sign-in response.");
  }
  if (typeof payload.access_token !== "string" || payload.access_token.length < 8) {
    throw new ForgeIQServiceError("UNAUTHENTICATED", "GitHub sign-in was not completed.");
  }
  return payload.access_token;
}

async function githubGetJson(apiBaseUrl: string, path: string, accessToken: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl}${path}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${accessToken}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "forgeiq-web",
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new ForgeIQServiceError("SERVICE_UNAVAILABLE", "GitHub profile lookup is temporarily unavailable.");
  }
  if (!response.ok) {
    throw new ForgeIQServiceError("SERVICE_UNAVAILABLE", `GitHub profile lookup failed (HTTP ${response.status}).`);
  }
  try {
    return await response.json();
  } catch {
    throw new ForgeIQServiceError("SERVICE_UNAVAILABLE", "GitHub returned an invalid profile response.");
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Fetches the GitHub user profile and a verified email. The OAuth token is held only in this call. */
export async function fetchGitHubIdentityProfile(accessToken: string): Promise<GitHubIdentityProfile> {
  const config = getGitHubOAuthConfig();
  if (!config) throw new ForgeIQServiceError("AUTH_NOT_CONFIGURED", "GitHub OAuth sign-in is not configured.");
  const userPayload = asRecord(await githubGetJson(config.apiBaseUrl, "/user", accessToken));
  if (!userPayload || typeof userPayload.id !== "number" || !Number.isSafeInteger(userPayload.id) || typeof userPayload.login !== "string") {
    throw new ForgeIQServiceError("SERVICE_UNAVAILABLE", "GitHub returned an invalid user profile.");
  }

  let verifiedEmail: string | null = null;
  try {
    const emailPayload = await githubGetJson(config.apiBaseUrl, "/user/emails", accessToken);
    if (Array.isArray(emailPayload)) {
      const emails = emailPayload
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null)
        .filter((entry) => entry.verified === true && typeof entry.email === "string");
      const primary = emails.find((entry) => entry.primary === true);
      const picked = primary ?? emails[0];
      if (picked && typeof picked.email === "string") verifiedEmail = picked.email.trim().toLowerCase();
    }
  } catch (error) {
    // A user token may lack user:email; never fall back to an unverified profile email for account linking.
    if (!(error instanceof ForgeIQServiceError)) throw error;
  }

  if (!verifiedEmail) {
    throw new ForgeIQServiceError(
      "UNAUTHENTICATED",
      "A verified GitHub email address is required. Grant the user:email scope and verify an email on GitHub."
    );
  }

  const name = typeof userPayload.name === "string" && userPayload.name.trim().length > 0
    ? userPayload.name.trim().slice(0, 200)
    : userPayload.login;
  return {
    subject: String(userPayload.id),
    login: userPayload.login.slice(0, 100),
    name,
    email: verifiedEmail,
    avatarUrl: typeof userPayload.avatar_url === "string" ? userPayload.avatar_url : null,
    profile: {
      login: userPayload.login,
      htmlUrl: typeof userPayload.html_url === "string" ? userPayload.html_url : null,
      type: typeof userPayload.type === "string" ? userPayload.type : null,
    },
  };
}

function slugify(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return slug.length > 0 ? slug : "workspace";
}

async function createDefaultOrganization(client: PoolClient, user: SessionUser): Promise<void> {
  const existing = await client.query(
    "SELECT 1 FROM forgeiq_organization_memberships WHERE user_id = $1 LIMIT 1",
    [user.id]
  );
  if ((existing.rowCount ?? 0) > 0) return;
  const organizationId = `org_${randomUUID()}`;
  let baseSlug = slugify(user.displayName || user.email.split("@")[0] || "workspace");
  let slug = baseSlug;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const conflict = await client.query("SELECT 1 FROM forgeiq_organizations WHERE slug = $1", [slug]);
    if ((conflict.rowCount ?? 0) === 0) break;
    baseSlug = `${baseSlug.slice(0, 32)}-${generateOpaqueToken(3).toLowerCase().replace(/[^a-z0-9]/g, "x")}`;
    slug = baseSlug;
  }
  if ((await client.query("SELECT 1 FROM forgeiq_organizations WHERE slug = $1", [slug])).rowCount) {
    slug = `${slugify(user.displayName)}-${randomUUID().slice(0, 8)}`;
  }
  const displayName = `${user.displayName.split(/\s+/)[0] ?? "Personal"}'s workspace`.slice(0, 120);
  await client.query(
    `INSERT INTO forgeiq_organizations (id, name, slug, billing_email)
     VALUES ($1, $2, $3, $4)`,
    [organizationId, displayName, slug, user.email]
  );
  await client.query(
    `INSERT INTO forgeiq_organization_memberships (organization_id, user_id, role)
     VALUES ($1, $2, 'OWNER')`,
    [organizationId, user.id]
  );
}

interface UpsertedUser {
  user: SessionUser;
  created: boolean;
}

async function upsertGitHubIdentity(
  pool: Pool,
  profile: GitHubIdentityProfile,
  options: { linkUserId?: string }
): Promise<UpsertedUser> {
  return withTransaction(pool, async (client) => {
    if (options.linkUserId) {
      const existing = await client.query(
        "SELECT user_id FROM forgeiq_identities WHERE provider = $1 AND provider_subject = $2",
        [PROVIDER, profile.subject]
      );
      if ((existing.rowCount ?? 0) > 0 && String(existing.rows[0]?.user_id) !== options.linkUserId) {
        throw new ForgeIQServiceError("CONFLICT", "This GitHub account is already linked to another ForgeIQ user.");
      }
      const userResult = await client.query("SELECT * FROM forgeiq_users WHERE id = $1 FOR UPDATE", [options.linkUserId]);
      const userRow = userResult.rows[0] as Record<string, unknown> | undefined;
      if (!userRow) throw new ForgeIQServiceError("NOT_FOUND", "The account to link no longer exists.");
      await client.query(
        `INSERT INTO forgeiq_identities (id, user_id, provider, provider_subject, email, email_verified, profile)
         VALUES ($1, $2, $3, $4, $5, true, $6::jsonb)
         ON CONFLICT (provider, provider_subject) DO UPDATE
         SET email = EXCLUDED.email, email_verified = true, profile = EXCLUDED.profile, updated_at = now()
         WHERE forgeiq_identities.user_id = EXCLUDED.user_id`,
        [randomUUID(), options.linkUserId, PROVIDER, profile.subject, profile.email, JSON.stringify(profile.profile)]
      );
      if (profile.avatarUrl) {
        await client.query(
          "UPDATE forgeiq_users SET avatar_url = $2, updated_at = now() WHERE id = $1 AND (avatar_url IS NULL OR avatar_url = '')",
          [options.linkUserId, profile.avatarUrl]
        );
      }
      return {
        created: false,
        user: {
          id: String(userRow.id),
          email: String(userRow.email),
          displayName: String(userRow.display_name ?? profile.name ?? "user"),
          avatarUrl: userRow.avatar_url === null ? null : String(userRow.avatar_url),
          emailVerified: userRow.email_verified === true,
        },
      };
    }

    const existingIdentity = await client.query(
      `SELECT u.id, u.email, u.display_name, u.avatar_url, u.email_verified
       FROM forgeiq_identities i JOIN forgeiq_users u ON u.id = i.user_id
       WHERE i.provider = $1 AND i.provider_subject = $2`,
      [PROVIDER, profile.subject]
    );
    if ((existingIdentity.rowCount ?? 0) > 0) {
      const row = existingIdentity.rows[0] as Record<string, unknown>;
      await client.query(
        `UPDATE forgeiq_identities SET email = $2, email_verified = true, profile = $3::jsonb, updated_at = now()
         WHERE provider = $1 AND provider_subject = $4`,
        [PROVIDER, profile.email, JSON.stringify(profile.profile), profile.subject]
      );
      await client.query(
        `UPDATE forgeiq_users
         SET display_name = $2, avatar_url = COALESCE($3, avatar_url), updated_at = now()
         WHERE id = $1`,
        [String(row.id), profile.name, profile.avatarUrl]
      );
      return {
        created: false,
        user: {
          id: String(row.id),
          email: String(row.email),
          displayName: String(profile.name ?? row.display_name ?? "user"),
          avatarUrl: profile.avatarUrl ?? (row.avatar_url === null ? null : String(row.avatar_url)),
          emailVerified: true,
        },
      };
    }

    // Account linking only when the email is verified by GitHub. Never link on
    // an unverified address supplied by the OAuth user profile.
    const existingUser = await client.query(
      "SELECT id FROM forgeiq_users WHERE lower(email) = lower($1) AND email_verified = true FOR UPDATE",
      [profile.email]
    );
    let userId: string;
    let created = false;
    if ((existingUser.rowCount ?? 0) > 0) {
      userId = String(existingUser.rows[0]?.id);
      await client.query(
        `UPDATE forgeiq_users SET updated_at = now(), avatar_url = COALESCE(avatar_url, $2) WHERE id = $1`,
        [userId, profile.avatarUrl]
      );
    } else {
      userId = `usr_${randomUUID()}`;
      created = true;
      await client.query(
        `INSERT INTO forgeiq_users (id, email, display_name, avatar_url, email_verified)
         VALUES ($1, $2, $3, $4, true)`,
        [userId, profile.email, profile.name, profile.avatarUrl]
      );
    }
    await client.query(
      `INSERT INTO forgeiq_identities (id, user_id, provider, provider_subject, email, email_verified, profile)
       VALUES ($1, $2, $3, $4, $5, true, $6::jsonb)
       ON CONFLICT (provider, provider_subject) DO NOTHING`,
      [randomUUID(), userId, PROVIDER, profile.subject, profile.email, JSON.stringify(profile.profile)]
    );
    const userResult = await client.query("SELECT * FROM forgeiq_users WHERE id = $1", [userId]);
    const userRow = userResult.rows[0] as Record<string, unknown>;
    return {
      created,
      user: {
        id: String(userRow.id),
        email: String(userRow.email),
        displayName: String(userRow.display_name),
        avatarUrl: userRow.avatar_url === null ? null : String(userRow.avatar_url),
        emailVerified: userRow.email_verified === true,
      },
    };
  });
}

export interface CompleteGitHubOAuthResult {
  token: string;
  expiresAt: string;
  user: SessionUser;
  redirectTo: string;
  mode: "login" | "link";
}

/**
 * Completes the GitHub OAuth callback: verifies the signed state cookie,
 * exchanges the one-time code, resolves/links the persistent user, creates a
 * server-side session and never persists the GitHub access token.
 */
export async function completeGitHubOAuth(request: Request): Promise<CompleteGitHubOAuthResult> {
  const config = getGitHubOAuthConfig();
  if (!config) throw new ForgeIQServiceError("AUTH_NOT_CONFIGURED", "GitHub OAuth sign-in is not configured.");
  const url = new URL(request.url);
  if (url.searchParams.get("error")) {
    throw new ForgeIQServiceError("UNAUTHENTICATED", "GitHub sign-in was cancelled or denied.");
  }
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) {
    throw new ForgeIQServiceError("INVALID_REQUEST", "GitHub OAuth callback is missing code or state.");
  }
  const rawStateCookie = getRequestCookie(request, OAUTH_STATE_COOKIE);
  const statePayload = verifyOAuthState(rawStateCookie);
  if (!statePayload || statePayload.nonce !== state) {
    throw new ForgeIQServiceError("UNAUTHENTICATED", "GitHub OAuth state validation failed.");
  }

  if (statePayload.mode === "link") {
    const session = await resolveRequestSession(request);
    if (!session || session.user.id !== statePayload.userId) {
      throw new ForgeIQServiceError("UNAUTHENTICATED", "Sign in before linking a GitHub account.");
    }
  }

  const accessToken = await exchangeGitHubCode(config, code, oauthCallbackUrl(request, config));
  const profile = await fetchGitHubIdentityProfile(accessToken);
  const pool = requirePool();
  const linkUserId = statePayload.mode === "link" ? statePayload.userId : undefined;
  const upserted = await upsertGitHubIdentity(pool, profile, linkUserId ? { linkUserId } : {});
  if (statePayload.mode === "login" && upserted.created) {
    await withTransaction(pool, async (client) => {
      await createDefaultOrganization(client, upserted.user);
    });
  }
  const session = await createSession(pool, upserted.user.id, {
    userAgent: request.headers.get("user-agent"),
  });
  return {
    token: session.token,
    expiresAt: session.expiresAt,
    user: upserted.user,
    mode: statePayload.mode,
    redirectTo: statePayload.mode === "link" ? "/app/settings/organization?linked=github" : statePayload.next,
  };
}

export function sessionCookieMaxAge(): number {
  return getSessionTtlSeconds();
}

// Keep imports honest for call sites that construct DB errors from this module.
export type { Pool };
export { asDatabaseError };
