# GitHub App Integration Contract

This document describes how a host service should use the `@forgeiq/github` package. ForgeIQ provides cryptographic and REST building blocks, a queue-worker orchestration runner and an optional PostgreSQL queue adapter; it does not ship a hosted webhook server or provision a database.

## App configuration

Create a GitHub App and configure a webhook secret. Grant only the repository permissions needed for the review workflow:

- Metadata: read.
- Contents: read.
- Pull requests: read, for PR metadata and file patches.
- Pull requests: write, for publishing review comments.
- Checks: write, only when the worker check-run policy (`FORGEIQ_WORKER_CHECK_POLICY`) is enabled.

Subscribe to the `pull_request` event. The review worker queues `opened`, `synchronize`, `reopened` and `ready_for_review`. Other actions are normalized but not queued by the default intake.

Store the App ID, private key and webhook secret in a secret manager. `@forgeiq/github` exposes `SecretManager`, `EnvironmentSecretManager` and `loadGitHubAppCredentials` for host integration. Use secret environment injection or mounted secret files; direct source configuration is not supported. Do not put these values in repository configuration, job payloads, index snapshots, logs or PR report output.

Secret access can be audited by supplying an `audit` callback to `EnvironmentSecretManager`. The callback receives only the secret name and an access result (`read`, `missing` or `error`), never the value. Route these events to the host policy/audit log.

## Credential rotation

Private-key rotation:

1. Generate a new GitHub App private key in GitHub and store it in the secret manager under a new version or staged name.
2. Update the hosted worker secret reference and verify secret access/audit events.
3. Perform a rolling deployment. The new process loads the new key; no source or queue job change is required.
4. Revoke the old key in GitHub only after old workers have drained and stopped.

Webhook-secret rotation:

1. Configure a new webhook secret in GitHub and stage the new value in the secret manager.
2. Update the hosted receiver secret reference and perform a rolling deployment.
3. Prefer a brief overlap window when the host supports it. Never include the old or new secret in webhook payloads or logs.
4. Complete the GitHub webhook configuration change, verify signed deliveries, then revoke the old secret from the manager.

Installation access tokens are created for individual jobs and remain only in process memory. They expire quickly and must not be persisted, logged or copied into queue payloads or reports.

## Webhook intake and durable delivery

1. Read the exact raw HTTP request body as bytes. Do not parse and re-serialize it before signature verification.
2. Read `x-hub-signature-256`, `x-github-event` and `x-github-delivery`.
3. Call `acceptGitHubPullRequestWebhook({ rawBody, signatureHeader, eventName, deliveryId, webhookSecret, enqueue })`.
4. The intake helper verifies the HMAC before parsing, normalizes the event, and passes only supported review actions to `enqueue`.
5. Implement `enqueue` using a durable unique constraint on the GitHub delivery ID. Prefer one database transaction that writes the inbox/deduplication row and an outbox job. Return `{ accepted: false }` for an already-recorded delivery.
6. Acknowledge the webhook only after the transaction has committed. If persistence fails, return a retryable HTTP error so GitHub can redeliver it.

The queue job stores the normalized event and delivery ID only. Do not put the App private key or installation token in the message. Apply migrations `001`, `002` and `003` in order, then pass `enqueue: (job) => queue.enqueue(job)` to the webhook intake helper. The adapter stores the delivery inbox row and job atomically.

## Worker integration

Use `runGitHubReviewWorkerOnce` as the durable queue consumer. It claims a fenced lease, heartbeats while the review runs, aborts work if ownership is lost, serializes by pull-request head, and acknowledges or retries with the fencing token from that specific claim:

```ts
import {
  processGitHubPullRequestReviewJob,
  runGitHubReviewWorkerOnce
} from "@forgeiq/github";

const run = await runGitHubReviewWorkerOnce({
  queue,
  workerId: process.env.WORKER_ID ?? "forgeiq-worker-1",
  leaseMs: 120_000,
  retryDelayMs: 30_000,
  process: (job, { signal, assertLease }) => processGitHubPullRequestReviewJob({
    job,
    appId: secrets.githubAppId,
    privateKey: secrets.githubAppPrivateKey,
    publisherLogin: secrets.githubAppLogin,
    signal,
    assertLease,
    analyze: async ({ snapshot, installationToken, signal }) => {
      // Check out snapshot.pullRequest.head.sha in a clean isolated workspace.
      // Build the repository index and change set, then run the normal ForgeIQ reviewer.
      // Never execute untrusted PR package lifecycle scripts during source inspection.
      // Honor `signal` so lease loss stops long-running work before publication.
      return runForgeIQReview({
        snapshot,
        installationToken,
        exactBaseSha: snapshot.pullRequest.base.sha,
        exactHeadSha: snapshot.pullRequest.head.sha,
        signal
      });
    }
  })
});
```

