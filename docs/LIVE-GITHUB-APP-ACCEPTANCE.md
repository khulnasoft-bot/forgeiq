# GitHub App Acceptance (OPS-006)

OPS-006 has two layers that are reported separately:

| Layer | How it runs | Credentials | Current status |
| --- | --- | --- | --- |
| **MOCKED** end-to-end acceptance | `pnpm test` (`packages/github/src/acceptance.test.ts`) | none | Executed and passing in CI |
| **LIVE** GitHub App acceptance | `pnpm test:live:github` (opt-in) | disposable App installation + HTTPS webhook receiver | **NOT EXECUTED** — no approved disposable account, App installation or receiver |

## Mocked acceptance coverage

`packages/github/src/acceptance.test.ts` runs the real webhook intake, worker, runner,
review publisher and check-run publisher against a deterministic in-process GitHub API
fake, an in-memory queue with lease/fencing semantics, and a generated RSA App key
(real RS256 JWT path, fake HTTP transport).

Covered:

- Installation lifecycle payload parsing (`created`, `suspended`, `unsuspended`, `deleted`,
  `new_permissions_accepted`, repository `added`/`removed`, account and permission fields).
- Signed `pull_request` webhook intake; invalid signature and malformed JSON rejected before enqueue.
- Duplicate delivery deduplication (one queued job per delivery ID).
- Worker claim → lease heartbeat → PR fetch → analysis → `onReviewAnalyzed` persistence hook →
  inline review comment on the exact added line → advisory check run on the exact head SHA → ack.
- Installation token is minted at processing time and never persisted in the queue payload.
- Repeated delivery for an already reviewed head does not publish a second review.
- Stale head, closed PR and draft PR are skipped before analysis and publication.
- Two workers racing for one job: exactly one processes it.
- Lease loss mid-analysis: processing aborts, nothing is published, the stale worker neither
  acknowledges nor retries, and its fencing token is rejected.
- Expired lease recovery: a replacement worker reclaims the job with a new fencing token and
  completes it; the crashed worker's stale acknowledgement is rejected.
- Processing failure retries the queued job with a fixed failure code.

Not covered by the mocked layer (requires PostgreSQL): real row-level locking, migration
ordering and restart recovery. Those are covered by
`packages/github/src/queue.postgres.integration.test.ts` (runs in CI on PostgreSQL 16 and 17).

## Live acceptance safety

Run this checklist only in an approved disposable repository. Do not use a repository
containing real secrets or source that may not be posted to GitHub.

### Configuration

1. Create or select a disposable GitHub App and install it only on the disposable repository.
2. Use the minimum permissions:
   - Pull requests: Read and write.
   - Contents: Read-only.
   - Metadata: Read-only.
   - Checks: Read and write (only when verifying check-run publication).
3. Subscribe to `pull_request`.
4. Configure the HTTPS webhook receiver and a separate webhook secret.
5. Provision a disposable PostgreSQL queue and apply migrations `001` through `007`.
6. Deploy a worker that uses the App credentials and calls `runGitHubReviewWorkerOnce`.

### Environment

```bash
# Explicit opt-in — the runner refuses to run without this.
FORGEIQ_GITHUB_ACCEPTANCE=1

# Disposable target configuration.
FORGEIQ_ACCEPTANCE_INSTALLATION_ID="12345678"
FORGEIQ_ACCEPTANCE_OWNER="org-or-user"
FORGEIQ_ACCEPTANCE_REPOSITORY="disposable-repo"
FORGEIQ_ACCEPTANCE_PULL_NUMBER="1"
FORGEIQ_ACCEPTANCE_ACCOUNT="approved-account-name"
FORGEIQ_ACCEPTANCE_PUBLISHER_LOGIN="forgeiq[bot]"
FORGEIQ_ACCEPTANCE_WEBHOOK_URL="https://receiver.example.com/webhooks/github"

# Optional:
# FORGEIQ_ACCEPTANCE_DELIVERY_ID="forgeiq-acceptance-1"
# FORGEIQ_ACCEPTANCE_CHECK_POLICY="advisory"       # also verifies check runs; needs checks:write
# FORGEIQ_ACCEPTANCE_ALLOW_SUSPENDED=1             # only when explicitly checking a suspended install
# FORGEIQ_ACCEPTANCE_REPORT="artifacts/live-github-acceptance.json"
# FORGEIQ_GITHUB_API_BASE_URL="https://api.github.com/"   # GitHub Enterprise Server only

# App credentials resolve through EnvironmentSecretManager (supports _FILE mounts):
# FORGEIQ_GITHUB_APP_ID="123456"
# FORGEIQ_GITHUB_APP_PRIVATE_KEY="-----BEGIN ...-----"
# FORGEIQ_GITHUB_WEBHOOK_SECRET="webhook-secret"
```

