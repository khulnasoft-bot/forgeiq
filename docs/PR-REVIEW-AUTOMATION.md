# ForgeIQ v0.2.2 — GitHub Pull Request Review Automation

**Milestone status:** in progress  
**Implementation branch:** `feat/v0.2.2-pr-review-automation`

## Goal

Turn ForgeIQ's existing GitHub App authentication, webhook normalization, pull-request patch ingestion and evidence-validated reviewer into a safe PR feedback workflow.

The implementation now includes:
- A review publisher that ties feedback to a specific PR head SHA and maps inline comments only to added diff lines.
- A signature-verified webhook intake that normalizes actionable events and hands them to a host-owned durable queue using the GitHub delivery ID as the idempotency key.
- A queue-worker orchestration function that obtains a short-lived installation token, retrieves the current PR snapshot, rejects stale or incomplete snapshots, invokes an isolated analyzer callback, verifies the analyzed base/head SHAs, and publishes the review.

This is a reusable library worker contract, not a hosted webhook service or a bundled database/queue implementation.

## End-to-end flow

1. The HTTP host reads the exact raw request bytes and verifies `x-hub-signature-256` before parsing JSON.
2. `acceptGitHubPullRequestWebhook` normalizes `pull_request` events. It enqueues only `opened`, `synchronize`, `reopened`, and `ready_for_review`.
3. The host's `enqueue` adapter must durably record the delivery and queue item with a unique constraint on `deliveryId`. Prefer a transactional inbox/outbox write. A duplicate delivery is acknowledged without creating a second job.
4. A durable worker claims the job under a lease. It calls `processGitHubPullRequestReviewJob`; the job itself contains no App private key or installation token.
5. The worker exchanges the App JWT for a short-lived installation token and fetches the PR snapshot and file patches.
6. It exits without analysis if the PR is closed/draft, the event's base/head SHA is stale, or GitHub truncated the changed-file list.
7. The injected `analyze` callback must check out the exact snapshot head SHA in an isolated workspace, avoid executing untrusted PR code, and return a `CodeReviewResult` whose base/head SHAs match the snapshot.
8. The publisher rechecks the live PR head, suppresses a previously published same-head review marker, and submits one review. The default event is `COMMENT`.

## Webhook intake API

`acceptGitHubPullRequestWebhook({ rawBody, signatureHeader, eventName, deliveryId, webhookSecret, enqueue })`

- `rawBody` must be the exact request bytes (or exact UTF-8 text) used to calculate GitHub's HMAC.
- The signature is verified before JSON parsing. Invalid signatures, malformed JSON, missing delivery IDs and missing App installation IDs are rejected and never enqueued.
- Only `opened`, `synchronize`, `reopened` and `ready_for_review` create jobs. Other pull-request lifecycle actions are returned as `ignored`.
- The queue adapter returns `{ accepted: true }` for a new durable job and `{ accepted: false }` when the unique delivery ID already exists.
- If persistence fails, the error is propagated so the HTTP host can return a retryable response rather than acknowledge a lost delivery.

The intake function does not implement a database. Production storage must make delivery deduplication durable across restarts and concurrent webhook requests.

## Worker API

`processGitHubPullRequestReviewJob({ job, appId, privateKey, publisherLogin, analyze, ... })`

- `publisherLogin` is required and is forwarded to the publisher so it can recognize reviews authored by the configured ForgeIQ App account.
- Credentials stay in the worker process. The normalized job stores only the delivery/event metadata.
- `analyze({ snapshot, installationToken, tokenExpiresAt })` is injected by the host so it can use its isolated checkout and existing ForgeIQ review pipeline.
- The worker fails closed if the analysis reports a different base or head SHA, if the PR snapshot belongs to a different repository/PR, or if the file list is truncated.
- `stale`, `closed`, `draft`, and `skipped` outcomes are terminal for that delivery; the host should acknowledge them. Exceptions should be retried according to the host's bounded retry policy.
- The worker does not persist job state, lease queue items, retry requests, or dead-letter jobs. The host queue owns those responsibilities.

## Publishing API

`publishGitHubPullRequestReview({ snapshot, result, token, publisherLogin, fetch, event, maxInlineComments })`

- `publisherLogin` is required and must be the GitHub login used by the installed ForgeIQ App (for example, an App bot login ending in `[bot]`). Duplicate suppression matches that login, the review marker and the exact head SHA; no `GET /user` request is made.
- `event` defaults to `COMMENT`. `REQUEST_CHANGES` requires explicit host configuration and at least one validated finding.
- There is deliberately no `APPROVE` event. ForgeIQ does not automatically approve or merge pull requests.
- Inline comments use GitHub's `line` and `side: RIGHT` fields. The deprecated diff `position` field is not used.
- Only findings on added lines with an available PR patch are eligible for inline comments. Findings on deleted/context-only lines, binary files, oversized files without a patch, duplicate locations, or findings beyond the configured limit are counted as skipped.
- Inline comment bodies contain the finding title, message and recommendation, but do not copy source evidence into GitHub comments.
- A deterministic marker `<!-- forgeiq:v0.2.2 head:<sha> -->` plus the host-supplied publisher login prevents another publisher call from posting the same ForgeIQ review for that SHA when it appears in the first page of PR reviews. Reviews by other users or Apps do not suppress ForgeIQ. Host-side durable delivery and job idempotency are still required for concurrent workers and reliable retries.
- Once GitHub accepts the review POST, the publisher preserves its review ID if the final PR-head read fails and returns `published_freshness_unknown`. If the read succeeds and detects a changed head, it returns `published_stale`.

## GitHub App permissions

The host needs:
- Metadata: read.
- Contents: read, for fetching/checking out reviewed source.
- Pull requests: read, for webhook processing and PR snapshot retrieval.
- Pull requests: write, to submit PR reviews and inline comments.

Subscribe to `pull_request` actions `opened`, `synchronize`, `reopened`, and `ready_for_review`. Keep webhook secrets, App private keys and installation tokens out of source code, logs, review bodies and queue payloads.

## Host deployment requirements

- HTTPS webhook endpoint, raw-body support and request-size limits.
- Durable unique delivery-ID constraint plus transactional inbox/outbox or equivalent.
- At-least-once durable queue with atomic claims/leases, bounded retries, jittered backoff and dead-letter handling.
- Acknowledge terminal worker outcomes; retry transient network, rate-limit and server failures.
- Secure private-key storage, rotation and access audit.
- Per-installation/repository permission checks and tenant isolation.
- Isolated exact-commit checkout; never execute untrusted PR lifecycle scripts merely to inspect source.
- Observability keyed by delivery ID, installation ID, repository and PR number; never log tokens or private keys.
- A disposable-repository integration test using minimum GitHub App permissions and a human review of the published feedback.

## Verification plan

- Unit tests for signature validation, malformed requests, actionable filtering and duplicate delivery handoff.
- Worker tests for successful orchestration, stale-head suppression, incomplete snapshots, SHA mismatch rejection and delivery identity validation.
- Publisher tests for diff line mapping, comment limits, duplicate review suppression, draft/closed handling and head changes during submission.
- TypeScript project-reference build and full workspace test suite.
