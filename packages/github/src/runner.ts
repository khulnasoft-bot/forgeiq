import type {
  ClaimGitHubReviewJobOptions,
  ClaimedGitHubReviewJob,
  GitHubReviewFailureCode,
  RetryGitHubReviewJobOptions
} from "./queue.js";
import type { GitHubPullRequestReviewJob } from "./worker.js";
import {
  correlationForJob,
  observeSafely,
  type GitHubReviewObservation,
  type GitHubReviewObserver
} from "./observability.js";

/**
 * Structural queue contract used by the worker runner.
 * `withReviewHeadLock` serializes all processing for one repository/pull-request/head combination.
 */
export interface GitHubReviewWorkerQueue {
  heartbeatWorker?(workerId: string): Promise<void>;
  recordObservation?(event: string, outcome?: string): Promise<void>;
  claim(
    workerId: string,
    options?: ClaimGitHubReviewJobOptions
  ): Promise<ClaimedGitHubReviewJob | null>;
  ack(jobId: string, workerId: string, fencingToken: string): Promise<boolean>;
  heartbeat(
    jobId: string,
    workerId: string,
    fencingToken: string,
    leaseMs?: number
  ): Promise<boolean>;
  retry(
    jobId: string,
    workerId: string,
    fencingToken: string,
    failureCode: string,
    options?: RetryGitHubReviewJobOptions
  ): Promise<"queued" | "dead_letter" | "lease_lost">;
  withReviewHeadLock<T>(
    job: GitHubPullRequestReviewJob,
    action: () => Promise<T>
  ): Promise<T>;
}

export interface GitHubReviewWorkerExecutionContext {
  /** Aborted as soon as a heartbeat finds that the lease is no longer owned. */
  signal: AbortSignal;
  leaseExpiresAt: string;
  /** Fenced queue identity for tenant persistence and stale-worker protection. */
  jobId?: string;
  fencingToken?: string;
  workerId?: string;
  attempts?: number;
  /** Performs an immediate fenced heartbeat and throws if the lease was lost. */
  assertLease(): Promise<void>;
}

export interface RunGitHubReviewWorkerOnceOptions {
  queue: GitHubReviewWorkerQueue;
  workerId: string;
  process: (
    job: GitHubPullRequestReviewJob,
    context: GitHubReviewWorkerExecutionContext
  ) => Promise<unknown>;
  claimOptions?: ClaimGitHubReviewJobOptions;
  /** Lease duration used for claims and heartbeats. Defaults to claimOptions.leaseMs or 120000. */
  leaseMs?: number;
  /** Heartbeat cadence. Defaults to one third of leaseMs, with a 1000ms floor. */
  heartbeatIntervalMs?: number;
  retryDelayMs?: number;
  maxAttempts?: number;
  /** Fixed code or exception-to-code mapper. Defaults to WORKER_FAILURE. */
  failureCode?: GitHubReviewFailureCode | ((error: unknown) => GitHubReviewFailureCode);
  observer?: GitHubReviewObserver;
}

export type RunGitHubReviewWorkerOnceResult =
  | { status: "idle" }
  | { status: "completed"; claim: ClaimedGitHubReviewJob; result: unknown }
  | {
      status: "retried";
      claim: ClaimedGitHubReviewJob;
      retry: "queued" | "dead_letter";
    };

export class GitHubReviewLeaseLostError extends Error {
  constructor(
    message = "The GitHub review job lease was lost before the job finished; it was not acknowledged or retried."
  ) {
    super(message);
    this.name = "GitHubReviewLeaseLostError";
  }
}

function positiveInteger(value: number, label: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RangeError(label + " must be an integer between 1 and " + maximum + ".");
  }
  return value;
}

function resolveFailureCode(
  configured: RunGitHubReviewWorkerOnceOptions["failureCode"],
  error: unknown
): GitHubReviewFailureCode {
  if (typeof configured === "function") return configured(error);
  return configured ?? "WORKER_FAILURE";
}

/**
 * Claims and runs one review job. While the job is processing, a background heartbeat keeps the
 * lease alive. If a heartbeat fails, the AbortSignal is cancelled, no acknowledgement or retry is
 * attempted, and `GitHubReviewLeaseLostError` is raised so a reclaimed job is not mutated by the
 * stale worker.
 */
