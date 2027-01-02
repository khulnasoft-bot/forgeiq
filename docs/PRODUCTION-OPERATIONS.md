# Production PostgreSQL and Queue Operations

ForgeIQ's production queue is PostgreSQL 16 or newer. The hosted receiver runs both migrations inside one advisory-lock-protected transaction before accepting traffic.

## Provisioning

Create a private PostgreSQL database with:

- PostgreSQL 16 or newer.
- Automated daily physical backups with point-in-time recovery.
- TLS enabled for application connections.
- A dedicated least-privilege application role with `CONNECT`, table `SELECT/INSERT/UPDATE/DELETE`, and `USAGE/SELECT` for the identity sequence.
- Database, pool and migration credentials injected through the secret manager; never in queue payloads or source.

For Render, `render.yaml` provisions `forgeiq-postgres` and the `forgeiq-github-webhook` service. Configure `FORGEIQ_GITHUB_WEBHOOK_SECRET` in the Render dashboard as a secret environment variable before deploying. When review workers are deployed, configure `FORGEIQ_GITHUB_APP_ID` and `FORGEIQ_GITHUB_APP_PRIVATE_KEY` through the same secret-policy mechanism. The database and service pool settings are deliberately configurable through environment variables.

The webhook and worker process must load credentials through `SecretManager` implementations from `@forgeiq/github`. `EnvironmentSecretManager` supports both secret environment variables and mounted secret files by appending `_FILE` to a secret name, for example `FORGEIQ_GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/github-app-private-key`. Direct environment variables are suitable only for host environments that provision them from a secret manager; source files and repository configuration must never contain credential values.

## Worker deployment

Deploy the separate `forgeiq-github-review-worker` Render worker from `apps/worker/Dockerfile`. The worker requires:

| Variable | Required | Default | Purpose |
|---|---:|---:|---|
| `FORGEIQ_POSTGRES_URL` | yes | none | PostgreSQL queue connection |
| `FORGEIQ_GITHUB_APP_ID` | yes | none | Numeric GitHub App ID |
| `FORGEIQ_GITHUB_APP_PRIVATE_KEY` | yes | none | GitHub App PEM private key |
| `FORGEIQ_GITHUB_APP_PUBLISHER_LOGIN` | yes | none | App bot login, such as `forgeiq[bot]` |
| `FORGEIQ_WORKER_LEASE_MS` | no | `120000` | Durable claim lease |
| `FORGEIQ_WORKER_HEARTBEAT_MS` | no | lease / 3, minimum 1000 | In-process lease heartbeat cadence |
| `FORGEIQ_WORKER_POLL_INTERVAL_MS` | no | `1000` | Delay after an idle or completed claim |
| `FORGEIQ_WORKER_RETRY_DELAY_MS` | no | `5000` | Delay passed to queue retries |
| `FORGEIQ_WORKER_MAX_ATTEMPTS` | no | `5` | Maximum worker claim attempts |
| `FORGEIQ_WORKER_MAX_FILES` | no | `10000` | Maximum pull-request files fetched for review |
| `FORGEIQ_WORKER_MAX_INLINE_COMMENTS` | no | `50` | Maximum inline review comments |
| `FORGEIQ_WORKER_CHECKOUT_TIMEOUT_MS` | no | `120000` | Isolated checkout timeout |
| `FORGEIQ_WORKER_CHECK_POLICY` | no | disabled | `advisory` or `blocking`; publishes a "ForgeIQ review" check run on the exact PR head |
| `FORGEIQ_WORKER_CHECK_BLOCKING_SEVERITY` | no | `high` | Minimum severity that fails a blocking check; requires `blocking` policy |
| `FORGEIQ_WORKER_ID` | no | generated UUID | Stable or instance-specific worker identity |

Each secret may also be supplied as a mounted file with an environment variable ending in `_FILE`.

Check runs are disabled unless `FORGEIQ_WORKER_CHECK_POLICY` is set. `advisory` publishes a check whose conclusion is `neutral` when findings exist (it never blocks merges); `blocking` publishes `failure` when findings meet or exceed `FORGEIQ_WORKER_CHECK_BLOCKING_SEVERITY` (default `high`). Check output contains only counts and severity totals — never finding evidence or source text — and publication is skipped for closed or draft pull requests and stale heads.

