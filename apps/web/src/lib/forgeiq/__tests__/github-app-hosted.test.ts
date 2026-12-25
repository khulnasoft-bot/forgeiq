import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  acceptGitHubPullRequestWebhook,
  type GitHubPullRequestReviewJob,
  type GitHubReviewWorkerQueue
} from "@forgeiq/github";
import {
  authorizeHostedWorkerRequest,
  drainHostedGitHubReviewQueue,
  handleHostedGitHubWebhook,
  loadHostedWebhookConfig,
  loadHostedWorkerConfig
} from "../github-app-hosted";

const secret = "test-webhook-secret";
const payload = {
  action: "opened",
  installation: { id: 123 },
  repository: {
    name: "sample",
    full_name: "acme/sample",
    html_url: "https://github.com/acme/sample",
    owner: { login: "acme" }
  },
  pull_request: {
    number: 7,
    title: "Add hosted receiver",
    html_url: "https://github.com/acme/sample/pull/7",
    draft: false,
    user: { login: "developer" },
    base: { ref: "main", sha: "base-sha" },
    head: { ref: "feature/hosted", sha: "head-sha" }
  }
};

function signedHeaders(body: string, deliveryId = "delivery-123"): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-github-event": "pull_request",
    "x-github-delivery": deliveryId,
    "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`
  };
}

function webhookRequest(body: string, headers: Record<string, string>, method = "POST"): Request {
  return new Request("https://app.example.com/api/github/webhooks", {
    method,
    headers,
    ...(method === "GET" || method === "HEAD" ? {} : { body })
  });
}

async function captureJob(): Promise<GitHubPullRequestReviewJob> {
  let captured: GitHubPullRequestReviewJob | undefined;
  const body = JSON.stringify(payload);
  const result = await acceptGitHubPullRequestWebhook({
    rawBody: body,
    signatureHeader: signedHeaders(body)["x-hub-signature-256"],
    eventName: "pull_request",
    deliveryId: "delivery-123",
    webhookSecret: secret,
    enqueue: async (job) => {
      captured = job;
      return { accepted: true };
    }
  });
  if (result.status !== "queued" || !captured) throw new Error("Expected a queued job.");
  return captured;
}

describe("hosted GitHub webhook handler", () => {
  it("verifies a signed delivery, persists it and reports queued", async () => {
    const jobs: GitHubPullRequestReviewJob[] = [];
    const body = JSON.stringify(payload);
    const result = await handleHostedGitHubWebhook(webhookRequest(body, signedHeaders(body)), {
      webhookSecret: secret,
      queue: { enqueue: async (job) => { jobs.push(job); return { accepted: true }; } }
    });
    expect(result.response.status).toBe(202);
    expect(result.queued).toBe(true);
    expect(await result.response.json()).toEqual({ status: "queued", deliveryId: "delivery-123" });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.deliveryId).toBe("delivery-123");
  });

  it("acknowledges duplicates without asking the worker to drain", async () => {
    const body = JSON.stringify(payload);
    const result = await handleHostedGitHubWebhook(webhookRequest(body, signedHeaders(body)), {
      webhookSecret: secret,
      queue: { enqueue: async () => ({ accepted: false }) }
    });
    expect(result.response.status).toBe(202);
    expect(result.queued).toBe(false);
    expect(await result.response.json()).toEqual({
      status: "duplicate",
      deliveryId: "delivery-123",
      duplicate: true
    });
  });

  it("rejects invalid signatures before any persistence", async () => {
    let enqueued = 0;
    const body = JSON.stringify(payload);
    const result = await handleHostedGitHubWebhook(
      webhookRequest(body, { ...signedHeaders(body), "x-hub-signature-256": "sha256=" + "0".repeat(64) }),
      {
        webhookSecret: secret,
        queue: { enqueue: async () => { enqueued += 1; return { accepted: true }; } }
      }
    );
    expect(result.response.status).toBe(401);
    expect(result.queued).toBe(false);
    expect(enqueued).toBe(0);
  });

  it("returns a retryable 503 when durable persistence fails", async () => {
    const body = JSON.stringify(payload);
    const result = await handleHostedGitHubWebhook(webhookRequest(body, signedHeaders(body)), {
      webhookSecret: secret,
      queue: { enqueue: async () => { throw new Error("database unavailable"); } }
    });
    expect(result.response.status).toBe(503);
    expect(result.response.headers.get("retry-after")).toBe("5");
    expect(result.queued).toBe(false);
  });

  it("rejects oversized and malformed bodies", async () => {
    const oversized = await handleHostedGitHubWebhook(
      webhookRequest("x".repeat(33), signedHeaders("x")),
      { webhookSecret: secret, queue: { enqueue: async () => ({ accepted: true }) }, maxBodyBytes: 32 }
    );
    expect(oversized.response.status).toBe(413);

    const malformedBody = "{";
    const malformed = await handleHostedGitHubWebhook(
      webhookRequest(malformedBody, signedHeaders(malformedBody)),
      { webhookSecret: secret, queue: { enqueue: async () => ({ accepted: true }) } }
    );
    expect(malformed.response.status).toBe(400);
  });

  it("only accepts POST requests", async () => {
    const result = await handleHostedGitHubWebhook(webhookRequest("", {}, "GET"), {
      webhookSecret: secret,
      queue: { enqueue: async () => ({ accepted: true }) }
    });
    expect(result.response.status).toBe(405);
    expect(result.response.headers.get("allow")).toBe("POST");
  });

  it("requires installation persistence for installation lifecycle webhooks", async () => {
    const installationBody = JSON.stringify({ action: "created", installation: { id: 123 } });
    const signature = `sha256=${createHmac("sha256", secret).update(installationBody).digest("hex")}`;
    const headers = {
      "content-type": "application/json",
      "x-github-event": "installation",
      "x-github-delivery": "delivery-install",
      "x-hub-signature-256": signature
    };

    const unsigned = await handleHostedGitHubWebhook(
      webhookRequest(installationBody, { ...headers, "x-hub-signature-256": "sha256=deadbeef" }),
      { webhookSecret: secret, queue: { enqueue: async () => ({ accepted: true }) } }
    );
    expect(unsigned.response.status).toBe(401);

    const unconfigured = await handleHostedGitHubWebhook(
      webhookRequest(installationBody, headers),
      { webhookSecret: secret, queue: { enqueue: async () => ({ accepted: true }) } }
    );
    expect(unconfigured.response.status).toBe(503);
    expect(unconfigured.response.headers.get("retry-after")).toBe("5");
  });
});

