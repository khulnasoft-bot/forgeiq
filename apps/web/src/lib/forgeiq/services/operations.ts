import { PostgresGitHubReviewQueue } from "@forgeiq/github";
import type { Pool } from "pg";
import { recordAuditEvent } from "../audit";
import type { Principal } from "../auth";
import { asDatabaseError, requirePool } from "../db";
import { ForgeIQServiceError } from "../errors";

export type QueueJobState = "queued" | "leased" | "completed" | "dead_letter";

export interface QueueJobRecord {
  id: string;
  deliveryId: string;
  repository: string | null;
  repositoryUrl: string | null;
  pullRequestNumber: number | null;
  pullRequestTitle: string | null;
  pullRequestUrl: string | null;
  pullRequestAuthor: string | null;
  headSha: string | null;
  baseSha: string | null;
  action: string | null;
  state: QueueJobState;
  attempts: number;
  worker: string | null;
  leaseExpiresAt: string | null;
  leaseExpired: boolean;
  failureCode: string | null;
  availableAt: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  deadLetteredAt: string | null;
  invalidPayload: boolean;
}

export interface WorkerRecord {
  workerId: string;
  lastSeenAt: string;
  active: boolean;
}

export interface QueueOverview {
  /** Jobs waiting to be claimed. */
  queued: number;
  /** Jobs currently leased by a worker. */
  active: number;
  completed: number;
  /** Jobs that have been attempted more than once or were retried. */
  retried: number;
  deadLetters: number;
  expiredLeases: number;
  failures: number;
  oldestQueuedAgeSeconds: number;
  workers: {
    active: number;
    windowSeconds: number;
    /** Worker health is UNKNOWN when no heartbeat has been observed — never inferred from the DB connection. */
    health: "healthy" | "unknown";
    records: WorkerRecord[];
  };
  observations: { event: string; outcome: string; count: number }[];
  checkedAt: string;
}

const JOB_COLUMNS = `id, delivery_id, payload, state, attempts, available_at, locked_by, locked_until,
  last_error_code, created_at, updated_at, completed_at, dead_lettered_at`;

function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

interface PayloadLike {
  deliveryId?: unknown;
  event?: {
    action?: unknown;
    repository?: { fullName?: unknown; htmlUrl?: unknown };
    pullRequest?: {
      number?: unknown;
      title?: unknown;
      htmlUrl?: unknown;
      headSha?: unknown;
      baseSha?: unknown;
      author?: unknown;
    };
  };
}

export function mapQueueRow(row: Record<string, unknown>, now = new Date()): QueueJobRecord {
  let payload: PayloadLike | null = null;
  let invalidPayload = false;
  try {
    const raw = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
    if (raw && typeof raw === "object") payload = raw as PayloadLike;
    else invalidPayload = true;
  } catch {
    invalidPayload = true;
  }
  const event = payload?.event ?? {};
  const pull = event.pullRequest ?? {};
  const lockedUntil = toIso(row.locked_until);
  const state = String(row.state) as QueueJobState;
  const leaseExpired = state === "leased" && lockedUntil !== null && new Date(lockedUntil) <= now;
  return {
    id: String(row.id),
    deliveryId: str(row.delivery_id) ?? str(payload?.deliveryId) ?? "—",
    repository: str(event.repository?.fullName),
    repositoryUrl: str(event.repository?.htmlUrl),
    pullRequestNumber: num(pull.number),
    pullRequestTitle: str(pull.title),
    pullRequestUrl: str(pull.htmlUrl),
    pullRequestAuthor: str(pull.author),
    headSha: str(pull.headSha),
    baseSha: str(pull.baseSha),
    action: str(event.action),
    state,
    attempts: num(row.attempts) ?? 0,
    worker: str(row.locked_by),
    leaseExpiresAt: lockedUntil,
    leaseExpired,
    failureCode: str(row.last_error_code),
    availableAt: toIso(row.available_at) ?? toIso(row.created_at) ?? now.toISOString(),
    createdAt: toIso(row.created_at) ?? now.toISOString(),
    updatedAt: toIso(row.updated_at) ?? toIso(row.created_at) ?? now.toISOString(),
    completedAt: toIso(row.completed_at),
    deadLetteredAt: toIso(row.dead_lettered_at),
    invalidPayload,
  };
}

