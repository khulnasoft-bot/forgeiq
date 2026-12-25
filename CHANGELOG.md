# Changelog

## Unreleased — Phase 5: production readiness

### Added

- **Live team members adapter** — `LiveForgeIQApi.getTeamMembers()` now reads the active organization's members from `GET /api/forgeiq/organizations/[id]/members` and maps service records to the web `TeamMember` contract (organization roles → console roles, initials, last-active fallback). Two-factor enrollment and per-member repository scopes are not tracked server-side yet and report honest defaults; invitations remain an adapter gap. Fixed `getOrganizations()` to unwrap the `{ organizations }` envelope and map service records (initials, nullable contacts) to the web contract. Settings pages only show the demo badge/notice in explicit demo mode.
- **OPS-006 mocked end-to-end GitHub App acceptance** — `packages/github/src/acceptance.test.ts` runs the real webhook intake, worker, runner, review publisher and check-run publisher against a deterministic GitHub API fake and an in-memory lease/fencing queue. Covers installation lifecycle parsing, signed webhook dedupe, exact-head review and advisory check-run publication, persistence hook, duplicate-head suppression, stale/closed/draft safety, concurrent claim, lease loss and expired-lease recovery, and failure retry. Runs in `pnpm test`.
- **OPS-006 live acceptance runner hardening** — `FORGEIQ_GITHUB_ACCEPTANCE=1` (with `FORGEIQ_ACCEPTANCE_*` configuration, legacy `FORGEIQ_LIVE_GITHUB_*` aliases retained) now verifies installation account/permissions/suspension/repository selection against the GitHub API and can write a sanitized JSON report. Live acceptance remains **NOT EXECUTED** (no disposable App installation or receiver).
- **OPS-007 benchmark harness** — `@forgeiq/benchmarks` extended with small/large fingerprint batches, small/medium/large/large-location SARIF suites, in-memory findings store upsert/duplicate/batch/query suites, opt-in PostgreSQL store suites, Dependabot sync, path allowlists, manifest and code-patch validation, independent review, static pipeline and end-to-end sweep. Reports ops/sec, mean/p50/p95/p99, heap delta, workload and runtime metadata; writes a `forgeiq.bench.report.v1` JSON report (`--json <path>`); `--quick`, `--scale`, `FORGEIQ_BENCH_SCALE` and `FORGEIQ_BENCH_WARMUP_SCALE` tune sample sizes.
- **Benchmark baseline** — `docs/BENCHMARKS.md` documents methodology, hardware assumptions and the recorded baseline (`docs/benchmarks/baseline.json`). PostgreSQL suites were skipped in the baseline environment.
- **Roadmap normalization** — `PLAN.md` phases are consistently numbered: Phase 1 Security Foundation, Phase 2 Malware & Code Quality, Phase 3 Multi-tenant SaaS & GitHub-connected Review, Phase 4 Automated Fix PRs, Phase 5 Production Readiness.

