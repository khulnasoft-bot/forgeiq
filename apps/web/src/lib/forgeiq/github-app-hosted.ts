import { randomUUID, timingSafeEqual } from "node:crypto";
import type { CodeReviewResult, ReviewSeverity } from "@forgeiq/contracts";
import { readGitChanges } from "@forgeiq/git";
import {
  EnvironmentSecretManager,
  GITHUB_APP_SECRET_NAMES,
  GitHubPlatformStore,
  GitHubWebhookIntakeError,
  PostgresGitHubReviewQueue,
  SecretManagerError,
  acceptGitHubPullRequestWebhook,
  applyGitHubInstallationWebhookEvent,
  createIsolatedGitHubPullRequestAnalyzer,
  createPlatformReviewJobProcessor,
  parseGitHubInstallationWebhook,
  runGitHubReviewWorkerOnce,
  safeGitHubReviewFailureCode,
  verifyGitHubWebhookSignature,
  type GitHubPullRequestReviewJob,
  type GitHubReviewCheckPolicy,
  type GitHubReviewObservation,
  type GitHubReviewObserver,
  type GitHubReviewWorkerExecutionContext,
  type GitHubReviewWorkerQueue,
  type RunGitHubReviewWorkerOnceResult
} from "@forgeiq/github";
import { scanRepository } from "@forgeiq/repository-intel";
import {
  createWorkerReviewProvider,
  loadWorkerAiReviewConfig,
  reviewRepository,
  type ReviewModelProvider,
  type WorkerAiReviewConfig
} from "@forgeiq/reviewer";
import type { Pool } from "pg";
import { getPool } from "./db";
import { ForgeIQServiceError } from "./errors";

const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const DEFAULT_WORKER_BUDGET_MS = 240_000;
const MAX_WORKER_BUDGET_MS = 780_000;
const CHECK_SEVERITIES = new Set<ReviewSeverity>(["info", "low", "medium", "high", "critical"]);
const OUTCOMES = new Set([
  "published", "updated", "duplicate", "stale", "published_stale",
  "published_freshness_unknown", "closed", "draft"
]);

