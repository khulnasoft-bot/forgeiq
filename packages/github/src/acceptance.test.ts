import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import type { CodeReviewResult } from "@forgeiq/contracts";
import type { GitHubTokenFetch } from "./app-auth.js";
import type { GitHubFetch } from "./pull-request.js";
import type { GitHubReviewFetch } from "./review-publisher.js";
import type { GitHubCheckFetch } from "./check-run-publisher.js";
import type {
  ClaimGitHubReviewJobOptions,
  ClaimedGitHubReviewJob,
  RetryGitHubReviewJobOptions
} from "./queue.js";
import type { GitHubPullRequestReviewJob } from "./worker.js";
import type { GitHubReviewWorkerQueue } from "./runner.js";
import { acceptGitHubPullRequestWebhook, processGitHubPullRequestReviewJob } from "./worker.js";
import { GitHubReviewLeaseLostError, runGitHubReviewWorkerOnce } from "./runner.js";
import { parseGitHubInstallationWebhook } from "./installation-webhook.js";

// ---------------------------------------------------------------------------
// Deterministic fake GitHub API
// ---------------------------------------------------------------------------

const WEBHOOK_SECRET = "acceptance-webhook-secret";
const INSTALLATION_ID = 123;
const OWNER = "acme";
const REPOSITORY = "sample";
const PULL_NUMBER = 7;
const BASE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);
const NEXT_HEAD_SHA = "c".repeat(40);
const INSTALLATION_TOKEN = "ghs_acceptance_installation_token";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" }
});

const PATCHES = [
  "@@ -1,3 +1,4 @@",
  " const keep = true;",
  "-const old = false;",
  "+const changed = true;",
  "+function secure() {}"
].join("\n");

interface FakeReview {
  id: number;
  user: { login: string };
  body: string;
  commit_id: string;
  comments?: unknown[];
}

interface FakeCheckRun {
  id: number;
  name: string;
  head_sha: string;
  external_id: string;
  conclusion: string;
}

class FakeGitHub {
  pullState: "open" | "closed" = "open";
  pullDraft = false;
  headSha = HEAD_SHA;
  readonly reviews: FakeReview[] = [];
  readonly checkRuns: FakeCheckRun[] = [];
  readonly calls: string[] = [];
  tokensIssued = 0;
  private nextId = 100;

  private json(value: unknown, status = 200) {
    return { ok: status >= 200 && status < 300, status, json: async () => value };
  }

  private pullResponse() {
    return {
      number: PULL_NUMBER,
      title: "Validate session input",
      body: null,
      state: this.pullState,
      draft: this.pullDraft,
      html_url: `https://github.com/${OWNER}/${REPOSITORY}/pull/${PULL_NUMBER}`,
      user: { login: "developer" },
      base: {
        ref: "main",
        sha: BASE_SHA,
        repo: {
          name: REPOSITORY,
          full_name: `${OWNER}/${REPOSITORY}`,
          html_url: `https://github.com/${OWNER}/${REPOSITORY}`,
          default_branch: "main",
          owner: { login: OWNER }
        }
      },
      head: { ref: "feature/session", sha: this.headSha }
    };
  }

