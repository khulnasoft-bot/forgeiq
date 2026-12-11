import type { GitChangeStatus, GitHubPullRequestFile, GitHubPullRequestSnapshot } from "@repo-intel/contracts";

interface GitHubFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type GitHubFetch = (url: string, init: {
  method: "GET";
  headers: Record<string, string>;
}) => Promise<GitHubFetchResponse>;

export interface FetchGitHubPullRequestOptions {
  owner: string;
  repository: string;
  pullNumber: number;
  token: string;
  apiBaseUrl?: string;
  maxFiles?: number;
  fetch?: GitHubFetch;
}

export class GitHubApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "GitHubApiError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function requiredString(value: unknown, field: string): string {
  const result = stringOrNull(value);
  if (result === null || result.length === 0) throw new Error(`GitHub API response is missing ${field}.`);
  return result;
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`GitHub API response has invalid ${field}.`);
  }
  return value;
}

function mapFileStatus(value: unknown): GitChangeStatus {
  switch (value) {
    case "added": return "added";
    case "modified": return "modified";
    case "removed": return "deleted";
    case "renamed": return "renamed";
    case "copied": return "copied";
    default: return "unknown";
  }
}

function normalizePullRequestFile(value: unknown): GitHubPullRequestFile {
  if (!isRecord(value)) throw new Error("GitHub API returned an invalid pull-request file entry.");
  return {
    path: requiredString(value.filename, "files[].filename"),
    previousPath: stringOrNull(value.previous_filename),
    status: mapFileStatus(value.status),
    additions: nonNegativeInteger(value.additions, "files[].additions"),
    deletions: nonNegativeInteger(value.deletions, "files[].deletions"),
    changes: nonNegativeInteger(value.changes, "files[].changes"),
    patch: stringOrNull(value.patch)
  };
}

async function parseJsonResponse(response: GitHubFetchResponse, endpoint: string): Promise<unknown> {
  if (!response.ok) {
    throw new GitHubApiError(`GitHub API request failed (${response.status}) for ${endpoint}.`, response.status);
  }
  return response.json();
}

function validateIdentifier(value: string, name: string): string {
  if (!/^[A-Za-z0-9_.-]+$/.test(value) || value === "." || value === "..") {
    throw new Error(`Invalid GitHub ${name}.`);
  }
  return value;
}

const defaultFetch: GitHubFetch = async (url, init) => globalThis.fetch(url, init);