describe("hosted worker authorization", () => {
  const request = (authorization?: string) => new Request("https://app.example.com/api/github/worker", {
    headers: authorization ? { authorization } : {}
  });

  it("accepts the exact cron bearer secret", () => {
    expect(authorizeHostedWorkerRequest(request("Bearer cron-secret"), "cron-secret")).toBe(true);
  });

  it("rejects wrong, missing and unconfigured secrets", () => {
    expect(authorizeHostedWorkerRequest(request("Bearer wrong"), "cron-secret")).toBe(false);
    expect(authorizeHostedWorkerRequest(request(), "cron-secret")).toBe(false);
    expect(authorizeHostedWorkerRequest(request("Bearer cron-secret"), null)).toBe(false);
    expect(authorizeHostedWorkerRequest(request("Bearer "), "cron-secret")).toBe(false);
  });
});

describe("hosted worker configuration", () => {
  const env = (values: Record<string, string>): NodeJS.ProcessEnv => values as unknown as NodeJS.ProcessEnv;

  it("loads the webhook secret and body limit without defaults for the secret", async () => {
    const config = await loadHostedWebhookConfig(env({ FORGEIQ_GITHUB_WEBHOOK_SECRET: "  hook-secret  " }));
    expect(config.webhookSecret).toBe("hook-secret");
    expect(config.maxBodyBytes).toBe(1_048_576);

    await expect(loadHostedWebhookConfig(env({}))).rejects.toMatchObject({ code: "GITHUB_NOT_CONFIGURED" });
    await expect(
      loadHostedWebhookConfig(env({ FORGEIQ_GITHUB_WEBHOOK_SECRET: "x", FORGEIQ_WEBHOOK_MAX_BODY_BYTES: "0" }))
    ).rejects.toMatchObject({ code: "GITHUB_NOT_CONFIGURED" });
  });

  it("loads the worker configuration and rejects incomplete credentials", async () => {
    const config = await loadHostedWorkerConfig(env({
      FORGEIQ_GITHUB_APP_ID: "12345",
      FORGEIQ_GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----",
      FORGEIQ_GITHUB_APP_PUBLISHER_LOGIN: "forgeiq[bot]",
      FORGEIQ_GITHUB_WORKER_BUDGET_MS: "120000"
    }));
    expect(config.appId).toBe("12345");
    expect(config.publisherLogin).toBe("forgeiq[bot]");
    expect(config.workerBudgetMs).toBe(120_000);
    expect(config.leaseMs).toBe(120_000);
    expect(config.aiReview).toBeUndefined();
    expect(config.workerId).toMatch(/^forgeiq-vercel-/);

    await expect(
      loadHostedWorkerConfig(env({ FORGEIQ_GITHUB_APP_ID: "not-numeric", FORGEIQ_GITHUB_APP_PRIVATE_KEY: "k", FORGEIQ_GITHUB_APP_PUBLISHER_LOGIN: "forgeiq[bot]" }))
    ).rejects.toMatchObject({ code: "GITHUB_NOT_CONFIGURED" });
    await expect(
      loadHostedWorkerConfig(env({ FORGEIQ_GITHUB_APP_ID: "123", FORGEIQ_GITHUB_APP_PRIVATE_KEY: "k" }))
    ).rejects.toMatchObject({ code: "GITHUB_NOT_CONFIGURED" });
  });
});

