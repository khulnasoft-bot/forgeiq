import type { CodeReviewResult, ReviewFinding, GitHubPullRequestSnapshot } from "@forgeiq/contracts";

export interface GitHubReviewApiResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type GitHubReviewFetch = (url: string, init: {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
}) => Promise<GitHubReviewApiResponse>;

export type GitHubAutomatedReviewEvent = "COMMENT" | "REQUEST_CHANGES";

export interface GitHubReviewComment {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
}

export interface MapReviewFindingsOptions {
  maxComments?: number;
}

export interface PublishGitHubPullRequestReviewOptions {
  snapshot: GitHubPullRequestSnapshot;
  result: CodeReviewResult;
  token: string;
  /** GitHub login used by the ForgeIQ App when it submits reviews. */
  publisherLogin: string;
  apiBaseUrl?: string;
  fetch?: GitHubReviewFetch;
  /** Defaults to COMMENT. REQUEST_CHANGES must be explicitly selected by the host. */
  event?: GitHubAutomatedReviewEvent;
  maxInlineComments?: number;
}

export type PublishGitHubPullRequestReviewResult =
  | { status: "published"; reviewId: number | null; headSha: string; commentsPosted: number; findingsSkipped: number }
  | { status: "duplicate"; reviewId: number | null; headSha: string; commentsPosted: 0; findingsSkipped: number }
  | { status: "stale"; headSha: string; currentHeadSha: string }
  | { status: "published_stale"; reviewId: number | null; headSha: string; currentHeadSha: string; commentsPosted: number; findingsSkipped: number }
  | { status: "published_freshness_unknown"; reviewId: number | null; headSha: string; commentsPosted: number; findingsSkipped: number }
  | { status: "closed" | "draft"; headSha: string };

export class GitHubReviewPublishError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "GitHubReviewPublishError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new GitHubReviewPublishError("GitHub response is missing " + field + ".");
  }
  return value;
}

function validateIdentifier(value: string, label: string): string {
  if (!/^[A-Za-z0-9_.-]+$/.test(value) || value === "." || value === "..") {
    throw new Error("Invalid GitHub " + label + ".");
  }
  return value;
}

function validateApiBase(apiBaseUrl: string): string {
  const base = new URL(apiBaseUrl);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new Error("GitHub API base URL must use HTTPS and must not contain credentials, query parameters or a fragment.");
  }
  return base.toString().replace(/\/$/, "");
}

const defaultFetch: GitHubReviewFetch = async (url, init) => globalThis.fetch(url, init);

async function requestJson(
  fetchImpl: GitHubReviewFetch,
  url: string,
  token: string,
  method: "GET" | "POST",
  body?: unknown
): Promise<unknown> {
  const response = await fetchImpl(url, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + token,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body === undefined ? {} : { "Content-Type": "application/json" })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  if (!response.ok) {
    throw new GitHubReviewPublishError("GitHub review API request failed (" + response.status + ").", response.status);
  }
  return response.json();
}

function addedLinesFromPatch(patch: string | null): Set<number> {
  const added = new Set<number>();
  if (!patch) return added;
  let newLine: number | null = null;
  for (const line of patch.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (newLine === null || line.startsWith("\\ No newline")) continue;
    if (line.startsWith("---")) continue;
    if (line.startsWith("+")) {
      added.add(newLine);
      newLine += 1;
    } else if (line.startsWith("-")) {
      // Removed lines exist only on the LEFT side and cannot anchor a RIGHT-side comment.
    } else if (line.startsWith(" ")) {
      newLine += 1;
    }
  }
  return added;
}

function commentBody(finding: ReviewFinding): string {
  const title = finding.title.slice(0, 240);
  const message = finding.message.slice(0, 2_000);
  const recommendation = finding.recommendation.slice(0, 1_200);
  return [
    "**" + finding.severity.toUpperCase() + " · " + finding.category + " · " + Math.round(finding.confidence * 100) + "% confidence**",
    "",
    "**" + title + "**",
    "",
    message,
    "",
    recommendation ? "**Recommendation:** " + recommendation : "",
    "",
    "_Automated suggestion from ForgeIQ. Verify the behavior and run the relevant tests._"
  ].filter(Boolean).join("\n").slice(0, 5_000);
}

/**
 * Maps validated review findings to added lines in the PR diff.
 * Findings on deleted/context-only lines and files with unavailable patches are omitted.
 */
