import { createHmac } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  EnvironmentSecretManager,
  GITHUB_APP_SECRET_NAMES,
  createGitHubAppJwt,
  createGitHubInstallationToken,
  fetchGitHubPullRequest,
  publishGitHubPullRequestCheckRun,
  publishGitHubPullRequestReview
} from "../dist/index.js";

function env(...names) {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

if (env("FORGEIQ_GITHUB_ACCEPTANCE", "FORGEIQ_LIVE_GITHUB_SMOKE") !== "1") {
  throw new Error(
    "Live GitHub App acceptance is disabled. Set FORGEIQ_GITHUB_ACCEPTANCE=1 (or FORGEIQ_LIVE_GITHUB_SMOKE=1) to opt in."
  );
}

const account = env("FORGEIQ_ACCEPTANCE_ACCOUNT", "FORGEIQ_LIVE_GITHUB_ACCOUNT");
const owner = env("FORGEIQ_ACCEPTANCE_OWNER", "FORGEIQ_LIVE_GITHUB_OWNER");
const repository = env("FORGEIQ_ACCEPTANCE_REPOSITORY", "FORGEIQ_LIVE_GITHUB_REPOSITORY");
const pullNumber = Number(env("FORGEIQ_ACCEPTANCE_PULL_NUMBER", "FORGEIQ_LIVE_GITHUB_PULL_NUMBER"));
const installationId = Number(env("FORGEIQ_ACCEPTANCE_INSTALLATION_ID", "FORGEIQ_LIVE_GITHUB_INSTALLATION_ID"));
const publisherLogin = env("FORGEIQ_ACCEPTANCE_PUBLISHER_LOGIN", "FORGEIQ_LIVE_GITHUB_PUBLISHER_LOGIN");
const webhookUrl = env("FORGEIQ_ACCEPTANCE_WEBHOOK_URL", "FORGEIQ_LIVE_GITHUB_WEBHOOK_URL");
const checkPolicy = env("FORGEIQ_ACCEPTANCE_CHECK_POLICY", "FORGEIQ_LIVE_GITHUB_CHECK_POLICY")?.toLowerCase() ?? null;
const apiBaseUrl = env("FORGEIQ_GITHUB_API_BASE_URL", "FORGEIQ_ACCEPTANCE_API_BASE_URL");
const reportPath = env("FORGEIQ_ACCEPTANCE_REPORT", "FORGEIQ_LIVE_GITHUB_REPORT") ?? null;
const allowSuspended = env("FORGEIQ_ACCEPTANCE_ALLOW_SUSPENDED") === "1";

if (checkPolicy !== null && checkPolicy !== "advisory" && checkPolicy !== "blocking") {
  throw new Error("FORGEIQ_ACCEPTANCE_CHECK_POLICY must be advisory or blocking when set.");
}

if (!account) throw new Error("FORGEIQ_ACCEPTANCE_ACCOUNT is required and must name the approved disposable account.");
if (!/^[A-Za-z0-9_.-]+$/.test(owner ?? "") || owner === "." || owner === "..") throw new Error("FORGEIQ_ACCEPTANCE_OWNER is required.");
if (!/^[A-Za-z0-9_.-]+$/.test(repository ?? "") || repository === "." || repository === "..") throw new Error("FORGEIQ_ACCEPTANCE_REPOSITORY is required.");
if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) throw new Error("FORGEIQ_ACCEPTANCE_PULL_NUMBER must be a positive integer.");
if (!Number.isSafeInteger(installationId) || installationId < 1) throw new Error("FORGEIQ_ACCEPTANCE_INSTALLATION_ID must be a positive integer.");
if (!publisherLogin || !/^[A-Za-z0-9-]{1,39}(?:\[bot\])?$/i.test(publisherLogin)) {
  throw new Error("FORGEIQ_ACCEPTANCE_PUBLISHER_LOGIN must be the App bot login.");
}
if (!webhookUrl) throw new Error("FORGEIQ_ACCEPTANCE_WEBHOOK_URL is required for live webhook and duplicate-delivery acceptance.");
const webhookEndpoint = new URL(webhookUrl);
if (webhookEndpoint.protocol !== "https:" || webhookEndpoint.username || webhookEndpoint.password
  || webhookEndpoint.search || webhookEndpoint.hash) {
  throw new Error("FORGEIQ_ACCEPTANCE_WEBHOOK_URL must be an HTTPS URL without credentials, a query string or a fragment.");
}
const apiBase = (apiBaseUrl ?? "https://api.github.com/").replace(/\/$/, "");
const checks = [];
function record(name, evidence) {
  checks.push({ name, status: "passed", evidence });
}

