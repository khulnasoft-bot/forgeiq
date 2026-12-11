# GitHub App Integration Contract

This document describes how a host service should use the `@forgeiq/github` package. v0.1.1 ships the cryptographic and REST building blocks; it does not ship a hosted webhook server.

## App configuration

Create a GitHub App and configure a webhook secret. Grant only the repository permissions needed for the initial workflow:

- Metadata: read.
- Contents: read.
- Pull requests: read.

Subscribe to the `pull_request` event. Start with `opened`, `synchronize`, `reopened` and `ready_for_review`; the normalizer also accepts edited/closed/draft lifecycle actions so the host can decide how to handle them.

Store the App ID, private key and webhook secret in a secret manager. Do not put these values in repository configuration, index snapshots, logs or PR report output.

## Request handling order

1. Read the exact raw HTTP request body as bytes.
2. Read `x-hub-signature-256`, `x-github-event` and `x-github-delivery`.
3. Call `verifyGitHubWebhookSignature(rawBody, signatureHeader, webhookSecret)` before JSON parsing. Reject invalid signatures.
4. Parse JSON and call `parseGitHubPullRequestWebhook(eventName, payload, deliveryId)`.
5. Reject or ignore actions that do not need a new analysis run. Use `deliveryId` as the idempotency key in a durable store.
6. Use the normalized `installationId` to request a short-lived token.
7. Queue the normalized event plus token reference/secure token material for a worker. Do not put long-lived private keys in queue messages.
8. In the worker, call `fetchGitHubPullRequest` with the short-lived token. Persist the snapshot keyed by repository identity, PR number and head SHA.
9. Before expensive work or publishing future comments, verify that the PR head SHA is still current so out-of-order webhook delivery cannot publish stale results.

## Example host-side flow

```ts
import {
  createGitHubInstallationToken,
  fetchGitHubPullRequest,
  parseGitHubPullRequestWebhook,
  verifyGitHubWebhookSignature
} from "@forgeiq/github";

// rawBody must be the exact bytes received by the HTTP server.
const signatureHeader = String(request.headers["x-hub-signature-256"] ?? "");
const eventName = String(request.headers["x-github-event"] ?? "");
const deliveryId = String(request.headers["x-github-delivery"] ?? "");
const valid = verifyGitHubWebhookSignature(
  rawBody,
  signatureHeader,
  secrets.githubWebhookSecret
);
if (!valid) throw new Error("Invalid GitHub webhook signature");

const event = parseGitHubPullRequestWebhook(
  eventName,
  JSON.parse(rawBody.toString("utf8")),
  deliveryId
);

if (event.installationId === null) throw new Error("Missing GitHub App installation");

const installation = await createGitHubInstallationToken({
  appId: secrets.githubAppId,
  privateKey: secrets.githubAppPrivateKey,
  installationId: event.installationId
});

const snapshot = await fetchGitHubPullRequest({
  owner: event.repository.owner,
  repository: event.repository.name,
  pullNumber: event.pullRequest.number,
  token: installation.token
});
```

The example intentionally leaves HTTP framework details, secret-manager APIs, durable queue calls and database persistence to the host application. Keep the installation token short-lived and in memory where possible; if a queue boundary requires it, use encrypted ephemeral secret storage rather than plain queue payloads.

## Required production hardening for v0.1.2

- HTTPS-only webhook receiver with raw-body support and request-size limits.
- Delivery ID uniqueness constraint and duplicate-delivery handling.
- Durable queue with retries, dead-letter handling and observability.
- Secure private-key storage, rotation and access audit.
- Per-installation/repository permission checks and tenant isolation.
- Rate-limit handling and bounded PR file pagination.
- Current-head-SHA check before storing final results or publishing comments.
- Integration tests for duplicate, stale, malformed, unauthorized and out-of-order events.


## Pull-request review publishing

The v0.2.2 publishing adapter is documented in [PR Review Automation](./PR-REVIEW-AUTOMATION.md). It supports evidence-validated inline comments on added diff lines, current-head checks, same-head duplicate suppression, and explicit COMMENT or REQUEST_CHANGES submission. It does not provide a hosted webhook receiver or durable worker.
