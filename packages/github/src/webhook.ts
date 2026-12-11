import { createHmac, timingSafeEqual } from "node:crypto";

export type GitHubPullRequestAction =
  | "opened"
  | "synchronize"
  | "reopened"
  | "ready_for_review"
  | "edited"
  | "closed"
  | "converted_to_draft"
  | "unknown";

export interface GitHubPullRequestWebhookEvent {
  event: "pull_request";
  action: GitHubPullRequestAction;
  deliveryId: string | null;
  installationId: number | null;
  repository: {
    owner: string;
    name: string;
    fullName: string;
    htmlUrl: string;
  };
  pullRequest: {
    number: number;
    title: string;
    htmlUrl: string;
    baseSha: string;
    headSha: string;
    draft: boolean;
    author: string;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`Invalid GitHub webhook payload: ${field} is required.`);
  return value;
}

function requireNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid GitHub webhook payload: ${field} must be a non-negative integer.`);
  }
  return value;
}

const ACTIONS = new Set<GitHubPullRequestAction>([
  "opened", "synchronize", "reopened", "ready_for_review", "edited", "closed", "converted_to_draft"
]);

export function verifyGitHubWebhookSignature(
  rawBody: string | Uint8Array,
  signatureHeader: string | null | undefined,
  secret: string
): boolean {
  if (!signatureHeader || !/^sha256=[a-f0-9]{64}$/i.test(signatureHeader) || secret.length === 0) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const supplied = Buffer.from(signatureHeader.slice("sha256=".length), "hex");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function parseGitHubPullRequestWebhook(
  eventName: string,
  payload: unknown,
  deliveryId?: string | null
): GitHubPullRequestWebhookEvent {
  if (eventName !== "pull_request") throw new Error(`Unsupported GitHub webhook event: ${eventName}`);
  if (!isRecord(payload)) throw new Error("Invalid GitHub webhook payload: body must be an object.");

  const repository = payload.repository;
  const pullRequest = payload.pull_request;
  if (!isRecord(repository) || !isRecord(repository.owner) || !isRecord(pullRequest)) {
    throw new Error("Invalid GitHub webhook payload: repository and pull_request objects are required.");
  }
  const base = pullRequest.base;
  const head = pullRequest.head;
  const author = pullRequest.user;
  if (!isRecord(base) || !isRecord(head) || !isRecord(author)) {
    throw new Error("Invalid GitHub webhook payload: pull request base, head, and user objects are required.");
  }

  const installation = payload.installation;
  const installationId = isRecord(installation) && typeof installation.id === "number"
    ? requireNumber(installation.id, "installation.id")
    : null;
  const rawAction = typeof payload.action === "string" ? payload.action : "unknown";
  const action = ACTIONS.has(rawAction as GitHubPullRequestAction)
    ? rawAction as GitHubPullRequestAction
    : "unknown";

  return {
    event: "pull_request",
    action,
    deliveryId: deliveryId ?? null,
    installationId,
    repository: {
      owner: requireString(repository.owner.login, "repository.owner.login"),
      name: requireString(repository.name, "repository.name"),
      fullName: requireString(repository.full_name, "repository.full_name"),
      htmlUrl: requireString(repository.html_url, "repository.html_url")
    },
    pullRequest: {
      number: requireNumber(pullRequest.number, "pull_request.number"),
      title: requireString(pullRequest.title, "pull_request.title"),
      htmlUrl: requireString(pullRequest.html_url, "pull_request.html_url"),
      baseSha: requireString(base.sha, "pull_request.base.sha"),
      headSha: requireString(head.sha, "pull_request.head.sha"),
      draft: pullRequest.draft === true,
      author: requireString(author.login, "pull_request.user.login")
    }
  };
}