async function githubGet(apiPath, bearer) {
  const response = await fetch(apiBase + apiPath, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + bearer,
      "X-GitHub-Api-Version": "2022-11-28"
    }
  });
  if (!response.ok) throw new Error(`GitHub API ${apiPath} returned HTTP ${response.status}.`);
  return response.json();
}

const secretManager = new EnvironmentSecretManager();
const appId = await secretManager.getSecret(GITHUB_APP_SECRET_NAMES.appId);
const privateKey = await secretManager.getSecret(GITHUB_APP_SECRET_NAMES.privateKey);
const webhookSecret = webhookUrl
  ? await secretManager.getSecret(GITHUB_APP_SECRET_NAMES.webhookSecret)
  : null;
const token = await createGitHubInstallationToken({
  appId,
  privateKey,
  installationId,
  ...(apiBaseUrl === undefined ? {} : { apiBaseUrl })
});
const requiredPermissions = [
  ["pull_requests", "write"],
  ["contents", "read"],
  ["metadata", "read"],
  ...(checkPolicy === null ? [] : [["checks", "write"]])
];
for (const [permission, requiredAccess] of requiredPermissions) {
  const actualAccess = token.permissions[permission];
  if (actualAccess !== requiredAccess) {
    throw new Error(`Live App installation permission ${permission}:${requiredAccess} is required; received ${actualAccess ?? "none"}.`);
  }
}
record("installation-token", `short-lived installation token issued with ${Object.keys(token.permissions).sort().join(",")}`);

// Installation lifecycle: account association, permissions, suspension and repository selection.
const installation = await githubGet(`/app/installations/${installationId}`, createGitHubAppJwt(appId, privateKey));
const installationAccount = installation?.account?.login;
if (typeof installationAccount !== "string" || installationAccount.toLowerCase() !== owner.toLowerCase()) {
  throw new Error("Installation account association does not match FORGEIQ_ACCEPTANCE_OWNER.");
}
if (!allowSuspended && installation?.suspended_at) {
  throw new Error("Installation is suspended; unsuspend it or set FORGEIQ_ACCEPTANCE_ALLOW_SUSPENDED=1 for a suspension check.");
}
for (const [permission, requiredAccess] of requiredPermissions) {
  const actualAccess = installation?.permissions?.[permission];
  if (actualAccess !== requiredAccess) {
    throw new Error(`Installation metadata permission ${permission}:${requiredAccess} is required; received ${actualAccess ?? "none"}.`);
  }
}
record(
  "installation-lifecycle",
  `account=${installationAccount} target=${installation?.target_type ?? "unknown"} selection=${installation?.repository_selection ?? "unknown"}`
);

const installationRepositories = await githubGet("/installation/repositories?per_page=100", token.token);
const repositoryAccessible = Array.isArray(installationRepositories?.repositories)
  && installationRepositories.repositories.some(
    (entry) => typeof entry?.full_name === "string" && entry.full_name.toLowerCase() === `${owner}/${repository}`.toLowerCase()
  );
if (!repositoryAccessible) {
  throw new Error("The disposable repository is not accessible to the installation (repository selection mismatch).");
}
record("repository-selection", `repository=${owner}/${repository} accessible to installation`);

const snapshot = await fetchGitHubPullRequest({
  owner,
  repository,
  pullNumber,
  token: token.token,
  ...(apiBaseUrl === undefined ? {} : { apiBaseUrl })
});
if (snapshot.pullRequest.state !== "open" || snapshot.pullRequest.draft) {
  throw new Error("Disposable pull request must be open and not a draft.");
}

function findFirstAddedLine(file) {
  if (!file.patch) return null;
  let newLine = null;
  for (const line of file.patch.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (newLine === null || line.startsWith("\\ No newline")) continue;
    if (line.startsWith("---")) continue;
    if (line.startsWith("+")) return { path: file.path, line: newLine };
    if (!line.startsWith("-")) newLine += 1;
  }
  return null;
}

const target = snapshot.files.map(findFirstAddedLine).find((entry) => entry !== null);
if (!target) throw new Error("Disposable pull request must change at least one added diff line.");

const deliveryId = env("FORGEIQ_ACCEPTANCE_DELIVERY_ID", "FORGEIQ_LIVE_GITHUB_DELIVERY_ID")
  ?? `forgeiq-live-${Date.now()}-${process.pid}`;