function queue(pool: Pool): PostgresGitHubReviewQueue {
  return new PostgresGitHubReviewQueue(pool);
}

export interface QueueOverviewOptions {
  workerHeartbeatWindowSeconds?: number;
  /** Tenant boundary for identity-provider principals. Local-dev (undefined) scans all jobs. */
  organizationId?: string | null;
}

export async function getQueueOverview(options: QueueOverviewOptions = {}): Promise<QueueOverview> {
  const pool = requirePool();
  const windowSeconds = Math.min(3600, Math.max(10, options.workerHeartbeatWindowSeconds ?? 90));
  try {
    const snapshot = await queue(pool).getOperationalSnapshot(windowSeconds);
    const orgParams: unknown[] = [];
    let orgCondition = "";
    if (options.organizationId) {
      orgParams.push(options.organizationId);
      orgCondition = `AND i.organization_id = $1`;
    }
    const counts = await pool.query<{ completed: string; retried: string; failures: string }>(
      `SELECT
         count(*) FILTER (WHERE j.state = 'completed')::text AS completed,
         count(*) FILTER (WHERE j.attempts > 1)::text AS retried,
         count(*) FILTER (WHERE j.last_error_code IS NOT NULL)::text AS failures
       FROM forgeiq_github_review_jobs j
       ${options.organizationId ? "JOIN forgeiq_github_installations i ON i.github_installation_id = (j.payload->'event'->>'installationId')::bigint" : ""}
       WHERE 1 = 1 ${orgCondition}`,
      orgParams
    );
    const workers = await pool.query(
      `SELECT worker_id, last_seen_at FROM forgeiq_github_review_workers
       ORDER BY last_seen_at DESC LIMIT 10`
    );
    const now = Date.now();
    const records: WorkerRecord[] = workers.rows.map((row) => {
      const lastSeenAt = toIso(row.last_seen_at) ?? new Date(0).toISOString();
      return {
        workerId: String(row.worker_id),
        lastSeenAt,
        active: now - new Date(lastSeenAt).getTime() <= windowSeconds * 1000,
      };
    });
    const row = counts.rows[0];
    return {
      queued: snapshot.queued,
      active: snapshot.leased,
      completed: Number(row?.completed ?? 0),
      retried: Number(row?.retried ?? 0),
      deadLetters: snapshot.deadLetters,
      expiredLeases: snapshot.expiredLeases,
      failures: Number(row?.failures ?? 0),
      oldestQueuedAgeSeconds: snapshot.oldestQueuedAgeSeconds,
      workers: {
        active: snapshot.activeWorkers,
        windowSeconds,
        health: snapshot.activeWorkers > 0 ? "healthy" : "unknown",
        records,
      },
      observations: snapshot.eventCounts.map((entry) => ({ event: entry.event, outcome: entry.outcome, count: entry.count })),
      checkedAt: new Date().toISOString(),
    };
  } catch (error) {
    throw asDatabaseError(error);
  }
}

export interface ListQueueJobsOptions {
  state?: QueueJobState;
  repository?: string;
  search?: string;
  limit: number;
  offset: number;
  /** Tenant boundary for identity-provider principals. Local-dev (undefined) scans all jobs. */
  organizationId?: string | null;
}