### Verification status

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm verify` and `pnpm bench` executed locally and passing (github package 93 tests: 82 pass, 11 PostgreSQL-gated skipped without a database).
- PostgreSQL 16.16 integration suite: 11/11 passing × 3 runs against disposable local clusters; PostgreSQL 17.12 integration suite: 11/11 passing × 3 runs. CI matrix remains configured for both major versions.
- Benchmark PostgreSQL suites executed on PostgreSQL 16.16 and 17.12; reports in `docs/benchmarks/postgresql-16.json` and `docs/benchmarks/postgresql-17.json`.
- Disposable `pg_dump`/restore drill executed on PostgreSQL 16.16: row counts, indexes, foreign keys, lease/fencing state and organization-scoped data verified; disposable databases destroyed.
- Live GitHub App acceptance: **NOT EXECUTED** (no disposable credentials or HTTPS receiver).
- Live production deployment on Vercel/Render and Docker image builds: **NOT EXECUTED** (no daemon/authorization); configuration documented in `docs/PRODUCTION-OPERATIONS.md`.

## Unreleased — Phase 3: multi-tenant SaaS & GitHub-connected AI code review (merged to main via PR #43)

### Added

- **Production identity (GitHub OAuth)** — authorization-code flow using Node `crypto`/`fetch` with no new auth dependency. Opaque 256-bit session tokens stored as SHA-256 hashes in PostgreSQL; `forgeiq_session` cookie (HttpOnly/SameSite=Lax/Secure in production); explicit active-org cookie `forgeiq_org` validated against membership. Login is distinct from GitHub App install; account linking supported via verified GitHub email.
- **Auth modes** — `identity-provider` when GitHub OAuth + PostgreSQL are configured (even outside production); production without a provider fails closed as `unconfigured`; non-production defaults to local-dev unless explicitly disabled. No homemade password auth.
- **Multi-tenant schema** (idempotent migration `007_phase3_multi_tenant.sql`) — `forgeiq_users`, `forgeiq_identities`, `forgeiq_sessions`, `forgeiq_organizations`, `forgeiq_organization_memberships`, `forgeiq_organization_invitations`, `forgeiq_github_installations`, `forgeiq_installation_events`, `forgeiq_organization_repositories`, `forgeiq_repository_access`, `forgeiq_pull_requests`, `forgeiq_review_runs`, `forgeiq_review_specialist_runs`, `forgeiq_review_findings`, `forgeiq_ai_usage_events`, `forgeiq_ai_pricing`, plus nullable `organization_id` on legacy platform tables. Roles: `OWNER`, `ADMIN`, `DEVELOPER`, `SECURITY_REVIEWER`, `READ_ONLY`.
- **Tenant authorization** — `requireOrganizationId` / `requireOrganizationRole` server-side guards; organization scoping on dashboard, security, operations, remediation, audit, review and AI-usage reads; active-org selection validated against membership.
- **GitHub App lifecycle webhooks** — `installation` and `installation_repositories` events (created, deleted, suspended, unsuspended, new_permissions_accepted, added, removed) persisted idempotently by webhook delivery ID; repo sync/selection; org association; health metadata. Installation access tokens are short-lived and never persisted.
- **Review result persistence** — dedupe by unique `(installation_id, repository_id, pull_request_number, head_sha)`; worker lease token + conditional finalize fences stale workers; lifecycle queued/running/completed/failed/cancelled; new head SHA creates a new run; validated findings, specialist runs and AI usage events persisted only under an active lease.
- **API routes** — `GET/POST /api/auth/github` (login), `GET /api/auth/github/callback`, `POST /api/auth/logout`, `POST /api/auth/github/link`; `GET/POST /api/forgeiq/organizations`, `GET/PATCH /api/forgeiq/organizations/[id]`, `GET/POST/PATCH/DELETE members`, `GET/POST invitations`, `POST /api/forgeiq/invitations/accept`; `GET /api/forgeiq/github`, `GET /api/forgeiq/github/installations`, `POST .../installations/connect`, `POST .../[id]/sync`, `POST /api/forgeiq/github/repositories/[id]/select|refresh`; `GET /api/forgeiq/reviews`, `GET /api/forgeiq/reviews/runs`, `GET /api/forgeiq/reviews/[id]`; `GET /api/forgeiq/ai-usage`. Assistant route now requires `assistant:use` and fails closed without a live AI endpoint.
- **Frontend API boundary** — `getForgeIQApi()` returns the demo adapter only when `FORGEIQ_DEMO_MODE=true` is explicit; otherwise a live backend adapter calls the `/api/forgeiq/*` routes and returns honest empty/unavailable values when no backend is configured (never a silent demo fallback).
- **Tests** — new unit tests for OAuth state signing/verification, next-path sanitization, session tokens and cookie parsing (81 web tests total).
- **Docs/env/deployment** — `.env.example`, `README.md`, `PLAN.md`, `CHANGELOG.md`, `apps/web/src/lib/forgeiq/README.md` updated.

## Unreleased — Phase 3: Web backend integration layer (P0)

### Added

- Server-only ForgeIQ application service layer in `apps/web/src/lib/forgeiq/` built on the existing PostgreSQL stores: `@forgeiq/security` (`PostgresSecurityFindingsStore`), `@forgeiq/remediation` (`PostgresRemediationJobStore`, `transition`, `publishRemediationJob`, `PostgresRemediationAuditLog`), `@forgeiq/github` (`PostgresGitHubReviewQueue.getOperationalSnapshot`, `requeueDeadLetter`), and `@forgeiq/contracts` (`ReviewSeverity`).
- BFF route handlers under `/api/forgeiq/*` with typed response envelopes, Zod-validated query/body input, pagination, request ids, structured logs, same-origin enforcement for mutations, and consistent error codes (`FORBIDDEN`, `INVALID_REQUEST`, `DATABASE_NOT_CONFIGURED`, `STALE_PATCH`, …).
- Server-authoritative role/permission boundary (`owner`, `admin`, `developer`, `security-reviewer`, `read-only`). Local development uses an explicit local identity whose role defaults to `read-only`; production has no identity-provider adapter yet and fails closed with `AUTH_NOT_CONFIGURED`.
- `forgeiq_platform_audit` table as the smallest compatible audit abstraction for web-originated privileged operations, with secret redaction before insert.
- Operations Center at `/app/operations`: live queue backlog/active/completed/retried/dead-letter/expired-lease/failure metrics, worker heartbeat health reported as **UNKNOWN** when no heartbeat exists, filterable/paginated queue table, job detail drawer, and explicitly confirmed dead-letter replay.
- Remediation approve/reject and fix PR publish service paths enforcing the state machine, validation gates, base-commit freshness (stale patches rejected), duplicate-PR prevention, and a server-only GitHub token.
- 24 Vitest unit tests covering the permission matrix, fail-closed production auth, error envelope, cross-origin rejection, pagination validation, JSON body validation, queue row mapping, and audit redaction.

### Notes

- No PostgreSQL instance is configured in the preview environment, so live screens honestly render an **Unavailable** state instead of fabricated values.
- Pull-request review results, AI usage telemetry, and production identity remain unimplemented in the engine; the dashboard API reports those metrics as `unavailable`.

## 0.2.4 — PostgreSQL Acceptance & Multi-worker Reliability (CI-verified implementation)

### Added

- Added eleven real PostgreSQL integration scenarios for concurrent delivery deduplication, multi-worker claims, lease recovery, same-worker fencing, same-head serialization, lease-loss cancellation, malformed-payload dead-lettering, claim attempt ceilings, retry budgets, dead-letter replay and webhook-to-review orchestration.
- Added per-claim fencing tokens so stale attempts cannot acknowledge, heartbeat or retry a replacement lease that reuses the same worker ID.
- Added `runGitHubReviewWorkerOnce`, which heartbeats while processing, aborts work on lease loss and never acknowledges or retries a reclaimed job.
- Dead-letter malformed stored payloads as `INVALID_JOB` so one bad row cannot block later valid jobs.
- Enforced `attempts < maxAttempts` for queued jobs and used `clock_timestamp()` for lease expiry so delayed claims cannot commit already-expired leases.
- Serialized review processing and publication by repository/pull-request/head with a PostgreSQL advisory lock.
- Restricted persisted retry reasons to the exported `GITHUB_REVIEW_FAILURE_CODES` allowlist instead of accepting any uppercase string.
- Integration tests create and drop a disposable database instead of truncating the configured database.
- Updated GitHub Actions verification to run against a PostgreSQL 16 service container and pass `FORGEIQ_POSTGRES_URL` through Turbo's strict environment filtering.
- Added a scoped `pg` development dependency for the integration test transport; the production library continues to accept a host-provided pool through its structural interface.

### Verification status

- GitHub Actions on `main` passed the workspace verification suite with the PostgreSQL 16 service container.
- Eleven real PostgreSQL integration scenarios passed, including concurrent workers, lease recovery, fencing, same-head serialization and signed webhook orchestration.
- Full workspace typecheck, test and build passed in CI.
- Production PostgreSQL version compatibility and live GitHub App review publication remain separate deployment acceptance checks.

## 0.2.3 — Durable GitHub Review Queue (implemented)

### Added

- Added a PostgreSQL inbox/outbox adapter that persists normalized GitHub deliveries and review jobs atomically.
- Added concurrent-safe `SKIP LOCKED` job claims, expiring leases and lease heartbeats.
- Added bounded retry, expiry recovery, dead-letter inspection and operator-approved replay.
- Added payload allowlisting so unexpected runtime properties such as tokens are not persisted, plus fixed failure codes instead of raw exception messages.

### Verification status

- Queue adapter unit tests use a scripted PostgreSQL client.
- PostgreSQL migration application, multi-process locking and end-to-end CI verification are covered by the 0.2.4 acceptance suite.

## 0.2.1 — AI Model Integration & Review Intelligence

### Added

- Added an SDK-free OpenAI-compatible Chat Completions adapter using Node.js `fetch`.
- Added strict JSON Schema output by default, with JSON mode for compatible gateways.
- Added configurable model name, API base URL, timeout, retry policy and output-token budget.
- Added five specialist review passes: security, correctness, reliability, performance and testing.
- Added `ReviewModelRouter` for specialist-specific provider/model overrides.
- Added cross-specialist finding reconciliation and stronger-severity/confidence retention.
- Added best-effort secret redaction before model submission and masked evidence in reports.
- Added provider request IDs, token usage, latency and optional explicitly-priced cost telemetry.
- Added CLI opt-in model configuration; credentials are read only from environment variables.

### Verification

- TypeScript project-reference build passed.
- 51 automated tests passed across contracts, Git, GitHub, repository intelligence, reviewer and CLI packages.
- End-to-end reviewer test passed using a mocked OpenAI-compatible HTTP response, including finding validation and usage telemetry.
- Full CLI smoke test passed against a local mock model server: one provider call, one evidence-validated AI finding and token/request-ID telemetry.
- Live HTTP timeout, redirect rejection and provider-error redaction tests passed.
- No live API key, live provider request or paid model call was used.

### Limitations

- Live interoperability with a configured provider/model remains to be verified by the repository owner.
- Secret redaction is heuristic and cannot guarantee detection of every credential format.
- No labeled golden dataset or human-reviewed precision/recall release gate is included yet.
- PR inline-comment publishing, CI status checks and hosted webhook worker remain future work.

## 0.2.0 — AI Code Reviewer Engine

- Added the deterministic TypeScript/JavaScript changed-line review engine and starter security, correctness, reliability and maintainability rules.
- Added normalized findings with severity, confidence, category, evidence, recommendations and stable fingerprints.
- Added provider-neutral AI review contracts and local validation of model findings against changed-line evidence.
- Added JSON/Markdown code-review reports and the `forgeiq review` CLI command.
- Added reviewer and CLI tests; the release verification recorded 30 passing automated tests.
- The v0.2.0 CLI used deterministic checks only; v0.2.1 adds the first built-in model adapter.

## 0.1.1 — Repository Intelligence Enhancement

### Added

- TypeScript `paths` alias resolution across inherited and nested tsconfig files.
- Workspace package discovery from pnpm and npm/Yarn workspace declarations.
- Package ownership for indexed files and workspace dependency graph generation.
- Conditional `package.json#exports` and subpath wildcard resolution, including `.d.ts` to source fallback.
- Persistent content-hash-backed AST cache with cache metrics, cache directory override and cache bypass.
- Bounded concurrent file indexing.
- GitHub webhook HMAC verification and pull-request event normalization.
- RS256 GitHub App JWT generation and installation-token exchange.
- GitHub REST pull-request metadata and paginated patch ingestion.
- `github-pr` CLI command with environment-only token input.

### Changed

- Shared contracts and package versions bumped to `0.1.1`.
- Repository context reports now include workspace, import-resolution and cache details.
- TypeScript dependency aligned to `^5.8.3` for the verified compiler baseline.

### Verification

- TypeScript project-reference build passed.
- 22 automated tests passed.
- Local CLI scan and persistent-cache smoke tests passed.

### Known limitations

- pnpm/Turborepo install and lockfile generation remain unverified because package-registry access was unavailable in the build environment.
- GitHub REST and App-token tests use mock transports; no live GitHub API request was made.
- Hosted GitHub App receiver, secure private-key storage, durable queues, webhook deduplication/retries and PR comments are deferred to v0.1.2.