if (!/^[A-Za-z0-9-]{1,128}$/.test(deliveryId)) throw new Error("Live delivery ID is invalid.");
const payload = JSON.stringify({
  action: "opened",
  installation: { id: installationId },
  repository: {
    owner: { login: snapshot.repository.owner },
    name: snapshot.repository.name,
    full_name: snapshot.repository.fullName,
    html_url: snapshot.repository.htmlUrl
  },
  pull_request: {
    number: snapshot.pullRequest.number,
    title: snapshot.pullRequest.title,
    html_url: snapshot.pullRequest.htmlUrl,
    base: { sha: snapshot.pullRequest.base.sha },
    head: { sha: snapshot.pullRequest.head.sha },
    draft: snapshot.pullRequest.draft,
    user: { login: snapshot.pullRequest.author }
  }
});
if (webhookSecret === null) throw new Error("Webhook secret is required for live webhook acceptance.");
const signature = `sha256=${createHmac("sha256", webhookSecret).update(payload).digest("hex")}`;
let firstStatus = null;
let secondStatus = null;
for (let attempt = 1; attempt <= 2; attempt += 1) {
  const response = await fetch(webhookEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "pull_request",
      "X-GitHub-Delivery": deliveryId,
      "X-Hub-Signature-256": signature
    },
    body: payload
  });
  if (response.status !== 202) {
    throw new Error(`Webhook acceptance returned HTTP ${response.status}; expected 202.`);
  }
  const body = await response.json();
  if (attempt === 1) firstStatus = body?.status;
  if (attempt === 2) secondStatus = body?.status;
}
if (firstStatus !== "queued") throw new Error(`First webhook delivery returned status ${firstStatus}; expected queued.`);
if (secondStatus !== "duplicate") throw new Error(`Repeated webhook delivery returned status ${secondStatus}; expected duplicate.`);
process.stdout.write(`webhook=accepted delivery=${deliveryId} duplicate=deduplicated\n`);
record("webhook-duplicate-delivery", `delivery=${deliveryId} first=queued second=duplicate`);

const result = {
  schemaVersion: "0.2.4",
  generatedAt: new Date().toISOString(),
  repository: { root: "live-disposable", name: snapshot.repository.fullName },
  git: { base: snapshot.pullRequest.base.sha, head: snapshot.pullRequest.head.sha },
  summary: {
    filesReviewed: snapshot.files.length,
    filesSkipped: 0,
    findings: 1,
    findingsBySeverity: { critical: 0, high: 0, medium: 1, low: 0, info: 0 },
    staticFindings: 1,
    aiFindings: 0,
    changedFilesWithoutTestCandidates: 0
  },
  findings: [{
    id: "forgeiq-live-acceptance",
    fingerprint: `forgeiq-live-${snapshot.pullRequest.head.sha}-${target.path}-${target.line}`,
    ruleId: "live.acceptance.synthetic",
    title: "Live acceptance test finding",
    message: "Synthetic advisory finding used only to verify live GitHub App review publication.",
    severity: "medium",
    confidence: 1,
    category: "testing",
    path: target.path,
    startLine: target.line,
    endLine: target.line,
    evidence: "Synthetic fixture; no repository source or secret was included.",
    recommendation: "This finding is expected during the live acceptance test and may be dismissed.",
    source: "static"
  }],
  modelUsage: null,
  warnings: ["Synthetic live acceptance finding"]
};

const apiBaseOption = apiBaseUrl === undefined ? {} : { apiBaseUrl };
const publication = await publishGitHubPullRequestReview({
  snapshot,
  result,
  token: token.token,
  publisherLogin,
  ...apiBaseOption
});
const duplicate = await publishGitHubPullRequestReview({
  snapshot,
  result,
  token: token.token,
  publisherLogin,
  ...apiBaseOption
});

if (
  publication.status !== "published"
  && publication.status !== "published_freshness_unknown"
  && publication.status !== "duplicate"
) {
  throw new Error(`Live review publication returned unexpected status ${publication.status}.`);
}
if (publication.headSha !== snapshot.pullRequest.head.sha) {
  throw new Error("Published review was not bound to the fetched PR head SHA.");
}
if (duplicate.status !== "duplicate") {
  throw new Error(`Repeated live publication returned ${duplicate.status}; expected duplicate.`);
}
record(
  "review-publication",
  `head=${snapshot.pullRequest.head.sha.slice(0, 12)} status=${publication.status} comments=${publication.commentsPosted} duplicate=${duplicate.status}`
);

