import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import {
  acceptGitHubPullRequestWebhook,
  applyGitHubInstallationWebhookEvent,
  GitHubWebhookIntakeError,
  parseGitHubInstallationWebhook,
  verifyGitHubWebhookSignature,
  type GitHubPlatformStore,
  type GitHubReviewObservation,
  type GitHubReviewObserver,
  type GitHubReviewQueueOperationalSnapshot,
  type GitHubPullRequestReviewJob
} from "@forgeiq/github";

export interface WebhookQueue {
  enqueue(job: GitHubPullRequestReviewJob): Promise<{ accepted: boolean }>;
  checkHealth?(): Promise<void>;
  getOperationalSnapshot?(): Promise<{
    queued: number;
    leased: number;
    expiredLeases: number;
    deadLetters: number;
    oldestQueuedAgeSeconds: number;
    activeWorkers: number;
    eventCounts: Array<{ event: string; outcome: string; count: number }>;
  }>;
  recordObservation?(event: string, outcome?: string): Promise<void>;
}

export interface CreateWebhookServerOptions {
  webhookSecret: string;
  queue: WebhookQueue;
  maxBodyBytes?: number;
  observer?: GitHubReviewObserver;
  metricsBearerToken?: string;
  /** Tenant installation/repository persistence for installation lifecycle webhooks. */
  platformStore?: GitHubPlatformStore;
}

const OBSERVATION_TYPES = [
  "webhook_received", "webhook_queued", "webhook_duplicate", "webhook_ignored", "webhook_rejected",
  "worker_heartbeat", "job_claimed", "job_heartbeat", "job_acknowledged", "job_retried",
  "job_dead_lettered", "lease_lost", "review_outcome"
] as const;

const OUTCOMES = new Set([
  "published", "updated", "duplicate", "stale", "published_stale",
  "published_freshness_unknown", "closed", "draft"
]);

export class WebhookMetrics {
  private readonly counts = new Map<string, number>();
  private readonly reviewOutcomes = new Map<string, number>();
  private latestWorkerHeartbeatTimestamp: number | undefined;

  observe(observation: GitHubReviewObservation): void {
    if ((OBSERVATION_TYPES as readonly string[]).includes(observation.type)) {
      this.counts.set(observation.type, (this.counts.get(observation.type) ?? 0) + 1);
    }
    if (observation.type === "worker_heartbeat" && observation.workerId) {
      this.latestWorkerHeartbeatTimestamp = Date.now() / 1000;
    }
    if (observation.type === "review_outcome" && observation.outcome && OUTCOMES.has(observation.outcome)) {
      this.reviewOutcomes.set(observation.outcome, (this.reviewOutcomes.get(observation.outcome) ?? 0) + 1);
    }
  }