  readonly fetch = async (
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: string }
  ) => {
    const method = init.method ?? "GET";
    const { pathname } = new URL(url);
    this.calls.push(`${method} ${pathname}`);

    if (method === "POST" && pathname === `/app/installations/${INSTALLATION_ID}/access_tokens`) {
      this.tokensIssued += 1;
      return this.json(
        {
          token: INSTALLATION_TOKEN,
          expires_at: "2026-12-25T01:00:00Z",
          permissions: { contents: "read", pull_requests: "write", checks: "write", metadata: "read" }
        },
        201
      );
    }

    if (method === "GET" && pathname === `/repos/${OWNER}/${REPOSITORY}/pulls/${PULL_NUMBER}`) {
      return this.json(this.pullResponse());
    }

    if (method === "GET" && pathname === `/repos/${OWNER}/${REPOSITORY}/pulls/${PULL_NUMBER}/files`) {
      return this.json([
        {
          filename: "src/auth.ts",
          previous_filename: null,
          status: "modified",
          additions: 2,
          deletions: 1,
          changes: 3,
          patch: PATCHES
        }
      ]);
    }

    if (method === "GET" && pathname === `/repos/${OWNER}/${REPOSITORY}/pulls/${PULL_NUMBER}/reviews`) {
      return this.json(this.reviews);
    }

    if (method === "POST" && pathname === `/repos/${OWNER}/${REPOSITORY}/pulls/${PULL_NUMBER}/reviews`) {
      const body = JSON.parse(init.body ?? "{}") as {
        commit_id: string;
        body: string;
        comments?: unknown[];
      };
      const review: FakeReview = {
        id: ++this.nextId,
        user: { login: "forgeiq-app[bot]" },
        body: body.body,
        commit_id: body.commit_id,
        comments: body.comments ?? []
      };
      this.reviews.push(review);
      return this.json({ id: review.id });
    }

    const checkRunList = /^\/repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/check-runs$/.exec(pathname);
    if (method === "GET" && checkRunList) {
      const sha = checkRunList[1];
      return this.json({ check_runs: this.checkRuns.filter((run) => run.head_sha === sha) });
    }

    if (method === "POST" && pathname === `/repos/${OWNER}/${REPOSITORY}/check-runs`) {
      const body = JSON.parse(init.body ?? "{}") as {
        name: string;
        head_sha: string;
        external_id: string;
        conclusion: string;
      };
      const run: FakeCheckRun = {
        id: ++this.nextId,
        name: body.name,
        head_sha: body.head_sha,
        external_id: body.external_id,
        conclusion: body.conclusion
      };
      this.checkRuns.push(run);
      return this.json(run, 201);
    }

    const checkRunUpdate = /^\/repos\/[^/]+\/[^/]+\/check-runs\/(\d+)$/.exec(pathname);
    if (method === "PATCH" && checkRunUpdate) {
      const id = Number(checkRunUpdate[1]);
      const run = this.checkRuns.find((entry) => entry.id === id);
      if (!run) return this.json({ message: "not found" }, 404);
      return this.json(run);
    }

    return this.json({ message: `unexpected fake GitHub request ${method} ${pathname}` }, 500);
  };
}

// ---------------------------------------------------------------------------
// In-memory durable queue with leases and fencing tokens
// ---------------------------------------------------------------------------

interface QueueEntry {
  id: string;
  deliveryId: string;
  job: GitHubPullRequestReviewJob;
  state: "queued" | "leased" | "completed" | "dead_letter";
  attempts: number;
  owner: string | null;
  fencingToken: string | null;
  leaseExpiresAt: number;
  failureCode: string | null;
}

class InMemoryReviewQueue implements GitHubReviewWorkerQueue {
  readonly enqueued: GitHubPullRequestReviewJob[] = [];
  readonly entries = new Map<string, QueueEntry>();
  heartbeats = 0;
  private sequence = 0;

  async enqueue(job: GitHubPullRequestReviewJob): Promise<{ accepted: boolean }> {
    for (const entry of this.entries.values()) {
      if (entry.deliveryId === job.deliveryId) return { accepted: false };
    }
    const id = `job-${++this.sequence}`;
    this.enqueued.push(job);
    this.entries.set(id, {
      id,
      deliveryId: job.deliveryId,
      job,
      state: "queued",
      attempts: 0,
      owner: null,
      fencingToken: null,
      leaseExpiresAt: 0,
      failureCode: null
    });
    return { accepted: true };
  }

  async claim(
    workerId: string,
    options?: ClaimGitHubReviewJobOptions
  ): Promise<ClaimedGitHubReviewJob | null> {
    const now = Date.now();
    for (const entry of this.entries.values()) {
      const claimable = entry.state === "queued"
        || (entry.state === "leased" && entry.leaseExpiresAt <= now);
      if (!claimable) continue;
      entry.state = "leased";
      entry.attempts += 1;
      entry.owner = workerId;
      entry.fencingToken = randomUUID();
      entry.leaseExpiresAt = now + (options?.leaseMs ?? 120_000);
      return this.claimed(entry);
    }
    return null;
  }

