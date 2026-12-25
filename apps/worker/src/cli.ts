import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CodeReviewResult } from "@forgeiq/contracts";
import { Pool } from "pg";
import { readGitChanges } from "@forgeiq/git";
import {
  EnvironmentSecretManager,
  GITHUB_APP_SECRET_NAMES,
  GitHubPlatformStore,
  PostgresGitHubReviewQueue,
  GitHubReviewLeaseLostError,
  SecretManagerError,
  createIsolatedGitHubPullRequestAnalyzer,
  processGitHubPullRequestReviewJob,
  runGitHubReviewWorkerOnce
} from "@forgeiq/github";
import { scanRepository } from "@forgeiq/repository-intel";
import { reviewRepository } from "@forgeiq/reviewer";
import type { ReviewModelProvider } from "@forgeiq/reviewer";
import { createWorkerReviewProvider, loadWorkerAiReviewConfig, type WorkerAiReviewConfig } from "./ai-review.js";
import { databaseSslConfiguration, loadWorkerConfig } from "./config.js";
import { GitHubReviewWorkerLoop, WorkerLoop } from "./loop.js";
import { loadWorkerRemediationConfig, runWorkerRemediationSweep, type WorkerRemediationConfig } from "./remediation.js";
import { loadWorkerSecuritySyncConfig, runWorkerSecuritySyncSweep, type WorkerSecuritySyncConfig } from "./security-sync.js";

