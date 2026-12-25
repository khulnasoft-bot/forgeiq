import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { OrganizationRole, PlatformRole, Principal } from "./auth";
import { getSessionTtlSeconds, isProductionRuntime } from "./config";
import { asDatabaseError, requirePool } from "./db";
import { ForgeIQServiceError } from "./errors";

export const SESSION_COOKIE = "forgeiq_session";
export const ACTIVE_ORGANIZATION_COOKIE = "forgeiq_org";
export const OAUTH_STATE_COOKIE = "forgeiq_oauth_state";

export interface SessionUser {
  id: string;
  email: string;
  displayName: string;
  avatarUrl: string | null;
  emailVerified: boolean;
}

export interface OrganizationMembershipSummary {
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  role: OrganizationRole;
  plan: string;
}

export interface ResolvedSession {
  sessionId: string;
  user: SessionUser;
  membership: OrganizationMembershipSummary | null;
  memberships: OrganizationMembershipSummary[];
}

export function hashOpaqueToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateOpaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function parseCookieHeader(header: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    const name = part.slice(0, separator).trim();
    const rawValue = part.slice(separator + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }
  return cookies;
}

export function getRequestCookie(request: Request, name: string): string | null {
  return parseCookieHeader(request.headers.get("cookie"))[name] ?? null;
}

export function sessionCookieOptions(maxAgeSeconds = getSessionTtlSeconds()): {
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
    path: "/",
    maxAge: maxAgeSeconds,
  };
}

export function clearSessionCookieOptions(): {
  httpOnly: true;
  sameSite: "lax";
  secure: boolean;
  path: string;
  maxAge: 0;
} {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: isProductionRuntime(),
    path: "/",
    maxAge: 0,
  };
}

/**
 * Creates a server-side session. Only a random opaque token is sent to the
 * browser; PostgreSQL stores its SHA-256 hash, expiration and revocation state.
 */
export async function createSession(
  pool: Pool,
  userId: string,
  options: { userAgent?: string | null; now?: Date } = {}
): Promise<{ token: string; sessionId: string; expiresAt: string }> {
  const now = options.now ?? new Date();
  const ttlSeconds = getSessionTtlSeconds();
  const token = generateOpaqueToken();
  const sessionId = randomUUID();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  const userAgent = options.userAgent?.slice(0, 500) ?? null;
  try {
    await pool.query(
      `INSERT INTO forgeiq_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at, user_agent)
       VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, $4::timestamptz, $6)`,
      [sessionId, userId, hashOpaqueToken(token), now.toISOString(), expiresAt.toISOString(), userAgent]
    );
    await pool.query(
      "UPDATE forgeiq_users SET last_login_at = $2::timestamptz, updated_at = $2::timestamptz WHERE id = $1",
      [userId, now.toISOString()]
    );
    return { token, sessionId, expiresAt: expiresAt.toISOString() };
  } catch (error) {
    throw asDatabaseError(error);
  }
}

export async function revokeSessionByToken(pool: Pool, token: string): Promise<boolean> {
  try {
    const result = await pool.query(
      `UPDATE forgeiq_sessions
       SET revoked_at = now()
       WHERE token_hash = $1 AND revoked_at IS NULL`,
      [hashOpaqueToken(token)]
    );
    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    throw asDatabaseError(error);
  }
}

export async function revokeAllUserSessions(pool: Pool, userId: string, exceptSessionId?: string): Promise<number> {
  try {
    const result = exceptSessionId
      ? await pool.query(
          `UPDATE forgeiq_sessions SET revoked_at = now()
           WHERE user_id = $1 AND revoked_at IS NULL AND id <> $2`,
          [userId, exceptSessionId]
        )
      : await pool.query(
          `UPDATE forgeiq_sessions SET revoked_at = now()
           WHERE user_id = $1 AND revoked_at IS NULL`,
          [userId]
        );
    return result.rowCount ?? 0;
  } catch (error) {
    throw asDatabaseError(error);
  }
}

function mapMembershipRow(row: Record<string, unknown>): OrganizationMembershipSummary {
  return {
    organizationId: String(row.organization_id),
    organizationName: String(row.organization_name),
    organizationSlug: String(row.organization_slug),
    role: String(row.role) as OrganizationRole,
    plan: String(row.plan ?? "starter"),
  };
}