  async ack(jobId: string, workerId: string, fencingToken: string): Promise<boolean> {
    const entry = this.entries.get(jobId);
    if (!this.owns(entry, workerId, fencingToken)) return false;
    entry!.state = "completed";
    return true;
  }

  async heartbeat(
    jobId: string,
    workerId: string,
    fencingToken: string,
    leaseMs?: number
  ): Promise<boolean> {
    const entry = this.entries.get(jobId);
    if (!this.owns(entry, workerId, fencingToken)) return false;
    this.heartbeats += 1;
    entry!.leaseExpiresAt = Date.now() + (leaseMs ?? 120_000);
    return true;
  }

  async retry(
    jobId: string,
    workerId: string,
    fencingToken: string,
    failureCode: string,
    options?: RetryGitHubReviewJobOptions
  ): Promise<"queued" | "dead_letter" | "lease_lost"> {
    const entry = this.entries.get(jobId);
    if (!this.owns(entry, workerId, fencingToken)) return "lease_lost";
    entry!.failureCode = failureCode;
    entry!.owner = null;
    entry!.fencingToken = null;
    if (entry!.attempts >= (options?.maxAttempts ?? 5)) {
      entry!.state = "dead_letter";
      return "dead_letter";
    }
    entry!.state = "queued";
    return "queued";
  }

  async withReviewHeadLock<T>(_job: GitHubPullRequestReviewJob, action: () => Promise<T>): Promise<T> {
    return action();
  }

  /** Simulates another worker reclaiming the lease after expiry. */
  steal(jobId: string): void {
    const entry = this.entries.get(jobId);
    if (!entry) throw new Error(`Unknown job ${jobId}`);
    entry.owner = "replacement-worker";
    entry.fencingToken = randomUUID();
    entry.leaseExpiresAt = Date.now() + 60_000;
  }

  /** Simulates a lease window elapsing so the next claim can recover the job. */
  expireLease(jobId: string): void {
    const entry = this.entries.get(jobId);
    if (!entry) throw new Error(`Unknown job ${jobId}`);
    entry.leaseExpiresAt = 0;
  }

  private owns(entry: QueueEntry | undefined, workerId: string, fencingToken: string): entry is QueueEntry {
    return entry !== undefined
      && entry.state === "leased"
      && entry.owner === workerId
      && entry.fencingToken === fencingToken;
  }

