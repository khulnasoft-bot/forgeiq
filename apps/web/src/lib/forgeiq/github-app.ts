import { readFile } from "node:fs/promises";
import {
  GitHubApiError,
  createGitHubAppJwt,
  createGitHubInstallationToken,
} from "@forgeiq/github";
import { getGitHubApiBaseUrl } from "./config";
import { ForgeIQServiceError } from "./errors";

export interface GitHubAppCredentials {
  appId: string;
  privateKey: string;
  apiBaseUrl: string;
}

export interface GitHubInstallationApiRecord {
  id: number;
  account: { id: number; login: string; type: string } | null;
  repositorySelection: "all" | "selected";
  permissions: Record<string, unknown>;
  events: unknown[];
  suspendedAt: string | null;
  createdAt: string | null;
}

export interface GitHubRepositoryApiRecord {
  id: number;
  name: string;
  fullName: string;
  ownerLogin: string;
  private: boolean;
  defaultBranch: string;
  htmlUrl: string | null;
  language: string | null;
  archived: boolean;
  disabled: boolean;
}

export interface GitHubPullRequestApiRecord {
  number: number;
  title: string;
  body: string;
  authorLogin: string;
  authorAvatarUrl: string | null;
  state: "open" | "closed";
  draft: boolean;
  merged: boolean;
  headBranch: string;
  baseBranch: string;
  headSha: string;
  baseSha: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  commits: number;
  htmlUrl: string;
  labels: string[];
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
}

export interface GitHubPullRequestFileApiRecord {
  filename: string;
  previousFilename?: string;
  status: "added" | "modified" | "removed" | "renamed" | "copied" | "changed" | "unchanged";
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function hasGitHubAppCredentials(environment: NodeJS.ProcessEnv = process.env): boolean {
  const appId = environment.FORGEIQ_GITHUB_APP_ID?.trim();
  const key = environment.FORGEIQ_GITHUB_APP_PRIVATE_KEY?.trim();
  const keyFile = environment.FORGEIQ_GITHUB_APP_PRIVATE_KEY_FILE?.trim();
  return Boolean(appId && /^\d{1,20}$/.test(appId) && (key || keyFile));
}

export async function loadGitHubAppCredentials(environment: NodeJS.ProcessEnv = process.env): Promise<GitHubAppCredentials> {
  const appId = environment.FORGEIQ_GITHUB_APP_ID?.trim() || "";
  if (!/^\d{1,20}$/.test(appId)) {
    throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", "FORGEIQ_GITHUB_APP_ID is not configured.");
  }
  let privateKey = environment.FORGEIQ_GITHUB_APP_PRIVATE_KEY?.trim() || "";
  if (!privateKey) {
    const keyFile = environment.FORGEIQ_GITHUB_APP_PRIVATE_KEY_FILE?.trim();
    if (!keyFile) {
      throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", "GitHub App private key is not configured.");
    }
    try {
      privateKey = (await readFile(keyFile, "utf8")).trim();
    } catch {
      throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", "GitHub App private key file could not be read.");
    }
  }
  if (!privateKey.includes("PRIVATE KEY-----")) {
    throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", "GitHub App private key is invalid.");
  }
  return { appId, privateKey, apiBaseUrl: getGitHubApiBaseUrl(environment) };
}

interface CachedToken {
  token: string;
  expiresAtMs: number;
}

declare global {
   
  var __forgeiqInstallationTokens: Map<number, CachedToken> | undefined;
}

/** Returns a short-lived GitHub App installation token held only in process memory. */
export async function getInstallationAccessToken(githubInstallationId: number): Promise<string> {
  if (!Number.isSafeInteger(githubInstallationId) || githubInstallationId < 1) {
    throw new ForgeIQServiceError("INVALID_REQUEST", "Invalid GitHub installation id.");
  }
  const credentials = await loadGitHubAppCredentials();
  const cache = globalThis.__forgeiqInstallationTokens ?? new Map<number, CachedToken>();
  globalThis.__forgeiqInstallationTokens = cache;
  const cached = cache.get(githubInstallationId);
  if (cached && cached.expiresAtMs > Date.now() + 60_000) return cached.token;
  try {
    const token = await createGitHubInstallationToken({
      appId: credentials.appId,
      privateKey: credentials.privateKey,
      installationId: githubInstallationId,
      apiBaseUrl: `${credentials.apiBaseUrl}/`,
    });
    const expiresAtMs = Date.parse(token.expiresAt);
    cache.set(githubInstallationId, {
      token: token.token,
      expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : Date.now() + 5 * 60_000,
    });
    return token.token;
  } catch (error) {
    if (error instanceof Error) {
      throw new ForgeIQServiceError("GITHUB_API_ERROR", "GitHub rejected the installation token exchange.", {
        cause: error,
      });
    }
    throw new ForgeIQServiceError("GITHUB_API_ERROR", "GitHub rejected the installation token exchange.");
  }
}

async function githubGet(apiBaseUrl: string, path: string, authorization: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl}${path}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${authorization}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "forgeiq-web",
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new ForgeIQServiceError("SERVICE_UNAVAILABLE", "GitHub API is temporarily unreachable.");
  }
  if (!response.ok) {
    throw new ForgeIQServiceError("GITHUB_API_ERROR", `GitHub API request failed (HTTP ${response.status}).`, {
      details: { status: response.status },
    });
  }
  try {
    return await response.json();
  } catch {
    throw new ForgeIQServiceError("GITHUB_API_ERROR", "GitHub returned an invalid JSON response.");
  }
}