/** Fetches a pull request and its file patches without cloning or executing repository code. */
export async function fetchGitHubPullRequest(
  options: FetchGitHubPullRequestOptions
): Promise<GitHubPullRequestSnapshot> {
  const owner = validateIdentifier(options.owner, "owner");
  const repository = validateIdentifier(options.repository, "repository");
  if (!Number.isSafeInteger(options.pullNumber) || options.pullNumber < 1) throw new Error("pullNumber must be a positive integer.");
  if (!options.token.trim()) throw new Error("A GitHub access token is required.");
  const maxFiles = options.maxFiles ?? 500;
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > 3_000) throw new Error("maxFiles must be between 1 and 3000.");

  const baseUrl = new URL(options.apiBaseUrl ?? "https://api.github.com/");
  if (baseUrl.protocol !== "https:" || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
    throw new Error("GitHub API base URL must use HTTPS and must not contain credentials, query parameters or a fragment.");
  }
  const apiBase = baseUrl.toString().replace(/\/$/, "");
  const fetchImpl = options.fetch ?? defaultFetch;
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${options.token}`,
    "X-GitHub-Api-Version": "2022-11-28"
  };
  const endpoint = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/pulls/${options.pullNumber}`;
  const pullResponse = await fetchImpl(endpoint, { method: "GET", headers });
  const pullData = await parseJsonResponse(pullResponse, endpoint);
  if (!isRecord(pullData) || !isRecord(pullData.base) || !isRecord(pullData.head) || !isRecord(pullData.user) || !isRecord(pullData.base.repo) || !isRecord(pullData.base.repo.owner)) {
    throw new Error("GitHub API returned an invalid pull-request response.");
  }

  const files: GitHubPullRequestFile[] = [];
  let filesTruncated = false;
  const pages = Math.ceil(maxFiles / 100);
  for (let page = 1; page <= pages && files.length < maxFiles; page += 1) {
    const filesEndpoint = `${endpoint}/files?per_page=100&page=${page}`;
    const filesResponse = await fetchImpl(filesEndpoint, { method: "GET", headers });
    const filesData = await parseJsonResponse(filesResponse, filesEndpoint);
    if (!Array.isArray(filesData)) throw new Error("GitHub API returned an invalid pull-request files response.");
    for (const file of filesData) {
      if (files.length >= maxFiles) {
        filesTruncated = true;
        break;
      }
      files.push(normalizePullRequestFile(file));
    }
    if (files.length >= maxFiles && filesData.length === 100) filesTruncated = true;
    if (filesData.length < 100) break;
  }

  const repositoryData = pullData.base.repo;
  const repositoryOwner = repositoryData.owner;
  if (!isRecord(repositoryOwner)) throw new Error("GitHub API response is missing base.repo.owner.");
  const state = pullData.state === "closed" ? "closed" : "open";
  return {
    provider: "github",
    repository: {
      owner: requiredString(repositoryOwner.login, "base.repo.owner.login"),
      name: requiredString(repositoryData.name, "base.repo.name"),
      fullName: requiredString(repositoryData.full_name, "base.repo.full_name"),
      htmlUrl: requiredString(repositoryData.html_url, "base.repo.html_url"),
      defaultBranch: stringOrNull(repositoryData.default_branch)
    },
    pullRequest: {
      number: nonNegativeInteger(pullData.number, "number"),
      title: requiredString(pullData.title, "title"),
      body: stringOrNull(pullData.body),
      state,
      draft: pullData.draft === true,
      htmlUrl: requiredString(pullData.html_url, "html_url"),
      author: requiredString(pullData.user.login, "user.login"),
      base: {
        ref: requiredString(pullData.base.ref, "base.ref"),
        sha: requiredString(pullData.base.sha, "base.sha")
      },
      head: {
        ref: requiredString(pullData.head.ref, "head.ref"),
        sha: requiredString(pullData.head.sha, "head.sha")
      }
    },
    files,
    filesTruncated
  };
}

export function renderGitHubPullRequestMarkdown(snapshot: GitHubPullRequestSnapshot): string {
  const lines = [
    `# ${snapshot.repository.fullName} #${snapshot.pullRequest.number}: ${snapshot.pullRequest.title}`,
    "",
    `- Author: ${snapshot.pullRequest.author}`,
    `- State: ${snapshot.pullRequest.state}${snapshot.pullRequest.draft ? " (draft)" : ""}`,
    `- Base: \`${snapshot.pullRequest.base.ref}\` (${snapshot.pullRequest.base.sha})`,
    `- Head: \`${snapshot.pullRequest.head.ref}\` (${snapshot.pullRequest.head.sha})`,
    `- Pull request: ${snapshot.pullRequest.htmlUrl}`,
    `- Files retrieved: ${snapshot.files.length}${snapshot.filesTruncated ? " (truncated at configured maximum)" : ""}`,
    "",
    "## Changed files",
    ""
  ];
  if (snapshot.files.length === 0) lines.push("No file changes were returned.", "");
  for (const file of snapshot.files) {
    lines.push(`### ${file.path}`, "", `- Status: ${file.status}`, `- Changes: +${file.additions} / -${file.deletions}`);
    if (file.previousPath) lines.push(`- Previous path: ${file.previousPath}`);
    if (file.patch) lines.push("", "```diff", file.patch, "```", "");
    else lines.push("- Patch: unavailable (GitHub may omit patches for binary or very large files).", "");
  }
  return `${lines.join("\n")}\n`;
}