async function applyMigrations(pool: Pool): Promise<void> {
  const directory = process.env.FORGEIQ_MIGRATIONS_DIR?.trim()
    ?? join(process.cwd(), "packages", "github", "migrations");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('forgeiq.github.queue.migrations'))");
    const version = await client.query<{ server_version_num: string }>(
      "SELECT current_setting('server_version_num') AS server_version_num"
    );
    const serverVersion = Number(version.rows[0]?.server_version_num);
    if (!Number.isSafeInteger(serverVersion) || serverVersion < 160000) {
      throw new Error("ForgeIQ PostgreSQL migrations require PostgreSQL 16 or newer.");
    }
    for (const fileName of [
      "001_github_review_queue.sql",
      "002_github_review_queue_fencing.sql",
      "003_github_review_worker_heartbeats.sql",
      "004_forgeiq_platform_audit.sql",
      "005_remediation_audit.sql",
      "006_forgeiq_publication_intents.sql",
      "007_phase3_multi_tenant.sql"
    ]) {
      const sql = await readFile(join(directory, fileName), "utf8");
      await client.query(sql);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

let config;
try {
  config = loadWorkerConfig();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Invalid worker configuration.");
  process.exit(1);
}

let aiReview: WorkerAiReviewConfig | undefined;
try {
  aiReview = loadWorkerAiReviewConfig();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Invalid worker AI review configuration.");
  process.exit(1);
}

let remediation: WorkerRemediationConfig | undefined;
try {
  remediation = loadWorkerRemediationConfig();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Invalid worker remediation configuration.");
  process.exit(1);
}

let securitySync: WorkerSecuritySyncConfig | undefined;
try {
  securitySync = loadWorkerSecuritySyncConfig();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Invalid worker security-sync configuration.");
  process.exit(1);
}

let appId: string;
let privateKey: string;
let reviewProvider: ReviewModelProvider | undefined;
try {
  const secretManager = new EnvironmentSecretManager({
    audit: (name, operation) => {
      if (operation !== "read") console.error(`Secret access ${operation}: ${name}.`);
    }
  });
  appId = await secretManager.getSecret(GITHUB_APP_SECRET_NAMES.appId);
  privateKey = await secretManager.getSecret(GITHUB_APP_SECRET_NAMES.privateKey);
  if (aiReview) {
    const apiKey = await secretManager.getSecret(aiReview.apiKeyEnv);
    reviewProvider = createWorkerReviewProvider(aiReview, apiKey);
  }
} catch (error) {
  if (error instanceof SecretManagerError) {
    console.error(error.message);
  } else {
    console.error("Unable to load the GitHub App credentials or the configured AI review API key.");
  }
  process.exit(1);
}

if (!/^\d+$/.test(appId.trim())) {
  console.error("FORGEIQ_GITHUB_APP_ID must be a numeric GitHub App ID.");
  process.exit(1);
}
if (!/^[A-Za-z0-9-]{1,39}(?:\[bot\])?$/i.test(config.publisherLogin)) {
  console.error("FORGEIQ_GITHUB_APP_PUBLISHER_LOGIN must be a valid GitHub login.");
  process.exit(1);
}

const workerId = config.workerId || `forgeiq-worker-${randomUUID()}`;
const pool = new Pool({
  connectionString: config.databaseUrl,
  ssl: databaseSslConfiguration(process.env),
  max: config.postgresPoolMax,
  idleTimeoutMillis: config.postgresIdleTimeoutMs,
  connectionTimeoutMillis: config.postgresConnectionTimeoutMs,
  options: `--statement_timeout=${config.postgresStatementTimeoutMs}`
});

await applyMigrations(pool);
const queue = new PostgresGitHubReviewQueue(pool);
const platformStore = new GitHubPlatformStore({ pool });

function safeFailureCode(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (error instanceof GitHubReviewLeaseLostError) return "LEASE_LOST";
  if (name.includes("Token") || name.includes("Auth")) return "TOKEN_EXCHANGE_FAILED";
  if (name.includes("Publish")) return "PUBLISH_FAILED";
  if (name.includes("PullRequest")) return "PULL_REQUEST_FETCH_FAILED";
  if (name.includes("FENCE")) return "LEASE_LOST";
  return "WORKER_FAILURE";
}

const analyze = createIsolatedGitHubPullRequestAnalyzer({
  ...(process.env.FORGEIQ_WORKER_CHECKOUT_DIR?.trim()
    ? { parentDirectory: process.env.FORGEIQ_WORKER_CHECKOUT_DIR.trim() }
    : {}),
  timeoutMs: config.checkoutTimeoutMs,
  analyzeCheckout: async ({ checkout }): Promise<CodeReviewResult> => {
    const changes = await readGitChanges(checkout.root, {
      base: checkout.baseSha,
      head: checkout.headSha
    });
    const index = await scanRepository(changes.repositoryRoot, {
      maxFiles: config.maxFiles,
      cache: true
    });
    if (!aiReview || !reviewProvider) return reviewRepository(index, changes);
    return reviewRepository(index, changes, {
      provider: reviewProvider,
      maxModelCalls: aiReview.maxModelCalls,
      ...(aiReview.specialists ? { specialists: aiReview.specialists } : {}),
      budget: aiReview.budget
    });
  }
});

const loop = new GitHubReviewWorkerLoop({
  pollIntervalMs: config.pollIntervalMs,
  onError: (error) => {
    console.error(JSON.stringify({
      event: "worker_loop_error",
      workerId,
      error: error instanceof Error ? error.name : "UnknownError"
    }));
  },
  runOnce: () => runGitHubReviewWorkerOnce({
    queue,
    workerId,
    leaseMs: config.leaseMs,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    retryDelayMs: config.retryDelayMs,
    maxAttempts: config.maxAttempts,
    claimOptions: {
      leaseMs: config.leaseMs,
      maxAttempts: config.maxAttempts
    },
    failureCode: (error) => {
      const mapped = safeFailureCode(error);
      return mapped === "LEASE_LOST" ? "LEASE_LOST" : "WORKER_FAILURE";
    },
    process: async (job, context) => {
      const leaseToken = context.fencingToken;
      if (!leaseToken) throw new Error("Worker context is missing a fencing token.");
      const started = await platformStore.beginReviewRun(job, {
        workerId,
        leaseToken,
        leaseMs: config.leaseMs
      });
      if (started.kind === "unassigned") {
        throw new Error("Review job does not belong to an active tenant repository.");
      }
      if (started.kind === "completed" || started.kind === "already_running") {
        return { status: "ignored" as const, reason: "already_processed" as const, deliveryId: job.deliveryId };
      }
      const run = started.run;
      try {
        const result = await processGitHubPullRequestReviewJob({
          job,
          appId: appId.trim(),
          privateKey: privateKey.trim(),
          publisherLogin: config.publisherLogin,
          maxFiles: config.maxFiles,
          maxInlineComments: config.maxInlineComments,
          ...(config.checkPolicy === undefined ? {} : { checkPolicy: config.checkPolicy }),
          signal: context.signal,
          assertLease: async () => {
            await context.assertLease();
            if (!(await platformStore.assertReviewLease(run.runId, leaseToken))) {
              throw new Error("Review run lease was lost.");
            }
          },
          onReviewAnalyzed: async ({ result: reviewResult }) => {
            await platformStore.persistReviewAnalysis(run, leaseToken, reviewResult);
          },
          pool,
          analyze
        });
        if (result.status === "completed") {
          const publication = result.publication as unknown as { status?: string; reviewId?: string | number; htmlUrl?: string } | undefined;
          const check = result.check as unknown as { status?: string; checkRunId?: string | number; conclusion?: string } | undefined;
          await platformStore.completeReviewRun(run.runId, leaseToken, {
            publication: {
              ...(publication?.status ? { status: publication.status } : {}),
              ...(publication?.reviewId !== undefined ? { reviewId: publication.reviewId } : {}),
              ...(publication?.htmlUrl ? { htmlUrl: publication.htmlUrl } : {})
            },
            check: {
              ...(check?.status ? { status: check.status } : {}),
              ...(check?.checkRunId !== undefined ? { checkRunId: check.checkRunId } : {}),
              ...(check?.conclusion ? { conclusion: check.conclusion } : {})
            }
          });
          return result;
        }
        const reason = result.status === "ignored"
          ? "UNSUPPORTED_ACTION"
          : result.status === "stale"
            ? "STALE_HEAD"
            : result.status === "draft"
              ? "DRAFT_PULL_REQUEST"
              : result.status === "closed"
                ? "CLOSED_PULL_REQUEST"
                : "FILES_TRUNCATED";
        await platformStore.cancelReviewRun(run.runId, leaseToken, reason);
        return result;
      } catch (error) {
        await platformStore.failReviewRun(run.runId, leaseToken, safeFailureCode(error)).catch(() => {});
        throw error;
      }
    }
  })
});

const remediationLoop = remediation
  ? new WorkerLoop({
      pollIntervalMs: remediation.intervalMs,
      onError: (error) => {
        console.error(JSON.stringify({
          event: "remediation_loop_error",
          workerId,
          error: error instanceof Error ? error.name : "UnknownError"
        }));
      },
      runOnce: async () => {
        const summary = await runWorkerRemediationSweep({
          config: remediation!,
          pool,
          ...(reviewProvider ? { reviewProvider } : {}),
          workerId
        });
        console.log(JSON.stringify({ event: "remediation_sweep_complete", workerId, ...summary }));
        return summary;
      }
    })
  : undefined;

const securitySyncLoop = securitySync
  ? new WorkerLoop({
      pollIntervalMs: securitySync.intervalMs,
      onError: (error) => {
        console.error(JSON.stringify({
          event: "security_sync_loop_error",
          workerId,
          error: error instanceof Error ? error.name : "UnknownError"
        }));
      },
      runOnce: async () => {
        const summary = await runWorkerSecuritySyncSweep({
          config: securitySync!,
          appId: appId.trim(),
          privateKey: privateKey.trim(),
          pool,
          workerId
        });
        console.log(JSON.stringify({ event: "security_sync_sweep_complete", workerId, ...summary }));
        return summary;
      }
    })
  : undefined;

let shutdownPromise: Promise<void> | undefined;
async function shutdown(signal: string): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    console.log(JSON.stringify({ event: "worker_shutdown_started", signal, workerId }));
    loop.stop();
    remediationLoop?.stop();
    securitySyncLoop?.stop();
    await loop.waitForIdle();
    await remediationLoop?.waitForIdle();
    await securitySyncLoop?.waitForIdle();
    await pool.end();
    console.log(JSON.stringify({ event: "worker_shutdown_complete", signal, workerId }));
  })();
  await shutdownPromise;
  process.exit(0);
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