describe("bounded serverless queue drain", () => {
  function memoryQueue(jobs: GitHubPullRequestReviewJob[]) {
    const pending = [...jobs];
    const counts = { claimed: 0, acknowledged: 0, retried: 0, deadLettered: 0 };
    const queue: GitHubReviewWorkerQueue = {
      heartbeatWorker: async () => {},
      claim: async () => {
        const job = pending.shift();
        if (!job) return null;
        counts.claimed += 1;
        return {
          id: `job-${counts.claimed}`,
          deliveryId: job.deliveryId,
          job,
          attempts: 1,
          leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          fencingToken: `fence-${counts.claimed}`,
          leaseToken: `fence-${counts.claimed}`,
          leaseGeneration: `fence-${counts.claimed}`
        };
      },
      ack: async () => {
        counts.acknowledged += 1;
        return true;
      },
      heartbeat: async () => true,
      retry: async (_jobId, _workerId, _token, _code, options) => {
        if (options?.maxAttempts === 1) {
          counts.deadLettered += 1;
          return "dead_letter";
        }
        counts.retried += 1;
        return "queued";
      },
      withReviewHeadLock: async (_job, action) => action()
    };
    return { queue, counts, pending };
  }

  const drainOptions = {
    workerId: "forgeiq-vercel-test",
    leaseMs: 60_000,
    heartbeatIntervalMs: 20_000,
    retryDelayMs: 0,
    maxAttempts: 3,
    budgetMs: 60_000,
    log: () => {}
  };

  it("processes claimable jobs until the queue is idle", async () => {
    const job = await captureJob();
    const { queue, counts, pending } = memoryQueue([job, job]);
    const processed: string[] = [];
    const summary = await drainHostedGitHubReviewQueue({
      ...drainOptions,
      queue,
      process: async (claimed) => {
        processed.push(claimed.deliveryId);
        return { status: "completed", publication: { status: "published" } };
      }
    });
    expect(processed).toEqual(["delivery-123", "delivery-123"]);
    expect(pending).toHaveLength(0);
    expect(summary).toMatchObject({ processed: 2, completed: 2, retried: 0, errors: 0, idle: true });
    expect(counts.acknowledged).toBe(2);
  });

  it("stops when the invocation budget is exhausted instead of starting new jobs", async () => {
    const job = await captureJob();
    const { queue, pending } = memoryQueue([job, job]);
    let clock = 0;
    const summary = await drainHostedGitHubReviewQueue({
      ...drainOptions,
      queue,
      budgetMs: 500,
      now: () => clock,
      process: async () => {
        clock += 600;
        return { status: "completed" };
      }
    });
    expect(summary.processed).toBe(1);
    expect(summary.idle).toBe(false);
    expect(pending).toHaveLength(1);
  });

  it("counts retried jobs from the runner result", async () => {
    const job = await captureJob();
    const { queue } = memoryQueue([job, job]);
    let attempt = 0;
    const summary = await drainHostedGitHubReviewQueue({
      ...drainOptions,
      queue,
      maxAttempts: 3,
      process: async () => {
        attempt += 1;
        throw new Error("GitHub request failed.");
      }
    });
    expect(attempt).toBe(2);
    expect(summary).toMatchObject({ processed: 2, completed: 0, retried: 2, deadLettered: 0, idle: true });
  });

  it("dead-letters a job when the retry policy is exhausted", async () => {
    const job = await captureJob();
    const { queue } = memoryQueue([job]);
    const summary = await drainHostedGitHubReviewQueue({
      ...drainOptions,
      queue,
      maxAttempts: 1,
      process: async () => {
        throw new Error("GitHub request failed.");
      }
    });
    expect(summary).toMatchObject({ processed: 1, retried: 1, deadLettered: 1, idle: true });
  });

  it("reports a worker failure without masking it as success", async () => {
    const { queue } = memoryQueue([]);
    const summary = await drainHostedGitHubReviewQueue({
      ...drainOptions,
      queue: { ...queue, claim: async () => { throw new Error("connection terminated"); } },
      process: async () => ({ status: "completed" })
    });
    expect(summary.errors).toBe(1);
    expect(summary.processed).toBe(0);
  });
});
