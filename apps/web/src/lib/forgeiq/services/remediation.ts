import {
  PostgresRemediationAuditLog,
  PostgresRemediationJobStore,
  canTransition,
  publishRemediationJob as publishApprovedRemediationJob,
  transition,
} from "@forgeiq/remediation";
import type { RemediationJob, RemediationState } from "@forgeiq/remediation";
import type { Pool, PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { recordAuditEvent } from "../audit";
import type { Principal } from "../auth";
import { asDatabaseError, requirePool, withTransaction } from "../db";
import { ForgeIQServiceError } from "../errors";

export const REMEDIATION_STATES: readonly RemediationState[] = [
  "planned",
  "patch-generated",
  "validating",
  "validated",
  "approved",
  "published",
  "failed",
  "rejected",
  "escalated",
];

const GITHUB_API = "https://api.github.com";

function store(pool: Pool | PoolClient): PostgresRemediationJobStore {
  return new PostgresRemediationJobStore(pool);
}

export interface RemediationJobFilters {
  state: RemediationState[];
  repository?: string;
  action?: string;
  search?: string;
  limit: number;
  offset: number;
  /** Tenant boundary for identity-provider principals. Local-dev (undefined) scans all rows. */
  organizationId?: string | null;
}

export async function listRemediationJobs(filters: RemediationJobFilters): Promise<{ jobs: RemediationJob[]; total: number }> {
  const pool = requirePool();
  try {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filters.state.length > 0) {
      params.push(filters.state);
      conditions.push(`state = ANY($${params.length}::text[])`);
    }
    if (filters.repository) {
      params.push(filters.repository);
      conditions.push(`repository = $${params.length}`);
    }
    if (filters.action) {
      params.push(filters.action);
      conditions.push(`job->'plan'->>'action' = $${params.length}`);
    }
    if (filters.organizationId) {
      params.push(filters.organizationId);
      conditions.push(`organization_id = $${params.length}`);
    }
    if (filters.search) {
      params.push(`%${filters.search.replace(/[%_\\]/g, (match) => `\\${match}`)}%`);
      const p = `$${params.length}`;
      conditions.push(`(id ILIKE ${p} OR repository ILIKE ${p} OR finding_fingerprint ILIKE ${p})`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const totalResult = await pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM remediation_jobs ${where}`, params);
    const rows = await pool.query(
      `SELECT job FROM remediation_jobs ${where} ORDER BY updated_at DESC, id ASC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, filters.limit, filters.offset]
    );
    return { total: Number(totalResult.rows[0]?.count ?? 0), jobs: rows.rows.map((row) => row.job as RemediationJob) };
  } catch (error) {
    throw asDatabaseError(error);
  }
}

