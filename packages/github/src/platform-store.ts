import { randomUUID } from "node:crypto";
import type { CodeReviewResult, ReviewFinding, ReviewModelCallUsage } from "@forgeiq/contracts";
import type { GitHubPullRequestReviewJob } from "./worker.js";
import type { PgConnectionLike, PgPoolLike, PgQueryResult } from "./queue.js";

export type PlatformRepositorySelection = "all" | "selected";
export type ReviewRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export type SpecialistName = "security" | "correctness" | "reliability" | "performance" | "testing";

export const SPECIALISTS: readonly SpecialistName[] = [
  "security",
  "correctness",
  "reliability",
  "performance",
  "testing",
];

export interface GitHubPlatformStoreOptions {
  pool: PgPoolLike;
  newId?: () => string;
  now?: () => Date;
}

export interface InstallationSyncInput {
  githubInstallationId: number;
  organizationId?: string | null;
  accountId?: number | null;
  accountLogin?: string | null;
  accountType?: string | null;
  repositorySelection?: PlatformRepositorySelection;
  permissions?: Record<string, unknown>;
  events?: unknown[];
  installedAt?: string | null;
  status?: "active" | "suspended" | "deleted";
}

export interface RepositorySyncInput {
  githubRepositoryId: number;
  name: string;
  fullName: string;
  ownerLogin: string;
  private?: boolean;
  defaultBranch?: string;
  htmlUrl?: string | null;
  language?: string | null;
  archived?: boolean;
  disabled?: boolean;
  selected?: boolean;
}

export interface SyncedRepositoryRecord {
  id: string;
  organizationId: string;
  installationId: string;
  githubRepositoryId: number;
  name: string;
  fullName: string;
  ownerLogin: string;
  private: boolean;
  defaultBranch: string;
  htmlUrl: string | null;
  language: string | null;
  archived: boolean;
  disabled: boolean;
  selected: boolean;
  lastSyncedAt: string | null;
}

export interface ReviewRunTarget {
  runId: string;
  organizationId: string;
  installationId: string;
  repositoryId: string;
  repositoryFullName: string;
  pullRequestNumber: number;
  headSha: string;
  baseSha: string;
  attempt: number;
}

export type BeginReviewRunResult =
  | { kind: "running"; run: ReviewRunTarget }
  | { kind: "completed"; runId: string }
  | { kind: "already_running"; runId: string }
  | { kind: "unassigned" };

export interface ReviewPublicationMetadata {
  publication?: {
    status?: string;
    reviewId?: string | number | null;
    htmlUrl?: string | null;
  };
  check?: {
    status?: string;
    checkRunId?: string | number | null;
    conclusion?: string | null;
  };
}

export interface UsageEventInput {
  organizationId: string;
  reviewRunId?: string | null;
  specialistRunId?: string | null;
  repositoryId?: string | null;
  provider: string;
  model: string;
  specialist?: SpecialistName | null;
  operation: "review_specialist" | "review_assistant";
  requestId?: string | null;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  status?: "success" | "error";
  errorCode?: string | null;
  estimatedCostUsd?: number | null;
  pricingSource?: string | null;
}

export class GitHubPlatformStoreError extends Error {
  constructor(message: string, readonly code: "NOT_CONFIGURED" | "NOT_FOUND" | "FORBIDDEN" | "CONFLICT" | "FENCE_LOST" | "INVALID") {
    super(message);
    this.name = "GitHubPlatformStoreError";
  }
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? new Date(0).toISOString() : parsed.toISOString();
}

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

function asNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

async function transaction<T>(pool: PgPoolLike, fn: (client: PgConnectionLike) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export function specialistForFinding(finding: Pick<ReviewFinding, "category">): SpecialistName {
  switch (finding.category) {
    case "security": return "security";
    case "reliability": return "reliability";
    case "performance": return "performance";
    case "testing": return "testing";
    case "correctness":
    case "maintainability":
    default:
      return "correctness";
  }
}

export function deriveRisk(findings: Pick<ReviewFinding, "severity">[]): { level: "low" | "medium" | "high" | "critical"; score: number } {
  let score = 0;
  let hasCritical = false;
  let hasHigh = false;
  let count = 0;
  for (const finding of findings) {
    count += 1;
    switch (finding.severity) {
      case "critical": score += 45; hasCritical = true; break;
      case "high": score += 20; hasHigh = true; break;
      case "medium": score += 8; break;
      case "low": score += 2; break;
      default: score += 1;
    }
  }
  score = Math.min(100, score + Math.min(10, Math.max(0, count - 1) * 2));
  const level = hasCritical || score >= 70 ? "critical" : hasHigh || score >= 40 ? "high" : score >= 15 ? "medium" : "low";
  return { level, score };
}

function safeConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, Math.round(value * 10_000) / 10_000));
}