function environmentInteger(
  environment: NodeJS.ProcessEnv,
  name: string,
  defaultValue: number,
  minimum: number,
  maximum: number
): number {
  const raw = environment[name]?.trim();
  if (!raw) return defaultValue;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", `${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

function loadCheckPolicy(environment: NodeJS.ProcessEnv): GitHubReviewCheckPolicy | undefined {
  const mode = environment.FORGEIQ_WORKER_CHECK_POLICY?.trim().toLowerCase();
  const severity = environment.FORGEIQ_WORKER_CHECK_BLOCKING_SEVERITY?.trim().toLowerCase();
  if (!mode) {
    if (severity) {
      throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", "FORGEIQ_WORKER_CHECK_BLOCKING_SEVERITY requires FORGEIQ_WORKER_CHECK_POLICY=blocking.");
    }
    return undefined;
  }
  if (mode !== "advisory" && mode !== "blocking") {
    throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", "FORGEIQ_WORKER_CHECK_POLICY must be advisory or blocking.");
  }
  if (severity && mode !== "blocking") {
    throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", "FORGEIQ_WORKER_CHECK_BLOCKING_SEVERITY requires FORGEIQ_WORKER_CHECK_POLICY=blocking.");
  }
  if (severity && !CHECK_SEVERITIES.has(severity as ReviewSeverity)) {
    throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", "FORGEIQ_WORKER_CHECK_BLOCKING_SEVERITY must be one of info, low, medium, high, critical.");
  }
  return { mode, ...(severity ? { blockingSeverityThreshold: severity as ReviewSeverity } : {}) };
}

export interface HostedWebhookConfig {
  webhookSecret: string;
  maxBodyBytes: number;
}

/**
 * Resolves the webhook receiver configuration. The secret may come from
 * `FORGEIQ_GITHUB_WEBHOOK_SECRET` or a `_FILE` mount; nothing is defaulted.
 */
export async function loadHostedWebhookConfig(
  environment: NodeJS.ProcessEnv = process.env
): Promise<HostedWebhookConfig> {
  const secretManager = new EnvironmentSecretManager({ environment });
  let webhookSecret: string;
  try {
    webhookSecret = await secretManager.getSecret(GITHUB_APP_SECRET_NAMES.webhookSecret);
  } catch (error) {
    throw new ForgeIQServiceError(
      "GITHUB_NOT_CONFIGURED",
      error instanceof SecretManagerError ? error.message : "The GitHub webhook secret is not configured."
    );
  }
  return {
    webhookSecret,
    maxBodyBytes: environmentInteger(environment, "FORGEIQ_WEBHOOK_MAX_BODY_BYTES", DEFAULT_MAX_BODY_BYTES, 1, 10_485_760)
  };
}

export interface HostedGitHubWorkerConfig {
  appId: string;
  privateKey: string;
  publisherLogin: string;
  workerId: string;
  leaseMs: number;
  heartbeatIntervalMs: number;
  retryDelayMs: number;
  maxAttempts: number;
  maxFiles: number;
  maxInlineComments: number;
  checkoutTimeoutMs: number;
  /** Wall-clock budget for one serverless drain invocation. */
  workerBudgetMs: number;
  checkPolicy: GitHubReviewCheckPolicy | undefined;
  aiReview: WorkerAiReviewConfig | undefined;
}

/**
 * Resolves the serverless worker configuration. Every invocation is short-lived,
 * so the lease must be longer than the drain budget: a lost invocation is
 * recovered by the next cron tick once its lease expires.
 */
export async function loadHostedWorkerConfig(
  environment: NodeJS.ProcessEnv = process.env
): Promise<HostedGitHubWorkerConfig> {
  const secretManager = new EnvironmentSecretManager({ environment });
  let appId: string;
  let privateKey: string;
  try {
    appId = (await secretManager.getSecret(GITHUB_APP_SECRET_NAMES.appId)).trim();
    privateKey = (await secretManager.getSecret(GITHUB_APP_SECRET_NAMES.privateKey)).trim();
  } catch (error) {
    throw new ForgeIQServiceError(
      "GITHUB_NOT_CONFIGURED",
      error instanceof SecretManagerError ? error.message : "The GitHub App credentials are not configured."
    );
  }
  if (!/^\d{1,20}$/.test(appId)) {
    throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", "FORGEIQ_GITHUB_APP_ID must be a numeric GitHub App ID.");
  }
  const publisherLogin = environment.FORGEIQ_GITHUB_APP_PUBLISHER_LOGIN?.trim() || "";
  if (!/^[A-Za-z0-9-]{1,39}(?:\[bot\])?$/i.test(publisherLogin)) {
    throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", "FORGEIQ_GITHUB_APP_PUBLISHER_LOGIN must be a valid GitHub login.");
  }
  const requestedWorkerId = environment.FORGEIQ_WORKER_ID?.trim();
  if (requestedWorkerId && !/^[A-Za-z0-9._:-]{1,128}$/.test(requestedWorkerId)) {
    throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", "FORGEIQ_WORKER_ID must contain only letters, digits, dots, underscores, colons, and hyphens.");
  }
  const leaseMs = environmentInteger(environment, "FORGEIQ_WORKER_LEASE_MS", 120_000, 1_000, 3_600_000);
  let aiReview: WorkerAiReviewConfig | undefined;
  try {
    aiReview = loadWorkerAiReviewConfig(environment);
  } catch (error) {
    throw new ForgeIQServiceError(
      "GITHUB_NOT_CONFIGURED",
      error instanceof Error ? error.message : "Invalid hosted worker AI review configuration."
    );
  }
  return {
    appId,
    privateKey,
    publisherLogin,
    workerId: requestedWorkerId || `forgeiq-vercel-${randomUUID()}`,
    leaseMs,
    heartbeatIntervalMs: environmentInteger(environment, "FORGEIQ_WORKER_HEARTBEAT_MS", Math.max(1_000, Math.floor(leaseMs / 3)), 1_000, leaseMs),
    retryDelayMs: environmentInteger(environment, "FORGEIQ_WORKER_RETRY_DELAY_MS", 5_000, 0, 3_600_000),
    maxAttempts: environmentInteger(environment, "FORGEIQ_WORKER_MAX_ATTEMPTS", 5, 1, 100),
    maxFiles: environmentInteger(environment, "FORGEIQ_WORKER_MAX_FILES", 10_000, 1, 100_000),
    maxInlineComments: environmentInteger(environment, "FORGEIQ_WORKER_MAX_INLINE_COMMENTS", 50, 1, 500),
    checkoutTimeoutMs: environmentInteger(environment, "FORGEIQ_WORKER_CHECKOUT_TIMEOUT_MS", 120_000, 1_000, 3_600_000),
    workerBudgetMs: environmentInteger(environment, "FORGEIQ_GITHUB_WORKER_BUDGET_MS", DEFAULT_WORKER_BUDGET_MS, 1_000, MAX_WORKER_BUDGET_MS),
    checkPolicy: loadCheckPolicy(environment),
    aiReview
  };
}

export interface HostedWebhookQueue {
  enqueue(job: GitHubPullRequestReviewJob): Promise<{ accepted: boolean }>;
  recordObservation?(event: string, outcome?: string): Promise<void>;
}

export interface HostedWebhookDependencies {
  webhookSecret: string;
  queue: HostedWebhookQueue;
  /** Tenant installation/repository persistence for installation lifecycle webhooks. */
  platformStore?: GitHubPlatformStore;
  maxBodyBytes?: number;
  observer?: GitHubReviewObserver;
}

export interface HostedWebhookResult {
  response: Response;
  /** True only when a new review job was durably enqueued by this delivery. */
  queued: boolean;
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...headers
    }
  });
}