console.log(JSON.stringify({
  event: "worker_started",
  workerId,
  leaseMs: config.leaseMs,
  heartbeatIntervalMs: config.heartbeatIntervalMs,
  pollIntervalMs: config.pollIntervalMs,
  aiReview: aiReview
    ? { enabled: true, provider: aiReview.provider, model: aiReview.model, specialists: aiReview.specialists ?? "all" }
    : { enabled: false },
  checkPolicy: config.checkPolicy
    ? {
        mode: config.checkPolicy.mode ?? "advisory",
        blockingSeverityThreshold: config.checkPolicy.blockingSeverityThreshold ?? null
      }
    : "disabled",
  remediation: remediation
    ? {
        enabled: true,
        repositories: remediation.repos.map((r) => r.repository),
        intervalMs: remediation.intervalMs,
        allowCodePatch: remediation.allowCodePatch,
        validateCommand: remediation.validateCommand ?? null,
        regenLockfile: remediation.regenLockfile ?? null
      }
    : { enabled: false },
  securitySync: securitySync
    ? {
        enabled: true,
        repositories: securitySync.repos,
        intervalMs: securitySync.intervalMs,
        providers: securitySync.providers,
        gateSeverity: securitySync.gateSeverity ?? null,
        credential: securitySync.tokenEnv ? `env:${securitySync.tokenEnv}` : `app-installation:${securitySync.installationId}`
      }
    : { enabled: false }
}));
await Promise.all([
  loop.run(),
  ...(remediationLoop ? [remediationLoop.run()] : []),
  ...(securitySyncLoop ? [securitySyncLoop.run()] : [])
]);