The runner returns `idle`, `completed` or `retried`. It does not acknowledge or retry after lease loss; the reclaimed job remains owned by the replacement worker.

Set `publisherLogin` to the GitHub bot login that appears as the author of ForgeIQ reviews. The publisher uses it with the head-SHA marker to distinguish its own previous reviews from reviews written by other users or Apps; it does not call `GET /user`.

The `analyze` callback is the host's integration point for isolated checkout and the existing reviewer. It must return a `CodeReviewResult` whose `git.base` and `git.head` exactly match the supplied snapshot. The worker rejects mismatched results before publishing. Installation tokens are short-lived and passed to the callback in memory; do not persist them to the queue.

If the host needs to construct credentials itself, `createGitHubInstallationToken` can be called directly and its token supplied only to the in-process checkout/review step. The worker uses this helper by default.

## Queue reliability contract

The `PostgresGitHubReviewQueue` adapter provides durable enqueue/deduplication, atomic row-lock claims with `SKIP LOCKED`, expiring leases, per-claim fencing tokens, heartbeats, per-head serialization, bounded retry, dead-letter listing and explicit replay. Apply its SQL migrations first. v0.2.4 runs real PostgreSQL 16 integration tests for concurrent claims, expired leases, same-head serialization, dead-letter replay and webhook-to-worker orchestration. The host is still responsible for worker polling/supervision and retry delay policy.

Use `runGitHubReviewWorkerOnce` for the worker loop. It heartbeats the fenced lease while processing, aborts the job signal if ownership is lost, and skips acknowledgement/retry for a reclaimed job. The `analyze` callback must observe the supplied `AbortSignal` for long-running work. The queue serializes processing and publication by repository/pull-request/head so distinct deliveries cannot publish duplicate reviews concurrently.

The host queue must provide:
- Durable enqueue with unique delivery IDs.
- Atomic claim/lease semantics so concurrent consumers do not process the same job simultaneously.
- Per-claim fencing tokens for every lease mutation.
- Heartbeats during processing with cancellation when ownership is lost.
- Per-pull-request-head serialization for processing and publication.
- Bounded retry with backoff for transient GitHub/network failures using only fixed failure codes.
- Dead-lettering and operator visibility after retry exhaustion.
- Acknowledgement of terminal outcomes: ignored, closed, draft, stale and truncated-file skip.
- No acknowledgement when the worker throws before completing; retry according to the queue policy.

The review publisher independently checks the current PR head before submitting, but host queue idempotency and per-head serialization remain mandatory for concurrent jobs and retries. If the review POST succeeds but the subsequent freshness read fails, the publisher returns `published_freshness_unknown` with the review ID rather than implying that submission failed.

## Security requirements

- Use a secret manager and rotate App private keys and webhook secrets.
- Enforce installation/repository tenant boundaries before processing.
- Keep App private keys and tokens out of logs and durable job payloads.
- Check out the exact head SHA in a disposable workspace. Never execute PR code to produce a static source index.
- Keep automated reviews advisory by default. ForgeIQ does not approve or merge PRs.

## Scope boundary

This package supplies the intake and worker orchestration logic plus an optional PostgreSQL inbox/queue adapter (`PostgresGitHubReviewQueue`) and its migrations. It does not provision the database, deploy the application, host an HTTP server, or supervise worker processes. Database provisioning and migrations, connection-pool sizing, an operational outbox/retention policy, the isolated checkout sandbox, observability stack and live GitHub App deployment remain host responsibilities. Hosts that use a different queue backend must implement the equivalent durable-intake and fenced-lease contract.

## Hosted webhook receiver

The `@forgeiq/webhook` app deploys the signed-HTTP receiver around the existing PostgreSQL queue:

```bash
FORGEIQ_POSTGRES_URL="postgresql://..." \
FORGEIQ_GITHUB_WEBHOOK_SECRET="<GitHub webhook secret>" \
pnpm --filter @forgeiq/webhook start
```

### Vercel deployment (`apps/web`)

The Next.js console in `apps/web` also hosts the GitHub App endpoints, so a single
Vercel project can serve the UI, the signed webhook receiver and the worker drain.
Set the Vercel project Root Directory to `apps/web` (Framework Preset: Next.js).

- `POST /api/github/webhooks` (alias `POST /webhooks/github`) — verifies
  `x-hub-signature-256`, persists the delivery, and schedules a bounded inline
  drain with `after()` so a queued review starts right away. Set
  `FORGEIQ_GITHUB_WORKER_INLINE=false` to disable the inline drain.
- `GET`/`POST /api/github/worker` — authenticates with `Authorization: Bearer
  $CRON_SECRET` (fails closed when unset), applies the queue migrations and runs
  one bounded worker drain. `apps/web/vercel.json` registers a daily cron sweep
  for retries because Vercel Hobby accounts allow only one cron run per day.

