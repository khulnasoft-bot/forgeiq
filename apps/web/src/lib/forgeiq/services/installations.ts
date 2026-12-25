import { createHmac, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { GitHubPlatformStore, GitHubPlatformStoreError, type SyncedRepositoryRecord } from "@forgeiq/github";
import { requireOrganizationId, requireOrganizationRole, type Principal } from "../auth";
import { recordAuditEvent } from "../audit";
import { getGitHubAppSlug, getStateSigningSecret } from "../config";
import { asDatabaseError, requirePool } from "../db";
import { ForgeIQServiceError } from "../errors";
import {
  fetchGitHubInstallation,
  fetchGitHubPullRequestsForRepository,
  hasGitHubAppCredentials,
  listGitHubInstallationRepositories,
} from "../github-app";
import type { GitHubIntegrationStatus } from "@/lib/forgeiq-api/types";

export interface InstallationRecord {
  id: string;
  organizationId: string | null;
  githubInstallationId: number;
  accountLogin: string | null;
  accountType: string | null;
  repositorySelection: "all" | "selected";
  status: "active" | "suspended" | "deleted";
  permissions: Record<string, unknown>;
  events: unknown[];
  installedAt: string | null;
  suspendedAt: string | null;
  deletedAt: string | null;
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
  repositoryCount: number;
  selectedRepositoryCount: number;
}

export interface InstallationEventRecord {
  id: string;
  githubInstallationId: number;
  eventType: string;
  action: string | null;
  deliveryId: string | null;
  summary: Record<string, unknown>;
  occurredAt: string;
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? new Date(0).toISOString() : parsed.toISOString();
}

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

function platformStore(pool: Pool): GitHubPlatformStore {
  return new GitHubPlatformStore({ pool });
}

function mapInstallation(row: Record<string, unknown>): InstallationRecord {
  const status = row.status === "suspended" || row.status === "deleted" ? row.status : "active";
  return {
    id: String(row.id),
    organizationId: row.organization_id === null ? null : String(row.organization_id),
    githubInstallationId: Number(row.github_installation_id),
    accountLogin: row.account_login === null ? null : String(row.account_login),
    accountType: row.account_type === null ? null : String(row.account_type),
    repositorySelection: row.repository_selection === "all" ? "all" : "selected",
    status,
    permissions: (row.permissions as Record<string, unknown>) ?? {},
    events: (row.events as unknown[]) ?? [],
    installedAt: isoOrNull(row.installed_at),
    suspendedAt: isoOrNull(row.suspended_at),
    deletedAt: isoOrNull(row.deleted_at),
    lastSyncedAt: isoOrNull(row.last_synced_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    repositoryCount: Number(row.repository_count ?? 0),
    selectedRepositoryCount: Number(row.selected_repository_count ?? 0),
  };
}

export async function listInstallations(principal: Principal): Promise<InstallationRecord[]> {
  const organizationId = requireOrganizationId(principal);
  requireOrganizationRole(principal, ["OWNER", "ADMIN", "DEVELOPER", "SECURITY_REVIEWER", "READ_ONLY"]);
  const pool = requirePool();
  try {
    const result = await pool.query(
      `SELECT i.*,
         (SELECT count(*) FROM forgeiq_organization_repositories r
          WHERE r.installation_id = i.id AND NOT r.disabled)::int AS repository_count,
         (SELECT count(*) FROM forgeiq_organization_repositories r
          WHERE r.installation_id = i.id AND r.selected AND NOT r.disabled)::int AS selected_repository_count
       FROM forgeiq_github_installations i
       WHERE i.organization_id = $1
       ORDER BY i.created_at ASC`,
      [organizationId]
    );
    return result.rows.map((row) => mapInstallation(row as Record<string, unknown>));
  } catch (error) {
    throw asDatabaseError(error);
  }
}

export async function listInstallationEvents(principal: Principal, limit = 20): Promise<InstallationEventRecord[]> {
  const organizationId = requireOrganizationId(principal);
  requireOrganizationRole(principal, ["OWNER", "ADMIN", "DEVELOPER", "SECURITY_REVIEWER", "READ_ONLY"]);
  const pool = requirePool();
  try {
    const result = await pool.query(
      `SELECT e.id, e.github_installation_id, e.event_type, e.action, e.delivery_id, e.summary, e.occurred_at
       FROM forgeiq_installation_events e
       JOIN forgeiq_github_installations i ON i.github_installation_id = e.github_installation_id
       WHERE i.organization_id = $1
       ORDER BY e.occurred_at DESC, e.created_at DESC LIMIT $2`,
      [organizationId, Math.max(1, Math.min(100, limit))]
    );
    return result.rows.map((raw) => {
      const row = raw as Record<string, unknown>;
      return {
        id: String(row.id),
        githubInstallationId: Number(row.github_installation_id),
        eventType: String(row.event_type),
        action: row.action === null ? null : String(row.action),
        deliveryId: row.delivery_id === null ? null : String(row.delivery_id),
        summary: (row.summary as Record<string, unknown>) ?? {},
        occurredAt: iso(row.occurred_at),
      };
    });
  } catch (error) {
    throw asDatabaseError(error);
  }
}

export async function listRepositoriesForPrincipal(principal: Principal): Promise<SyncedRepositoryRecord[]> {
  const organizationId = requireOrganizationId(principal);
  requireOrganizationRole(principal, ["OWNER", "ADMIN", "DEVELOPER", "SECURITY_REVIEWER", "READ_ONLY"]);
  const pool = requirePool();
  try {
    // Repository-level grants refine access: if any explicit grants exist for a
    // repository, only listed users (plus owners/admins) can see it. Otherwise
    // all members of the organization can see selected active repositories.
    const broadAccess = principal.organizationRole === "OWNER" || principal.organizationRole === "ADMIN";
    const result = await pool.query(
      `SELECT r.id, r.organization_id, r.installation_id, r.github_repository_id, r.name, r.full_name,
              r.owner_login, r.private, r.default_branch, r.html_url, r.language, r.archived, r.disabled,
              r.selected, r.last_synced_at
       FROM forgeiq_organization_repositories r
       JOIN forgeiq_github_installations i ON i.id = r.installation_id
       WHERE r.organization_id = $1
         AND i.organization_id = $1
         AND i.status = 'active'
         AND i.deleted_at IS NULL
         AND r.selected = true
         AND r.disabled = false
         AND (
           $2::boolean = true
           OR NOT EXISTS (SELECT 1 FROM forgeiq_repository_access ra WHERE ra.repository_id = r.id)
           OR EXISTS (
             SELECT 1 FROM forgeiq_repository_access ra
             WHERE ra.repository_id = r.id AND ra.user_id = $3
           )
         )
       ORDER BY r.full_name ASC`,
      [organizationId, broadAccess, principal.id]
    );
    return result.rows.map((raw) => {
      const row = raw as Record<string, unknown>;
      return {
        id: String(row.id),
        organizationId: String(row.organization_id),
        installationId: String(row.installation_id),
        githubRepositoryId: Number(row.github_repository_id),
        name: String(row.name),
        fullName: String(row.full_name),
        ownerLogin: String(row.owner_login),
        private: row.private === true,
        defaultBranch: String(row.default_branch),
        htmlUrl: row.html_url === null ? null : String(row.html_url),
        language: row.language === null ? null : String(row.language),
        archived: row.archived === true,
        disabled: row.disabled === true,
        selected: row.selected === true,
        lastSyncedAt: isoOrNull(row.last_synced_at),
      };
    });
  } catch (error) {
    throw asDatabaseError(error);
  }
}

/** Verifies a repository belongs to the principal's organization and is accessible. */
export async function getAccessibleRepository(
  principal: Principal,
  repositoryId: string
): Promise<SyncedRepositoryRecord & { githubInstallationId: number }> {
  const organizationId = requireOrganizationId(principal);
  const pool = requirePool();
  try {
    const broadAccess = principal.organizationRole === "OWNER" || principal.organizationRole === "ADMIN";
    const result = await pool.query(
      `SELECT r.id, r.organization_id, r.installation_id, r.github_repository_id, r.name, r.full_name,
              r.owner_login, r.private, r.default_branch, r.html_url, r.language, r.archived, r.disabled,
              r.selected, r.last_synced_at, i.github_installation_id
       FROM forgeiq_organization_repositories r
       JOIN forgeiq_github_installations i ON i.id = r.installation_id
       WHERE r.id = $1 AND r.organization_id = $2
         AND i.organization_id = $2
         AND i.status = 'active' AND i.deleted_at IS NULL
         AND r.selected = true AND r.disabled = false
         AND (
           $3::boolean = true
           OR NOT EXISTS (SELECT 1 FROM forgeiq_repository_access ra WHERE ra.repository_id = r.id)
           OR EXISTS (SELECT 1 FROM forgeiq_repository_access ra WHERE ra.repository_id = r.id AND ra.user_id = $4)
         )`,
      [repositoryId, organizationId, broadAccess, principal.id]
    );
    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ForgeIQServiceError("NOT_FOUND", "Repository was not found.");
    return {
      id: String(row.id),
      organizationId: String(row.organization_id),
      installationId: String(row.installation_id),
      githubRepositoryId: Number(row.github_repository_id),
      name: String(row.name),
      fullName: String(row.full_name),
      ownerLogin: String(row.owner_login),
      private: row.private === true,
      defaultBranch: String(row.default_branch),
      htmlUrl: row.html_url === null ? null : String(row.html_url),
      language: row.language === null ? null : String(row.language),
      archived: row.archived === true,
      disabled: row.disabled === true,
      selected: row.selected === true,
      lastSyncedAt: isoOrNull(row.last_synced_at),
      githubInstallationId: Number(row.github_installation_id),
    };
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}

export interface InstallationStatePayload {
  organizationId: string;
  userId: string;
  next: string;
  issuedAt: number;
  expiresAt: number;
}

export function createInstallationState(principal: Principal, next = "/app/settings/github"): string {
  const organizationId = requireOrganizationId(principal);
  const userId = principal.id;
  const now = Math.floor(Date.now() / 1000);
  const payload: InstallationStatePayload = {
    organizationId,
    userId,
    next: next.startsWith("/") && !next.startsWith("//") ? next : "/app/settings/github",
    issuedAt: now,
    expiresAt: now + 900,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = createHmac("sha256", getStateSigningSecret()).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

export function verifyInstallationState(raw: string | null, now = new Date()): InstallationStatePayload | null {
  if (!raw) return null;
  const separator = raw.indexOf(".");
  if (separator < 1 || separator === raw.length - 1) return null;
  const encoded = raw.slice(0, separator);
  const provided = Buffer.from(raw.slice(separator + 1), "utf8");
  let expected: Buffer;
  try {
    expected = Buffer.from(createHmac("sha256", getStateSigningSecret()).update(encoded).digest("base64url"), "utf8");
  } catch {
    return null;
  }
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.organizationId !== "string" || typeof record.userId !== "string"
    || typeof record.issuedAt !== "number" || typeof record.expiresAt !== "number"
    || typeof record.next !== "string"
  ) return null;
  const nowSeconds = now.getTime() / 1000;
  if (record.expiresAt <= nowSeconds || record.issuedAt > nowSeconds + 60) return null;
  return {
    organizationId: record.organizationId,
    userId: record.userId,
    next: record.next.startsWith("/") && !record.next.startsWith("//") ? record.next : "/app/settings/github",
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
  };
}

export function buildGitHubInstallUrl(state: string): string {
  const slug = getGitHubAppSlug();
  if (!slug) {
    throw new ForgeIQServiceError(
      "GITHUB_NOT_CONFIGURED",
      "FORGEIQ_GITHUB_APP_SLUG is not configured, so the GitHub App install link is unavailable."
    );
  }
  const url = new URL(`https://github.com/apps/${encodeURIComponent(slug)}/installations/new`);
  url.searchParams.set("state", state);
  return url.toString();
}

/**
 * Completes the App installation setup callback. The signed state proves which
 * ForgeIQ organization initiated installation; the signed-in user must still
 * hold admin/owner membership there. GitHub API data is refreshed server-side.
 */
export async function completeInstallationCallback(
  principal: Principal,
  input: { githubInstallationId: number; state: string }
): Promise<InstallationRecord> {
  requireOrganizationRole(principal, ["OWNER", "ADMIN"]);
  const state = verifyInstallationState(input.state);
  if (!state) throw new ForgeIQServiceError("UNAUTHENTICATED", "GitHub installation state is invalid or expired.");
  if (state.userId !== principal.id) {
    throw new ForgeIQServiceError("FORBIDDEN", "This GitHub installation was initiated by a different user.");
  }
  if (state.organizationId !== requireOrganizationId(principal)) {
    throw new ForgeIQServiceError("FORBIDDEN", "This GitHub installation belongs to a different organization.");
  }
  if (!hasGitHubAppCredentials()) {
    throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", "GitHub App credentials are not configured.");
  }
  if (!Number.isSafeInteger(input.githubInstallationId) || input.githubInstallationId < 1) {
    throw new ForgeIQServiceError("INVALID_REQUEST", "Invalid GitHub installation id.");
  }
  const pool = requirePool();
  try {
    const installation = await fetchGitHubInstallation(input.githubInstallationId);
    const store = platformStore(pool);
    const synced = await store.syncInstallation({
      githubInstallationId: input.githubInstallationId,
      organizationId: state.organizationId,
      accountId: installation.account?.id ?? null,
      accountLogin: installation.account?.login ?? null,
      accountType: installation.account?.type ?? null,
      repositorySelection: installation.repositorySelection,
      permissions: installation.permissions,
      events: installation.events,
      installedAt: installation.createdAt,
      status: installation.suspendedAt ? "suspended" : "active",
    });
    const githubRepos = await listGitHubInstallationRepositories(input.githubInstallationId);
    await store.syncRepositories(
      synced.id,
      state.organizationId,
      githubRepos.map((repo) => ({
        githubRepositoryId: repo.id,
        name: repo.name,
        fullName: repo.fullName,
        ownerLogin: repo.ownerLogin,
        private: repo.private,
        defaultBranch: repo.defaultBranch,
        htmlUrl: repo.htmlUrl,
        language: repo.language,
        archived: repo.archived,
        disabled: repo.disabled,
        selected: true,
      })),
      { replaceSelection: true }
    );
    await pool.query(
      "UPDATE forgeiq_github_installations SET last_synced_at = now(), updated_at = now() WHERE id = $1",
      [synced.id]
    );
    await store.recordInstallationEvent({
      githubInstallationId: input.githubInstallationId,
      organizationId: state.organizationId,
      eventType: "installation.setup_callback",
      action: "linked",
      summary: { repositories: githubRepos.length, linkedBy: principal.id },
    });
    await recordAuditEvent({
      action: "github.installation_linked",
      resourceType: "github_installation",
      resourceId: String(input.githubInstallationId),
      outcome: "success",
      principal,
      organizationId: state.organizationId,
      metadata: { repositories: githubRepos.length, account: installation.account?.login ?? null },
    });
    const list = await listInstallations(principal);
    const found = list.find((entry) => entry.githubInstallationId === input.githubInstallationId);
    if (!found) throw new ForgeIQServiceError("INTERNAL", "Installation was linked but could not be loaded.");
    return found;
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    if (error instanceof GitHubPlatformStoreError) {
      if (error.code === "FORBIDDEN") throw new ForgeIQServiceError("FORBIDDEN", error.message);
      if (error.code === "NOT_FOUND") throw new ForgeIQServiceError("NOT_FOUND", error.message);
      throw new ForgeIQServiceError("CONFLICT", error.message);
    }
    throw asDatabaseError(error);
  }
}

export async function syncInstallationRepositories(principal: Principal, installationRecordId: string): Promise<SyncedRepositoryRecord[]> {
  const organizationId = requireOrganizationId(principal);
  requireOrganizationRole(principal, ["OWNER", "ADMIN"]);
  if (!hasGitHubAppCredentials()) {
    throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", "GitHub App credentials are not configured.");
  }
  const pool = requirePool();
  try {
    const existingResult = await pool.query(
      `SELECT * FROM forgeiq_github_installations
       WHERE id = $1 AND organization_id = $2 AND status = 'active' AND deleted_at IS NULL`,
      [installationRecordId, organizationId]
    );
    const existing = existingResult.rows[0] as Record<string, unknown> | undefined;
    if (!existing) throw new ForgeIQServiceError("NOT_FOUND", "Active GitHub installation was not found.");
    const githubInstallationId = Number(existing.github_installation_id);
    const githubRepos = await listGitHubInstallationRepositories(githubInstallationId);
    const store = platformStore(pool);
    const synced = await store.syncRepositories(
      installationRecordId,
      organizationId,
      githubRepos.map((repo) => ({
        githubRepositoryId: repo.id,
        name: repo.name,
        fullName: repo.fullName,
        ownerLogin: repo.ownerLogin,
        private: repo.private,
        defaultBranch: repo.defaultBranch,
        htmlUrl: repo.htmlUrl,
        language: repo.language,
        archived: repo.archived,
        disabled: repo.disabled,
        selected: true,
      })),
      { replaceSelection: true }
    );
    await pool.query(
      "UPDATE forgeiq_github_installations SET last_synced_at = now(), updated_at = now() WHERE id = $1",
      [installationRecordId]
    );
    await recordAuditEvent({
      action: "github.repositories_synced",
      resourceType: "github_installation",
      resourceId: installationRecordId,
      outcome: "success",
      principal,
      organizationId,
      metadata: { repositories: synced.length, githubInstallationId },
    });
    return synced;
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    if (error instanceof GitHubPlatformStoreError) throw new ForgeIQServiceError("CONFLICT", error.message);
    throw asDatabaseError(error);
  }
}

export async function setRepositorySelected(
  principal: Principal,
  repositoryId: string,
  selected: boolean
): Promise<SyncedRepositoryRecord> {
  const organizationId = requireOrganizationId(principal);
  requireOrganizationRole(principal, ["OWNER", "ADMIN"]);
  const pool = requirePool();
  try {
    const repo = await platformStore(pool).setRepositorySelected(organizationId, repositoryId, selected);
    await recordAuditEvent({
      action: selected ? "repository.selected" : "repository.access_revoked",
      resourceType: "repository",
      resourceId: repositoryId,
      repository: repo.fullName,
      outcome: "success",
      principal,
      organizationId,
      metadata: { selected, fullName: repo.fullName },
    });
    return repo;
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    if (error instanceof GitHubPlatformStoreError) {
      if (error.code === "NOT_FOUND") throw new ForgeIQServiceError("NOT_FOUND", error.message);
      throw new ForgeIQServiceError("CONFLICT", error.message);
    }
    throw asDatabaseError(error);
  }
}

/** Refreshes a selected repository's pull requests from the GitHub REST API. */
export async function refreshRepositoryPullRequests(principal: Principal, repositoryId: string): Promise<number> {
  const repository = await getAccessibleRepository(principal, repositoryId);
  if (!hasGitHubAppCredentials()) {
    throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", "GitHub App credentials are not configured.");
  }
  const pool = requirePool();
  try {
    const pulls = await fetchGitHubPullRequestsForRepository(repository.githubInstallationId, repository.fullName);
    let upserted = 0;
    for (const pr of pulls) {
      const state = pr.merged ? "merged" : pr.draft ? "draft" : pr.state;
      const prId = `${repository.id}:${pr.number}`;
      await pool.query(
        `INSERT INTO forgeiq_pull_requests
           (id, organization_id, repository_id, installation_id, number, title, body, author_login,
            author_avatar_url, state, draft, head_branch, base_branch, head_sha, base_sha,
            additions, deletions, changed_files, commits, html_url, labels, merged_at,
            last_activity_at, synced_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
                 $16, $17, $18, $19, $20, $21::jsonb, $22::timestamptz, $23::timestamptz, now())
         ON CONFLICT (repository_id, number) DO UPDATE
         SET title = EXCLUDED.title, body = EXCLUDED.body, author_login = EXCLUDED.author_login,
             author_avatar_url = EXCLUDED.author_avatar_url, state = EXCLUDED.state, draft = EXCLUDED.draft,
             head_branch = EXCLUDED.head_branch, base_branch = EXCLUDED.base_branch,
             head_sha = EXCLUDED.head_sha, base_sha = EXCLUDED.base_sha,
             additions = EXCLUDED.additions, deletions = EXCLUDED.deletions,
             changed_files = EXCLUDED.changed_files, commits = EXCLUDED.commits,
             html_url = EXCLUDED.html_url, labels = EXCLUDED.labels, merged_at = EXCLUDED.merged_at,
             last_activity_at = EXCLUDED.last_activity_at, synced_at = now(), updated_at = now()
         WHERE forgeiq_pull_requests.organization_id = EXCLUDED.organization_id
           AND forgeiq_pull_requests.installation_id = EXCLUDED.installation_id`,
        [
          prId,
          repository.organizationId,
          repository.id,
          repository.installationId,
          pr.number,
          pr.title,
          pr.body,
          pr.authorLogin,
          pr.authorAvatarUrl,
          state,
          pr.draft,
          pr.headBranch,
          pr.baseBranch,
          pr.headSha,
          pr.baseSha,
          pr.additions,
          pr.deletions,
          pr.changedFiles,
          pr.commits,
          pr.htmlUrl,
          JSON.stringify(pr.labels),
          pr.mergedAt,
          pr.updatedAt,
        ]
      );
      upserted += 1;
    }
    await pool.query(
      "UPDATE forgeiq_organization_repositories SET last_synced_at = now(), updated_at = now() WHERE id = $1 AND organization_id = $2",
      [repository.id, repository.organizationId]
    );
    return upserted;
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}

export async function getInstallationStatus(principal: Principal): Promise<GitHubIntegrationStatus> {
  const pool = requirePool();
  try {
    const installations = await listInstallations(principal);
    const [repos, events, output] = await Promise.all([
      listRepositoriesForPrincipal(principal),
      listInstallationEvents(principal, 10),
      pool.query<{ deliveries: string; failed: string; last_delivery: Date | null }>(
        `SELECT count(*)::text AS deliveries,
                count(*) FILTER (WHERE state = 'dead_letter')::text AS failed,
                max(created_at) AS last_delivery
         FROM forgeiq_github_review_jobs
         WHERE payload->'event'->>'installationId' = ANY($1::text[])`,
        [installations.map((entry) => String(entry.githubInstallationId))]
      ),
    ]);
    const active = installations.find((entry) => entry.status === "active");
    const webhookStats = output.rows[0];
    const slug = getGitHubAppSlug() ?? "not-configured";
    const deliveryCount = Number(webhookStats?.deliveries ?? 0);
    const failedCount = Number(webhookStats?.failed ?? 0);
    const recentActivity = [
      ...events.map((event) => ({
        id: event.id,
        at: event.occurredAt,
        kind: event.eventType,
        description: `${event.eventType}${event.action ? ` · ${event.action}` : ""}`,
        status: (event.action === "deleted" || event.action === "suspended" ? "failed" : "success") as "success" | "failed" | "skipped",
      })),
      ...repos.slice(0, 5).map((repo) => ({
        id: `repo-${repo.id}`,
        at: repo.lastSyncedAt ?? new Date(0).toISOString(),
        kind: "repository",
        description: `${repo.fullName} ${repo.selected ? "selected for review" : "not selected"}`,
        status: (repo.selected ? "success" : "skipped") as "success" | "failed" | "skipped",
      })),
    ].sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 10);

    return {
      mode: "github-app",
      connected: Boolean(active),
      appSlug: slug,
      installationId: active ? String(active.githubInstallationId) : null,
      account: active?.accountLogin ?? "Not connected",
      installedAt: active?.installedAt ?? null,
      repositorySelection: active?.repositorySelection ?? "selected",
      repositories: repos.map((repo) => ({
        fullName: repo.fullName,
        selected: repo.selected,
        defaultBranch: repo.defaultBranch,
        lastSyncedAt: repo.lastSyncedAt,
      })),
      permissions: Object.entries(active?.permissions ?? {}).map(([name, level]) => ({
        name,
        level: level === "write" || level === "admin" ? "write" : "read",
        reason: "Granted to the GitHub App installation",
      })),
      events: Array.isArray(active?.events) ? active.events.map(String) : [],
      webhook: {
        url: process.env.FORGEIQ_WEBHOOK_PUBLIC_URL?.trim() || "/api/github/webhook",
        secretConfigured: Boolean(process.env.FORGEIQ_GITHUB_WEBHOOK_SECRET?.trim() || process.env.FORGEIQ_GITHUB_WEBHOOK_SECRET_FILE?.trim()),
        health: !active ? "not-configured" : failedCount > 0 && deliveryCount > 0 ? "degraded" : "healthy",
        lastDeliveryAt: isoOrNull(webhookStats?.last_delivery),
        deliveriesLast24h: deliveryCount,
        failedLast24h: failedCount,
      },
      sync: {
        securitySyncEnabled: false,
        intervalMinutes: 0,
        providers: [],
        lastSyncAt: active?.lastSyncedAt ?? null,
        lastSyncStatus: active?.lastSyncedAt ? "success" : "not-run",
        findingsCreatedLastSync: 0,
      },
      recentActivity,
      remediation: {
        fixPrPublishingEnabled: Boolean(process.env.FORGEIQ_GITHUB_PUBLISH_TOKEN?.trim()),
        requireHumanApproval: true,
        draftByDefault: true,
      },
    };
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}
