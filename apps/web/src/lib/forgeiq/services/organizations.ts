import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  ORGANIZATION_ROLES,
  requireOrganizationId,
  requireOrganizationRole,
  type OrganizationRole,
  type Principal,
} from "../auth";
import { recordAuditEvent } from "../audit";
import { asDatabaseError, requirePool, withTransaction } from "../db";
import { ForgeIQServiceError } from "../errors";
import { generateOpaqueToken, hashOpaqueToken } from "../sessions";

export interface OrganizationRecord {
  id: string;
  name: string;
  slug: string;
  plan: string;
  billingEmail: string | null;
  securityContact: string | null;
  region: string;
  dataRetentionDays: number;
  aiReviewOptIn: boolean;
  memberCount: number;
  repositoryCount: number;
  installationCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface MemberRecord {
  userId: string;
  email: string;
  displayName: string;
  avatarUrl: string | null;
  role: OrganizationRole;
  joinedAt: string;
  lastLoginAt: string | null;
}

export interface InvitationRecord {
  id: string;
  organizationId: string;
  email: string;
  role: OrganizationRole;
  invitedBy: string | null;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface CreateOrganizationInput {
  name: string;
  slug?: string;
  billingEmail?: string | null;
  securityContact?: string | null;
  region?: string;
  dataRetentionDays?: number;
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? new Date(0).toISOString() : parsed.toISOString();
}

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

export function normalizeOrganizationSlug(value: string): string {
  const slug = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  if (slug.length < 2) {
    throw new ForgeIQServiceError("INVALID_REQUEST", "Organization slug must contain at least two letters or digits.");
  }
  return slug;
}

function requireIdentityPrincipal(principal: Principal): string {
  if (principal.authMode !== "identity-provider" || !principal.id.startsWith("usr_")) {
    throw new ForgeIQServiceError("UNAUTHENTICATED", "Sign in with an identity provider to manage organizations.");
  }
  return principal.id;
}

function mapOrganization(row: Record<string, unknown>): OrganizationRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    slug: String(row.slug),
    plan: String(row.plan),
    billingEmail: row.billing_email === null ? null : String(row.billing_email),
    securityContact: row.security_contact === null ? null : String(row.security_contact),
    region: String(row.region),
    dataRetentionDays: Number(row.data_retention_days),
    aiReviewOptIn: row.ai_review_opt_in === true,
    memberCount: Number(row.member_count ?? 0),
    repositoryCount: Number(row.repository_count ?? 0),
    installationCount: Number(row.installation_count ?? 0),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

const ORGANIZATION_SELECT = `
  SELECT o.*,
    (SELECT count(*) FROM forgeiq_organization_memberships m WHERE m.organization_id = o.id)::int AS member_count,
    (SELECT count(*) FROM forgeiq_organization_repositories r WHERE r.organization_id = o.id AND r.selected AND NOT r.disabled)::int AS repository_count,
    (SELECT count(*) FROM forgeiq_github_installations i WHERE i.organization_id = o.id AND i.deleted_at IS NULL)::int AS installation_count
  FROM forgeiq_organizations o`;

export async function listOrganizationsForPrincipal(principal: Principal): Promise<OrganizationRecord[]> {
  if (principal.authMode !== "identity-provider" || !principal.id) return [];
  const pool = requirePool();
  try {
    const result = await pool.query(
      `${ORGANIZATION_SELECT}
       JOIN forgeiq_organization_memberships m ON m.organization_id = o.id AND m.user_id = $1
       ORDER BY m.created_at ASC, o.name ASC`,
      [principal.id]
    );
    return result.rows.map((row) => mapOrganization(row as Record<string, unknown>));
  } catch (error) {
    throw asDatabaseError(error);
  }
}

export async function getOrganization(principal: Principal, organizationId = requireOrganizationId(principal)): Promise<OrganizationRecord> {
  const pool = requirePool();
  try {
    const result = await pool.query(
      `${ORGANIZATION_SELECT}
       WHERE o.id = $1
         AND EXISTS (
           SELECT 1 FROM forgeiq_organization_memberships m
           WHERE m.organization_id = o.id AND m.user_id = $2
         )`,
      [organizationId, principal.id]
    );
    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ForgeIQServiceError("NOT_FOUND", "Organization was not found.");
    return mapOrganization(row);
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}

export async function createOrganization(principal: Principal, input: CreateOrganizationInput): Promise<OrganizationRecord> {
  const userId = requireIdentityPrincipal(principal);
  const pool = requirePool();
  const name = input.name.trim();
  if (name.length < 2 || name.length > 120) {
    throw new ForgeIQServiceError("INVALID_REQUEST", "Organization name must be between 2 and 120 characters.");
  }
  const requestedSlug = input.slug?.trim() ? normalizeOrganizationSlug(input.slug) : normalizeOrganizationSlug(name);
  const id = `org_${randomUUID()}`;
  try {
    await withTransaction(pool, async (client) => {
      let slug = requestedSlug;
      if (input.slug) {
        const existing = await client.query("SELECT 1 FROM forgeiq_organizations WHERE slug = $1", [slug]);
        if ((existing.rowCount ?? 0) > 0) {
          throw new ForgeIQServiceError("CONFLICT", "That organization slug is already taken.");
        }
      } else {
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const existing = await client.query("SELECT 1 FROM forgeiq_organizations WHERE slug = $1", [slug]);
          if ((existing.rowCount ?? 0) === 0) break;
          slug = `${requestedSlug.slice(0, 48)}-${generateOpaqueToken(3).toLowerCase().replace(/[^a-z0-9]/g, "x")}`;
        }
        if ((await client.query("SELECT 1 FROM forgeiq_organizations WHERE slug = $1", [slug])).rowCount) {
          throw new ForgeIQServiceError("CONFLICT", "Unable to allocate a unique organization slug.");
        }
      }
      const billingEmail = input.billingEmail?.trim().toLowerCase() || principal.email || null;
      const retention = input.dataRetentionDays ?? 30;
      if (!Number.isSafeInteger(retention) || retention < 1 || retention > 3650) {
        throw new ForgeIQServiceError("INVALID_REQUEST", "dataRetentionDays must be between 1 and 3650.");
      }
      const region = input.region?.trim() || "us";
      if (!/^[a-z0-9-]{2,32}$/.test(region)) {
        throw new ForgeIQServiceError("INVALID_REQUEST", "region must be a short lowercase region code.");
      }
      await client.query(
        `INSERT INTO forgeiq_organizations
           (id, name, slug, billing_email, security_contact, region, data_retention_days)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, name, slug, billingEmail, input.securityContact?.trim() || null, region, retention]
      );
      await client.query(
        `INSERT INTO forgeiq_organization_memberships (organization_id, user_id, role)
         VALUES ($1, $2, 'OWNER')`,
        [id, userId]
      );
      await recordAuditEvent(
        {
          action: "organization.created",
          resourceType: "organization",
          resourceId: id,
          outcome: "success",
          principal,
          organizationId: id,
          metadata: { name, slug },
        },
        client
      );
    });
    return getOrganization({ ...principal, organizationId: id, organizationRole: "OWNER" }, id);
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}

export async function updateOrganization(
  principal: Principal,
  input: Partial<Pick<OrganizationRecord, "name" | "billingEmail" | "securityContact" | "region" | "dataRetentionDays" | "aiReviewOptIn" | "plan">>
): Promise<OrganizationRecord> {
  const organizationId = requireOrganizationId(principal);
  requireOrganizationRole(principal, ["OWNER", "ADMIN"]);
  const pool = requirePool();
  try {
    const existing = await getOrganization(principal, organizationId);
    const name = input.name?.trim() ?? existing.name;
    if (name.length < 2 || name.length > 120) throw new ForgeIQServiceError("INVALID_REQUEST", "Organization name is invalid.");
    const retention = input.dataRetentionDays ?? existing.dataRetentionDays;
    if (!Number.isSafeInteger(retention) || retention < 1 || retention > 3650) {
      throw new ForgeIQServiceError("INVALID_REQUEST", "dataRetentionDays must be between 1 and 3650.");
    }
    const region = input.region?.trim() ?? existing.region;
    if (!/^[a-z0-9-]{2,32}$/.test(region)) throw new ForgeIQServiceError("INVALID_REQUEST", "region is invalid.");
    const plan = input.plan?.trim() ?? existing.plan;
    if (!/^[a-z0-9_-]{2,40}$/i.test(plan)) throw new ForgeIQServiceError("INVALID_REQUEST", "plan is invalid.");
    await withTransaction(pool, async (client) => {
      await client.query(
        `UPDATE forgeiq_organizations
         SET name = $2, billing_email = $3, security_contact = $4, region = $5,
             data_retention_days = $6, ai_review_opt_in = $7, plan = $8, updated_at = now()
         WHERE id = $1`,
        [
          organizationId,
          name,
          input.billingEmail === undefined ? existing.billingEmail : input.billingEmail?.trim().toLowerCase() || null,
          input.securityContact === undefined ? existing.securityContact : input.securityContact?.trim() || null,
          region,
          retention,
          input.aiReviewOptIn ?? existing.aiReviewOptIn,
          plan,
        ]
      );
      await recordAuditEvent(
        {
          action: "organization.updated",
          resourceType: "organization",
          resourceId: organizationId,
          outcome: "success",
          principal,
          organizationId,
          metadata: { changes: Object.keys(input) },
        },
        client
      );
    });
    return getOrganization(principal, organizationId);
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}

export async function assertOrganizationMembership(pool: Pool, userId: string, organizationId: string): Promise<OrganizationRole> {
  const result = await pool.query(
    "SELECT role FROM forgeiq_organization_memberships WHERE organization_id = $1 AND user_id = $2",
    [organizationId, userId]
  );
  const row = result.rows[0] as { role?: string } | undefined;
  if (!row?.role || !(ORGANIZATION_ROLES as readonly string[]).includes(row.role)) {
    throw new ForgeIQServiceError("FORBIDDEN", "You do not have access to that organization.");
  }
  return row.role as OrganizationRole;
}

export async function listMembers(principal: Principal): Promise<MemberRecord[]> {
  const organizationId = requireOrganizationId(principal);
  requireOrganizationRole(principal, ["OWNER", "ADMIN", "DEVELOPER", "SECURITY_REVIEWER", "READ_ONLY"]);
  const pool = requirePool();
  try {
    const result = await pool.query(
      `SELECT m.user_id, m.role, m.created_at AS joined_at,
              u.email, u.display_name, u.avatar_url, u.last_login_at
       FROM forgeiq_organization_memberships m
       JOIN forgeiq_users u ON u.id = m.user_id
       WHERE m.organization_id = $1
       ORDER BY CASE m.role WHEN 'OWNER' THEN 0 WHEN 'ADMIN' THEN 1 ELSE 2 END, u.display_name`,
      [organizationId]
    );
    return result.rows.map((raw) => {
      const row = raw as Record<string, unknown>;
      return {
        userId: String(row.user_id),
        email: String(row.email),
        displayName: String(row.display_name),
        avatarUrl: row.avatar_url === null ? null : String(row.avatar_url),
        role: String(row.role) as OrganizationRole,
        joinedAt: iso(row.joined_at),
        lastLoginAt: isoOrNull(row.last_login_at),
      };
    });
  } catch (error) {
    throw asDatabaseError(error);
  }
}

export async function inviteMember(
  principal: Principal,
  input: { email: string; role: OrganizationRole; expiresInDays?: number }
): Promise<InvitationRecord & { inviteToken: string }> {
  const organizationId = requireOrganizationId(principal);
  const actorRole = requireOrganizationRole(principal, ["OWNER", "ADMIN"]);
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) {
    throw new ForgeIQServiceError("INVALID_REQUEST", "A valid invitation email is required.");
  }
  if (!ORGANIZATION_ROLES.includes(input.role)) {
    throw new ForgeIQServiceError("INVALID_REQUEST", "Invalid organization role.");
  }
  if (input.role === "OWNER" && actorRole !== "OWNER") {
    throw new ForgeIQServiceError("FORBIDDEN", "Only an owner can invite another owner.");
  }
  const expiresInDays = input.expiresInDays ?? 7;
  if (!Number.isSafeInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 30) {
    throw new ForgeIQServiceError("INVALID_REQUEST", "expiresInDays must be between 1 and 30.");
  }
  const pool = requirePool();
  const inviteToken = generateOpaqueToken(32);
  const id = `inv_${randomUUID()}`;
  const expiresAt = new Date(Date.now() + expiresInDays * 86_400_000).toISOString();
  try {
    const record = await withTransaction(pool, async (client) => {
      const existingMember = await client.query(
        `SELECT 1 FROM forgeiq_organization_memberships m
         JOIN forgeiq_users u ON u.id = m.user_id
         WHERE m.organization_id = $1 AND lower(u.email) = lower($2)`,
        [organizationId, email]
      );
      if ((existingMember.rowCount ?? 0) > 0) {
        throw new ForgeIQServiceError("CONFLICT", "That email already belongs to an organization member.");
      }
      const existingInvite = await client.query(
        `SELECT 1 FROM forgeiq_organization_invitations
         WHERE organization_id = $1 AND lower(email) = lower($2)
           AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()`,
        [organizationId, email]
      );
      if ((existingInvite.rowCount ?? 0) > 0) {
        throw new ForgeIQServiceError("CONFLICT", "A pending invitation already exists for that email.");
      }
      await client.query(
        `INSERT INTO forgeiq_organization_invitations
           (id, organization_id, email, role, token_hash, invited_by_user_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)`,
        [id, organizationId, email, input.role, hashOpaqueToken(inviteToken), principal.id, expiresAt]
      );
      await recordAuditEvent(
        {
          action: "member.invited",
          resourceType: "organization_invitation",
          resourceId: id,
          outcome: "success",
          principal,
          organizationId,
          metadata: { email, role: input.role, expiresAt },
        },
        client
      );
      return client.query("SELECT * FROM forgeiq_organization_invitations WHERE id = $1", [id]);
    });
    const row = record.rows[0] as Record<string, unknown>;
    return {
      id,
      organizationId,
      email,
      role: input.role,
      invitedBy: principal.id,
      expiresAt: iso(row.expires_at),
      acceptedAt: null,
      revokedAt: null,
      createdAt: iso(row.created_at),
      // Returned once to the inviting admin; only the hash is persisted.
      inviteToken,
    };
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}

export async function listInvitations(principal: Principal): Promise<InvitationRecord[]> {
  const organizationId = requireOrganizationId(principal);
  requireOrganizationRole(principal, ["OWNER", "ADMIN"]);
  const pool = requirePool();
  try {
    const result = await pool.query(
      `SELECT id, organization_id, email, role, invited_by_user_id, expires_at, accepted_at, revoked_at, created_at
       FROM forgeiq_organization_invitations
       WHERE organization_id = $1
       ORDER BY created_at DESC LIMIT 200`,
      [organizationId]
    );
    return result.rows.map((raw) => {
      const row = raw as Record<string, unknown>;
      return {
        id: String(row.id),
        organizationId: String(row.organization_id),
        email: String(row.email),
        role: String(row.role) as OrganizationRole,
        invitedBy: row.invited_by_user_id === null ? null : String(row.invited_by_user_id),
        expiresAt: iso(row.expires_at),
        acceptedAt: isoOrNull(row.accepted_at),
        revokedAt: isoOrNull(row.revoked_at),
        createdAt: iso(row.created_at),
      };
    });
  } catch (error) {
    throw asDatabaseError(error);
  }
}

export async function revokeInvitation(principal: Principal, invitationId: string): Promise<void> {
  const organizationId = requireOrganizationId(principal);
  requireOrganizationRole(principal, ["OWNER", "ADMIN"]);
  const pool = requirePool();
  try {
    await withTransaction(pool, async (client) => {
      const result = await client.query(
        `UPDATE forgeiq_organization_invitations
         SET revoked_at = now()
         WHERE id = $1 AND organization_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL
         RETURNING id`,
        [invitationId, organizationId]
      );
      if ((result.rowCount ?? 0) === 0) {
        throw new ForgeIQServiceError("NOT_FOUND", "Pending invitation was not found.");
      }
      await recordAuditEvent(
        {
          action: "member.invitation_revoked",
          resourceType: "organization_invitation",
          resourceId: invitationId,
          outcome: "success",
          principal,
          organizationId,
        },
        client
      );
    });
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}

export async function acceptInvitation(principal: Principal, inviteToken: string): Promise<{ organizationId: string; role: OrganizationRole }> {
  const userId = requireIdentityPrincipal(principal);
  const principalEmail = principal.email;
  if (!principalEmail) throw new ForgeIQServiceError("UNAUTHENTICATED", "A verified account email is required.");
  const pool = requirePool();
  try {
    return await withTransaction(pool, async (client) => {
      const result = await client.query(
        `SELECT * FROM forgeiq_organization_invitations
         WHERE token_hash = $1
         FOR UPDATE`,
        [hashOpaqueToken(inviteToken)]
      );
      const invitation = result.rows[0] as Record<string, unknown> | undefined;
      if (!invitation) throw new ForgeIQServiceError("NOT_FOUND", "Invitation was not found.");
      if (invitation.accepted_at !== null) throw new ForgeIQServiceError("CONFLICT", "Invitation has already been accepted.");
      if (invitation.revoked_at !== null) throw new ForgeIQServiceError("CONFLICT", "Invitation has been revoked.");
      if (new Date(String(invitation.expires_at)) <= new Date()) {
        throw new ForgeIQServiceError("CONFLICT", "Invitation has expired.");
      }
      if (String(invitation.email).toLowerCase() !== principalEmail.toLowerCase()) {
        throw new ForgeIQServiceError("FORBIDDEN", "This invitation belongs to a different email address.");
      }
      const organizationId = String(invitation.organization_id);
      const role = String(invitation.role) as OrganizationRole;
      await client.query(
        `INSERT INTO forgeiq_organization_memberships (organization_id, user_id, role)
         VALUES ($1, $2, $3)
         ON CONFLICT (organization_id, user_id) DO UPDATE SET role = EXCLUDED.role, updated_at = now()`,
        [organizationId, userId, role]
      );
      await client.query(
        `UPDATE forgeiq_organization_invitations
         SET accepted_at = now(), accepted_by_user_id = $2
         WHERE id = $1`,
        [String(invitation.id), userId]
      );
      await recordAuditEvent(
        {
          action: "member.invitation_accepted",
          resourceType: "organization_invitation",
          resourceId: String(invitation.id),
          outcome: "success",
          principal,
          organizationId,
          metadata: { role },
        },
        client
      );
      return { organizationId, role };
    });
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}

export async function updateMemberRole(principal: Principal, targetUserId: string, role: OrganizationRole): Promise<MemberRecord[]> {
  const organizationId = requireOrganizationId(principal);
  const actorRole = requireOrganizationRole(principal, ["OWNER", "ADMIN"]);
  if (!ORGANIZATION_ROLES.includes(role)) throw new ForgeIQServiceError("INVALID_REQUEST", "Invalid organization role.");
  const pool = requirePool();
  try {
    await withTransaction(pool, async (client) => {
      const target = await client.query(
        "SELECT role FROM forgeiq_organization_memberships WHERE organization_id = $1 AND user_id = $2 FOR UPDATE",
        [organizationId, targetUserId]
      );
      const targetRole = target.rows[0]?.role as OrganizationRole | undefined;
      if (!targetRole) throw new ForgeIQServiceError("NOT_FOUND", "Organization member was not found.");
      if (actorRole !== "OWNER" && (targetRole === "OWNER" || role === "OWNER")) {
        throw new ForgeIQServiceError("FORBIDDEN", "Only an owner can change owner roles.");
      }
      if (targetRole === "OWNER" && role !== "OWNER") {
        await assertNotLastOwner(client, organizationId, targetUserId);
      }
      await client.query(
        "UPDATE forgeiq_organization_memberships SET role = $3, updated_at = now() WHERE organization_id = $1 AND user_id = $2",
        [organizationId, targetUserId, role]
      );
      await recordAuditEvent(
        {
          action: "member.role_updated",
          resourceType: "organization_membership",
          resourceId: `${organizationId}:${targetUserId}`,
          outcome: "success",
          principal,
          organizationId,
          metadata: { targetUserId, previousRole: targetRole, role },
        },
        client
      );
    });
    return listMembers(principal);
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}

async function assertNotLastOwner(client: PoolClient, organizationId: string, excludedUserId: string): Promise<void> {
  const owners = await client.query(
    `SELECT count(*)::int AS count FROM forgeiq_organization_memberships
     WHERE organization_id = $1 AND role = 'OWNER' AND user_id <> $2`,
    [organizationId, excludedUserId]
  );
  if (Number(owners.rows[0]?.count ?? 0) < 1) {
    throw new ForgeIQServiceError("CONFLICT", "The organization must retain at least one owner.");
  }
}

export async function removeMember(principal: Principal, targetUserId: string): Promise<void> {
  const organizationId = requireOrganizationId(principal);
  const actorRole = requireOrganizationRole(principal, ["OWNER", "ADMIN"]);
  const pool = requirePool();
  try {
    await withTransaction(pool, async (client) => {
      const target = await client.query(
        "SELECT role FROM forgeiq_organization_memberships WHERE organization_id = $1 AND user_id = $2 FOR UPDATE",
        [organizationId, targetUserId]
      );
      const targetRole = target.rows[0]?.role as OrganizationRole | undefined;
      if (!targetRole) throw new ForgeIQServiceError("NOT_FOUND", "Organization member was not found.");
      if (actorRole !== "OWNER" && targetRole === "OWNER") {
        throw new ForgeIQServiceError("FORBIDDEN", "Only an owner can remove an owner.");
      }
      if (targetRole === "OWNER") await assertNotLastOwner(client, organizationId, targetUserId);
      if (targetUserId === principal.id) {
        throw new ForgeIQServiceError("CONFLICT", "Use the leave organization flow to remove your own membership.");
      }
      await client.query(
        "DELETE FROM forgeiq_organization_memberships WHERE organization_id = $1 AND user_id = $2",
        [organizationId, targetUserId]
      );
      await client.query(
        "DELETE FROM forgeiq_repository_access WHERE organization_id = $1 AND user_id = $2",
        [organizationId, targetUserId]
      );
      await recordAuditEvent(
        {
          action: "member.removed",
          resourceType: "organization_membership",
          resourceId: `${organizationId}:${targetUserId}`,
          outcome: "success",
          principal,
          organizationId,
          metadata: { targetUserId, previousRole: targetRole },
        },
        client
      );
    });
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}

export async function verifySwitchableOrganization(pool: Pool, userId: string, organizationId: string): Promise<OrganizationRole> {
  try {
    return await assertOrganizationMembership(pool, userId, organizationId);
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}