export function mapReviewFindingsToGitHubComments(
  snapshot: GitHubPullRequestSnapshot,
  result: CodeReviewResult,
  options: MapReviewFindingsOptions = {}
): { comments: GitHubReviewComment[]; findingsSkipped: number } {
  const maxComments = options.maxComments ?? 50;
  if (!Number.isSafeInteger(maxComments) || maxComments < 1 || maxComments > 100) {
    throw new Error("maxComments must be an integer between 1 and 100.");
  }
  const files = new Map<string, Set<number>>(
    snapshot.files.map((file) => [file.path, addedLinesFromPatch(file.patch)] as const)
  );
  const comments: GitHubReviewComment[] = [];
  const seen = new Set<string>();
  let findingsSkipped = 0;

  const findings = [...result.findings].sort((a, b) =>
    a.path.localeCompare(b.path) || a.startLine - b.startLine || a.ruleId.localeCompare(b.ruleId)
  );
  for (const finding of findings) {
    const addedLines = files.get(finding.path);
    const key = finding.path + ":" + finding.startLine;
    if (!addedLines || !addedLines.has(finding.startLine) || seen.has(key) || comments.length >= maxComments) {
      findingsSkipped += 1;
      continue;
    }
    seen.add(key);
    comments.push({
      path: finding.path,
      line: finding.startLine,
      side: "RIGHT",
      body: commentBody(finding)
    });
  }
  return { comments, findingsSkipped };
}

function reviewMarker(headSha: string): string {
  return "<!-- forgeiq:v0.2.2 head:" + headSha + " -->";
}

function reviewBody(snapshot: GitHubPullRequestSnapshot, result: CodeReviewResult, comments: GitHubReviewComment[]): string {
  const counts = result.summary.findingsBySeverity;
  return [
    reviewMarker(snapshot.pullRequest.head.sha),
    "## ForgeIQ automated code review",
    "",
    "Reviewed commit: [" + snapshot.pullRequest.head.sha.slice(0, 12) + "](" + snapshot.pullRequest.htmlUrl + ")",
    "",
    "- Files reviewed: **" + result.summary.filesReviewed + "**",
    "- Findings: **" + result.summary.findings + "** (critical " + counts.critical + ", high " + counts.high + ", medium " + counts.medium + ", low " + counts.low + ", info " + counts.info + ")",
    "- Inline comments: **" + comments.length + "**",
    "",
    "Inline comments are limited to validated findings on added lines in this pull request. Findings without a safe diff location are omitted from inline comments.",
    "",
    "_ForgeIQ suggestions are advisory. This review does not approve, merge, or modify the pull request._"
  ].join("\n").slice(0, 10_000);
}

async function currentPullRequest(
  fetchImpl: GitHubReviewFetch,
  endpoint: string,
  token: string
): Promise<{ headSha: string; state: string; draft: boolean }> {
  const payload = await requestJson(fetchImpl, endpoint, token, "GET");
  if (!isRecord(payload) || !isRecord(payload.head)) {
    throw new GitHubReviewPublishError("GitHub returned an invalid pull-request head response.");
  }
  return {
    headSha: requiredString(payload.head.sha, "pull_request.head.sha"),
    state: typeof payload.state === "string" ? payload.state : "unknown",
    draft: payload.draft === true
  };
}

async function hasExistingReview(
  fetchImpl: GitHubReviewFetch,
  endpoint: string,
  token: string,
  headSha: string,
  publisherLogin: string
): Promise<{ exists: boolean; reviewId: number | null }> {
  const payload = await requestJson(fetchImpl, endpoint + "/reviews?per_page=100&page=1", token, "GET");
  if (!Array.isArray(payload)) throw new GitHubReviewPublishError("GitHub returned an invalid pull-request reviews response.");
  const marker = reviewMarker(headSha);
  for (const item of payload) {
    if (!isRecord(item) || !isRecord(item.user) || typeof item.user.login !== "string"
      || item.user.login.toLowerCase() !== publisherLogin.toLowerCase()
      || typeof item.body !== "string" || item.commit_id !== headSha || !item.body.includes(marker)) continue;
    return {
      exists: true,
      reviewId: typeof item.id === "number" && Number.isSafeInteger(item.id) ? item.id : null
    };
  }
  return { exists: false, reviewId: null };
}

/**
 * Publishes one review for a specific PR head. It checks the live head before submission
 * and uses the configured publisher login, deterministic marker and commit SHA to avoid duplicate submissions.
 * The host remains responsible for webhook delivery persistence and queue idempotency.
 */