  private claimed(entry: QueueEntry): ClaimedGitHubReviewJob {
    return {
      id: entry.id,
      deliveryId: entry.deliveryId,
      job: entry.job,
      attempts: entry.attempts,
      leaseExpiresAt: new Date(entry.leaseExpiresAt).toISOString(),
      fencingToken: entry.fencingToken!,
      leaseToken: entry.fencingToken!,
      leaseGeneration: entry.fencingToken!
    };
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function signed(body: string): string {
  return "sha256=" + createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
}

function pullRequestPayload(action = "opened", headSha = HEAD_SHA) {
  return {
    action,
    installation: { id: INSTALLATION_ID },
    repository: {
      name: REPOSITORY,
      full_name: `${OWNER}/${REPOSITORY}`,
      html_url: `https://github.com/${OWNER}/${REPOSITORY}`,
      owner: { login: OWNER }
    },
    pull_request: {
      number: PULL_NUMBER,
      title: "Validate session input",
      html_url: `https://github.com/${OWNER}/${REPOSITORY}/pull/${PULL_NUMBER}`,
      draft: false,
      user: { login: "developer" },
      base: { ref: "main", sha: BASE_SHA },
      head: { ref: "feature/session", sha: headSha }
    }
  };
}

function reviewResult(): CodeReviewResult {
  return {
    schemaVersion: "0.2.4",
    generatedAt: "2026-12-25T00:00:00.000Z",
    repository: { root: "/workspace/sample", name: REPOSITORY },
    git: { base: BASE_SHA, head: HEAD_SHA },
    summary: {
      filesReviewed: 1,
      filesSkipped: 0,
      findings: 1,
      findingsBySeverity: { critical: 0, high: 0, medium: 1, low: 0, info: 0 },
      staticFindings: 1,
      aiFindings: 0,
      changedFilesWithoutTestCandidates: 0
    },
    findings: [{
      id: "acceptance-finding-1",
      fingerprint: "acceptance-fingerprint-1",
      ruleId: "security.acceptance",
      title: "Validate session input",
      message: "Session input is used without validation.",
      severity: "medium",
      confidence: 0.95,
      category: "security",
      path: "src/auth.ts",
      startLine: 2,
      endLine: 2,
      evidence: "const changed = true;",
      recommendation: "Validate the session input.",
      source: "static"
    }],
    modelUsage: null,
    warnings: []
  };
}

function workerProcessOptions(
  github: FakeGitHub,
  overrides: {
    analyze?: (input: { signal?: AbortSignal }) => Promise<CodeReviewResult>;
    assertLease?: () => Promise<void>;
    signal?: AbortSignal;
    onReviewAnalyzed?: (input: { result: CodeReviewResult }) => Promise<void>;
  } = {}
) {
  return {
    appId: "456",
    privateKey,
    publisherLogin: "forgeiq-app[bot]",
    tokenFetch: github.fetch as unknown as GitHubTokenFetch,
    pullRequestFetch: github.fetch as unknown as GitHubFetch,
    reviewFetch: github.fetch as unknown as GitHubReviewFetch,
    checkFetch: github.fetch as unknown as GitHubCheckFetch,
    checkPolicy: "advisory" as const,
    ...(overrides.signal === undefined ? {} : { signal: overrides.signal }),
    ...(overrides.assertLease === undefined ? {} : { assertLease: overrides.assertLease }),
    ...(overrides.onReviewAnalyzed === undefined ? {} : { onReviewAnalyzed: overrides.onReviewAnalyzed }),
    analyze: overrides.analyze ?? (async () => reviewResult())
  };
}

function deliver(queue: InMemoryReviewQueue, deliveryId: string, payload = pullRequestPayload()) {
  const rawBody = JSON.stringify(payload);
  return acceptGitHubPullRequestWebhook({
    rawBody,
    signatureHeader: signed(rawBody),
    eventName: "pull_request",
    deliveryId,
    webhookSecret: WEBHOOK_SECRET,
    now: new Date("2026-12-25T00:00:00.000Z"),
    enqueue: (job) => queue.enqueue(job)
  });
}

// ---------------------------------------------------------------------------
// A. Installation lifecycle parsing
// ---------------------------------------------------------------------------

test("acceptance: installation lifecycle webhooks are normalized for every action", () => {
  const baseInstallation = {
    id: INSTALLATION_ID,
    account: { id: 900, login: "acme-org", type: "Organization" },
    repository_selection: "selected",
    permissions: { contents: "read", pull_requests: "write", metadata: "read" },
    events: ["pull_request"],
    created_at: "2026-12-25T00:00:00Z"
  };
  const repo = {
    id: 501,
    name: REPOSITORY,
    full_name: `${OWNER}/${REPOSITORY}`,
    owner: { login: OWNER },
    private: true,
    default_branch: "main",
    html_url: `https://github.com/${OWNER}/${REPOSITORY}`,
    selected: true
  };

  for (const action of ["created", "suspended", "unsuspended", "deleted"]) {
    const parsed = parseGitHubInstallationWebhook(
      "installation",
      { action, installation: baseInstallation, repositories: [repo] },
      `install-${action}`
    );
    assert.equal(parsed.event, "installation");
    assert.equal(parsed.action, action);
    assert.equal(parsed.installationId, INSTALLATION_ID);
    assert.equal(parsed.accountId, 900);
    assert.equal(parsed.accountLogin, "acme-org");
    assert.equal(parsed.accountType, "Organization");
    assert.equal(parsed.repositorySelection, "selected");
    assert.equal(parsed.permissions.contents, "read");
    assert.deepEqual(parsed.events, ["pull_request"]);
    assert.equal(parsed.deliveryId, `install-${action}`);
    assert.equal(parsed.repositories.length, 1);
  }

  const added = parseGitHubInstallationWebhook(
    "installation_repositories",
    { action: "added", installation: baseInstallation, repositories_added: [repo], repositories_removed: [] },
    "install-added"
  );
  assert.equal(added.event, "installation_repositories");
  assert.equal(added.action, "added");
  assert.equal(added.repositories[0]?.selected, true);

  const removed = parseGitHubInstallationWebhook(
    "installation_repositories",
    { action: "removed", installation: baseInstallation, repositories_added: [], repositories_removed: [{ id: 501 }] },
    "install-removed"
  );
  assert.deepEqual(removed.repositoriesRemoved, [501]);

  assert.throws(
    () => parseGitHubInstallationWebhook("installation", { action: "created" }),
    /installation\.id is required/i
  );
  assert.throws(
    () => parseGitHubInstallationWebhook("push", { action: "created" }),
    /unsupported github installation webhook event/i
  );
});

// ---------------------------------------------------------------------------
// B. Webhook intake
// ---------------------------------------------------------------------------

test("acceptance: signed webhook intake rejects invalid signatures and ignores unsupported actions", async () => {
  const queue = new InMemoryReviewQueue();

  const rawBody = JSON.stringify(pullRequestPayload());
  await assert.rejects(
    acceptGitHubPullRequestWebhook({
      rawBody,
      signatureHeader: "sha256=" + "0".repeat(64),
      eventName: "pull_request",
      deliveryId: "delivery-invalid",
      webhookSecret: WEBHOOK_SECRET,
      enqueue: (job) => queue.enqueue(job)
    }),
    /invalid github webhook signature/i
  );

  await assert.rejects(
    acceptGitHubPullRequestWebhook({
      rawBody: "{not-json",
      signatureHeader: signed("{not-json"),
      eventName: "pull_request",
      deliveryId: "delivery-malformed",
      webhookSecret: WEBHOOK_SECRET,
      enqueue: (job) => queue.enqueue(job)
    }),
    /invalid github webhook json/i
  );

  const ignored = await deliver(queue, "delivery-closed", pullRequestPayload("closed"));
  assert.equal(ignored.status, "ignored");
  assert.equal(queue.entries.size, 0);
});

test("acceptance: duplicate webhook deliveries enqueue exactly one job", async () => {
  const queue = new InMemoryReviewQueue();
  const first = await deliver(queue, "delivery-dup");
  const second = await deliver(queue, "delivery-dup");
  assert.equal(first.status, "queued");
  assert.equal(second.status, "duplicate");
  assert.equal(queue.entries.size, 1);
  assert.equal(queue.enqueued.length, 1);
  // Installation tokens are minted at processing time and never persisted in the job payload.
  assert.doesNotMatch(JSON.stringify(queue.enqueued), /ghs_/);
});

// ---------------------------------------------------------------------------
// C. Worker + publication end to end
// ---------------------------------------------------------------------------

test("acceptance: worker claims one job, analyzes, persists findings and publishes review + advisory check", async () => {
  const github = new FakeGitHub();
  const queue = new InMemoryReviewQueue();
  const analyzed: Array<{ findings: number; head: string | null }> = [];
  let analysisCount = 0;

  await deliver(queue, "delivery-e2e");

  const run = await runGitHubReviewWorkerOnce({
    queue,
    workerId: "worker-a",
    heartbeatIntervalMs: 1_000,
    leaseMs: 5_000,
    process: (job, context) => processGitHubPullRequestReviewJob({
      ...workerProcessOptions(github, {
        signal: context.signal,
        assertLease: context.assertLease,
        analyze: async () => {
          analysisCount += 1;
          return reviewResult();
        },
        onReviewAnalyzed: async ({ result }) => {
          analyzed.push({ findings: result.summary.findings, head: result.git.head });
        }
      }),
      job
    })
  });

  assert.equal(run.status, "completed");
  if (run.status !== "completed") return;
  const result = run.result as {
    status: string;
    publication: { status: string; commentsPosted: number; headSha: string };
    check?: { status: string; conclusion: string; headSha: string };
  };
  assert.equal(result.status, "completed");
  assert.equal(result.publication.status, "published");
  assert.equal(result.publication.headSha, HEAD_SHA);
  assert.equal(result.publication.commentsPosted, 1);
  assert.equal(result.check?.status, "published");
  assert.equal(result.check?.conclusion, "neutral");
  assert.equal(result.check?.headSha, HEAD_SHA);
  assert.equal(analysisCount, 1);
  assert.deepEqual(analyzed, [{ findings: 1, head: HEAD_SHA } as { findings: number; head: string | null }]);

  // Exact-head review with one inline comment anchored on the added line.
  assert.equal(github.reviews.length, 1);
  const review = github.reviews[0]!;
  assert.equal(review.commit_id, HEAD_SHA);
  assert.equal(review.comments?.length, 1);
  const comment = review.comments?.[0] as { path: string; line: number; side: string };
  assert.equal(comment.path, "src/auth.ts");
  assert.equal(comment.line, 2);
  assert.equal(comment.side, "RIGHT");

  // Advisory check run is emitted once, bound to the exact head, and never contains source text.
  assert.equal(github.checkRuns.length, 1);
  const checkRun = github.checkRuns[0]!;
  assert.equal(checkRun.head_sha, HEAD_SHA);
  assert.equal(checkRun.conclusion, "neutral");
  assert.equal(checkRun.name, "ForgeIQ review");
  assert.doesNotMatch(JSON.stringify(checkRun), /const changed/);

  // Job is acknowledged as completed and an idle poll claims nothing further.
  const entry = queue.entries.get("job-1");
  assert.equal(entry?.state, "completed");
  assert.equal(entry?.owner, "worker-a");
  assert.ok(queue.heartbeats >= 1);

  const idle = await runGitHubReviewWorkerOnce({
    queue,
    workerId: "worker-a",
    process: () => Promise.resolve(undefined)
  });
  assert.equal(idle.status, "idle");
  assert.equal(github.reviews.length, 1);
});

test("acceptance: a new delivery for an already reviewed head does not publish a duplicate review", async () => {
  const github = new FakeGitHub();
  const queue = new InMemoryReviewQueue();

  const process = (job: GitHubPullRequestReviewJob) =>
    processGitHubPullRequestReviewJob({ ...workerProcessOptions(github), job });

  await deliver(queue, "delivery-head-1");
  const first = await runGitHubReviewWorkerOnce({ queue, workerId: "worker-a", process });
  assert.equal(first.status, "completed");

  await deliver(queue, "delivery-head-2");
  const second = await runGitHubReviewWorkerOnce({ queue, workerId: "worker-a", process });
  assert.equal(second.status, "completed");
  if (second.status !== "completed") return;
  const result = second.result as { publication: { status: string } };
  assert.equal(result.publication.status, "duplicate");
  assert.equal(github.reviews.length, 1);
});

test("acceptance: stale head, closed and draft pull requests never publish", async () => {
  for (const scenario of ["stale", "closed", "draft"] as const) {
    const github = new FakeGitHub();
    const queue = new InMemoryReviewQueue();
    let analyzed = 0;
    await deliver(queue, `delivery-${scenario}`);

    if (scenario === "stale") github.headSha = NEXT_HEAD_SHA;
    if (scenario === "closed") github.pullState = "closed";
    if (scenario === "draft") github.pullDraft = true;

    const run = await runGitHubReviewWorkerOnce({
      queue,
      workerId: "worker-a",
      process: (job, context) => processGitHubPullRequestReviewJob({
        ...workerProcessOptions(github, {
          signal: context.signal,
          assertLease: context.assertLease,
          analyze: async () => {
            analyzed += 1;
            return reviewResult();
          }
        }),
        job
      })
    });

    assert.equal(run.status, "completed", scenario);
    if (run.status !== "completed") return;
    const result = run.result as { status: string };
    assert.equal(result.status, scenario);
    assert.equal(analyzed, 0, `${scenario} must not be analyzed`);
    assert.equal(github.reviews.length, 0, `${scenario} must not publish a review`);
    assert.equal(github.checkRuns.length, 0, `${scenario} must not publish a check`);
  }
});

// ---------------------------------------------------------------------------
// D. Idempotency, concurrency and recovery
// ---------------------------------------------------------------------------

test("acceptance: two workers racing for one job process it exactly once", async () => {
  const github = new FakeGitHub();
  const queue = new InMemoryReviewQueue();
  await deliver(queue, "delivery-race");

  const process = (job: GitHubPullRequestReviewJob) =>
    processGitHubPullRequestReviewJob({ ...workerProcessOptions(github), job });

  const outcomes = await Promise.all([
    runGitHubReviewWorkerOnce({ queue, workerId: "worker-a", process }),
    runGitHubReviewWorkerOnce({ queue, workerId: "worker-b", process })
  ]);
  const statuses = outcomes.map((outcome) => outcome.status).sort();
  assert.deepEqual(statuses, ["completed", "idle"]);
  assert.equal(github.reviews.length, 1);
  assert.equal(github.checkRuns.length, 1);
});

test("acceptance: lease loss mid-analysis aborts without publishing, acknowledging or retrying", async () => {
  const github = new FakeGitHub();
  const queue = new InMemoryReviewQueue();
  await deliver(queue, "delivery-lease-loss");

  await assert.rejects(
    runGitHubReviewWorkerOnce({
      queue,
      workerId: "worker-a",
      process: (job, context) => processGitHubPullRequestReviewJob({
        ...workerProcessOptions(github, {
          signal: context.signal,
          assertLease: context.assertLease,
          analyze: async () => {
            queue.steal(context.jobId ?? "job-1");
            await context.assertLease();
            return reviewResult();
          }
        }),
        job
      })
    }),
    (error: unknown) => error instanceof GitHubReviewLeaseLostError
  );

  assert.equal(github.reviews.length, 0);
  assert.equal(github.checkRuns.length, 0);
  const entry = queue.entries.get("job-1");
  assert.equal(entry?.state, "leased");
  assert.equal(entry?.owner, "replacement-worker");
  // The stale worker's fencing token can no longer acknowledge or retry the job.
  assert.equal(await queue.ack("job-1", "worker-a", "stale-token"), false);
  assert.equal(await queue.retry("job-1", "worker-a", "stale-token", "WORKER_FAILURE"), "lease_lost");
});

test("acceptance: expired lease recovery lets a replacement worker complete the job", async () => {
  const github = new FakeGitHub();
  const queue = new InMemoryReviewQueue();
  await deliver(queue, "delivery-recovery");

  const firstClaim = await queue.claim("crashed-worker", { leaseMs: 1_000 });
  assert.ok(firstClaim);
  assert.equal(firstClaim?.attempts, 1);

  // The crashed worker never acknowledges; the lease expires and a second worker reclaims it.
  queue.expireLease(firstClaim!.id);
  const process = (job: GitHubPullRequestReviewJob) =>
    processGitHubPullRequestReviewJob({ ...workerProcessOptions(github), job });
  const recovered = await runGitHubReviewWorkerOnce({ queue, workerId: "recovery-worker", process });

  assert.equal(recovered.status, "completed");
  if (recovered.status !== "completed") return;
  assert.equal(recovered.claim.attempts, 2);
  assert.notEqual(recovered.claim.fencingToken, firstClaim?.fencingToken);
  assert.equal(github.reviews.length, 1);
  // The crashed worker can never finalize its stale lease.
  assert.equal(await queue.ack(firstClaim!.id, "crashed-worker", firstClaim!.fencingToken), false);
});

test("acceptance: a processing failure retries the queued job with a fixed failure code", async () => {
  const github = new FakeGitHub();
  const queue = new InMemoryReviewQueue();
  await deliver(queue, "delivery-retry");
  let attempts = 0;

  const outcome = await runGitHubReviewWorkerOnce({
    queue,
    workerId: "worker-a",
    retryDelayMs: 1,
    maxAttempts: 3,
    failureCode: "WORKER_FAILURE",
    process: () => {
      attempts += 1;
      throw new Error("synthetic processing failure");
    }
  });

  assert.equal(outcome.status, "retried");
  if (outcome.status !== "retried") return;
  assert.equal(outcome.retry, "queued");
  assert.equal(attempts, 1);
  const entry = queue.entries.get("job-1");
  assert.equal(entry?.state, "queued");
  assert.equal(entry?.failureCode, "WORKER_FAILURE");
  assert.equal(entry?.attempts, 1);
  assert.equal(github.reviews.length, 0);
});