Per-minute retries need a Vercel Pro plan (set the cron schedule to
`* * * * *`), or an external scheduler that calls `/api/github/worker` with the
`CRON_SECRET` bearer token. Pending retries are always reclaimed by the next
drain after their lease expires.

## Live GitHub App acceptance

The live acceptance runner is fail-closed and opt-in. It requires an approved disposable repository,
an installed GitHub App, a deployed HTTPS webhook receiver, and explicit environment opt-in:

```bash
FORGEIQ_LIVE_GITHUB_SMOKE=1 \
FORGEIQ_LIVE_GITHUB_ACCOUNT="<approved-account-name>" \
FORGEIQ_LIVE_GITHUB_OWNER="<disposable-owner>" \
FORGEIQ_LIVE_GITHUB_REPOSITORY="<disposable-repository>" \
FORGEIQ_LIVE_GITHUB_PULL_NUMBER="123" \
FORGEIQ_LIVE_GITHUB_INSTALLATION_ID="456" \
FORGEIQ_LIVE_GITHUB_PUBLISHER_LOGIN="<app-slug>[bot]" \
FORGEIQ_GITHUB_APP_ID="<app-id>" \
FORGEIQ_GITHUB_APP_PRIVATE_KEY="<pem-private-key>" \
FORGEIQ_GITHUB_WEBHOOK_SECRET="<webhook-secret>" \
pnpm test:live:github
```

Private keys and secrets may instead be provided through the existing `_FILE` secret-manager
variables. The runner does not print token, key or webhook-secret values.

Set `FORGEIQ_LIVE_GITHUB_WEBHOOK_URL` to the deployed HTTPS `/webhooks/github` URL to exercise
signed webhook intake and duplicate delivery. The URL must not contain credentials, query
parameters or fragments. Set `FORGEIQ_LIVE_GITHUB_DELIVERY_ID` only when a stable, human-recorded
delivery ID is needed.

The disposable pull request must be open and non-draft, and must contain at least one added line.
The runner:

- exchanges the App JWT for a short-lived installation token;
- verifies `pull_requests:write`, `contents:read` and `metadata:read` installation permissions;
- fetches the live pull request and verifies the App installation's reported permissions;
- sends a signed webhook and repeats it with the same delivery ID;
- publishes one synthetic static finding at an added line and verifies its commit SHA;
- repeats review publication and verifies duplicate suppression;
- verifies stale-head, closed and draft behavior against deliberately constructed snapshots.

The synthetic review is real, advisory and publishable only by the configured bot. Remove or close
the disposable pull request after the human acceptance review. Record the delivery ID, pull-request
URL, reviewed head SHA, publication/duplicate/stale outcomes and reviewer identity in the
operator-controlled acceptance record, not in repository source or CI logs.

The receiver applies the queue and worker-heartbeat migrations at startup, reads the exact raw request body, verifies `x-hub-signature-256`, and exposes:

- `POST /webhooks/github` for GitHub pull-request deliveries.
- `GET /healthz` for platform health checks.
- `GET /readyz` for PostgreSQL readiness checks.
- `GET /metrics` for bearer-authenticated Prometheus queue, worker and webhook lifecycle metrics.
- `202` for queued and duplicate deliveries.
- `400` for malformed payloads.
- `401` for invalid signatures.
- `413` for bodies above `FORGEIQ_WEBHOOK_MAX_BODY_BYTES` (default 1 MiB).
- `503` with `Retry-After: 5` when PostgreSQL persistence fails.

For a platform-managed TLS deployment, terminate TLS at the platform load balancer and keep the container on HTTP. Render's `render.yaml` provisions the PostgreSQL database and HTTPS web service. Set `FORGEIQ_GITHUB_WEBHOOK_SECRET` as a secret in the Render dashboard before the first deployment.

Worker hosts should pass an observer to `runGitHubReviewWorkerOnce` and call that method on every
polling cycle; this updates the shared PostgreSQL worker liveness record and emits claim, heartbeat,
lease-loss, retry, dead-letter, review-outcome and acknowledgement observations. Export these fixed
events to the same metrics/log backend as the receiver. Lifecycle logs include delivery, installation,
repository and PR correlation only; never log webhook bodies, review/source content, credentials, or
exception messages. See `docs/PRODUCTION-OPERATIONS.md` for the dashboard and alert rules.

The app can also terminate TLS directly when both certificate files are available:

```bash
FORGEIQ_TLS_CERT_PATH=/run/secrets/tls.crt \
FORGEIQ_TLS_KEY_PATH=/run/secrets/tls.key \
pnpm --filter @forgeiq/webhook start
```