export interface HostedObservationRecorder {
  recordObservation?(event: string, outcome?: string): Promise<void>;
}

/**
 * Observer that emits fixed lifecycle log lines. Only delivery, installation,
 * repository and pull-request correlation is logged; never bodies, source,
 * credentials or exception messages.
 */
export function createHostedObserver(
  queue: HostedObservationRecorder,
  observer?: GitHubReviewObserver
): GitHubReviewObserver {
  return (observation: GitHubReviewObservation) => {
    if (observation.type !== "webhook_received" && observation.type !== "webhook_rejected") {
      try {
        void queue.recordObservation?.(observation.type, observation.outcome).catch(() => {});
      } catch {
        // Telemetry persistence is best-effort and must not affect delivery processing.
      }
    }
    try {
      const { correlation, workerId, attempt, outcome } = observation;
      const safeCorrelation = correlation
        && /^[A-Za-z0-9-]{1,128}$/.test(correlation.deliveryId)
        && /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(correlation.repository)
        && Number.isSafeInteger(correlation.installationId)
        && Number.isSafeInteger(correlation.pullRequestNumber)
        ? correlation : undefined;
      console.log(JSON.stringify({
        component: "forgeiq.github-host",
        event: observation.type,
        ...(safeCorrelation === undefined ? {} : { ...safeCorrelation }),
        ...(workerId && /^[A-Za-z0-9._:-]{1,128}$/.test(workerId) ? { workerId } : {}),
        ...(attempt === undefined ? {} : { attempt }),
        ...(outcome && OUTCOMES.has(outcome) ? { outcome } : {})
      }));
    } catch {
      // Logging failures must never affect delivery processing.
    }
    try {
      observer?.(observation);
    } catch {
      // Observability integrations are best-effort.
    }
  };
}

/**
 * Vercel-hosted GitHub webhook receiver. Mirrors the `@forgeiq/webhook`
 * contract: verify the exact raw body first, persist durably, acknowledge only
 * after the transaction commits, and return retryable errors on persistence
 * failure so GitHub redelivers.
 */