export class GitHubPlatformStore {
  private readonly pool: PgPoolLike;
  private readonly newId: () => string;

  constructor(options: GitHubPlatformStoreOptions) {
    this.pool = options.pool;
    this.newId = options.newId ?? (() => randomUUID());
  }

  async getInstallationByGitHubId(githubInstallationId: number): Promise<{
    id: string;
    organizationId: string | null;
    githubInstallationId: number;
    status: string;
    repositorySelection: string;
  } | null> {
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `SELECT id, organization_id, github_installation_id, status, repository_selection
         FROM forgeiq_github_installations WHERE github_installation_id = $1`,
        [githubInstallationId]
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        id: String(row.id),
        organizationId: row.organization_id === null ? null : String(row.organization_id),
        githubInstallationId: asNumber(row.github_installation_id),
        status: String(row.status),
        repositorySelection: String(row.repository_selection),
      };
    } finally {
      client.release();
    }
  }

  /** Creates or refreshes the installation record. Existing tenant ownership is never overwritten. */
  async syncInstallation(input: InstallationSyncInput): Promise<{ id: string; organizationId: string | null }> {
    if (!Number.isSafeInteger(input.githubInstallationId) || input.githubInstallationId < 1) {
      throw new GitHubPlatformStoreError("Invalid GitHub installation id.", "INVALID");
    }
    if (input.organizationId !== undefined && input.organizationId !== null && !/^[A-Za-z0-9_-]{1,100}$/.test(input.organizationId)) {
      throw new GitHubPlatformStoreError("Invalid organization id.", "INVALID");
    }
    return transaction(this.pool, async (client) => {
      const existing = await client.query(
        "SELECT id, organization_id FROM forgeiq_github_installations WHERE github_installation_id = $1 FOR UPDATE",
        [input.githubInstallationId]
      );
      const existingRow = existing.rows[0];
      const status = input.status ?? "active";
      if (existingRow) {
        const id = String(existingRow.id);
        const existingOrg = existingRow.organization_id === null || existingRow.organization_id === undefined
          ? null
          : String(existingRow.organization_id);
        if (existingOrg && input.organizationId && existingOrg !== input.organizationId) {
          throw new GitHubPlatformStoreError("Installation already belongs to a different organization.", "FORBIDDEN");
        }
        const organizationId = existingOrg ?? input.organizationId ?? null;
        await client.query(
          `UPDATE forgeiq_github_installations
           SET organization_id = $2,
               account_id = COALESCE($3, account_id),
               account_login = COALESCE($4, account_login),
               account_type = COALESCE($5, account_type),
               repository_selection = COALESCE($6, repository_selection),
               permissions = CASE WHEN $7::jsonb = '{}'::jsonb THEN permissions ELSE $7::jsonb END,
               events = CASE WHEN $8::jsonb = '[]'::jsonb THEN events ELSE $8::jsonb END,
               installed_at = COALESCE(installed_at, $9::timestamptz),
               status = $10,
               suspended_at = CASE WHEN $10 = 'suspended' THEN COALESCE(suspended_at, now())
                                   WHEN $10 = 'active' THEN NULL ELSE suspended_at END,
               deleted_at = CASE WHEN $10 = 'deleted' THEN COALESCE(deleted_at, now())
                                 WHEN $10 = 'active' THEN NULL ELSE deleted_at END,
               updated_at = now()
           WHERE id = $1`,
          [
            id,
            organizationId,
            input.accountId ?? null,
            input.accountLogin ?? null,
            input.accountType ?? null,
            input.repositorySelection ?? null,
            JSON.stringify(input.permissions ?? {}),
            JSON.stringify(input.events ?? []),
            input.installedAt ?? null,
            status,
          ]
        );
        if (status === "deleted") await this.revokeInstallationRepositories(client, id);
        return { id, organizationId };
      }
      const id = this.newId();
      await client.query(
        `INSERT INTO forgeiq_github_installations
           (id, organization_id, github_installation_id, account_id, account_login, account_type,
            repository_selection, status, permissions, events, installed_at, suspended_at, deleted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11::timestamptz,
                 CASE WHEN $8 = 'suspended' THEN now() ELSE NULL END,
                 CASE WHEN $8 = 'deleted' THEN now() ELSE NULL END)`,
        [
          id,
          input.organizationId ?? null,
          input.githubInstallationId,
          input.accountId ?? null,
          input.accountLogin ?? null,
          input.accountType ?? null,
          input.repositorySelection ?? "selected",
          status,
          JSON.stringify(input.permissions ?? {}),
          JSON.stringify(input.events ?? []),
          input.installedAt ?? null,
        ]
      );
      return { id, organizationId: input.organizationId ?? null };
    });
  }

  private async revokeInstallationRepositories(client: PgConnectionLike, installationId: string): Promise<void> {
    await client.query(
      `DELETE FROM forgeiq_repository_access
       WHERE repository_id IN (SELECT id FROM forgeiq_organization_repositories WHERE installation_id = $1)`,
      [installationId]
    );
    await client.query(
      `UPDATE forgeiq_organization_repositories
       SET selected = false, disabled = true, updated_at = now()
       WHERE installation_id = $1`,
      [installationId]
    );
  }

  /** Records an installation lifecycle event, idempotently by webhook delivery id. */
  async recordInstallationEvent(input: {
    githubInstallationId: number;
    organizationId?: string | null;
    deliveryId?: string | null;
    eventType: string;
    action?: string | null;
    summary?: Record<string, unknown>;
    occurredAt?: string;
  }): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      try {
        const result = await client.query(
          `INSERT INTO forgeiq_installation_events
             (id, github_installation_id, organization_id, delivery_id, event_type, action, summary, occurred_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, COALESCE($8::timestamptz, now()))
           ON CONFLICT (delivery_id, event_type) WHERE delivery_id IS NOT NULL DO NOTHING`,
          [
            this.newId(),
            input.githubInstallationId,
            input.organizationId ?? null,
            input.deliveryId ?? null,
            input.eventType,
            input.action ?? null,
            JSON.stringify(input.summary ?? {}),
            input.occurredAt ?? null,
          ]
        );
        return (result.rowCount ?? 0) > 0;
      } catch (error) {
        // Partial unique index inference cannot be used with ON CONFLICT unless a
        // matching WHERE clause is present on recent PostgreSQL; use explicit check fallback.
        if ((error as { code?: string }).code === "42P10") {
          if (input.deliveryId) {
            const existing = await client.query(
              "SELECT 1 FROM forgeiq_installation_events WHERE delivery_id = $1 AND event_type = $2",
              [input.deliveryId, input.eventType]
            );
            if ((existing.rowCount ?? 0) > 0) return false;
          }
          const inserted = await client.query(
            `INSERT INTO forgeiq_installation_events
               (id, github_installation_id, organization_id, delivery_id, event_type, action, summary, occurred_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, COALESCE($8::timestamptz, now()))`,
            [
              this.newId(),
              input.githubInstallationId,
              input.organizationId ?? null,
              input.deliveryId ?? null,
              input.eventType,
              input.action ?? null,
              JSON.stringify(input.summary ?? {}),
              input.occurredAt ?? null,
            ]
          );
          return (inserted.rowCount ?? 0) > 0;
        }
        throw error;
      }
    });
  }

  /** Upserts repositories reported by GitHub or the setup callback. */
  async syncRepositories(
    installationInternalId: string,
    organizationId: string,
    repositories: RepositorySyncInput[],
    options: { replaceSelection?: boolean } = {}
  ): Promise<SyncedRepositoryRecord[]> {
    return transaction(this.pool, async (client) => {
      const installation = await client.query(
        "SELECT id, organization_id FROM forgeiq_github_installations WHERE id = $1 FOR UPDATE",
        [installationInternalId]
      );
      const row = installation.rows[0];
      if (!row) throw new GitHubPlatformStoreError("Installation was not found.", "NOT_FOUND");
      if (row.organization_id !== null && String(row.organization_id) !== organizationId) {
        throw new GitHubPlatformStoreError("Installation belongs to a different organization.", "FORBIDDEN");
      }
      if (row.organization_id === null) {
        await client.query(
          "UPDATE forgeiq_github_installations SET organization_id = $2, updated_at = now() WHERE id = $1",
          [installationInternalId, organizationId]
        );
      }
      const seenIds: number[] = [];
      for (const repo of repositories) {
        if (!Number.isSafeInteger(repo.githubRepositoryId) || repo.githubRepositoryId < 1) {
          throw new GitHubPlatformStoreError("Invalid GitHub repository id.", "INVALID");
        }
        const existing = await client.query(
          `SELECT id FROM forgeiq_organization_repositories
           WHERE installation_id = $1 AND github_repository_id = $2 FOR UPDATE`,
          [installationInternalId, repo.githubRepositoryId]
        );
        const existingId = existing.rows[0]?.id ? String(existing.rows[0].id) : null;
        const id = existingId ?? this.newId();
        if (existingId) {
          await client.query(
            `UPDATE forgeiq_organization_repositories
             SET name = $2, full_name = $3, owner_login = $4, private = $5, default_branch = $6,
                 html_url = $7, language = $8, archived = $9, disabled = $10,
                 selected = CASE WHEN $11::boolean THEN true ELSE selected END,
                 last_synced_at = now(), updated_at = now()
             WHERE id = $1`,
            [
              existingId,
              repo.name,
              repo.fullName,
              repo.ownerLogin,
              repo.private ?? true,
              repo.defaultBranch ?? "main",
              repo.htmlUrl ?? null,
              repo.language ?? null,
              repo.archived ?? false,
              repo.disabled ?? false,
              repo.selected === true,
            ]
          );
        } else {
          await client.query(
            `INSERT INTO forgeiq_organization_repositories
               (id, organization_id, installation_id, github_repository_id, name, full_name, owner_login,
                private, default_branch, html_url, language, archived, disabled, selected, last_synced_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now())`,
            [
              id,
              organizationId,
              installationInternalId,
              repo.githubRepositoryId,
              repo.name,
              repo.fullName,
              repo.ownerLogin,
              repo.private ?? true,
              repo.defaultBranch ?? "main",
              repo.htmlUrl ?? null,
              repo.language ?? null,
              repo.archived ?? false,
              repo.disabled ?? false,
              repo.selected ?? true,
            ]
          );
        }
        seenIds.push(repo.githubRepositoryId);
      }
      if (options.replaceSelection) {
        if (seenIds.length === 0) {
          await client.query(
            `UPDATE forgeiq_organization_repositories
             SET selected = false, disabled = true, updated_at = now()
             WHERE installation_id = $1`,
            [installationInternalId]
          );
          await client.query(
            `DELETE FROM forgeiq_repository_access
             WHERE repository_id IN (SELECT id FROM forgeiq_organization_repositories WHERE installation_id = $1)`,
            [installationInternalId]
          );
        } else {
          await client.query(
            `UPDATE forgeiq_organization_repositories
             SET selected = false, updated_at = now()
             WHERE installation_id = $1 AND NOT (github_repository_id = ANY($2::bigint[]))`,
            [installationInternalId, seenIds]
          );
          await client.query(
            `DELETE FROM forgeiq_repository_access
             WHERE repository_id IN (
               SELECT id FROM forgeiq_organization_repositories
               WHERE installation_id = $1 AND selected = false
             )`,
            [installationInternalId]
          );
        }
      }
      const synced = await client.query(
        `SELECT id, organization_id, installation_id, github_repository_id, name, full_name, owner_login,
                private, default_branch, html_url, language, archived, disabled, selected, last_synced_at
         FROM forgeiq_organization_repositories
         WHERE installation_id = $1 ORDER BY full_name`,
        [installationInternalId]
      );
      return synced.rows.map((entry) => this.mapRepository(entry));
    });
  }

  private mapRepository(row: Record<string, unknown>): SyncedRepositoryRecord {
    return {
      id: String(row.id),
      organizationId: String(row.organization_id),
      installationId: String(row.installation_id),
      githubRepositoryId: asNumber(row.github_repository_id),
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
  }

  async markRepositoriesRemoved(
    githubInstallationId: number,
    githubRepositoryIds: number[]
  ): Promise<{ removed: number }> {
    if (githubRepositoryIds.length === 0) return { removed: 0 };
    return transaction(this.pool, async (client) => {
      const installation = await client.query(
        "SELECT id FROM forgeiq_github_installations WHERE github_installation_id = $1",
        [githubInstallationId]
      );
      const installationId = installation.rows[0]?.id ? String(installation.rows[0].id) : null;
      if (!installationId) return { removed: 0 };
      const repos = await client.query(
        `SELECT id FROM forgeiq_organization_repositories
         WHERE installation_id = $1 AND github_repository_id = ANY($2::bigint[])`,
        [installationId, githubRepositoryIds]
      );
      const ids = repos.rows.map((row) => String(row.id));
      if (ids.length === 0) return { removed: 0 };
      await client.query("DELETE FROM forgeiq_repository_access WHERE repository_id = ANY($1::text[])", [ids]);
      await client.query(
        `UPDATE forgeiq_organization_repositories
         SET selected = false, disabled = true, updated_at = now()
         WHERE id = ANY($1::text[])`,
        [ids]
      );
      return { removed: ids.length };
    });
  }

  async setRepositorySelected(organizationId: string, repositoryId: string, selected: boolean): Promise<SyncedRepositoryRecord> {
    return transaction(this.pool, async (client) => {
      const result = await client.query(
        `UPDATE forgeiq_organization_repositories r
         SET selected = $3, disabled = CASE WHEN $3 THEN false ELSE r.disabled END, updated_at = now()
         FROM forgeiq_github_installations i
         WHERE r.id = $1 AND r.organization_id = $2 AND i.id = r.installation_id
           AND i.organization_id = $2 AND i.status = 'active' AND i.deleted_at IS NULL
         RETURNING r.*`,
        [repositoryId, organizationId, selected]
      );
      const row = result.rows[0];
      if (!row) throw new GitHubPlatformStoreError("Repository was not found for this organization.", "NOT_FOUND");
      if (!selected) {
        await client.query("DELETE FROM forgeiq_repository_access WHERE repository_id = $1 AND organization_id = $2", [
          repositoryId,
          organizationId,
        ]);
      }
      return this.mapRepository(row);
    });
  }

  /**
   * Maps a webhook review job to the tenant-owned repository and installation.
   * Unassigned installations, suspended/deleted installations and unselected
   * repositories are rejected so work can never cross tenants.
   */
  async resolveReviewJobTarget(job: GitHubPullRequestReviewJob): Promise<{
    organizationId: string;
    installationId: string;
    repositoryId: string;
    repositoryFullName: string;
  } | null> {
    if (job.event.installationId === null) return null;
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `SELECT i.id AS installation_id, i.organization_id, r.id AS repository_id, r.full_name
         FROM forgeiq_github_installations i
         JOIN forgeiq_organization_repositories r ON r.installation_id = i.id
         WHERE i.github_installation_id = $1
           AND i.organization_id IS NOT NULL
           AND i.status = 'active'
           AND i.deleted_at IS NULL
           AND r.selected = true
           AND r.disabled = false
           AND lower(r.full_name) = lower($2)
         LIMIT 1`,
        [job.event.installationId, job.event.repository.fullName]
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        organizationId: String(row.organization_id),
        installationId: String(row.installation_id),
        repositoryId: String(row.repository_id),
        repositoryFullName: String(row.full_name),
      };
    } finally {
      client.release();
    }
  }

  /**
   * Atomically creates/transitions the deduplicated review run for the exact
   * installation + repository + PR number + head SHA. A newer lease token
   * fences out stale workers; completed runs are never restarted.
   */
  async beginReviewRun(
    job: GitHubPullRequestReviewJob,
    input: { workerId: string; leaseToken: string; leaseMs: number }
  ): Promise<BeginReviewRunResult> {
    const target = await this.resolveReviewJobTarget(job);
    if (!target) return { kind: "unassigned" };
    const leaseMs = Math.max(1_000, Math.min(3_600_000, Math.floor(input.leaseMs)));
    return transaction(this.pool, async (client) => {
      const inserted = await client.query(
        `INSERT INTO forgeiq_review_runs
           (id, organization_id, installation_id, repository_id, pull_request_number, repository_full_name,
            title, author_login, head_sha, base_sha, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued')
         ON CONFLICT (installation_id, repository_id, pull_request_number, head_sha) DO NOTHING`,
        [
          this.newId(),
          target.organizationId,
          target.installationId,
          target.repositoryId,
          job.event.pullRequest.number,
          target.repositoryFullName,
          job.event.pullRequest.title,
          job.event.pullRequest.author,
          job.event.pullRequest.headSha,
          job.event.pullRequest.baseSha,
        ]
      );
      void inserted;
      const existing = await client.query(
        `SELECT * FROM forgeiq_review_runs
         WHERE installation_id = $1 AND repository_id = $2 AND pull_request_number = $3 AND head_sha = $4
         FOR UPDATE`,
        [
          target.installationId,
          target.repositoryId,
          job.event.pullRequest.number,
          job.event.pullRequest.headSha,
        ]
      );
      const row = existing.rows[0];
      if (!row) throw new GitHubPlatformStoreError("Review run could not be created.", "CONFLICT");
      const runId = String(row.id);
      const status = String(row.status);
      const leaseExpires = row.lease_expires_at ? new Date(iso(row.lease_expires_at)).getTime() : 0;
      if (status === "completed") return { kind: "completed", runId };
      if (status === "running" && row.lease_token !== input.leaseToken && leaseExpires > Date.now()) {
        return { kind: "already_running", runId };
      }
      await client.query(
        `UPDATE forgeiq_review_runs
         SET status = 'running', attempt = attempt + 1, worker_id = $2, lease_token = $3,
             lease_expires_at = now() + ($4 || ' milliseconds')::interval,
             started_at = COALESCE(started_at, now()), updated_at = now(),
             completed_at = NULL, failed_at = NULL, cancelled_at = NULL,
             failure_code = NULL, failure_message = NULL,
             title = $5, author_login = $6, base_sha = $7,
             repository_full_name = $8
         WHERE id = $1`,
        [
          runId,
          input.workerId,
          input.leaseToken,
          String(leaseMs),
          job.event.pullRequest.title,
          job.event.pullRequest.author,
          job.event.pullRequest.baseSha,
          target.repositoryFullName,
        ]
      );
      const updated = await client.query("SELECT * FROM forgeiq_review_runs WHERE id = $1", [runId]);
      const fresh = updated.rows[0] as Record<string, unknown>;
      return {
        kind: "running",
        run: {
          runId,
          organizationId: String(fresh.organization_id),
          installationId: String(fresh.installation_id),
          repositoryId: String(fresh.repository_id),
          repositoryFullName: String(fresh.repository_full_name),
          pullRequestNumber: asNumber(fresh.pull_request_number),
          headSha: String(fresh.head_sha),
          baseSha: String(fresh.base_sha),
          attempt: asNumber(fresh.attempt),
        },
      };
    });
  }

  /** Verifies the review run is still owned by this scoped worker lease token. */
  async assertReviewLease(runId: string, leaseToken: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        "SELECT 1 FROM forgeiq_review_runs WHERE id = $1 AND status = 'running' AND lease_token = $2",
        [runId, leaseToken]
      );
      return (result.rowCount ?? 0) > 0;
    } finally {
      client.release();
    }
  }

  private async assertFence(client: PgConnectionLike, runId: string, leaseToken: string): Promise<Record<string, unknown>> {
    const result = await client.query(
      "SELECT * FROM forgeiq_review_runs WHERE id = $1 FOR UPDATE",
      [runId]
    );
    const row = result.rows[0];
    if (!row || String(row.status) !== "running" || String(row.lease_token ?? "") !== leaseToken) {
      throw new GitHubPlatformStoreError("Review run lease was lost; refusing stale overwrite.", "FENCE_LOST");
    }
    return row;
  }

  /**
   * Persists the validated review result (specialists, findings, usage events)
   * while the run is still running under the exact lease token. Publication
   * completion is recorded separately after GitHub accepts the review.
   */
  async persistReviewAnalysis(
    run: ReviewRunTarget,
    leaseToken: string,
    result: CodeReviewResult
  ): Promise<{ findings: number; specialists: number; usageEvents: number }> {
    if (result.git.head !== run.headSha || result.git.base !== run.baseSha) {
      throw new GitHubPlatformStoreError("Review result SHA does not match the leased head.", "INVALID");
    }
    return transaction(this.pool, async (client) => {
      const runRow = await this.assertFence(client, run.runId, leaseToken);
      const findings = Array.isArray(result.findings) ? result.findings : [];
      const risk = deriveRisk(findings);
      const modelUsage = result.modelUsage;
      const calls: ReviewModelCallUsage[] = Array.isArray(modelUsage?.calls) ? modelUsage.calls : [];
      const callsBySpecialist = new Map<SpecialistName, ReviewModelCallUsage[]>();
      for (const call of calls) {
        const specialist = SPECIALISTS.includes(call.specialist as SpecialistName)
          ? call.specialist as SpecialistName
          : "correctness";
        const existing = callsBySpecialist.get(specialist) ?? [];
        existing.push(call);
        callsBySpecialist.set(specialist, existing);
      }
      const generatedAt = new Date().toISOString();
      const confidenceValues = findings.map((finding) => safeConfidence(finding.confidence));
      const averageConfidence = confidenceValues.length > 0
        ? confidenceValues.reduce((sum, value) => sum + value, 0) / confidenceValues.length
        : 0;
      const summary = findings.length === 0
        ? "Review completed with no validated findings."
        : `Review completed with ${findings.length} validated finding${findings.length === 1 ? "" : "s"}; highest risk ${risk.level} (${risk.score}/100).`;

      await client.query(
        `UPDATE forgeiq_review_runs
         SET summary = $2, risk_level = $3, risk_score = $4, confidence = $5,
             model_usage = $6::jsonb, deterministic_rules = $7::jsonb,
             diagnostics = $8::jsonb, updated_at = now()
         WHERE id = $1`,
        [
          run.runId,
          summary,
          risk.level,
          risk.score,
          averageConfidence,
          JSON.stringify(modelUsage ?? null),
          JSON.stringify({ filesReviewed: result.summary.filesReviewed, filesSkipped: result.summary.filesSkipped, findings: result.summary.findings }),
          JSON.stringify({
            warnings: Array.isArray(result.warnings) ? result.warnings.slice(0, 20) : [],
            generatedAt: result.generatedAt || generatedAt,
            schemaVersion: result.schemaVersion,
            attempt: run.attempt,
            queueStatusAtAnalysis: runRow.status,
          }),
        ]
      );

      let specialistRuns = 0;
      const specialistRunIds = new Map<SpecialistName, string>();
      for (const specialist of SPECIALISTS) {
        const specialistCalls = callsBySpecialist.get(specialist) ?? [];
        const specialistFindings = findings.filter((finding) => specialistForFinding(finding) === specialist);
        const lastCall = specialistCalls[specialistCalls.length - 1];
        const status = specialistCalls.length > 0 || specialistFindings.length > 0 ? "completed" : "skipped";
        const inputTokens = specialistCalls.reduce((sum, call) => sum + Math.max(0, call.inputTokens), 0);
        const outputTokens = specialistCalls.reduce((sum, call) => sum + Math.max(0, call.outputTokens), 0);
        const durationMs = specialistCalls.reduce((sum, call) => sum + Math.max(0, call.latencyMs), 0);
        const specialistConfidence = specialistFindings.length > 0
          ? specialistFindings.reduce((sum, finding) => sum + safeConfidence(finding.confidence), 0) / specialistFindings.length
          : 0;
        const specialistSummary = specialistFindings.length > 0
          ? `${specialistFindings.length} validated finding${specialistFindings.length === 1 ? "" : "s"}.`
          : specialistCalls.length > 0 ? "Completed with no validated findings." : "No provider call or findings for this specialist.";
        const existing = await client.query(
          "SELECT id FROM forgeiq_review_specialist_runs WHERE review_run_id = $1 AND specialist = $2",
          [run.runId, specialist]
        );
        const specialistRunId = existing.rows[0]?.id ? String(existing.rows[0].id) : this.newId();
        if (existing.rows[0]?.id) {
          await client.query(
            `UPDATE forgeiq_review_specialist_runs
             SET status = $2, provider = $3, model = $4, summary = $5, confidence = $6,
                 duration_ms = $7, input_tokens = $8, output_tokens = $9,
                 error_code = NULL, completed_at = now(), updated_at = now()
             WHERE id = $1`,
            [
              specialistRunId,
              status,
              lastCall?.provider ?? null,
              lastCall?.model ?? null,
              specialistSummary,
              specialistConfidence,
              durationMs,
              inputTokens,
              outputTokens,
            ]
          );
        } else {
          await client.query(
            `INSERT INTO forgeiq_review_specialist_runs
               (id, review_run_id, organization_id, specialist, status, provider, model, summary,
                confidence, duration_ms, input_tokens, output_tokens, started_at, completed_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now(), now())`,
            [
              specialistRunId,
              run.runId,
              run.organizationId,
              specialist,
              status,
              lastCall?.provider ?? null,
              lastCall?.model ?? null,
              specialistSummary,
              specialistConfidence,
              durationMs,
              inputTokens,
              outputTokens,
            ]
          );
        }
        specialistRuns += 1;
        specialistRunIds.set(specialist, specialistRunId);
      }

      // Replace validated findings for this run atomically under the run lock.
      await client.query("DELETE FROM forgeiq_review_findings WHERE review_run_id = $1", [run.runId]);
      for (const finding of findings) {
        const specialist = specialistForFinding(finding);
        await client.query(
          `INSERT INTO forgeiq_review_findings
             (id, review_run_id, organization_id, fingerprint, rule_id, specialist, category,
              severity, confidence, title, message, why_it_matters, path, start_line, end_line,
              evidence, recommendation, suggested_patch, source)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
          [
            `${run.runId}:${finding.fingerprint}`.slice(0, 300),
            run.runId,
            run.organizationId,
            finding.fingerprint,
            finding.ruleId,
            specialist,
            finding.category,
            finding.severity,
            safeConfidence(finding.confidence),
            finding.title,
            finding.message,
            finding.recommendation || "",
            finding.path,
            Math.max(1, finding.startLine),
            Math.max(Math.max(1, finding.startLine), finding.endLine),
            finding.evidence,
            finding.recommendation,
            "",
            finding.source,
          ]
        );
      }

      // Usage telemetry is replaceable on retry, but never carries prompts,
      // source code, credentials or raw provider responses.
      await client.query("DELETE FROM forgeiq_ai_usage_events WHERE review_run_id = $1 AND operation = 'review_specialist'", [run.runId]);
      let usageEvents = 0;
      for (const call of calls) {
        if (!call.provider || !call.model) continue;
        const specialist = SPECIALISTS.includes(call.specialist as SpecialistName)
          ? call.specialist as SpecialistName
          : "correctness";
        const estimated = typeof call.estimatedCostUsd === "number" && Number.isFinite(call.estimatedCostUsd) && call.estimatedCostUsd >= 0
          ? call.estimatedCostUsd
          : null;
        await client.query(
          `INSERT INTO forgeiq_ai_usage_events
             (id, organization_id, review_run_id, specialist_run_id, repository_id, provider, model,
              specialist, operation, request_id, input_tokens, output_tokens, latency_ms, status,
              estimated_cost_usd, pricing_source)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'review_specialist', $9, $10, $11, $12, 'success', $13, $14)`,
          [
            this.newId(),
            run.organizationId,
            run.runId,
            specialistRunIds.get(specialist) ?? null,
            run.repositoryId,
            call.provider,
            call.model,
            specialist,
            call.requestId ?? null,
            Math.max(0, Math.round(call.inputTokens)),
            Math.max(0, Math.round(call.outputTokens)),
            Math.max(0, Math.round(call.latencyMs)),
            estimated,
            estimated === null ? null : "review_model_usage.explicit",
          ]
        );
        usageEvents += 1;
      }
      return { findings: findings.length, specialists: specialistRuns, usageEvents };
    });
  }

  /** Marks the run completed only if this worker still owns the lease token. */
  async completeReviewRun(
    runId: string,
    leaseToken: string,
    metadata: ReviewPublicationMetadata = {}
  ): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const row = await this.assertFence(client, runId, leaseToken);
      const startedAt = row.started_at ? new Date(iso(row.started_at)).getTime() : Date.now();
      const durationMs = Math.max(0, Date.now() - startedAt);
      const result = await client.query(
        `UPDATE forgeiq_review_runs
         SET status = 'completed', completed_at = now(), duration_ms = $3,
             lease_expires_at = NULL, failure_code = NULL, failure_message = NULL,
             diagnostics = diagnostics || $4::jsonb, updated_at = now()
         WHERE id = $1 AND lease_token = $2 AND status = 'running'
         RETURNING id`,
        [runId, leaseToken, durationMs, JSON.stringify({ publication: metadata.publication ?? null, check: metadata.check ?? null })]
      );
      return (result.rowCount ?? 0) > 0;
    });
  }

  async failReviewRun(runId: string, leaseToken: string, failureCode: string): Promise<boolean> {
    const code = /^[A-Z0-9_]{1,64}$/.test(failureCode) ? failureCode : "WORKER_FAILURE";
    return transaction(this.pool, async (client) => {
      const result = await client.query(
        `UPDATE forgeiq_review_runs
         SET status = 'failed', failed_at = now(), lease_expires_at = NULL,
             failure_code = $3, failure_message = 'Review processing failed.', updated_at = now()
         WHERE id = $1 AND status = 'running' AND lease_token = $2`,
        [runId, leaseToken, code]
      );
      return (result.rowCount ?? 0) > 0;
    });
  }

  async cancelReviewRun(runId: string, leaseToken: string, reasonCode: string): Promise<boolean> {
    const code = /^[A-Z0-9_]{1,64}$/.test(reasonCode) ? reasonCode : "CANCELLED";
    return transaction(this.pool, async (client) => {
      const result = await client.query(
        `UPDATE forgeiq_review_runs
         SET status = 'cancelled', cancelled_at = now(), lease_expires_at = NULL,
             failure_code = $3, failure_message = 'Review was superseded or not applicable.', updated_at = now()
         WHERE id = $1 AND status = 'running' AND lease_token = $2`,
        [runId, leaseToken, code]
      );
      return (result.rowCount ?? 0) > 0;
    });
  }

  /** Appends a safe AI usage event (for example the opt-in review assistant). */
  async recordUsageEvent(input: UsageEventInput): Promise<string> {
    if (!Number.isFinite(input.inputTokens) || !Number.isFinite(input.outputTokens) || input.inputTokens < 0 || input.outputTokens < 0) {
      throw new GitHubPlatformStoreError("Invalid token usage.", "INVALID");
    }
    const id = this.newId();
    const cost = typeof input.estimatedCostUsd === "number" && Number.isFinite(input.estimatedCostUsd) && input.estimatedCostUsd >= 0
      ? input.estimatedCostUsd
      : null;
    const pricingSource = cost === null ? null : (input.pricingSource?.trim() || "explicit");
    return transaction(this.pool, async (client) => {
      await client.query(
        `INSERT INTO forgeiq_ai_usage_events
           (id, organization_id, review_run_id, specialist_run_id, repository_id, provider, model,
            specialist, operation, request_id, input_tokens, output_tokens, latency_ms, status,
            error_code, estimated_cost_usd, pricing_source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
        [
          id,
          input.organizationId,
          input.reviewRunId ?? null,
          input.specialistRunId ?? null,
          input.repositoryId ?? null,
          input.provider,
          input.model,
          input.specialist ?? null,
          input.operation,
          input.requestId ?? null,
          Math.max(0, Math.round(input.inputTokens)),
          Math.max(0, Math.round(input.outputTokens)),
          Math.max(0, Math.round(input.latencyMs)),
          input.status ?? "success",
          input.errorCode ?? null,
          cost,
          pricingSource,
        ]
      );
      return id;
    });
  }
}

export type { PgQueryResult };