/** Fetches installation metadata using a short-lived App JWT (never persisted). */
export async function fetchGitHubInstallation(githubInstallationId: number): Promise<GitHubInstallationApiRecord> {
  if (!Number.isSafeInteger(githubInstallationId) || githubInstallationId < 1) {
    throw new ForgeIQServiceError("INVALID_REQUEST", "Invalid GitHub installation id.");
  }
  const credentials = await loadGitHubAppCredentials();
  let jwt: string;
  try {
    jwt = createGitHubAppJwt(credentials.appId, credentials.privateKey);
  } catch (error) {
    throw new ForgeIQServiceError("GITHUB_NOT_CONFIGURED", "GitHub App credentials are invalid.", { cause: error });
  }
  let payload: unknown;
  try {
    payload = await githubGet(credentials.apiBaseUrl, `/app/installations/${githubInstallationId}`, jwt);
  } catch (error) {
    if (error instanceof ForgeIQServiceError) {
      if (error.details?.status === 404) {
        throw new ForgeIQServiceError("NOT_FOUND", "GitHub installation was not found.");
      }
      throw error;
    }
    throw error;
  }
  const record = asRecord(payload);
  if (!record || typeof record.id !== "number" || record.id !== githubInstallationId) {
    throw new ForgeIQServiceError("GITHUB_API_ERROR", "GitHub returned an invalid installation record.");
  }
  const account = asRecord(record.account);
  const selection = record.repository_selection === "all" ? "all" : "selected";
  return {
    id: record.id,
    account: account && typeof account.id === "number" && typeof account.login === "string"
      ? { id: account.id, login: account.login, type: typeof account.type === "string" ? account.type : "Organization" }
      : null,
    repositorySelection: selection,
    permissions: asRecord(record.permissions) ?? {},
    events: Array.isArray(record.events) ? record.events : [],
    suspendedAt: text(record.suspended_at),
    createdAt: text(record.created_at),
  };
}

export async function listGitHubInstallationRepositories(githubInstallationId: number): Promise<GitHubRepositoryApiRecord[]> {
  const token = await getInstallationAccessToken(githubInstallationId);
  const apiBaseUrl = getGitHubApiBaseUrl();
  const output: GitHubRepositoryApiRecord[] = [];
  for (let page = 1; page <= 10; page += 1) {
    let payload: unknown;
    try {
      payload = await githubGet(apiBaseUrl, `/installation/repositories?per_page=100&page=${page}`, token);
    } catch (error) {
      if (error instanceof ForgeIQServiceError && error.details?.status === 404) {
        throw new ForgeIQServiceError("NOT_FOUND", "GitHub installation was not found or has been removed.");
      }
      throw error;
    }
    const record = asRecord(payload);
    const repositories = Array.isArray(record?.repositories) ? record.repositories : [];
    for (const raw of repositories) {
      const repo = asRecord(raw);
      if (!repo || typeof repo.id !== "number" || typeof repo.name !== "string" || typeof repo.full_name !== "string") continue;
      const owner = asRecord(repo.owner);
      output.push({
        id: repo.id,
        name: repo.name,
        fullName: repo.full_name,
        ownerLogin: owner && typeof owner.login === "string" ? owner.login : repo.full_name.split("/")[0] ?? "unknown",
        private: repo.private !== false,
        defaultBranch: typeof repo.default_branch === "string" ? repo.default_branch : "main",
        htmlUrl: text(repo.html_url),
        language: text(repo.language),
        archived: repo.archived === true,
        disabled: repo.disabled === true,
      });
    }
    if (repositories.length < 100) break;
  }
  return output;
}

