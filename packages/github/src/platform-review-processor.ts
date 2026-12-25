import type { GitHubReviewCheckPolicy } from "./check-run-publisher.js";
import { GitHubPlatformStore } from "./platform-store.js";
import type { GitHubReviewFailureCode } from "./queue.js";
import { GitHubReviewLeaseLostError, type GitHubReviewWorkerExecutionContext } from "./runner.js";
import {
  processGitHubPullRequestReviewJob,
  type GitHubPullRequestReviewJob,
  type ProcessGitHubPullRequestReviewJobOptions,
  type ProcessGitHubPullRequestReviewJobResult
} from "./worker.js";

export type PlatformReviewJobResult =
  | ProcessGitHubPullRequestReviewJobResult
  | { status: "ignored"; reason: "already_processed"; deliveryId: string };

export interface PlatformReviewJobProcessorOptions {
  /** PostgreSQL pool used for the per-head advisory lock during publication. */
  pool: ProcessGitHubPullRequestReviewJobOptions["pool"];
  platformStore: GitHubPlatformStore;
  appId: string;
  privateKey: string;
  publisherLogin: string;
  workerId: string;
  leaseMs: number;
  maxFiles?: number;
  maxInlineComments?: number;
  checkPolicy?: GitHubReviewCheckPolicy;
  analyze: ProcessGitHubPullRequestReviewJobOptions["analyze"];
}

/**
 * Maps an exception to one of the fixed queue failure codes. Raw exception text is never stored
 * because it may contain credentials, URLs or repository content.
 */
export function safeGitHubReviewFailureCode(error: unknown): GitHubReviewFailureCode {
  const name = error instanceof Error ? error.name : "";
  if (error instanceof GitHubReviewLeaseLostError) return "LEASE_LOST";
  if (name.includes("Token") || name.includes("Auth")) return "TOKEN_EXCHANGE_FAILED";
  if (name.includes("Publish")) return "PUBLISH_FAILED";
  if (name.includes("PullRequest")) return "PULL_REQUEST_FETCH_FAILED";
  if (name.includes("FENCE")) return "LEASE_LOST";
  return "WORKER_FAILURE";
}

/**
 * Builds the tenant-aware worker callback shared by every host (long-running worker process,
 * serverless cron drain). It records the review run against the tenant repository, fences
 * persistence with the queue lease token, and acknowledges terminal outcomes.
 */
export function createPlatformReviewJobProcessor(
  options: PlatformReviewJobProcessorOptions
): (
  job: GitHubPullRequestReviewJob,
  context: GitHubReviewWorkerExecutionContext
) => Promise<PlatformReviewJobResult> {
  return async (job, context) => {
    const leaseToken = context.fencingToken;
    if (!leaseToken) throw new Error("Worker context is missing a fencing token.");
    const started = await options.platformStore.beginReviewRun(job, {
      workerId: options.workerId,
      leaseToken,
      leaseMs: options.leaseMs
    });
    if (started.kind === "unassigned") {
      throw new Error("Review job does not belong to an active tenant repository.");
    }
    if (started.kind === "completed" || started.kind === "already_running") {
      return { status: "ignored", reason: "already_processed", deliveryId: job.deliveryId };
    }
    const run = started.run;
    try {
      const result = await processGitHubPullRequestReviewJob({
        job,
        appId: options.appId,
        privateKey: options.privateKey,
        publisherLogin: options.publisherLogin,
        ...(options.maxFiles === undefined ? {} : { maxFiles: options.maxFiles }),
        ...(options.maxInlineComments === undefined ? {} : { maxInlineComments: options.maxInlineComments }),
        ...(options.checkPolicy === undefined ? {} : { checkPolicy: options.checkPolicy }),
        signal: context.signal,
        assertLease: async () => {
          await context.assertLease();
          if (!(await options.platformStore.assertReviewLease(run.runId, leaseToken))) {
            throw new Error("Review run lease was lost.");
          }
        },
        onReviewAnalyzed: async ({ result: reviewResult }) => {
          await options.platformStore.persistReviewAnalysis(run, leaseToken, reviewResult);
        },
        pool: options.pool,
        analyze: options.analyze
      });
      if (result.status === "completed") {
        const publication = result.publication as unknown as { status?: string; reviewId?: string | number; htmlUrl?: string } | undefined;
        const check = result.check as unknown as { status?: string; checkRunId?: string | number; conclusion?: string } | undefined;
        await options.platformStore.completeReviewRun(run.runId, leaseToken, {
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
      await options.platformStore.cancelReviewRun(run.runId, leaseToken, reason);
      return result;
    } catch (error) {
      await options.platformStore.failReviewRun(run.runId, leaseToken, safeGitHubReviewFailureCode(error)).catch(() => {});
      throw error;
    }
  };
}