  render(snapshot?: GitHubReviewQueueOperationalSnapshot, databaseReady = snapshot !== undefined): string {
    const lines = [
      "# HELP forgeiq_events_total Observed webhook and worker lifecycle events.",
      "# TYPE forgeiq_events_total counter"
    ];
    for (const type of OBSERVATION_TYPES) {
      if (type === "review_outcome") continue;
      const persistedRows = snapshot?.eventCounts.filter((item) => item.event === type) ?? [];
      const persisted = persistedRows.length > 0
        ? persistedRows.reduce((total, item) => total + item.count, 0)
        : undefined;
      lines.push(`forgeiq_events_total{event="${type}"} ${persisted ?? this.counts.get(type) ?? 0}`);
    }
    lines.push("# HELP forgeiq_review_publish_outcomes_total Review publication outcomes, including freshness.");
    lines.push("# TYPE forgeiq_review_publish_outcomes_total counter");
    for (const outcome of [...OUTCOMES].sort()) {
      const persisted = snapshot?.eventCounts.find((item) => item.event === "review_outcome" && item.outcome === outcome)?.count;
      lines.push(`forgeiq_review_publish_outcomes_total{outcome="${outcome}"} ${persisted ?? this.reviewOutcomes.get(outcome) ?? 0}`);
    }
    lines.push("# HELP forgeiq_worker_last_heartbeat_timestamp_seconds Last worker heartbeat observed by this process.");
    lines.push("# TYPE forgeiq_worker_last_heartbeat_timestamp_seconds gauge");
    lines.push(`forgeiq_worker_last_heartbeat_timestamp_seconds ${this.latestWorkerHeartbeatTimestamp ?? 0}`);
    lines.push(
      "# HELP forgeiq_database_ready Whether the webhook host can read PostgreSQL queue state.",
      "# TYPE forgeiq_database_ready gauge",
      `forgeiq_database_ready ${databaseReady ? 1 : 0}`
    );
    if (snapshot) {
      lines.push(
        "# HELP forgeiq_review_queue_depth Number of jobs by durable queue state.",
        "# TYPE forgeiq_review_queue_depth gauge",
        `forgeiq_review_queue_depth{state="queued"} ${snapshot.queued}`,
        `forgeiq_review_queue_depth{state="leased"} ${snapshot.leased}`,
        `forgeiq_review_queue_depth{state="dead_letter"} ${snapshot.deadLetters}`,
        "# HELP forgeiq_review_queue_expired_leases Number of currently expired leases.",
        "# TYPE forgeiq_review_queue_expired_leases gauge",
        `forgeiq_review_queue_expired_leases ${snapshot.expiredLeases}`,
        "# HELP forgeiq_review_queue_oldest_queued_age_seconds Age of the oldest queued job.",
        "# TYPE forgeiq_review_queue_oldest_queued_age_seconds gauge",
        `forgeiq_review_queue_oldest_queued_age_seconds ${snapshot.oldestQueuedAgeSeconds}`,
        "# HELP forgeiq_review_workers_active Workers reporting a recent database heartbeat.",
        "# TYPE forgeiq_review_workers_active gauge",
        `forgeiq_review_workers_active ${snapshot.activeWorkers}`
      );
    }
    return lines.join("\n") + "\n";
  }
}

function header(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0] ?? null;
  return null;
}

function sendJson(response: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders
  });
  response.end(payload);
}