export async function fetchGitHubPullRequestsForRepository(
  githubInstallationId: number,
  fullName: string
): Promise<GitHubPullRequestApiRecord[]> {
  const [owner, name] = fullName.split("/");
  if (!owner || !name) throw new ForgeIQServiceError("INVALID_REQUEST", "Repository full name is invalid.");
  const token = await getInstallationAccessToken(githubInstallationId);
  const apiBaseUrl = getGitHubApiBaseUrl();
  const payload = await githubGet(
    apiBaseUrl,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls?state=all&sort=updated&direction=desc&per_page=50`,
    token
  );
  if (!Array.isArray(payload)) throw new ForgeIQServiceError("GITHUB_API_ERROR", "GitHub returned an invalid pull request list.");
  const output: GitHubPullRequestApiRecord[] = [];
  for (const raw of payload) {
    const pr = asRecord(raw);
    if (!pr || typeof pr.number !== "number") continue;
    const user = asRecord(pr.user);
    const head = asRecord(pr.head);
    const base = asRecord(pr.base);
    const headSha = text(head?.sha);
    const baseSha = text(base?.sha);
    if (!headSha || !baseSha) continue;
    const labels = Array.isArray(pr.labels)
      ? pr.labels.map((label) => text(asRecord(label)?.name)).filter((label): label is string => Boolean(label)).slice(0, 30)
      : [];
    const merged = typeof pr.merged_at === "string";
    const draft = pr.draft === true;
    const state: "open" | "closed" = pr.state === "closed" ? "closed" : "open";
    output.push({
      number: pr.number,
      title: text(pr.title) ?? `Pull request #${pr.number}`,
      body: text(pr.body) ?? "",
      authorLogin: user && typeof user.login === "string" ? user.login : "unknown",
      authorAvatarUrl: user ? text(user.avatar_url) : null,
      state,
      draft,
      merged,
      headBranch: text(head?.ref) ?? "",
      baseBranch: text(base?.ref) ?? "main",
      headSha,
      baseSha,
      additions: num(pr.additions),
      deletions: num(pr.deletions),
      changedFiles: num(pr.changed_files),
      commits: num(pr.commits),
      htmlUrl: text(pr.html_url) ?? `https://github.com/${fullName}/pull/${pr.number}`,
      labels,
      createdAt: text(pr.created_at) ?? new Date().toISOString(),
      updatedAt: text(pr.updated_at) ?? new Date().toISOString(),
      mergedAt: text(pr.merged_at),
    });
  }
  return output;
}

export async function fetchGitHubPullRequestFiles(
  githubInstallationId: number,
  fullName: string,
  pullNumber: number
): Promise<GitHubPullRequestFileApiRecord[]> {
  const [owner, name] = fullName.split("/");
  if (!owner || !name) throw new ForgeIQServiceError("INVALID_REQUEST", "Repository full name is invalid.");
  if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) throw new ForgeIQServiceError("INVALID_REQUEST", "Invalid pull request number.");
  const token = await getInstallationAccessToken(githubInstallationId);
  const apiBaseUrl = getGitHubApiBaseUrl();
  const output: GitHubPullRequestFileApiRecord[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const payload = await githubGet(
      apiBaseUrl,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${pullNumber}/files?per_page=100&page=${page}`,
      token
    );
    if (!Array.isArray(payload)) throw new ForgeIQServiceError("GITHUB_API_ERROR", "GitHub returned an invalid pull request file list.");
    for (const raw of payload) {
      const file = asRecord(raw);
      if (!file || typeof file.filename !== "string") continue;
      const status = file.status === "added" || file.status === "modified" || file.status === "removed"
        || file.status === "renamed" || file.status === "copied" || file.status === "changed" || file.status === "unchanged"
        ? file.status
        : "modified";
      output.push({
        filename: file.filename,
        ...(typeof file.previous_filename === "string" ? { previousFilename: file.previous_filename } : {}),
        status,
        additions: num(file.additions),
        deletions: num(file.deletions),
        changes: num(file.changes),
        ...(typeof file.patch === "string" ? { patch: file.patch } : {}),
      });
    }
    if (payload.length < 100) break;
  }
  return output;
}

export { GitHubApiError };