export async function runGitHubReviewWorkerOnce(
  options: RunGitHubReviewWorkerOnceOptions
): Promise<RunGitHubReviewWorkerOnceResult> {
  const leaseMs = positiveInteger(
    options.leaseMs ?? options.claimOptions?.leaseMs ?? 120_000,
    "leaseMs",
    3_600_000
  );
  const heartbeatIntervalMs = positiveInteger(
    options.heartbeatIntervalMs ?? Math.max(1_000, Math.floor(leaseMs / 3)),
    "heartbeatIntervalMs",
    leaseMs
  );
  const maxAttempts = options.maxAttempts ?? options.claimOptions?.maxAttempts ?? 5;
  const retryDelayMs = options.retryDelayMs ?? 5_000;
  const observe = (observation: GitHubReviewObservation): void => {
    observeSafely(options.observer, observation);
    try {
      void options.queue.recordObservation?.(observation.type, observation.outcome).catch(() => {});
    } catch {
      // Persistence of telemetry is best-effort and must not affect processing.
    }
  };

  await options.queue.heartbeatWorker?.(options.workerId);
  observe({ type: "worker_heartbeat", workerId: options.workerId });
  const claimed = await options.queue.claim(options.workerId, {
    ...options.claimOptions,
    leaseMs,
    maxAttempts
  });
  if (!claimed) return { status: "idle" };
  const correlation = correlationForJob(claimed.job);
  observe({
    type: "job_claimed",
    correlation,
    workerId: options.workerId,
    attempt: claimed.attempts
  });

  const controller = new AbortController();
  let leaseLost = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let heartbeatInFlight: Promise<void> | undefined;

  const leaseLostError = (): GitHubReviewLeaseLostError => new GitHubReviewLeaseLostError();

  const stopHeartbeat = (): void => {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const settleHeartbeat = async (): Promise<void> => {
    stopHeartbeat();
    if (heartbeatInFlight) {
      try {
        await heartbeatInFlight;
      } catch {
        // Heartbeat failures have already been handled by markLeaseLost.
      }
    }
  };

  const markLeaseLost = (): void => {
    if (leaseLost) return;
    leaseLost = true;
    stopHeartbeat();
    controller.abort(leaseLostError());
    observe({ type: "lease_lost", correlation, workerId: options.workerId });
  };

  const heartbeat = async (): Promise<void> => {
    try {
      const owned = await options.queue.heartbeat(
        claimed.id,
        options.workerId,
        claimed.fencingToken,
        leaseMs
      );
      if (!owned) markLeaseLost();
      else observe({ type: "job_heartbeat", correlation, workerId: options.workerId });
    } catch {
      // A failed heartbeat means ownership cannot be proven. Fail closed rather than risk
      // acknowledging or retrying a lease that may already belong to another worker.
      markLeaseLost();
    }
  };

  const scheduleHeartbeat = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      heartbeatInFlight = heartbeat().finally(() => {
        heartbeatInFlight = undefined;
        scheduleHeartbeat();
      });
    }, heartbeatIntervalMs);
  };

  const assertLease = async (): Promise<void> => {
    if (leaseLost) throw leaseLostError();
    let owned = false;
    try {
      owned = await options.queue.heartbeat(
        claimed.id,
        options.workerId,
        claimed.fencingToken,
        leaseMs
      );
    } catch {
      markLeaseLost();
      throw leaseLostError();
    }
    if (!owned) {
      markLeaseLost();
      throw leaseLostError();
    }
  };

  scheduleHeartbeat();

  try {
    const result = await options.queue.withReviewHeadLock(claimed.job, async () => {
      if (leaseLost) throw leaseLostError();
      const leaseLoss = new Promise<never>((_, reject) => {
        const onAbort = (): void => {
          const reason = controller.signal.reason;
          reject(reason instanceof GitHubReviewLeaseLostError ? reason : leaseLostError());
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
        if (controller.signal.aborted) onAbort();
      });
      const processing = Promise.resolve().then(() => options.process(claimed.job, {
        signal: controller.signal,
        leaseExpiresAt: claimed.leaseExpiresAt,
        jobId: claimed.id,
        fencingToken: claimed.fencingToken,
        workerId: options.workerId,
        attempts: claimed.attempts,
        assertLease
      }));
      const processed = await Promise.race([processing, leaseLoss]);
      if (leaseLost) throw leaseLostError();
      if (typeof processed === "object" && processed !== null) {
        const result = processed as {
          status?: unknown;
          publication?: { status?: unknown };
          check?: { status?: unknown };
        };
        const publicationStatus = result.publication?.status;
        const checkStatus = result.check?.status;
        const outcome = typeof checkStatus === "string"
          ? checkStatus
          : typeof publicationStatus === "string"
            ? publicationStatus
          : result.status === "stale" || result.status === "closed" || result.status === "draft"
            ? result.status
            : undefined;
        if (outcome) observe({ type: "review_outcome", correlation, outcome });
      }
      return processed;
    });

    await settleHeartbeat();
    if (leaseLost) throw leaseLostError();
    const acknowledged = await options.queue.ack(
      claimed.id,
      options.workerId,
      claimed.fencingToken
    );
    if (!acknowledged) {
      markLeaseLost();
      throw leaseLostError();
    }
    observe({
      type: "job_acknowledged",
      correlation,
      workerId: options.workerId,
      attempt: claimed.attempts
    });
    return { status: "completed", claim: claimed, result };
  } catch (error) {
    if (leaseLost || error instanceof GitHubReviewLeaseLostError) {
      throw error instanceof GitHubReviewLeaseLostError ? error : leaseLostError();
    }

    await settleHeartbeat();
    if (leaseLost) throw leaseLostError();
    const retry = await options.queue.retry(
      claimed.id,
      options.workerId,
      claimed.fencingToken,
      resolveFailureCode(options.failureCode, error),
      { maxAttempts, delayMs: retryDelayMs }
    );
    if (retry === "lease_lost") {
      markLeaseLost();
      throw leaseLostError();
    }
    if (leaseLost) throw leaseLostError();
    observe({
      type: retry === "dead_letter" ? "job_dead_lettered" : "job_retried",
      correlation,
      workerId: options.workerId,
      attempt: claimed.attempts
    });
    return { status: "retried", claim: claimed, retry };
  } finally {
    await settleHeartbeat();
    controller.abort();
  }
}