### Optional hosted AI review

By default the worker publishes deterministic findings only. Setting `FORGEIQ_WORKER_AI_REVIEW=true` opts the worker into the specialist AI review passes used by the CLI, subject to an approved source-code disclosure policy and the golden-corpus quality gate (`FORGEIQ_LIVE_CORPUS=golden` live evaluation). The API key is referenced by variable name and resolved through `SecretManager`, so `FORGEIQ_WORKER_AI_API_KEY_ENV` may also point at a `<NAME>_FILE` mounted secret.

| Variable | Required when enabled | Default | Purpose |
|---|---:|---:|---|
| `FORGEIQ_WORKER_AI_REVIEW` | yes | disabled | Set `true` to enable hosted AI review |
| `FORGEIQ_WORKER_AI_MODEL` | yes | none | Model identifier sent to the provider |
| `FORGEIQ_WORKER_AI_PROVIDER` | no | `openai-compatible` | `openai-compatible`, `openai-responses`, `anthropic`, or `gemini` |
| `FORGEIQ_WORKER_AI_API_KEY_ENV` | no | provider default (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY`) | Name of the environment variable or mounted secret holding the API key |
| `FORGEIQ_WORKER_AI_BASE_URL` | no | provider default | Provider API root override |
| `FORGEIQ_WORKER_AI_MAX_MODEL_CALLS` | no | `5` | Specialist passes per review, 1–5 |
| `FORGEIQ_WORKER_AI_SPECIALISTS` | no | all five | Comma-separated subset of `security,correctness,reliability,performance,testing` |
| `FORGEIQ_WORKER_AI_TIMEOUT_MS` | no | `45000` | Per-request timeout, 1000–180000 |
| `FORGEIQ_WORKER_AI_MAX_RETRIES` | no | `2` | Retry limit, 0–5 |
| `FORGEIQ_WORKER_AI_MAX_OUTPUT_TOKENS` | no | `2500` | Maximum model output tokens, 128–16000 |
| `FORGEIQ_WORKER_AI_STRUCTURED_OUTPUT` | no | `json_schema` | `json_schema` or `json_object` |
| `FORGEIQ_MAX_AI_FILES` / `FORGEIQ_MAX_AI_CONTEXT_FILES` / `FORGEIQ_MAX_AI_INPUT_CHARS` | no | `20` / `40` / `400000` | Aggregate model input budget, shared with the CLI |

Model usage and per-pass failures are recorded in the review result's `modelUsage` and `warnings`; deterministic findings are always preserved when a provider pass fails.

The worker applies the same migrations used by the webhook, with a transaction advisory lock. `SIGINT`
and `SIGTERM` stop new claims, wait for an in-flight claim to finish, close the PostgreSQL pool, and exit.
If shutdown interrupts processing, the existing lease and heartbeat semantics allow another worker to reclaim
the job; fenced acknowledgements prevent stale workers from completing a replacement claim.

Pool defaults are 10 connections, 30 seconds idle timeout, 10 seconds connection timeout and 30 seconds statement timeout. Size the pool for `2` connections per process plus the per-head advisory-lock connection used by each worker. Do not set a pool larger than the database's connection limit less reserve capacity for migrations, backups and operators.

Set `FORGEIQ_POSTGRES_SSL=require` for TLS providers that use a publicly trusted certificate. For an organization that supplies a custom CA, set `FORGEIQ_POSTGRES_SSL=no-verify` only with the platform's private certificate policy and configure `rejectUnauthorized` as appropriate in the host; `no-verify` is not a production default.

## Production acceptance validation

The CI acceptance matrix runs the real PostgreSQL suite on PostgreSQL 16 and 17. It creates a disposable database for each run, applies all migrations, and executes the suite ten additional times per major version. The repeated run catches intermittent duplicate delivery intake, duplicate claims, stale fencing operations and same-head publication races.

For a release performed against a PostgreSQL major other than 16 or 17, provision an isolated copy of that database and run:

```bash
FORGEIQ_POSTGRES_URL="$PRODUCTION_COPY_URL" pnpm --filter @forgeiq/github test:postgres
```

The production copy must be disposable; the integration harness creates and drops its own database and refuses to operate outside that database.

## Migrations

Deploy migrations before traffic or through an explicit release pre-deploy job:

```bash
psql "$FORGEIQ_POSTGRES_URL" -v ON_ERROR_STOP=1 \
  -f packages/github/migrations/001_github_review_queue.sql
psql "$FORGEIQ_POSTGRES_URL" -v ON_ERROR_STOP=1 \
  -f packages/github/migrations/002_github_review_queue_fencing.sql
psql "$FORGEIQ_POSTGRES_URL" -v ON_ERROR_STOP=1 \
  -f packages/github/migrations/003_github_review_worker_heartbeats.sql
psql "$FORGEIQ_POSTGRES_URL" -v ON_ERROR_STOP=1 \
  -f packages/github/migrations/004_forgeiq_platform_audit.sql
psql "$FORGEIQ_POSTGRES_URL" -v ON_ERROR_STOP=1 \
  -f packages/github/migrations/005_remediation_audit.sql
psql "$FORGEIQ_POSTGRES_URL" -v ON_ERROR_STOP=1 \
  -f packages/github/migrations/006_forgeiq_publication_intents.sql
psql "$FORGEIQ_POSTGRES_URL" -v ON_ERROR_STOP=1 \
  -f packages/github/migrations/007_phase3_multi_tenant.sql
```

Rules:

1. Take and verify a backup before applying an unfamiliar migration.
2. Run migrations with `ON_ERROR_STOP=1`; none are destructive.
3. Apply migrations in numeric order (`001` → `007`).
4. Re-running all migrations is safe because the migration SQL is idempotent.
5. Migrations require PostgreSQL 16. The webhook and worker startup runners apply `001`–`007` inside a transaction-level advisory lock so concurrent instances cannot race migration setup.
6. Migration `007` adds nullable `organization_id` to legacy platform tables; existing rows keep `NULL` and remain visible only to legacy local development. Tenant-scoped requests filter by organization.
7. Before rollout, apply to a copy of production and run the PostgreSQL integration suite against it.

Rollback: migrations are additive and non-destructive. To remove Phase 3 tenant tables, drop them in reverse dependency order (findings → specialist runs → review runs → pull requests → repository_access → organization_repositories → installation_events → github_installations → invitations → memberships → organizations → sessions → identities → users), then remove the nullable `organization_id` columns from legacy tables. Dropping these tables deletes all Phase 3 data; back up first.

## Worker lease policy

The initial production policy is:

| Setting | Production value | Reason |
|---|---:|---|
| Maximum attempts | `5` | Bounded retries avoid unbounded queue growth |
| Lease | `120,000 ms` | Covers normal token, checkout and review operations |
| Heartbeat | `30,000 ms` | Three heartbeats per lease keep ownership explicit |
| Retry delay | `30,000 ms` plus caller jitter | Avoid synchronized retry storms |
| Maximum retry delay | `15 minutes` | Cap backoff for long outages |
| Statement timeout | `30,000 ms` | Fails pathological database operations |
| Worker poll interval | `1 second` | Low queue latency without a hot database loop |

Use an exponential delay of `30 seconds * 2^(attempt - 1)`, capped at 15 minutes, with at most 25% jitter. A `leaseMs` under normal processing time must not be used; heartbeat loss aborts publication and leaves the job for a replacement worker.

Every heartbeat, acknowledgement and retry must use the claimed fencing token. Operators must never call state-changing queue methods by delivery ID alone. The per-head advisory lock serializes one repository/pull-request/head chain across workers.

## Retention

Keep completed and dead-letter rows for an initial 30-day audit window. Before a purge, export and archive rows where required by incident or compliance policy.

The worker image includes an operator retention command. It defaults to a dry run that reports eligible row counts without mutating anything; pass `--apply` to delete. Each batch runs in its own transaction, deletes at most `--batch-size` rows per category, and removes job rows before orphaned delivery rows so dependent records are deleted in safe order.

```bash
# Dry run: report what would be deleted.
pnpm --filter @forgeiq/worker retention -- \
  --operator "<operator-id>" \
  --retention-days 30 \
  --dead-letter-days 30 \
  --delivery-days 30 \
  --batch-size 1000 \
  --max-batches 100 \
  --archive-file /secure/operator/retention-archive.jsonl

# Apply the same run.
pnpm --filter @forgeiq/worker retention -- --apply --operator "<operator-id>" --archive-file /secure/operator/retention-archive.jsonl
```

Inside a deployed worker container, run `node dist/retention-cli.js` with the same flags; it requires only `FORGEIQ_POSTGRES_URL` (plus the usual `FORGEIQ_POSTGRES_*` pool/SSL settings) and never loads GitHub App credentials. `--archive-file` appends one JSON line per batch with the rows selected for deletion before they are removed; keep the file in the approved archive location. The command prints a JSON report with eligible/deleted counts, batch count, retention windows and operator identity, and exits non-zero when `--max-batches` truncates a run — rerun to continue.

Delivery rows are only removed after `--delivery-days` (default 30) **and** only when no job references them, which preserves the webhook deduplication window. Queued, leased and recently finished rows are never selected. Deletion counts are recorded as `retention_rows_deleted` operational observations for metrics.

For a manual break-glass purge, review row counts and take a backup first:

```sql
-- Run in a transaction from an operator window.
DELETE FROM forgeiq_github_review_jobs
WHERE state = 'completed'
  AND completed_at < NOW() - INTERVAL '30 days';

DELETE FROM forgeiq_github_review_jobs
WHERE state = 'dead_letter'
  AND dead_lettered_at < NOW() - INTERVAL '30 days';

-- Remove orphaned inbox rows only after dependent jobs are gone.
DELETE FROM forgeiq_github_webhook_deliveries d
WHERE NOT EXISTS (
  SELECT 1
  FROM forgeiq_github_review_jobs j
  WHERE j.delivery_id = d.delivery_id
);
```

Run retention during a low-volume window and monitor row counts, database size and webhook deduplication behavior. Deleting an inbox row before its 30-day deduplication window can allow an old GitHub retry to enqueue the same delivery again.

## Dead-letter inspection

Use the queue API rather than exposing raw payload text in dashboards or logs:

```ts
const deadLetters = await queue.listDeadLetters(25);
for (const item of deadLetters) {
  console.log({
    id: item.id,
    deliveryId: item.deliveryId,
    attempts: item.attempts,
    failureCode: item.failureCode,
    deadLetteredAt: item.deadLetteredAt,
    invalidPayload: item.invalidPayload === true
  });
}
```

Inspect the associated delivery and GitHub event only in the secret-controlled operator environment. Failure codes are fixed values; raw exception messages are not persisted.

## Replay

Replay only after confirming the root cause is fixed and the target head is still an expected review target. Replays reset the attempt counter and are explicit, not automatic:

```ts
const replayed = await queue.requeueDeadLetter(jobId);
if (!replayed) throw new Error("Dead-letter row was not found.");
```

After replay, require a normal claim and fenced lease. For a stale head, the worker returns terminal stale status rather than publishing a review against the wrong commit. The requeue operation must be audited with delivery ID, operator identity and incident/change ticket.

For bulk replay, fetch a bounded list, requeue each ID only once, and stop on any database error. Never requeue completed jobs or replay while the source outage is still active.

## Backup and restore

Use provider-managed physical backups plus continuous WAL/PITR:

- Verify daily that a backup exists and the latest restore point is recent.
- Perform a quarterly restore into an isolated network and verify table counts, migration state and queue claims.
- RPO: 15 minutes for PITR; RTO: 60 minutes for the queue tier.
- Before restore, stop webhook and worker traffic, restore to a new database instance, apply migrations only if the migration is missing, run smoke queries, change DNS/secret configuration atomically, then resume traffic.
- Never restore over a live database.

Example restore verification:

```sql
SELECT state, count(*) FROM forgeiq_github_review_jobs GROUP BY state;
SELECT count(*) FROM forgeiq_github_webhook_deliveries;
SELECT to_regclass('forgeiq_github_review_jobs');
```

Test a clean claim and a harmless duplicate delivery against the restored database before allowing GitHub traffic.

## Incident signals

The webhook service exposes `GET /healthz` (process liveness), `GET /readyz` (PostgreSQL readiness), and
`GET /metrics` (Prometheus text format). Scrape `/metrics` and probe `/readyz` separately. Worker hosts
call `queue.heartbeatWorker(workerId)` on each `runGitHubReviewWorkerOnce` cycle; the shared database
reports workers seen in the last 90 seconds. Pass an observer to the runner and intake helper to export
lifecycle counters and structured logs. Observer events contain only delivery ID, installation ID,
repository, PR number, worker ID, attempt and fixed outcome names; do not attach request/job bodies,
exception messages, token material, private keys or secret values. Delivery IDs are log correlation
fields, not metric labels, to avoid unbounded metric cardinality.

Configure `FORGEIQ_METRICS_BEARER_TOKEN` for the webhook deployment and scrape `/metrics` with
`Authorization: Bearer <token>`. The webhook refuses unauthenticated or incorrect-token metrics requests
while `/healthz` and `/readyz` remain available to the orchestrator. Worker IDs are not exported as
Prometheus labels; only an aggregate last-heartbeat timestamp is retained in the webhook process.

Import `observability/grafana-dashboard.json` and configure `observability/prometheus-alerts.yml`.
Restrict `/metrics` to the monitoring network. The supplied alert rules cover webhook unavailability,
PostgreSQL readiness, missing worker heartbeats, queue age, expired leases, dead letters and lease-loss
spikes. Review outcome counters distinguish `published`, `published_stale`,
`published_freshness_unknown`, `stale`, `duplicate`, `closed` and `draft`.

Alert on:

- Webhook `503` responses or persistence failures.
- Queue depth, oldest queued age and claim failures.
- Dead-letter count growth.
- Lease expiry/reclaim rate.
- Heartbeat loss.
- Database connections at 80% of the pool or server limit.
- Migration startup failures.
- Replication lag and failed backup/PITR verification.

## Canonical deployment topology

Do not run overlapping production deployments of the same service. The canonical split is:

| Component | Host | Configuration |
| --- | --- | --- |
| Customer web console (`apps/web`, Next.js) | Vercel (linked project) | Project root `apps/web`; build `pnpm --filter @forgeiq/web build`; SSR/route handlers use the production `FORGEIQ_POSTGRES_URL` |
| GitHub webhook receiver (`apps/webhook`) | Render web service, Docker | `apps/webhook/Dockerfile`, health check `/readyz` (`render.yaml`) |
| GitHub review worker (`apps/worker`) | Render worker, Docker | `apps/worker/Dockerfile` (`render.yaml`) |
| PostgreSQL queue/tenant database | Render PostgreSQL | `forgeiq-postgres` (`render.yaml`), migrations `001`–`007` |

- `apps/web` has its own Dockerfile-free Vercel deployment; it is not part of `render.yaml`.
- The webhook and worker processes stay separate from the web app so their scales, secrets and health
  checks remain independent.
- `FORGEIQ_POSTGRES_URL` is the single database connection name for all three services.
- Web health endpoint: `GET /api/health` returns `{ "status": "ok" }` (no auth, no database, no
  internal details). The Next.js `/api/forgeiq/status` route reports live backend availability to the
  authenticated console.
- Webhook health endpoints: `/healthz` (liveness), `/readyz` (database readiness), `/metrics`
  (bearer-protected Prometheus metrics).
- Worker heartbeat visibility: `Worker hosts call queue.heartbeatWorker(workerId)`; the webhook
  operational snapshot (`getOperationalSnapshot`, 90 s window) and Prometheus alerts expose missing
  heartbeats, expired leases, dead letters and queue age.

## Environment separation

- **Local development**: `FORGEIQ_WEB_AUTH_MODE=local-dev`, local or absent PostgreSQL, no GitHub
  App credentials. Live acceptance and benchmarks are opt-in only.
- **Automated tests**: no external credentials required. PostgreSQL integration tests use a
  disposable database when `FORGEIQ_POSTGRES_URL` is set; otherwise they are reported as skipped.
  CI runs the suite against PostgreSQL 16 and 17.
- **Preview deployment (Vercel)**: previews must not receive production secrets. Use a separate
  preview database and OAuth/App credentials, or leave the database unset so the console shows an
  explicit **Unavailable** state (never fabricated data).
- **Production**: secrets injected from the host secret manager (Render secret env / Vercel env
  vars); never share production secrets with preview deployments or the local `.env` files.

## Release deployment order

1. Provision infrastructure (PostgreSQL, webhook, worker, web project).
2. Provision secrets for the target environment (database URL, GitHub App ID/private key, webhook
   secret, OAuth client, session secret, metrics bearer token).
3. Apply compatible migrations `001`–`007` in numeric order using the release migration process
   (`./scripts/migrate-postgres.sh` or the Render pre-deploy step). Do not run schema migrations on
   every web request; the webhook/worker startup runners apply them inside a transaction-level
   advisory lock only as a safety net.
4. Deploy backend services (webhook, then worker).
5. Deploy the frontend (`apps/web` on Vercel).
6. Verify health: webhook `/healthz` + `/readyz`, web `/api/health`, queue operational snapshot
   (no stuck leases/dead letters).
7. Validate authentication (OAuth sign-in, organization membership, session expiry/revocation).
8. Validate GitHub integration (App installation webhook, repository selection, review publication
   on a disposable PR, check-run policy).
9. Verify rollback procedure (see Migration rollback below) before announcing completion.

## Non-production restore verification

Backup creation alone does not demonstrate restore readiness. Run this drill against disposable
databases only; never restore over the live production database.

1. Create a disposable source database and a disposable target database (separate names/instances).
2. Apply migrations `001`–`007` to the source database.
3. Insert representative fixtures: users/organizations/memberships, installations/repositories,
   pull requests/review runs/findings, security findings, remediation jobs, queue delivery + job
   rows with a leased job, and audit events.
4. Take a backup (provider snapshot or `pg_dump`) of the source database.
5. Restore the backup into the target database (never the source or production).
6. Verify:
   - Row counts per table match between source and target.
   - Foreign keys/relationships (organization → installation → repository → review run → findings) are intact.
   - Indexes and constraints exist (`\d+`, `pg_indexes`).
   - Queue and lease state is consistent (leased jobs retain fencing tokens and `locked_until`).
   - Organization isolation holds: tenant-scoped queries for organization A never return organization B rows.
7. Confirm a clean queue claim and a harmless duplicate webhook delivery against the restored database.
8. Destroy both disposable databases.

## Production acceptance status (recorded)

| Item | Status |
| --- | --- |
| PostgreSQL 16 integration suite | **EXECUTED AND VERIFIED** locally on PostgreSQL 16.16: 11/11 passing × 3 runs against disposable clusters; CI matrix configured in `.github/workflows/verify.yml` |
| PostgreSQL 17 integration suite | **EXECUTED AND VERIFIED** locally on PostgreSQL 17.12: 11/11 passing × 3 runs against disposable clusters; CI matrix configured |
| Backup/restore drill | **EXECUTED AND VERIFIED** locally on PostgreSQL 16.16 using disposable databases: `pg_dump` → restore → row counts, 78 indexes, 32 foreign keys, lease/fencing state and organization-scoped rows matched; disposables destroyed. Cloud-provider PITR remains to be verified with the hosting provider. |
| Canonical web deployment on Vercel | Configuration documented; live deployment **NOT EXECUTED** |
| Render webhook/worker deployment | `render.yaml` describes both services; live deployment **NOT EXECUTED** |
| Live GitHub App acceptance | **NOT EXECUTED** (`docs/LIVE-GITHUB-APP-ACCEPTANCE.md`) |
| Mocked GitHub App acceptance | Executed and passing in `pnpm test` (`packages/github/src/acceptance.test.ts`) |
| Benchmarks baseline | Recorded in `docs/BENCHMARKS.md` / `docs/benchmarks/baseline.json`; PostgreSQL suites executed on PostgreSQL 16.16 and 17.12 (`docs/benchmarks/postgresql-16.json`, `postgresql-17.json`) |
| Docker image builds (webhook/worker) | **NOT EXECUTED** (no Docker daemon in the sandbox); `apps/web` has no Dockerfile under the canonical Vercel hosting strategy |