const staleSnapshot = {
  ...snapshot,
  pullRequest: { ...snapshot.pullRequest, head: { ...snapshot.pullRequest.head, sha: "0".repeat(40) } }
};
const stale = await publishGitHubPullRequestReview({
  snapshot: staleSnapshot,
  result,
  token: token.token,
  publisherLogin,
  ...apiBaseOption
});
if (stale.status !== "stale") throw new Error(`Stale live PR check returned ${stale.status}; expected stale.`);

const closedSnapshot = {
  ...snapshot,
  pullRequest: { ...snapshot.pullRequest, state: "closed" }
};
const closed = await publishGitHubPullRequestReview({
  snapshot: closedSnapshot,
  result,
  token: token.token,
  publisherLogin,
  ...apiBaseOption
});
if (closed.status !== "closed") throw new Error(`Closed live PR check returned ${closed.status}; expected closed.`);

const draftSnapshot = {
  ...snapshot,
  pullRequest: { ...snapshot.pullRequest, draft: true }
};
const draft = await publishGitHubPullRequestReview({
  snapshot: draftSnapshot,
  result,
  token: token.token,
  publisherLogin,
  ...apiBaseOption
});
if (draft.status !== "draft") throw new Error(`Draft live PR check returned ${draft.status}; expected draft.`);
record("stale-closed-draft-safety", `stale=${stale.status} closed=${closed.status} draft=${draft.status}`);

let checkSummary = "check=skipped";
if (checkPolicy !== null) {
  const checkOptions = {
    snapshot,
    result,
    deliveryId,
    token: token.token,
    policy: checkPolicy,
    ...apiBaseOption
  };
  const checkPublished = await publishGitHubPullRequestCheckRun(checkOptions);
  if (checkPublished.status !== "published" && checkPublished.status !== "updated" && checkPublished.status !== "duplicate") {
    throw new Error(`Live check-run publication returned ${checkPublished.status}; expected published, updated or duplicate.`);
  }
  if (checkPublished.headSha !== snapshot.pullRequest.head.sha) {
    throw new Error("Published check run was not bound to the fetched PR head SHA.");
  }
  const checkDuplicate = await publishGitHubPullRequestCheckRun(checkOptions);
  if (checkDuplicate.status !== "duplicate") {
    throw new Error(`Repeated live check-run publication returned ${checkDuplicate.status}; expected duplicate.`);
  }
  const checkStale = await publishGitHubPullRequestCheckRun({
    ...checkOptions,
    snapshot: staleSnapshot
  });
  if (checkStale.status !== "stale") {
    throw new Error(`Stale live check-run publication returned ${checkStale.status}; expected stale.`);
  }
  checkSummary = `check=${checkPublished.status} conclusion=${checkPublished.conclusion} duplicate=${checkDuplicate.status} stale=${checkStale.status}`;
  record(
    "check-run-publication",
    `head=${checkPublished.headSha.slice(0, 12)} policy=${checkPolicy} status=${checkPublished.status} conclusion=${checkPublished.conclusion} duplicate=${checkDuplicate.status} stale=${checkStale.status}`
  );
} else {
  checks.push({ name: "check-run-publication", status: "skipped", evidence: "FORGEIQ_ACCEPTANCE_CHECK_POLICY not set" });
}

process.stdout.write(
  `account=${account} repository=${snapshot.repository.fullName} pull_request=${snapshot.pullRequest.number} `
  + `head=${snapshot.pullRequest.head.sha.slice(0, 12)} publication=${publication.status} `
  + `comments=${publication.commentsPosted} duplicate=${duplicate.status} stale=${stale.status} `
  + `closed=${closed.status} draft=${draft.status} ${checkSummary}\n`
);
process.stdout.write(
  `permissions=${Object.entries(token.permissions).map(([name, access]) => `${name}:${access}`).sort().join(",") || "none-returned"}\n`
);

if (reportPath) {
  const report = {
    schemaVersion: "forgeiq.github-live-acceptance.v1",
    generatedAt: new Date().toISOString(),
    mode: "live",
    configuration: {
      account,
      owner,
      repository,
      installationId,
      pullNumber,
      checkPolicy
    },
    checks
  };
  const resolved = path.resolve(process.env.INIT_CWD ?? process.cwd(), reportPath);
  await mkdir(path.dirname(resolved), { recursive: true });
  await writeFile(resolved, JSON.stringify(report, null, 2) + "\n", "utf8");
  process.stdout.write(`report=${resolved}\n`);
}

process.stdout.write("LIVE ACCEPTANCE GITHUB CHECKS PASSED. Human reviewer approval is still required before recording acceptance.\n");
