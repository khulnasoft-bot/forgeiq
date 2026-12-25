import { resolveAuthMode } from "./config";
import { ForgeIQServiceError } from "./errors";
import { principalFromSession, resolveRequestSession, toOrganizationRole } from "./sessions";

export type PlatformRole = "owner" | "admin" | "developer" | "security-reviewer" | "read-only";
export type OrganizationRole = "OWNER" | "ADMIN" | "DEVELOPER" | "SECURITY_REVIEWER" | "READ_ONLY";

export const PLATFORM_ROLES: readonly PlatformRole[] = ["owner", "admin", "developer", "security-reviewer", "read-only"];
export const ORGANIZATION_ROLES: readonly OrganizationRole[] = [
  "OWNER",
  "ADMIN",
  "DEVELOPER",
  "SECURITY_REVIEWER",
  "READ_ONLY",
];

export const PERMISSIONS = [
  "dashboard:read",
  "reviews:read",
  "reviews:write",
  "security:read",
  "security:dismiss",
  "remediation:read",
  "remediation:create",
  "remediation:approve",
  "remediation:publish",
  "queue:read",
  "queue:replay",
  "audit:read",
  "ai:configure",
  "usage:read",
  "assistant:use",
  "organization:read",
  "organization:manage",
  "members:read",
  "members:manage",
  "github:read",
  "github:manage",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const READ_PERMISSIONS: readonly Permission[] = [
  "dashboard:read",
  "reviews:read",
  "security:read",
  "remediation:read",
  "queue:read",
  "audit:read",
  "usage:read",
  "organization:read",
  "members:read",
  "github:read",
];

const ROLE_PERMISSIONS: Record<PlatformRole, ReadonlySet<Permission>> = {
  owner: new Set<Permission>(PERMISSIONS),
  admin: new Set<Permission>(PERMISSIONS),
  developer: new Set<Permission>([
    ...READ_PERMISSIONS,
    "security:dismiss",
    "remediation:create",
    "reviews:write",
    "assistant:use",
  ]),
  "security-reviewer": new Set<Permission>([
    ...READ_PERMISSIONS,
    "security:dismiss",
    "remediation:approve",
    "assistant:use",
  ]),
  "read-only": new Set<Permission>(READ_PERMISSIONS),
};

export type AuthMode = "local-dev" | "identity-provider";

export interface Principal {
  id: string;
  displayName: string;
  email?: string;
  role: PlatformRole;
  authMode: AuthMode;
  /** Present only for an authenticated identity-provider session with an org membership. */
  organizationId?: string;
  organizationRole?: OrganizationRole;
  organizationName?: string;
  sessionId?: string;
}

export function permissionsForRole(role: PlatformRole): ReadonlySet<Permission> {
  return ROLE_PERMISSIONS[role];
}

export function hasPermission(principal: Principal, permission: Permission): boolean {
  return permissionsForRole(principal.role).has(permission);
}

function parseRole(value: string | undefined): PlatformRole {
  const normalized = value?.trim().toLowerCase();
  return (PLATFORM_ROLES as readonly string[]).includes(normalized ?? "") ? (normalized as PlatformRole) : "read-only";
}

/**
 * Resolves an authenticated console principal for the production GitHub OAuth
 * adapter. Sessions are opaque server-side records; no client-provided user,
 * role, organization or email header is trusted.
 */
async function resolveIdentityProviderPrincipal(request: Request): Promise<Principal | null> {
  const session = await resolveRequestSession(request);
  if (!session) return null;
  return principalFromSession(session);
}

/**
 * Resolves the acting principal for a request. Local development uses an
 * explicitly configured local operator whose role defaults to `read-only`.
 * Production fails closed unless the real identity provider is configured.
 */
export async function resolvePrincipal(request: Request): Promise<Principal | null> {
  const mode = resolveAuthMode();
  if (mode === "local-dev") {
    return {
      id: "local-operator",
      displayName: "Local development operator",
      role: parseRole(process.env.FORGEIQ_WEB_DEV_ROLE),
      authMode: "local-dev",
    };
  }
  if (mode === "identity-provider") {
    return resolveIdentityProviderPrincipal(request);
  }
  return null;
}

/** Server-authoritative authorization. The UI may hide actions, but only this check gates execution. */
export async function authorize(request: Request, permission: Permission): Promise<Principal> {
  const principal = await resolvePrincipal(request);
  if (!principal) {
    if (resolveAuthMode() === "unconfigured") {
      throw new ForgeIQServiceError(
        "AUTH_NOT_CONFIGURED",
        "No production identity provider is configured. Privileged ForgeIQ operations are disabled."
      );
    }
    throw new ForgeIQServiceError("UNAUTHENTICATED", "Authentication is required.");
  }
  if (!hasPermission(principal, permission)) {
    throw new ForgeIQServiceError("FORBIDDEN", `Role '${principal.role}' is not permitted to perform '${permission}'.`, {
      details: { permission, role: principal.role },
    });
  }
  return principal;
}

/** Non-throwing read authorizer used by server components to render unavailable states instead of errors. */
export async function tryAuthorizeRead(request: Request, permission: Permission): Promise<Principal | null> {
  try {
    return await authorize(request, permission);
  } catch (error) {
    if (error instanceof ForgeIQServiceError && (error.code === "AUTH_NOT_CONFIGURED" || error.code === "FORBIDDEN")) {
      return null;
    }
    throw error;
  }
}

/**
 * Authorizes an administrator-only operation. Authenticates the caller, then
 * requires the `owner` or `admin` role. Fails closed when no production
 * identity provider is configured.
 */
export async function authorizeAdmin(request: Request): Promise<Principal> {
  const principal = await authorize(request, "dashboard:read");
  if (principal.role !== "owner" && principal.role !== "admin") {
    throw new ForgeIQServiceError("FORBIDDEN", "Administrator authorization is required.", {
      details: { role: principal.role }
    });
  }
  return principal;
}

/**
 * Returns the tenant identifier bound to the authenticated principal. Callers
 * must never accept an organization id from the request body/query when this
 * value exists; it is the server-side tenant boundary for all queries.
 */
export function requireOrganizationId(principal: Principal): string {
  if (!principal.organizationId) {
    throw new ForgeIQServiceError("FORBIDDEN", "An active organization membership is required for this operation.");
  }
  return principal.organizationId;
}

export function requireOrganizationRole(
  principal: Principal,
  allowed: readonly OrganizationRole[]
): OrganizationRole {
  const role = principal.organizationRole;
  if (!role) {
    throw new ForgeIQServiceError("FORBIDDEN", "An active organization membership is required for this operation.");
  }
  if (!allowed.includes(role)) {
    throw new ForgeIQServiceError("FORBIDDEN", "Your organization role is not permitted to perform this operation.", {
      details: { role },
    });
  }
  return role;
}

export function roleFromPlatformRole(role: PlatformRole): OrganizationRole {
  return toOrganizationRole(role);
}