function authorizedBearerToken(request: IncomingMessage, expectedToken: string | undefined): boolean {
  if (!expectedToken) return false;
  const authorization = header(request, "authorization");
  if (!authorization?.startsWith("Bearer ")) return false;
  const supplied = authorization.slice("Bearer ".length);
  const expected = Buffer.from(expectedToken, "utf8");
  const actual = Buffer.from(supplied, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readRawBody(request: IncomingMessage, maxBodyBytes: number): Promise<Buffer | null> {
  const contentLength = request.headers["content-length"];
  if (typeof contentLength === "string" && Number.isSafeInteger(Number(contentLength)) && Number(contentLength) > maxBodyBytes) {
    return null;
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBodyBytes) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size);
}

export function createWebhookRequestHandler(options: CreateWebhookServerOptions): (request: IncomingMessage, response: ServerResponse) => void {
  const maxBodyBytes = options.maxBodyBytes ?? 1_048_576;
  const metrics = new WebhookMetrics();
  const observe: GitHubReviewObserver = (observation) => {
    metrics.observe(observation);
    if (observation.type !== "webhook_received" && observation.type !== "webhook_rejected") {
      try {
        void options.queue.recordObservation?.(observation.type, observation.outcome).catch(() => {});
      } catch {
        // Persistence of telemetry is best-effort and must not affect delivery processing.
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
      options.observer?.(observation);
    } catch {
      // Observability integrations are best-effort.
    }
  };

  return (request, response) => {
    void (async () => {
      if (request.method === "GET" && (request.url === "/healthz" || request.url === "/")) {
        sendJson(response, 200, { status: "ok" });
        return;
      }

      if (request.method === "GET" && request.url === "/readyz") {
        try {
          if (!options.queue.checkHealth) throw new Error("PostgreSQL health check is unavailable.");
          await options.queue.checkHealth();
          sendJson(response, 200, { status: "ready" });
        } catch {
          sendJson(response, 503, { status: "not_ready" });
        }
        return;
      }

      if (request.method === "GET" && request.url === "/metrics") {
        if (!authorizedBearerToken(request, options.metricsBearerToken)) {
          sendJson(response, 401, { status: "unauthorized" }, {
            "www-authenticate": 'Bearer realm="forgeiq-metrics"'
          });
          return;
        }
        try {
          const snapshot = options.queue.getOperationalSnapshot
            ? await options.queue.getOperationalSnapshot()
            : undefined;
          response.writeHead(200, {
            "content-type": "text/plain; version=0.0.4; charset=utf-8",
            "cache-control": "no-store"
          });
          response.end(metrics.render(snapshot));
        } catch {
          response.writeHead(200, {
            "content-type": "text/plain; version=0.0.4; charset=utf-8",
            "cache-control": "no-store"
          });
          response.end(metrics.render(undefined, false));
        }
        return;
      }

      if (request.method !== "POST" || (request.url !== "/webhooks/github" && request.url !== "/")) {
        sendJson(response, 404, { error: "Not found." });
        return;
      }

      let rawBody: Buffer;
      try {
        const body = await readRawBody(request, maxBodyBytes);
        if (body === null) {
          sendJson(response, 413, { error: "Request body exceeds the configured size limit." });
          return;
        }
        rawBody = body;
      } catch {
        sendJson(response, 400, { error: "Unable to read the request body." });
        return;
      }

      const eventName = header(request, "x-github-event") ?? "";
      if (eventName === "installation" || eventName === "installation_repositories") {
        if (!verifyGitHubWebhookSignature(rawBody, header(request, "x-hub-signature-256"), options.webhookSecret)) {
          observe({ type: "webhook_rejected" });
          sendJson(response, 401, { error: "Invalid GitHub webhook signature." });
          return;
        }
        let payload: unknown;
        try {
          payload = JSON.parse(rawBody.toString("utf8"));
        } catch {
          observe({ type: "webhook_rejected" });
          sendJson(response, 400, { error: "Invalid GitHub webhook JSON body." });
          return;
        }
        try {
          const event = parseGitHubInstallationWebhook(eventName, payload, header(request, "x-github-delivery"));
          if (!options.platformStore) {
            sendJson(response, 503, { error: "Installation persistence is not configured." }, { "retry-after": "5" });
            return;
          }
          const applied = await applyGitHubInstallationWebhookEvent(options.platformStore, event);
          sendJson(response, 202, {
            status: applied.handled ? "accepted" : "ignored",
            installationId: applied.installationId,
            organizationId: applied.organizationId,
            repositoriesChanged: applied.repositoriesChanged
          });
        } catch (error) {
          if (error instanceof Error && /Invalid GitHub installation webhook/.test(error.message)) {
            observe({ type: "webhook_rejected" });
            sendJson(response, 400, { error: error.message });
            return;
          }
          observe({ type: "webhook_rejected" });
          sendJson(response, 503, { error: "Installation persistence is temporarily unavailable." }, { "retry-after": "5" });
        }
        return;
      }

      try {
        observe({ type: "webhook_received" });
        const result = await acceptGitHubPullRequestWebhook({
          rawBody,
          signatureHeader: header(request, "x-hub-signature-256"),
          eventName: header(request, "x-github-event") ?? "",
          deliveryId: header(request, "x-github-delivery"),
          webhookSecret: options.webhookSecret,
          observer: observe,
          enqueue: (job) => options.queue.enqueue(job)
        });

        if (result.status === "queued") {
          sendJson(response, 202, { status: "queued", deliveryId: result.deliveryId });
        } else if (result.status === "duplicate") {
          sendJson(response, 202, { status: "duplicate", deliveryId: result.deliveryId, duplicate: true });
        } else {
          sendJson(response, 202, {
            status: "ignored",
            reason: result.reason,
            action: result.action
          });
        }
      } catch (error) {
        if (error instanceof GitHubWebhookIntakeError) {
          observe({ type: "webhook_rejected" });
          const invalidSignature = error.message === "Invalid GitHub webhook signature.";
          sendJson(response, invalidSignature ? 401 : 400, { error: error.message });
          return;
        }
        observe({ type: "webhook_rejected" });
        sendJson(response, 503, { error: "Durable webhook persistence is temporarily unavailable." }, { "retry-after": "5" });
      }
    })();
  };
}

export function createWebhookServer(options: CreateWebhookServerOptions): Server {
  return createServer(createWebhookRequestHandler(options));
}