export async function publishGitHubPullRequestReview(
  options: PublishGitHubPullRequestReviewOptions
): Promise<PublishGitHubPullRequestReviewResult> {
  const { snapshot, result } = options;
  const owner = validateIdentifier(snapshot.repository.owner, "owner");
  const repository = validateIdentifier(snapshot.repository.name, "repository");
  if (!Number.isSafeInteger(snapshot.pullRequest.number) || snapshot.pullRequest.number < 1) {
    throw new Error("Pull request number must be a positive integer.");
  }
  if (typeof options.publisherLogin !== "string" || !/^[A-Za-z0-9-]{1,39}(?:\[bot\])?$/i.test(options.publisherLogin)) {
    throw new Error("A valid GitHub publisher login is required.");
  }
  if (!options.token.trim()) throw new Error("A GitHub access token is required.");
  if (snapshot.pullRequest.state !== "open") return { status: "closed", headSha: snapshot.pullRequest.head.sha };
  if (snapshot.pullRequest.draft) return { status: "draft", headSha: snapshot.pullRequest.head.sha };
  if (options.event === "REQUEST_CHANGES" && result.findings.length === 0) {
    throw new Error("REQUEST_CHANGES requires at least one validated finding.");
  }

  const maxInlineComments = options.maxInlineComments ?? 50;
  const mapped = mapReviewFindingsToGitHubComments(snapshot, result, { maxComments: maxInlineComments });
  if (options.event === "REQUEST_CHANGES" && mapped.comments.length === 0) {
    throw new Error("REQUEST_CHANGES requires at least one finding that can be anchored to an added line in the PR diff.");
  }
  const apiBase = validateApiBase(options.apiBaseUrl ?? "https://api.github.com/");
  const endpoint = apiBase + "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repository)
    + "/pulls/" + snapshot.pullRequest.number;
  const fetchImpl = options.fetch ?? defaultFetch;

  const before = await currentPullRequest(fetchImpl, endpoint, options.token);
  if (before.state !== "open") return { status: "closed", headSha: snapshot.pullRequest.head.sha };
  if (before.draft) return { status: "draft", headSha: snapshot.pullRequest.head.sha };
  if (before.headSha !== snapshot.pullRequest.head.sha) {
    return { status: "stale", headSha: snapshot.pullRequest.head.sha, currentHeadSha: before.headSha };
  }

  const existing = await hasExistingReview(fetchImpl, endpoint, options.token, snapshot.pullRequest.head.sha, options.publisherLogin);
  if (existing.exists) {
    return {
      status: "duplicate",
      reviewId: existing.reviewId,
      headSha: snapshot.pullRequest.head.sha,
      commentsPosted: 0,
      findingsSkipped: mapped.findingsSkipped
    };
  }

  // Recheck immediately before POST to avoid publishing results for an outdated webhook delivery.
  const latest = await currentPullRequest(fetchImpl, endpoint, options.token);
  if (latest.state !== "open") return { status: "closed", headSha: snapshot.pullRequest.head.sha };
  if (latest.draft) return { status: "draft", headSha: snapshot.pullRequest.head.sha };
  if (latest.headSha !== snapshot.pullRequest.head.sha) {
    return { status: "stale", headSha: snapshot.pullRequest.head.sha, currentHeadSha: latest.headSha };
  }

  const event = options.event ?? "COMMENT";
  const payload = await requestJson(fetchImpl, endpoint + "/reviews", options.token, "POST", {
    commit_id: snapshot.pullRequest.head.sha,
    body: reviewBody(snapshot, result, mapped.comments),
    event,
    comments: mapped.comments
  });
  const reviewId = isRecord(payload) && typeof payload.id === "number" && Number.isSafeInteger(payload.id) ? payload.id : null;

  // The review has been submitted. A failure to read the PR now must not erase that receipt.
  let after: { headSha: string; state: string; draft: boolean };
  try {
    after = await currentPullRequest(fetchImpl, endpoint, options.token);
  } catch {
    return {
      status: "published_freshness_unknown",
      reviewId,
      headSha: snapshot.pullRequest.head.sha,
      commentsPosted: mapped.comments.length,
      findingsSkipped: mapped.findingsSkipped
    };
  }
  if (after.headSha !== snapshot.pullRequest.head.sha) {
    return {
      status: "published_stale",
      reviewId,
      headSha: snapshot.pullRequest.head.sha,
      currentHeadSha: after.headSha,
      commentsPosted: mapped.comments.length,
      findingsSkipped: mapped.findingsSkipped
    };
  }
  return {
    status: "published",
    reviewId,
    headSha: snapshot.pullRequest.head.sha,
    commentsPosted: mapped.comments.length,
    findingsSkipped: mapped.findingsSkipped
  };
}