export async function getRemediationJob(id: string, organizationId?: string | null): Promise<RemediationJob> {
  if (!/^[A-Za-z0-9._:-]{1,100}$/.test(id)) {
    throw new ForgeIQServiceError("INVALID_REQUEST", "Remediation job id has an invalid format.");
  }
  const pool = requirePool();
  try {
    const job = await store(pool).get(id);
    if (!job) throw new ForgeIQServiceError("NOT_FOUND", `Remediation job '${id}' was not found.`);
    if (organizationId) {
      const owner = await pool.query<{ org: string | null }>(
        "SELECT organization_id AS org FROM remediation_jobs WHERE id = $1 LIMIT 1",
        [id]
      );
      if (owner.rows[0]?.org !== null && owner.rows[0]?.org !== organizationId) {
        throw new ForgeIQServiceError("FORBIDDEN", "This remediation job belongs to a different organization.");
      }
    }
    return job;
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}

function assertPublishable(job: RemediationJob): void {
  if (!job.patch || job.patch.files.length === 0) {
    throw new ForgeIQServiceError("VALIDATION_GATE_FAILED", "This remediation job has no patch to publish.");
  }
  if (!job.validation) {
    throw new ForgeIQServiceError("VALIDATION_GATE_FAILED", "This remediation job has no recorded validation report and cannot be approved.");
  }
  if (!job.validation.passed) {
    throw new ForgeIQServiceError("VALIDATION_GATE_FAILED", "Validation did not pass for this remediation job.");
  }
  if (job.review && !job.review.passed) {
    throw new ForgeIQServiceError("VALIDATION_GATE_FAILED", "Independent review did not pass for this remediation job.");
  }
  if (job.plan?.action === "escalate") {
    throw new ForgeIQServiceError("VALIDATION_GATE_FAILED", "This remediation is escalated and requires human handling outside the automated flow.");
  }
}

function approvalNote(principal: Principal, note?: string): string {
  return note?.trim() ? note.trim().slice(0, 500) : `Approved by ${principal.displayName} (${principal.role})`;
}

export async function approveRemediationJob(
  id: string,
  principal: Principal,
  note?: string,
  pool?: Pool
): Promise<RemediationJob> {
  const p = pool ?? requirePool();
  if (principal.organizationId) {
    const owner = await p.query<{ org: string | null }>(
      "SELECT organization_id AS org FROM remediation_jobs WHERE id = $1 LIMIT 1",
      [id]
    );
    if (owner.rows[0]?.org !== null && owner.rows[0]?.org !== principal.organizationId) {
      throw new ForgeIQServiceError("FORBIDDEN", "This remediation job belongs to a different organization.");
    }
  }
  const correlationId = randomUUID();
  return withTransaction(p, async (client) => {
    const jobStore = store(client);
    const job = await jobStore.get(id);
    if (!job) throw new ForgeIQServiceError("NOT_FOUND", `Remediation job '${id}' was not found.`);
    if (job.state === "published") {
      throw new ForgeIQServiceError("CONFLICT", "This remediation job is already published.");
    }
    if (!canTransition(job.state, "approved")) {
      throw new ForgeIQServiceError("STATE_TRANSITION_INVALID", `Cannot approve a job in state '${job.state}'.`, {
        details: { state: job.state },
      });
    }
    assertPublishable(job);

    const approved = transition(job, "approved", {
      actor: principal.id,
      note: approvalNote(principal, note),
    });

    // Atomic conditional transition: only succeeds if the job is still in the
    // state we read. A concurrent approver/rejector wins the row, and this
    // request reports a conflict instead of overwriting.
    const applied = await jobStore.saveIfState(id, job.state, approved);
    if (!applied) {
      const current = await jobStore.get(id);
      throw new ForgeIQServiceError("CONFLICT", "This remediation job was updated by another operation. Please refresh and retry.", {
        details: { state: current?.state ?? job.state, expected: job.state },
      });
    }

    await recordAuditEvent(
      {
        action: "remediation.approval.granted",
        resourceType: "remediation_job",
        resourceId: id,
        repository: job.repository,
        outcome: "success",
        principal,
        metadata: { previousState: job.state, findingFingerprint: job.findingFingerprint, note: note ?? null },
        correlationId,
      },
      client
    );
    return approved;
  });
}

export async function rejectRemediationJob(
  id: string,
  principal: Principal,
  reason: string,
  pool?: Pool
): Promise<RemediationJob> {
  const trimmed = reason.trim();
  if (trimmed.length < 3) {
    throw new ForgeIQServiceError("INVALID_REQUEST", "A rejection reason of at least 3 characters is required.");
  }
  const p = pool ?? requirePool();
  if (principal.organizationId) {
    const owner = await p.query<{ org: string | null }>(
      "SELECT organization_id AS org FROM remediation_jobs WHERE id = $1 LIMIT 1",
      [id]
    );
    if (owner.rows[0]?.org !== null && owner.rows[0]?.org !== principal.organizationId) {
      throw new ForgeIQServiceError("FORBIDDEN", "This remediation job belongs to a different organization.");
    }
  }
  const correlationId = randomUUID();
  return withTransaction(p, async (client) => {
    const jobStore = store(client);
    const job = await jobStore.get(id);
    if (!job) throw new ForgeIQServiceError("NOT_FOUND", `Remediation job '${id}' was not found.`);
    if (!canTransition(job.state, "rejected")) {
      throw new ForgeIQServiceError("STATE_TRANSITION_INVALID", `Cannot reject a job in state '${job.state}'.`, {
        details: { state: job.state },
      });
    }

    const rejected = transition(job, "rejected", { actor: principal.id, note: trimmed.slice(0, 500) });

    const applied = await jobStore.saveIfState(id, job.state, rejected);
    if (!applied) {
      const current = await jobStore.get(id);
      throw new ForgeIQServiceError("CONFLICT", "This remediation job was updated by another operation. Please refresh and retry.", {
        details: { state: current?.state ?? job.state, expected: job.state },
      });
    }

    await recordAuditEvent(
      {
        action: "remediation.approval.rejected",
        resourceType: "remediation_job",
        resourceId: id,
        repository: job.repository,
        outcome: "success",
        principal,
        metadata: { previousState: job.state, findingFingerprint: job.findingFingerprint, reason: trimmed.slice(0, 500) },
        correlationId,
      },
      client
    );
    return rejected;
  });
}

async function fetchBaseBranchHeadSha(owner: string, repository: string, branch: string, token: string): Promise<string> {
  const response = await fetch(`${GITHUB_API}/repos/${owner}/${repository}/git/ref/heads/${encodeURIComponent(branch)}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "forgeiq-web",
    },
    signal: AbortSignal.timeout(10_000),
    cache: "no-store",
  });
  if (!response.ok) {
    throw new ForgeIQServiceError("GITHUB_API_ERROR", `GitHub rejected the base branch lookup (HTTP ${response.status}).`, {
      details: { status: response.status },
    });
  }
  const body = (await response.json()) as { object?: { sha?: unknown } };
  const sha = body.object?.sha;
  if (typeof sha !== "string" || sha.length === 0) {
    throw new ForgeIQServiceError("GITHUB_API_ERROR", "GitHub did not return a head commit for the base branch.");
  }
  return sha;
}

export interface PublishRemediationInput {
  draft: boolean;
  baseRef?: string;
}

/**
 * Durable, idempotent publication intents. A fix-PR publication is reserved
 * with an idempotency key before any GitHub API call, so a retry after
 * interruption resumes the existing operation instead of creating a duplicate
 * PR. GitHub and PostgreSQL never share an atomic transaction, so the intent
 * row is the durable source of truth for recovery.
 */

const IDEMPOTENCY_KEY_PREFIX = "remediation:publish";

function publicationIdempotencyKey(jobId: string): string {
  return `${IDEMPOTENCY_KEY_PREFIX}:${jobId}`;
}

async function getPublicationIntent(
  client: PoolClient,
  idempotencyKey: string
): Promise<{ state: string; pullRequestHtmlUrl: string | null } | null> {
  const result = await client.query(
    `SELECT state, pull_request_html_url FROM forgeiq_publication_intents WHERE idempotency_key = $1`,
    [idempotencyKey]
  );
  const row = result.rows[0];
  if (!row) return null;
  return { state: String(row.state), pullRequestHtmlUrl: row.pull_request_html_url ?? null };
}

async function reservePublicationIntent(
  client: PoolClient,
  idempotencyKey: string,
  job: RemediationJob,
  baseRef: string,
  draft: boolean,
  actor: string
): Promise<boolean> {
  const result = await client.query(
    `INSERT INTO forgeiq_publication_intents (id, idempotency_key, job_id, repository, state, base_ref, draft, actor, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'reserved', $5, $6, $7, now(), now())
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [randomUUID(), idempotencyKey, job.id, job.repository, baseRef, draft, actor]
  );
  return (result.rowCount ?? 0) > 0;
}

async function markPublicationIntentPublished(
  client: PoolClient,
  idempotencyKey: string,
  publication: { pullRequestNumber: number; pullRequestUrl: string; pullRequestHtmlUrl: string; commitSha: string; branch: string }
): Promise<void> {
  await client.query(
    `UPDATE forgeiq_publication_intents
      SET state = 'published',
          pull_request_number = $2,
          pull_request_url = $3,
          pull_request_html_url = $4,
          commit_sha = $5,
          branch = $6,
          updated_at = now()
      WHERE idempotency_key = $1`,
    [idempotencyKey, publication.pullRequestNumber, publication.pullRequestUrl, publication.pullRequestHtmlUrl, publication.commitSha, publication.branch]
  );
}

async function markPublicationIntentFailed(client: PoolClient, idempotencyKey: string, error: string): Promise<void> {
  await client.query(
    `UPDATE forgeiq_publication_intents
      SET state = 'failed', error = $2, updated_at = now()
      WHERE idempotency_key = $1`,
    [idempotencyKey, error.slice(0, 1000)]
  );
}

/**
 * Publishes an approved remediation job as a fix PR. Enforces: approved state,
 * passed validation + independent review, base-commit freshness (stale patches
 * are rejected), duplicate-PR prevention, and a server-only GitHub token.
 *
 * Publication is durable and idempotent: an operation row is reserved with an
 * idempotency key before calling GitHub. The database transition to `published`
 * is an atomic conditional update that only succeeds when the job is still
 * `approved`. A concurrent publisher or a state change results in a conflict
 * and never records a second publication.
 */
export async function publishRemediationFix(
  id: string,
  principal: Principal,
  input: PublishRemediationInput,
  pool?: Pool
): Promise<RemediationJob> {
  const token = process.env.FORGEIQ_GITHUB_PUBLISH_TOKEN;
  if (!token) {
    throw new ForgeIQServiceError(
      "GITHUB_NOT_CONFIGURED",
      "Fix PR publication requires a server-side GitHub identifier token (FORGEIQ_GITHUB_PUBLISH_TOKEN)."
    );
  }
  const p = pool ?? requirePool();
  if (principal.organizationId) {
    const owner = await p.query<{ org: string | null }>(
      "SELECT organization_id AS org FROM remediation_jobs WHERE id = $1 LIMIT 1",
      [id]
    );
    if (owner.rows[0]?.org !== null && owner.rows[0]?.org !== principal.organizationId) {
      throw new ForgeIQServiceError("FORBIDDEN", "This remediation job belongs to a different organization.");
    }
  }
  const correlationId = randomUUID();
  const idempotencyKey = publicationIdempotencyKey(id);
  const actor = `${principal.id} (${principal.role})`;
  return withTransaction(p, async (client) => {
    const jobStore = store(client);
    const job = await jobStore.get(id);
    if (!job) throw new ForgeIQServiceError("NOT_FOUND", `Remediation job '${id}' was not found.`);

    // Idempotent recovery: a previously completed publication is returned
    // without calling GitHub again, preventing duplicate fix PRs.
    const existing = await getPublicationIntent(client, idempotencyKey);
    if (existing?.state === "published") {
      const current = await jobStore.get(id);
      return current ?? job;
    }

    if (job.state === "published" || job.publication) {
      throw new ForgeIQServiceError("CONFLICT", "This remediation job already has a published fix PR.", {
        details: { pullRequestUrl: job.publication?.pullRequestHtmlUrl ?? null },
      });
    }
    if (job.state !== "approved") {
      throw new ForgeIQServiceError("STATE_TRANSITION_INVALID", `Only approved jobs may be published (state is '${job.state}').`);
    }
    assertPublishable(job);

    // Reserve the operation atomically. If another actor already reserved an
    // unfinished intent for this job, this request defers to it.
    const baseRef = input.baseRef ?? process.env.FORGEIQ_REMEDIATION_BASE_REF ?? "main";
    const reserved = await reservePublicationIntent(client, idempotencyKey, job, baseRef, input.draft, actor);
    if (!reserved) {
      const current = await getPublicationIntent(client, idempotencyKey);
      if (current?.state === "reserved") {
        throw new ForgeIQServiceError("CONFLICT", "A fix PR publication for this job is already in progress.", {
          details: { pullRequestUrl: current?.pullRequestHtmlUrl ?? null }
        });
      }
      // Otherwise (failed intent or a lost race) this caller retries the publication.
    }

    const baseCommitSha = job.patch?.baseCommitSha ?? null;
    if (!baseCommitSha) {
      throw new ForgeIQServiceError("STALE_PATCH", "The patch is not bound to a base commit, so freshness cannot be verified.");
    }
    const [owner, repository] = job.repository.split("/");
    if (!owner || !repository) {
      throw new ForgeIQServiceError("INVALID_REQUEST", `Remediation repository '${job.repository}' is not owner/name form.`);
    }
    const headSha = await fetchBaseBranchHeadSha(owner, repository, baseRef, token);
    if (headSha !== baseCommitSha) {
      await recordAuditEvent(
        {
          action: "remediation.publish.stale",
          resourceType: "remediation_job",
          resourceId: id,
          repository: job.repository,
          outcome: "denied",
          principal,
          metadata: { baseRef, baseCommitSha, currentBaseSha: headSha },
          correlationId,
        },
        client
      );
      await markPublicationIntentFailed(client, idempotencyKey, "stale patch: base branch moved");
      throw new ForgeIQServiceError(
        "STALE_PATCH",
        "The base branch moved since this patch was generated. Regenerate remediation before publishing.",
        { details: { baseRef, baseCommitSha, currentBaseSha: headSha } }
      );
    }

    const audit = new PostgresRemediationAuditLog(client);
    const result = await publishApprovedRemediationJob(job, {
      token,
      baseRef,
      draft: input.draft,
      actor,
      audit,
    });

    // Persist GitHub PR information durably before flipping the job state.
    await markPublicationIntentPublished(client, idempotencyKey, {
      pullRequestNumber: result.publication.pullRequestNumber,
      pullRequestUrl: result.publication.pullRequestUrl,
      pullRequestHtmlUrl: result.publication.pullRequestHtmlUrl,
      commitSha: result.publication.commitSha,
      branch: result.publication.branch
    });

    const now = new Date().toISOString();
    // Atomic conditional publication: only transition to `published` when the
    // job is still `approved`. A concurrent publisher wins the row; this
    // request reports a conflict and never records a second publication.
    const updated: RemediationJob = {
      ...transition(job, "published", {
        actor,
        note: `PR #${result.publication.pullRequestNumber}: ${result.publication.pullRequestHtmlUrl}`,
        now: new Date(now)
      }),
      publication: {
        branch: result.publication.branch,
        commitSha: result.publication.commitSha,
        baseSha: result.publication.baseSha,
        pullRequestNumber: result.publication.pullRequestNumber,
        pullRequestUrl: result.publication.pullRequestUrl,
        pullRequestHtmlUrl: result.publication.pullRequestHtmlUrl,
        publishedAt: now
      }
    };
    const applied = await jobStore.saveIfState(id, "approved", updated);
    if (!applied) {
      await markPublicationIntentFailed(client, idempotencyKey, "job state changed before publication commit");
      const current = await jobStore.get(id);
      throw new ForgeIQServiceError("CONFLICT", "This remediation job was already published or transitioned by another operation.", {
        details: { state: current?.state ?? job.state, pullRequestUrl: current?.publication?.pullRequestHtmlUrl ?? null },
      });
    }

    await recordAuditEvent(
      {
        action: "remediation.publish.published",
        resourceType: "remediation_job",
        resourceId: id,
        repository: job.repository,
        outcome: "success",
        principal,
        metadata: {
          pullRequestNumber: result.publication.pullRequestNumber,
          pullRequestUrl: result.publication.pullRequestHtmlUrl,
          branch: result.publication.branch,
          commitSha: result.publication.commitSha,
          draft: input.draft
        },
        correlationId
      },
      client
    );
    return updated;
  });
}