export async function handleHostedGitHubWebhook(
  request: Request,
  dependencies: HostedWebhookDependencies
): Promise<HostedWebhookResult> {
  if (request.method !== "POST") {
    return {
      response: jsonResponse(405, { error: "Method not allowed." }, { allow: "POST" }),
      queued: false
    };
  }

  const maxBodyBytes = dependencies.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const observe = createHostedObserver(dependencies.queue, dependencies.observer);

  let rawBody: Buffer;
  try {
    const contentLength = request.headers.get("content-length");
    if (typeof contentLength === "string" && Number.isSafeInteger(Number(contentLength)) && Number(contentLength) > maxBodyBytes) {
      return { response: jsonResponse(413, { error: "Request body exceeds the configured size limit." }), queued: false };
    }
    const payload = await request.arrayBuffer();
    if (payload.byteLength > maxBodyBytes) {
      return { response: jsonResponse(413, { error: "Request body exceeds the configured size limit." }), queued: false };
    }
    rawBody = Buffer.from(payload);
  } catch {
    return { response: jsonResponse(400, { error: "Unable to read the request body." }), queued: false };
  }

  const eventName = request.headers.get("x-github-event") ?? "";
  const signatureHeader = request.headers.get("x-hub-signature-256");
  const deliveryId = request.headers.get("x-github-delivery");

  if (eventName === "installation" || eventName === "installation_repositories") {
    if (!verifyGitHubWebhookSignature(rawBody, signatureHeader, dependencies.webhookSecret)) {
      observe({ type: "webhook_rejected" });
      return { response: jsonResponse(401, { error: "Invalid GitHub webhook signature." }), queued: false };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch {
      observe({ type: "webhook_rejected" });
      return { response: jsonResponse(400, { error: "Invalid GitHub webhook JSON body." }), queued: false };
    }
    try {
      const event = parseGitHubInstallationWebhook(eventName, payload, deliveryId);
      if (!dependencies.platformStore) {
        return {
          response: jsonResponse(503, { error: "Installation persistence is not configured." }, { "retry-after": "5" }),
          queued: false
        };
      }
      const applied = await applyGitHubInstallationWebhookEvent(dependencies.platformStore, event);
      return {
        response: jsonResponse(202, {
          status: applied.handled ? "accepted" : "ignored",
          installationId: applied.installationId,
          organizationId: applied.organizationId,
          repositoriesChanged: applied.repositoriesChanged
        }),
        queued: false
      };
    } catch (error) {
      observe({ type: "webhook_rejected" });
      if (error instanceof Error && /Invalid GitHub installation webhook/.test(error.message)) {
        return { response: jsonResponse(400, { error: error.message }), queued: false };
      }
      return {
        response: jsonResponse(503, { error: "Installation persistence is temporarily unavailable." }, { "retry-after": "5" }),
        queued: false
      };
    }
  }

  try {
    observe({ type: "webhook_received" });
    const result = await acceptGitHubPullRequestWebhook({
      rawBody,
      signatureHeader,
      eventName,
      deliveryId,
      webhookSecret: dependencies.webhookSecret,
      observer: observe,
      enqueue: (job) => dependencies.queue.enqueue(job)
    });
    if (result.status === "queued") {
      return { response: jsonResponse(202, { status: "queued", deliveryId: result.deliveryId }), queued: true };
    }
    if (result.status === "duplicate") {
      return {
        response: jsonResponse(202, { status: "duplicate", deliveryId: result.deliveryId, duplicate: true }),
        queued: false
      };
    }
    return {
      response: jsonResponse(202, { status: "ignored", reason: result.reason, action: result.action }),
      queued: false
    };
  } catch (error) {
    observe({ type: "webhook_rejected" });
    if (error instanceof GitHubWebhookIntakeError) {
      const invalidSignature = error.message === "Invalid GitHub webhook signature.";
      return { response: jsonResponse(invalidSignature ? 401 : 400, { error: error.message }), queued: false };
    }
    return {
      response: jsonResponse(503, { error: "Durable webhook persistence is temporarily unavailable." }, { "retry-after": "5" }),
      queued: false
    };
  }
}

export interface HostedWorkerDrainOptions {
  queue: GitHubReviewWorkerQueue;
  workerId: string;
  leaseMs: number;
  heartbeatIntervalMs: number;
  retryDelayMs: number;
  maxAttempts: number;
  budgetMs: number;
  process: (
    job: GitHubPullRequestReviewJob,
    context: GitHubReviewWorkerExecutionContext
  ) => Promise<unknown>;
  observer?: GitHubReviewObserver;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
}

export interface HostedWorkerDrainSummary {
  workerId: string;
  processed: number;
  completed: number;
  retried: number;
  deadLettered: number;
  errors: number;
  idle: boolean;
  durationMs: number;
}

/**
 * Drains the durable review queue for a bounded slice of time. Vercel
 * Functions are short-lived, so the loop claims jobs until the queue is empty
 * or the budget is exhausted; a job interrupted by function termination keeps
 * its lease until expiry and is reclaimed by the next invocation.
 */
export async function drainHostedGitHubReviewQueue(
  options: HostedWorkerDrainOptions
): Promise<HostedWorkerDrainSummary> {
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? ((entry: Record<string, unknown>) => console.log(JSON.stringify(entry)));
  const startedAt = now();
  const deadline = startedAt + options.budgetMs;
  const summary: HostedWorkerDrainSummary = {
    workerId: options.workerId,
    processed: 0,
    completed: 0,
    retried: 0,
    deadLettered: 0,
    errors: 0,
    idle: false,
    durationMs: 0
  };

  while (now() < deadline) {
    let result: RunGitHubReviewWorkerOnceResult;
    try {
      result = await runGitHubReviewWorkerOnce({
        queue: options.queue,
        workerId: options.workerId,
        leaseMs: options.leaseMs,
        heartbeatIntervalMs: options.heartbeatIntervalMs,
        retryDelayMs: options.retryDelayMs,
        maxAttempts: options.maxAttempts,
        claimOptions: { leaseMs: options.leaseMs, maxAttempts: options.maxAttempts },
        failureCode: (error) => {
          const mapped = safeGitHubReviewFailureCode(error);
          return mapped === "LEASE_LOST" ? "LEASE_LOST" : "WORKER_FAILURE";
        },
        ...(options.observer ? { observer: options.observer } : {}),
        process: options.process
      });
    } catch (error) {
      summary.errors += 1;
      log({
        component: "forgeiq.github-host",
        event: "hosted_worker_error",
        workerId: options.workerId,
        error: error instanceof Error ? error.name : "UnknownError"
      });
      break;
    }

    if (result.status === "idle") {
      summary.idle = true;
      break;
    }
    summary.processed += 1;
    if (result.status === "completed") {
      summary.completed += 1;
    } else if (result.status === "retried") {
      summary.retried += 1;
      if (result.retry === "dead_letter") summary.deadLettered += 1;
    }
  }

  summary.durationMs = now() - startedAt;
  log({ component: "forgeiq.github-host", event: "hosted_worker_drain_complete", ...summary });
  return summary;
}

/** Constant-time bearer check for the cron worker endpoint. Fails closed when unset. */
export function authorizeHostedWorkerRequest(request: Request, expectedSecret: string | null): boolean {
  if (!expectedSecret) return false;
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) return false;
  const supplied = authorization.slice("Bearer ".length);
  const expected = Buffer.from(expectedSecret, "utf8");
  const actual = Buffer.from(supplied, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface HostedWorkerRuntime {
  queue: PostgresGitHubReviewQueue;
  platformStore: GitHubPlatformStore;
  process: ReturnType<typeof createPlatformReviewJobProcessor>;
  analyze: ReturnType<typeof createIsolatedGitHubPullRequestAnalyzer>;
}

async function resolveReviewProvider(
  aiReview: WorkerAiReviewConfig | undefined,
  environment: NodeJS.ProcessEnv
): Promise<ReviewModelProvider | undefined> {
  if (!aiReview) return undefined;
  const secretManager = new EnvironmentSecretManager({ environment });
  try {
    const apiKey = await secretManager.getSecret(aiReview.apiKeyEnv);
    return createWorkerReviewProvider(aiReview, apiKey);
  } catch (error) {
    throw new ForgeIQServiceError(
      "GITHUB_NOT_CONFIGURED",
      error instanceof SecretManagerError ? error.message : "Unable to load the configured AI review API key."
    );
  }
}

/**
 * Builds the per-request worker runtime around the shared PostgreSQL pool:
 * isolated checkout analyzer, AI review provider (opt-in) and the tenant-aware
 * job processor.
 */
export async function createHostedWorkerRuntime(options: {
  pool: Pool;
  config: HostedGitHubWorkerConfig;
  environment?: NodeJS.ProcessEnv;
}): Promise<HostedWorkerRuntime> {
  const environment = options.environment ?? process.env;
  const { config } = options;
  const reviewProvider = await resolveReviewProvider(config.aiReview, environment);
  const checkoutDirectory = environment.FORGEIQ_WORKER_CHECKOUT_DIR?.trim();

  const analyze = createIsolatedGitHubPullRequestAnalyzer({
    ...(checkoutDirectory ? { parentDirectory: checkoutDirectory } : {}),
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
      if (!config.aiReview || !reviewProvider) return reviewRepository(index, changes);
      return reviewRepository(index, changes, {
        provider: reviewProvider,
        maxModelCalls: config.aiReview.maxModelCalls,
        ...(config.aiReview.specialists ? { specialists: config.aiReview.specialists } : {}),
        budget: config.aiReview.budget
      });
    }
  });

  const platformStore = new GitHubPlatformStore({ pool: options.pool });
  const processJob = createPlatformReviewJobProcessor({
    pool: options.pool,
    platformStore,
    appId: config.appId,
    privateKey: config.privateKey,
    publisherLogin: config.publisherLogin,
    workerId: config.workerId,
    leaseMs: config.leaseMs,
    maxFiles: config.maxFiles,
    maxInlineComments: config.maxInlineComments,
    ...(config.checkPolicy === undefined ? {} : { checkPolicy: config.checkPolicy }),
    analyze
  });

  return {
    queue: new PostgresGitHubReviewQueue(options.pool),
    platformStore,
    process: processJob,
    analyze
  };
}

export interface HostedDrainRunOptions {
  pool: Pool;
  /** Caps the drain budget below the configured worker budget (e.g. for inline drains). */
  budgetMs?: number;
  environment?: NodeJS.ProcessEnv;
}

const INLINE_DRAIN_BUDGET_MS = 30_000;

function inlineDrainEnabled(environment: NodeJS.ProcessEnv): boolean {
  const raw = environment.FORGEIQ_GITHUB_WORKER_INLINE?.trim().toLowerCase();
  return raw !== "false" && raw !== "0" && raw !== "disabled";
}

/**
 * Route-level webhook handler: resolves configuration and the shared pool,
 * processes the delivery, and schedules an inline bounded worker drain after
 * the response so a queued review starts immediately instead of waiting for
 * the next cron tick.
 */
export async function handleHostedWebhookRoute(
  request: Request,
  scheduleAfterResponse: (task: () => Promise<void>) => void,
  environment: NodeJS.ProcessEnv = process.env
): Promise<Response> {
  const config = await loadHostedWebhookConfig(environment).catch(() => null);
  if (!config) {
    console.error(JSON.stringify({ component: "forgeiq.github-host", event: "webhook_not_configured" }));
    return jsonResponse(503, { error: "The GitHub webhook receiver is not configured." }, { "retry-after": "5" });
  }
  const pool = getPool();
  if (!pool) {
    return jsonResponse(
      503,
      { error: "Durable webhook persistence is temporarily unavailable." },
      { "retry-after": "5" }
    );
  }
  const queue = new PostgresGitHubReviewQueue(pool);
  const result = await handleHostedGitHubWebhook(request, {
    webhookSecret: config.webhookSecret,
    queue,
    platformStore: new GitHubPlatformStore({ pool }),
    maxBodyBytes: config.maxBodyBytes
  });

  if (result.queued && inlineDrainEnabled(environment)) {
    scheduleAfterResponse(async () => {
      try {
        await runHostedWorkerDrain({ pool, budgetMs: INLINE_DRAIN_BUDGET_MS, environment });
      } catch (error) {
        console.error(JSON.stringify({
          component: "forgeiq.github-host",
          event: "inline_worker_unavailable",
          error: error instanceof Error ? error.name : "UnknownError"
        }));
      }
    });
  }
  return result.response;
}

/**
 * Route-level worker handler for the Vercel Cron endpoint. Authenticates with
 * the platform-injected `CRON_SECRET` bearer token and fails closed when the
 * secret is not configured.
 */
export async function handleHostedWorkerRoute(
  request: Request,
  environment: NodeJS.ProcessEnv = process.env
): Promise<Response> {
  const secret = environment.CRON_SECRET?.trim() || null;
  if (!secret) {
    return jsonResponse(503, { error: "The cron worker secret is not configured." });
  }
  if (!authorizeHostedWorkerRequest(request, secret)) {
    return jsonResponse(401, { error: "Unauthorized." });
  }
  const pool = getPool();
  if (!pool) {
    return jsonResponse(503, { error: "The GitHub review queue database is not configured." }, { "retry-after": "5" });
  }
  try {
    const summary = await runHostedWorkerDrain({ pool, environment });
    return jsonResponse(summary.errors > 0 ? 500 : 200, summary);
  } catch (error) {
    console.error(JSON.stringify({
      component: "forgeiq.github-host",
      event: "worker_drain_failed",
      error: error instanceof Error ? error.name : "UnknownError"
    }));
    return jsonResponse(503, { error: "The GitHub review worker failed to run." }, { "retry-after": "5" });
  }
}

/**
 * One bounded worker drain for a serverless invocation: resolves the worker
 * configuration, builds the runtime and processes claimable jobs until the
 * queue is empty or the budget is spent.
 */
export async function runHostedWorkerDrain(options: HostedDrainRunOptions): Promise<HostedWorkerDrainSummary> {
  const environment = options.environment ?? process.env;
  const config = await loadHostedWorkerConfig(environment);
  const runtime = await createHostedWorkerRuntime({ pool: options.pool, config, environment });
  return drainHostedGitHubReviewQueue({
    queue: runtime.queue,
    workerId: config.workerId,
    leaseMs: config.leaseMs,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    retryDelayMs: config.retryDelayMs,
    maxAttempts: config.maxAttempts,
    budgetMs: Math.min(options.budgetMs ?? config.workerBudgetMs, config.workerBudgetMs),
    process: runtime.process,
    observer: createHostedObserver(runtime.queue)
  });
}