export async function listMembershipsForUser(pool: Pool, userId: string): Promise<OrganizationMembershipSummary[]> {
  try {
    const result = await pool.query(
      `SELECT m.organization_id, m.role, o.name AS organization_name, o.slug AS organization_slug, o.plan
       FROM forgeiq_organization_memberships m
       JOIN forgeiq_organizations o ON o.id = m.organization_id
       WHERE m.user_id = $1
       ORDER BY m.created_at ASC, o.id ASC`,
      [userId]
    );
    return result.rows.map((row) => mapMembershipRow(row as Record<string, unknown>));
  } catch (error) {
    throw asDatabaseError(error);
  }
}

/**
 * Resolves an opaque session token and the active organization. A supplied
 * active-organization cookie is untrusted input: it is accepted only when a
 * membership row proves the user belongs to that organization.
 */
export async function resolveSessionToken(
  pool: Pool,
  token: string,
  options: { activeOrganizationId?: string | null; now?: Date } = {}
): Promise<ResolvedSession | null> {
  try {
    const result = await pool.query(
      `SELECT s.id AS session_id, s.expires_at, s.revoked_at,
              u.id AS user_id, u.email, u.display_name, u.avatar_url, u.email_verified
       FROM forgeiq_sessions s
       JOIN forgeiq_users u ON u.id = s.user_id
       WHERE s.token_hash = $1
       LIMIT 1`,
      [hashOpaqueToken(token)]
    );
    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    const expiresAt = row.expires_at instanceof Date ? row.expires_at : new Date(String(row.expires_at));
    const now = options.now ?? new Date();
    if (row.revoked_at !== null && row.revoked_at !== undefined) return null;
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= now) {
      await pool.query("UPDATE forgeiq_sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE token_hash = $1", [
        hashOpaqueToken(token),
      ]);
      return null;
    }

    const user: SessionUser = {
      id: String(row.user_id),
      email: String(row.email),
      displayName: String(row.display_name),
      avatarUrl: row.avatar_url === null || row.avatar_url === undefined ? null : String(row.avatar_url),
      emailVerified: row.email_verified === true,
    };
    const memberships = await listMembershipsForUser(pool, user.id);
    let membership: OrganizationMembershipSummary | null = null;
    if (options.activeOrganizationId) {
      membership = memberships.find((entry) => entry.organizationId === options.activeOrganizationId) ?? null;
      if (!membership) {
        throw new ForgeIQServiceError("FORBIDDEN", "The selected organization is not available to this account.");
      }
    } else {
      membership = memberships[0] ?? null;
    }

    // Avoid writing on every request: only update last_seen when it is stale.
    await pool.query(
      `UPDATE forgeiq_sessions SET last_seen_at = $2::timestamptz
       WHERE id = $1 AND last_seen_at < $2::timestamptz - interval '5 minutes'`,
      [String(row.session_id), now.toISOString()]
    );

    return {
      sessionId: String(row.session_id),
      user,
      membership,
      memberships,
    };
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}

export async function resolveRequestSession(
  request: Request,
  options: { requireDatabase?: boolean } = {}
): Promise<ResolvedSession | null> {
  const token = getRequestCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const pool = requirePool();
  if (options.requireDatabase === false) return null;
  const activeOrganizationId = getRequestCookie(request, ACTIVE_ORGANIZATION_COOKIE);
  return resolveSessionToken(pool, token, { activeOrganizationId });
}

export function toPlatformRole(role: OrganizationRole): PlatformRole {
  switch (role) {
    case "OWNER":
      return "owner";
    case "ADMIN":
      return "admin";
    case "DEVELOPER":
      return "developer";
    case "SECURITY_REVIEWER":
      return "security-reviewer";
    case "READ_ONLY":
      return "read-only";
  }
}

export function toOrganizationRole(role: PlatformRole): OrganizationRole {
  switch (role) {
    case "owner":
      return "OWNER";
    case "admin":
      return "ADMIN";
    case "developer":
      return "DEVELOPER";
    case "security-reviewer":
      return "SECURITY_REVIEWER";
    case "read-only":
      return "READ_ONLY";
  }
}

export function principalFromSession(session: ResolvedSession): Principal {
  const membership = session.membership;
  return {
    id: session.user.id,
    displayName: session.user.displayName,
    email: session.user.email,
    role: membership ? toPlatformRole(membership.role) : "read-only",
    organizationRole: membership?.role,
    organizationId: membership?.organizationId,
    organizationName: membership?.organizationName,
    authMode: "identity-provider",
    sessionId: session.sessionId,
  };
}