export async function listQueueJobs(options: ListQueueJobsOptions): Promise<{ jobs: QueueJobRecord[]; total: number }> {
  const pool = requirePool();
  try {
    const conditions: string[] = [];
    const params: unknown[] = [];
    const joinClauses: string[] = [];
    if (options.state) {
      params.push(options.state);
      conditions.push(`state = $${params.length}`);
    }
    if (options.repository) {
      params.push(options.repository);
      conditions.push(`payload->'event'->'repository'->>'fullName' = $${params.length}`);
    }
    if (options.organizationId) {
      params.push(options.organizationId);
      joinClauses.push(`JOIN forgeiq_github_installations i ON i.github_installation_id = (payload->'event'->>'installationId')::bigint AND i.organization_id = $${params.length}`);
    }
    if (options.search) {
      params.push(`%${options.search.replace(/[%_\\]/g, (match) => `\\${match}`)}%`);
      conditions.push(
        `(payload->'event'->'repository'->>'fullName' ILIKE $${params.length}
          OR payload->'event'->'pullRequest'->>'title' ILIKE $${params.length}
          OR delivery_id ILIKE $${params.length})`
      );
    }
    const joinSql = joinClauses.length > 0 ? joinClauses.join(" ") : "";
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const totalResult = await pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM forgeiq_github_review_jobs j ${joinSql} ${where}`, params);
    const rows = await pool.query(
      `SELECT ${JOB_COLUMNS} FROM forgeiq_github_review_jobs j ${joinSql} ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, options.limit, options.offset]
    );
    return { total: Number(totalResult.rows[0]?.count ?? 0), jobs: rows.rows.map((row) => mapQueueRow(row)) };
  } catch (error) {
    throw asDatabaseError(error);
  }
}

export function parseQueueJobId(value: string): string {
  if (!/^[1-9][0-9]{0,18}$/.test(value)) {
    throw new ForgeIQServiceError("INVALID_REQUEST", "Queue job id must be a positive integer.");
  }
  return value;
}

export async function getQueueJob(idInput: string, organizationId?: string | null): Promise<QueueJobRecord> {
  const id = parseQueueJobId(idInput);
  const pool = requirePool();
  try {
    const orgParams: unknown[] = [id];
    let orgCondition = "";
    if (organizationId) {
      orgParams.push(organizationId);
      orgCondition = `AND i.organization_id = $2`;
    }
    const result = await pool.query(
      `SELECT ${JOB_COLUMNS} FROM forgeiq_github_review_jobs j
       ${organizationId ? "JOIN forgeiq_github_installations i ON i.github_installation_id = (j.payload->'event'->>'installationId')::bigint" : ""}
       WHERE j.id = $1 ${orgCondition}`,
      orgParams
    );
    const row = result.rows[0];
    if (!row) throw new ForgeIQServiceError("NOT_FOUND", `Queue job ${id} was not found.`);
    return mapQueueRow(row);
  } catch (error) {
    throw asDatabaseError(error);
  }
}

/**
 * Operator-approved replay of a dead-letter job. Reuses the queue package's
 * `requeueDeadLetter`, which only transitions rows that are still dead-letter.
 */
export async function replayDeadLetterJob(idInput: string, principal: Principal, note?: string): Promise<QueueJobRecord> {
  const id = parseQueueJobId(idInput);
  const pool = requirePool();
  if (principal.organizationId) {
    const owner = await pool.query<{ org: string | null }>(
      `SELECT i.organization_id AS org FROM forgeiq_github_review_jobs j
       JOIN forgeiq_github_installations i ON i.github_installation_id = (j.payload->'event'->>'installationId')::bigint
       WHERE j.id = $1 LIMIT 1`,
      [id]
    );
    if (owner.rows[0]?.org !== null && owner.rows[0]?.org !== principal.organizationId) {
      throw new ForgeIQServiceError("FORBIDDEN", "This queue job belongs to a different organization.");
    }
  }
  try {
    const requeued = await queue(pool).requeueDeadLetter(id);
    if (!requeued) {
      throw new ForgeIQServiceError(
        "CONFLICT",
        `Queue job ${id} is not in the dead-letter state and cannot be replayed. Refresh the queue to see its current state.`
      );
    }
    const job = await getQueueJob(id);
    await recordAuditEvent({
      action: "queue.job.replayed",
      resourceType: "github_review_job",
      resourceId: id,
      repository: job.repository,
      outcome: "success",
      principal,
      metadata: {
        deliveryId: job.deliveryId,
        previousFailureCode: job.failureCode,
        pullRequestNumber: job.pullRequestNumber,
        note: note ?? null,
      },
    });
    return job;
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}