The legacy `FORGEIQ_LIVE_GITHUB_SMOKE` / `FORGEIQ_LIVE_GITHUB_*` names are still accepted
as aliases. Never commit credentials; supply them through a secret manager.

### Execution

1. Open a non-draft disposable pull request with a known synthetic added line.
2. Execute `pnpm test:live:github` with the environment above.
3. Set `FORGEIQ_ACCEPTANCE_REPORT` to write a sanitized JSON report of passed checks
   (no tokens, keys, webhook bodies or repository source).
4. Redeliver the same delivery ID and confirm the webhook remains `202`/deduplicated.
5. Confirm the queue depth, claim and worker outcome from PostgreSQL or operator metrics.
6. Confirm the review commit is the PR head SHA and the inline comment is on an added line.
7. Repeat the runner and confirm the existing head-marker review prevents a duplicate review.
8. Confirm stale, closed and draft jobs are skipped or rejected according to the queue and publisher
   outcomes.
9. Set `FORGEIQ_ACCEPTANCE_CHECK_POLICY=advisory` (or `blocking`) to verify check-run publication,
   duplicate suppression and stale-head rejection.
10. If AI review is in scope, run the separately approved live-provider gate with a redacted fixture.
11. Have a human reviewer inspect the synthetic findings and record approval.

### Cleanup

The live runner is intentionally non-destructive: it creates **no branches and no pull
requests** and never merges anything. It only publishes one review comment and (when
enabled) one advisory check run on the disposable PR. To clean up the disposable target,
close the PR, delete any test branches created by the worker's own deployment, and uninstall
the App from the disposable repository. Do not delete evidence required for the acceptance
record before a reviewer signs off.

## Acceptance record

Do not record credentials, private keys, installation tokens, webhook bodies or repository source.

| Check | Evidence |
| --- | --- |
| App account and installation | **Blocked** - no approved disposable account or installation credentials were supplied. |
| Installation lifecycle (account, permissions, suspension, repo selection) | **Blocked** - runner verifies these live via `GET /app/installations/{id}` and `GET /installation/repositories`; not executed. |
| Webhook durable enqueue | **Blocked** - no deployed HTTPS receiver or disposable delivery was available. |
| Worker claim and process | **Blocked** - no disposable PostgreSQL worker deployment was available for operator observation. |
| Exact-head publication | **Blocked** - no disposable pull request or human-reviewed review was available. |
| Added-line inline comment | **Blocked** - no synthetic pull request line or human review was available. |
| Duplicate delivery suppression | **Blocked** - no live repeated delivery ID was executed. |
| Stale/closed/draft safety | **Blocked** - the live runner has checks for these outcomes, but no live disposable PR was available to exercise them. |
| Check-run publication | **Blocked** - `FORGEIQ_ACCEPTANCE_CHECK_POLICY` support exists in the live runner but no live disposable PR or `checks:write` installation was available. |
| Worker lease recovery / duplicate claim | **Mocked only** - covered by `acceptance.test.ts`; live PostgreSQL recovery covered by the PostgreSQL integration suite. |
| Human review | **Blocked** - reviewer identity and approval/dismissal are pending external execution. |
| AI opt-in (if applicable) | **Not applicable** - no live AI provider review is required for the synthetic static finding. |

This record is intentionally not marked passed. Do not convert it to passed unless each live
check has real, sanitized evidence and a named human reviewer has approved the synthetic result.
MOCKED coverage does not substitute for LIVE acceptance.
