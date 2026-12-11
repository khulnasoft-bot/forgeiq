import test from "node:test";
import assert from "node:assert/strict";
import { fetchGitHubPullRequest, GitHubApiError, type GitHubFetch } from "./pull-request.js";

const pullRequestResponse = {
  number: 7,
  title: "Improve login flow",
  body: "Adds session validation",
  state: "open",
  draft: false,
  html_url: "https://github.com/acme/sample/pull/7",
  user: { login: "developer" },
  base: {
    ref: "main",
    sha: "base-sha",
    repo: {
      name: "sample",
      full_name: "acme/sample",
      html_url: "https://github.com/acme/sample",
      default_branch: "main",
      owner: { login: "acme" }
    }
  },
  head: { ref: "feature/login", sha: "head-sha" }
};

test("fetches pull request metadata and normalized patches through injected HTTP", async () => {
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const fakeFetch: GitHubFetch = async (url, init) => {
    requests.push({ url, headers: init.headers });
    return {
      ok: true,
      status: 200,
      json: async () => url.includes("/files?") ? [{
        filename: "src/auth.ts",
        status: "modified",
        additions: 3,
        deletions: 1,
        changes: 4,
        patch: "@@ -1 +1,3 @@"
      }] : pullRequestResponse
    };
  };

  const snapshot = await fetchGitHubPullRequest({
    owner: "acme",
    repository: "sample",
    pullNumber: 7,
    token: "test-token",
    apiBaseUrl: "https://api.example.test",
    fetch: fakeFetch
  });

  assert.equal(snapshot.repository.fullName, "acme/sample");
  assert.equal(snapshot.pullRequest.head.sha, "head-sha");
  assert.equal(snapshot.files[0]?.path, "src/auth.ts");
  assert.equal(snapshot.files[0]?.status, "modified");
  assert.equal(snapshot.files[0]?.patch, "@@ -1 +1,3 @@");
  assert.equal(snapshot.filesTruncated, false);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.headers.Authorization, "Bearer test-token");
});

test("surfaces GitHub API errors and rejects unsafe inputs", async () => {
  const failedFetch: GitHubFetch = async () => ({ ok: false, status: 403, json: async () => ({}) });
  await assert.rejects(
    fetchGitHubPullRequest({ owner: "acme", repository: "sample", pullNumber: 7, token: "t", fetch: failedFetch }),
    (error: unknown) => error instanceof GitHubApiError && error.status === 403
  );
  await assert.rejects(fetchGitHubPullRequest({ owner: "../escape", repository: "sample", pullNumber: 7, token: "t" }), /invalid github owner/i);
  await assert.rejects(fetchGitHubPullRequest({ owner: "acme", repository: "sample", pullNumber: 7, token: "t", apiBaseUrl: "http://localhost" }), /https/i);
});
