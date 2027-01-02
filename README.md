# ForgeIQ

**AI Engineering Intelligence — Understand · Review · Test · Build**

**Current release:** `v0.2.4` · TypeScript monorepo · Node.js 22+

ForgeIQ combines repository intelligence, deterministic code checks and evidence-validated AI review. The current implementation adds a real OpenAI-compatible model adapter, pull-request review automation, and a PostgreSQL-backed durable GitHub review queue. AI calls are explicitly opt-in; a normal review remains local and deterministic.

## v0.2.4 — PostgreSQL Acceptance & Multi-worker Reliability

**Implementation status:** complete; CI-verified on `main`.

Build status: [v0.2.4 verification report](docs/BUILD-STATUS-0.2.4.md)

The v0.2.4 implementation includes real PostgreSQL integration coverage for concurrent delivery deduplication, worker claims, lease recovery, fencing, same-head serialization, lease-loss cancellation, dead-letter replay and signed webhook orchestration. Production PostgreSQL rollout and live GitHub App publication remain deployment checks outside the repository CI suite.

Use the opt-in [live GitHub App acceptance checklist](docs/LIVE-GITHUB-APP-ACCEPTANCE.md) and
`pnpm test:live:github` runner for a disposable-repository acceptance test. The runner is disabled
unless `FORGEIQ_LIVE_GITHUB_SMOKE=1` and requires an approved account and explicitly configured
GitHub App credentials.

See [Production PostgreSQL and Queue Operations](docs/PRODUCTION-OPERATIONS.md) for provisioning, pool sizing, migration, lease, retry, backup, retention and replay procedures.
The deployable GitHub review worker is available as `apps/worker/Dockerfile` and `forgeiq-github-review-worker`
in `render.yaml`. It continuously claims PostgreSQL queue jobs, extends lease heartbeats, processes reviews,
and shuts down cleanly on `SIGINT` or `SIGTERM`. Configure the worker and webhook secret variables described
in [Production PostgreSQL and Queue Operations](docs/PRODUCTION-OPERATIONS.md).

## v0.2.1 — AI Model Integration & Review Intelligence (historical)

Build status: [v0.2.1 verification report](docs/BUILD-STATUS-0.2.1.md) · [v0.2.0 historical report](docs/BUILD-STATUS-0.2.0.md)

### AI model integration

- Provider-native adapters cover OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Gemini `generateContent` using Node's native `fetch`; no vendor SDK dependency is required.
- Uses Structured Outputs with a strict JSON Schema by default, with JSON mode available for compatible gateways that do not support schema-constrained output.
- Supports custom API base URLs, configurable model names, request timeouts, bounded retries and output-token limits.
- API keys are read from environment variables and are never accepted as CLI argument values or included in reports.
- Token usage and request metadata are recorded when supplied by the model API. Cost is estimated only when the caller explicitly configures input/output token prices; ForgeIQ does not hard-code model prices.

### Specialist review intelligence

The reviewer can run five sequential specialist passes:

1. **Security** — injection, authorization, secrets and trust-boundary issues.
2. **Correctness** — logic errors, broken conditions, data corruption and edge cases.
3. **Reliability** — error handling, resource lifecycle and concurrency failures.
4. **Performance** — complexity, repeated I/O, unbounded work and avoidable overhead.
5. **Testing** — missing tests, weak assertions and regression coverage gaps.

- `ReviewModelRouter` can route specialist passes to different providers or models.
- The default CLI makes up to five sequential model calls when `--ai` is enabled; `--max-model-calls` limits this number.
- Every model request is bounded by an aggregate input budget: at most 20 changed files, 40 related-context entries and 400,000 source/context characters per request by default (`--max-ai-files`, `--max-ai-context-files`, `--max-ai-input-chars`). Excluded or truncated context is reported as a `[budget:*]` warning; deterministic rules and evidence validation still run against the full change set.
- Findings are reconciled across passes. Duplicate evidence is merged while retaining the strongest severity and confidence.
- Model output remains untrusted until the local validator verifies file membership, changed-line position, field limits, category/severity and exact source evidence.
- Credentials and likely secret values are redacted from changed source and related context before external model submission. Static findings also mask credential evidence in reports.
- Provider failures retain deterministic findings and are represented as warnings.

### Review reports and telemetry

- JSON and Markdown reports include static/AI finding counts and severity breakdowns.
- Model telemetry includes provider, model, specialist, input/output/total tokens, latency and request ID.
- Estimated USD cost is `null` unless prices for both input and output tokens were explicitly configured.
- AI is off by default. No model API key is required for local deterministic checks.

## Existing repository intelligence

### Repository and monorepo analysis

- Scans TypeScript/JavaScript, Python, Rust and Go source files without running package scripts or build tools.
- Parses imports, re-exports, symbols and source locations through a language-adapter contract; TypeScript/JavaScript uses the TypeScript Compiler API, while Python, Rust and Go use conservative line-oriented parsers.
- Resolves relative imports, TypeScript `paths` aliases, workspace package imports, Python module paths (`.py`/`.pyi`, `__init__.py` packages, relative `from .. import x` forms), Rust module paths (`crate::`/`self::`/`super::`, `mod` declarations, `foo.rs`/`foo/mod.rs` layouts) and Go package paths (`./`/`../` specifiers and module paths declared by `go.mod`).
- Understands common `package.json#exports` forms, including conditional exports and subpath wildcards.
- Reads pnpm workspace patterns and npm/Yarn `workspaces` patterns.
- Builds workspace dependency edges and records package ownership.
- Reports language coverage explicitly: recognized source files without an analysis adapter are counted by extension in scan reports and warnings, never silently treated as analyzed.

### Persistent incremental indexing

- Persists AST metadata under the user's OS cache directory, outside the scanned repository.
- Uses SHA-256 hashes to reuse unchanged AST records and re-index changed files.
- Rebuilds dependency graphs on every scan, invalidates deleted paths and supports `--cache-dir` / `--no-cache`.
- Stores paths, hashes and AST metadata, not source contents.

### GitHub integration

- Verifies webhook HMAC-SHA256 signatures against raw request bodies.
- Normalizes `pull_request` event payloads.
- Generates GitHub App RS256 JWTs and exchanges them for short-lived installation tokens.
- Fetches pull request metadata and paginated file patches through an injectable REST client.
- Provides a PostgreSQL-backed webhook inbox and review-job queue with delivery deduplication, `SKIP LOCKED` leases, per-claim fencing tokens, retries and dead-letter replay.
- Runs real PostgreSQL integration tests in CI for concurrent claims, lease recovery, same-head serialization, lease-loss cancellation, malformed-payload dead-lettering and end-to-end webhook-to-review processing.
- Provides `forgeiq github-pr` with environment-only token input.

## Requirements and installation

- Node.js 22 or newer.
- pnpm 12.27.0 (pinned in `packageManager`).
- Git on `PATH` for local diff analysis.

```bash
corepack enable
corepack prepare pnpm@12.27.0 --activate
pnpm install
pnpm verify
```

The generated `pnpm-lock.yaml` is committed at the repository root. CI uses `pnpm install --frozen-lockfile`.

## First run

```bash
# Inventory the sample repository.
pnpm scan -- --repo ./examples/sample-repo --format markdown

# Analyze a commit/branch range.
pnpm analyze -- --repo . --base origin/main --head HEAD --format json --out ./repo-context.json

# Summarize an LCOV or Istanbul coverage report.
pnpm --filter @forgeiq/cli start -- coverage --coverage-report ./coverage/lcov.info

# Deterministic review only (does not call a model).
pnpm review -- --repo . --base origin/main --head HEAD --format markdown

# Review with an OpenAI-compatible model.
export OPENAI_API_KEY="<secret-from-your-secret-manager>"
pnpm review -- --repo . \
  --base origin/main --head HEAD \
  --ai --model "<your-model-id>" \
  --max-model-calls 5 \
  --format json --out ./forgeiq-review.json

# Use an OpenAI-compatible gateway instead of api.openai.com.
pnpm review -- --repo . --ai --model "<your-model-id>" \
  --base-url "https://<gateway-host>/v1" \
  --api-key-env FORGEIQ_GATEWAY_KEY

# Limit calls and set explicit token prices for estimated cost reporting.
pnpm review -- --repo . --ai --model "<your-model-id>" \
  --max-model-calls 2 \
  --input-cost-per-1m 2.00 --output-cost-per-1m 8.00

# Evaluate an architecture policy document against the repository graph.
pnpm scan -- --repo . --policy ./forgeiq.architecture-policy.json
```

### Architecture policies

`--policy <path>` accepts a version-1 JSON document evaluated deterministically against the indexed dependency graph on `scan`, `analyze` and `review`. Rule types: `forbidden-file-import` and `forbidden-package-dependency` (path/package glob pairs) and `dependency-cycle` (workspace packages by default, or file-level via `scope: "files"` with an optional path glob). Each policy has a stable ID, severity, and optional exemptions that require an `actor` and `reason` plus an optional `expires` date; expired exemptions report the violation again. Violations carry stable edge-based fingerprints and appear in a dedicated report section — they are repository-wide, not limited to changed files.

Never pass API keys directly as CLI values or commit them. Use a secret manager or environment injection. When `--ai` is enabled, changed source and bounded related repository context are sent to the configured model endpoint after best-effort secret redaction. Review your organization's source-code disclosure policy before enabling external model calls.

## Model configuration

| Option | Default | Description |
|---|---|---|
| `--ai` | off | Enable model-backed specialist review. |
| `--model <id>` | none | Required with `--ai`; may also use `FORGEIQ_MODEL`. |
| `--api-key-env <name>` | `OPENAI_API_KEY` | Environment variable holding the API key. |
| `--base-url <url>` | `https://api.openai.com/v1` | OpenAI-compatible API root; may also use `FORGEIQ_BASE_URL`. Remote URLs must use HTTPS. |
| `--max-model-calls <n>` | `5` | Specialist pass limit from 1 to 5. Passes run sequentially. |
| `--timeout-ms <n>` | `45000` | Per-request timeout from 1,000 to 180,000 ms. |
| `--max-retries <n>` | `2` | Retry limit from 0 to 5 for network errors and transient HTTP statuses. |
| `--max-output-tokens <n>` | `2500` | Model output budget from 128 to 16,000 tokens; may also use `FORGEIQ_MAX_OUTPUT_TOKENS`. |
| `--max-ai-files <n>` | `20` | Changed files sent per model request, 1–1,000; may also use `FORGEIQ_MAX_AI_FILES`. |
| `--max-ai-context-files <n>` | `40` | Related-context entries across the review, 1–10,000; may also use `FORGEIQ_MAX_AI_CONTEXT_FILES`. |
| `--max-ai-input-chars <n>` | `400000` | Aggregate source/context characters per request, 1–50,000,000; may also use `FORGEIQ_MAX_AI_INPUT_CHARS`. |
| `--structured-output <mode>` | `json_schema` | `json_schema` or `json_object`. |
| `--input-cost-per-1m <usd>` | none | Explicit input-token price per million tokens. |
| `--output-cost-per-1m <usd>` | none | Explicit output-token price per million tokens; configure together with input price. |

The OpenAI-compatible adapter uses the Chat Completions endpoint and supports strict JSON Schema output. Some compatible gateways expose only JSON mode; configure `--structured-output json_object` in the CLI if needed. The adapter is intentionally SDK-free so additional providers can be added behind `ReviewModelProvider`.

## Live provider and review quality gates

The opt-in live smoke test is separate from default CI and makes no model request unless explicitly enabled:

```bash
FORGEIQ_LIVE_SMOKE=1 \
FORGEIQ_LIVE_ACCOUNT="<approved-account-name>" \
FORGEIQ_MODEL="<explicit-model-id>" \
FORGEIQ_LIVE_KEY_ENV="<secret-environment-variable-name>" \
FORGEIQ_LIVE_FIXTURE="/outside/the/repository/redacted-fixture.json" \
pnpm --filter @forgeiq/reviewer test:live
```

Set the selected key environment variable (for example `OPENAI_API_KEY`) in the shell or secret manager. The fixture is a local, redacted JSON file outside the repository. It must contain `{ "cases": [{ "id": "<unique-case-id>", "specialist": "security|correctness|reliability|performance|testing", "source": "<synthetic redacted source>", "expectedFindings": [...], "falsePositiveLabels": [...] }] }`. Live runs report precision, recall and false-positive counts per specialist, but never print API keys, provider responses, source text or fixture contents.

To evaluate the checked-in golden corpus instead of an external fixture, set `FORGEIQ_LIVE_CORPUS=golden` and optionally `FORGEIQ_LIVE_CORPUS_SPLIT=heldout` (the default), `development`, or `all`; `FORGEIQ_LIVE_FIXTURE` is not required in this mode. The held-out split is the release-gate corpus and must not be used for prompt or provider tuning; the run prints `corpus=golden split=<split>` in its metadata line for the recorded report.

Live release quality defaults to at least 80% precision and recall with no more than one false positive per specialist and in the aggregate. The gate fails unless the external fixture covers every specialist and all thresholds pass. Threshold overrides must be explicitly approved for a release and use `FORGEIQ_MIN_LIVE_PRECISION`, `FORGEIQ_MIN_LIVE_RECALL`, and `FORGEIQ_MAX_LIVE_FALSE_POSITIVES`.

The human-reviewed repository corpus is exported by `@forgeiq/reviewer` as `GOLDEN_REVIEW_CORPUS` (205 synthetic redacted cases: 21 expected-positive and 20 negative/hard-negative per specialist, each tagged `development` or `heldout` via `selectGoldenReviewCorpus`). It is evaluated with `calculateQualityMetrics(corpus, reviewResults)` and rendered with `formatQualityReport(result)`, which reports per-specialist and aggregate case denominators alongside precision, recall and false-positive counts. Baseline-vs-candidate comparisons for model/provider/prompt changes are available through `compareQualityResults` and `formatQualityComparison`. Cases carry a `provenance` label; held-out cases must not be used for prompt or provider tuning. The corpus meets the 20/20 per-specialist target and still requires human reviewer sign-off and a recorded held-out live evaluation before hosted AI is enabled by default.

Supported live surface:

| Provider/API | API mode | Model | Limitation |
|---|---|---|---|
| OpenAI-compatible endpoints | Chat Completions | Explicit `FORGEIQ_MODEL` value | Strict JSON Schema preferred; not every gateway implements it |
| OpenAI-compatible gateways | Chat Completions | Explicit gateway model ID | `json_object` mode is available; gateway-specific schema, role, token, timeout and refusal behavior may differ |
| OpenAI Responses | Native Responses | Explicit `FORGEIQ_MODEL` value | Structured JSON mode depends on account/model support |
| Anthropic | Messages | Explicit Claude model ID | JSON output is provider-prompted; verify refusal and response modes per account |
| Gemini | `generateContent` | Explicit Gemini model ID | JSON Schema support depends on model/API gateway version |

Live smoke tests require HTTPS endpoints; only `localhost`/loopback gateways may use HTTP. Supported adapters are OpenAI-compatible Chat Completions, OpenAI Responses, Anthropic Messages, and Gemini `generateContent`; provider-specific SDK adapters remain optional. Source disclosure to a live provider requires separate organizational approval.

## Programmatic usage

```ts
import { reviewRepository, OpenAICompatibleReviewProvider, ReviewModelRouter } from "@forgeiq/reviewer";

const defaultProvider = new OpenAICompatibleReviewProvider({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.FORGEIQ_MODEL!,
  pricing: { inputUsdPerMillion: 2, outputUsdPerMillion: 8 }
});

// Optional: route a specialist to a dedicated model/provider.
const provider = new ReviewModelRouter({
  default: defaultProvider,
  specialists: {
    security: defaultProvider
  }
});

const report = await reviewRepository(repositoryIndex, gitChangeSet, {
  provider,
  maxModelCalls: 5,
  minSeverity: "low"
});
```

`ReviewModelProvider` implementations return untrusted data. ForgeIQ rebuilds finding IDs and fingerprints locally, validates changed-line references and exact evidence, reconciles duplicates across specialist passes, and records provider usage only from the adapter's response metadata.

## GitHub pull-request ingestion

```bash
export GITHUB_TOKEN="<read-only-token>"
pnpm --filter @forgeiq/cli start -- github-pr \
  --owner <owner> --repository <repository> --pull <number> \
  --token-env GITHUB_TOKEN --format json --out ./pull-request-snapshot.json
```

The `@forgeiq/github` package exports `verifyGitHubWebhookSignature`, `parseGitHubPullRequestWebhook`, `fetchGitHubPullRequest`, `createGitHubAppJwt` and `createGitHubInstallationToken`. A hosted deployment still needs an HTTPS receiver, secure private-key storage, durable queueing, delivery deduplication and retry handling.

## Workspace packages

- `@forgeiq/contracts` — shared versioned domain and telemetry contracts.
- `@forgeiq/coverage` — LCOV/Istanbul parsing, coverage summaries and changed-line metrics.
- `@forgeiq/git` — read-only local Git integration.
- `@forgeiq/repository-intel` — scanner, AST indexer, module resolver, workspace graph, cache and context report. `scanRepository` accepts an optional `shouldIncludePath` policy that excludes files and prunes directories before any content is read.
- `@forgeiq/github` — webhook and GitHub REST pull-request adapters, review publishing and the optional PostgreSQL durable queue.
- `@forgeiq/security` — security finding contracts, fingerprinting, GitHub alert adapters, SARIF ingestion, malware/SBOM helpers and findings stores.
- `@forgeiq/remediation` — remediation planning, patch generation, validation, independent review and fix-PR publishing.
- `@forgeiq/reviewer` — deterministic rules, provider adapters, specialist routing, evidence validation and reporting.
- `@forgeiq/benchmarks` — deterministic benchmark harness (`pnpm bench`) for security ingestion and remediation.
- `@forgeiq/cli` — `forgeiq` developer CLI.

## Safety boundaries

- Repository scanning does not execute package scripts, tests, build tools or lifecycle hooks.
- Model calls are opt-in. Do not enable them unless the configured provider is approved to receive the changed code/context.
- Secret redaction is best-effort, not a guarantee; inspect source and follow organizational data policies.
- API keys are read from environment variables and are never serialized into review results.
- Remote model base URLs must use HTTPS; plain HTTP is allowed only for localhost development.
- Model findings are advisory and cannot apply patches, push branches, approve or merge pull requests.
- A clean report does not prove that code is correct or secure.

## v0.2.1 historical verification and limitations

- [x] Native-fetch OpenAI-compatible Chat Completions adapter.
- [x] Strict JSON Schema and optional JSON mode.
- [x] Bounded timeout (including response-body reads), redirect rejection and transient-failure retries.
- [x] Configurable model output-token budget.
- [x] Five specialist review passes and per-specialist model routing.
- [x] Cross-pass finding reconciliation and evidence validation.
- [x] Best-effort source/context secret redaction.
- [x] Token, latency, request ID and optional cost telemetry.
- [x] CLI opt-in model configuration with environment-only credentials.
- [x] End-to-end reviewer integration test using the actual adapter class and mocked HTTP transport.
- [x] Configurable maximum output-token budget.
- [ ] Live provider call with an explicitly configured account/model.
- [ ] Live provider verification for every approved account/model/gateway combination.
- [ ] PR inline-comment publishing, CI status checks and hosted webhook worker.

Verification: TypeScript project-reference build passed; all 51 automated tests passed; the full CLI completed a review against a local mock provider and emitted an evidence-validated AI finding with model telemetry. Provider tests use mocked transports; no live API key or paid model call was used in this build environment.

## Phase 3 — Multi-tenant SaaS & GitHub-connected AI code review (vertical slice)

Phase 3 adds production authentication, multi-tenant organizations, GitHub App onboarding, PostgreSQL persistence for reviews/AI telemetry, and a live PR inbox/workspace/dashboard on top of the existing review, security, remediation and queue engines.

### Production identity
- GitHub OAuth authorization-code flow (Node `crypto`/`fetch`; no new auth dependency).
- Opaque 256-bit session tokens stored as SHA-256 hashes; `forgeiq_session` cookie (HttpOnly/SameSite=Lax/Secure in production); explicit active-org cookie `forgeiq_org`.
- OAuth login is distinct from GitHub App install; account linking via verified GitHub email; expiration, revocation and protected routes.
- Auth modes: `identity-provider` when OAuth + PostgreSQL are configured; production without a provider fails closed (`unconfigured`); no homemade password auth.

### Multi-tenant schema
- Idempotent migration `packages/github/migrations/007_phase3_multi_tenant.sql`: users, identities, sessions, organizations, memberships, invitations, installations, repositories, `repository_access`, review runs/specialist runs/findings, AI usage events/pricing, plus nullable `organization_id` on legacy tables.
- Roles: `OWNER`, `ADMIN`, `DEVELOPER`, `SECURITY_REVIEWER`, `READ_ONLY`; server-side `requireOrganizationId`/`requireOrganizationRole` guards with active-org selection.

### GitHub App lifecycle
- `installation` and `installation_repositories` webhooks persisted idempotently by delivery ID; repo sync/selection; org association; health metadata.
- Short-lived installation access tokens; never persisted.

### Review persistence
- Validated results only; dedupe by `(installation_id, repository_id, pull_request_number, head_sha)`; worker lease fencing; lifecycle queued/running/completed/failed/cancelled; new head SHA creates a new run.

### Live UI & API boundary
- Live PR inbox (search/filter/sort/pagination), review workspace (5 specialists, diff UI, findings, opt-in assistant), dashboard metrics and AI usage telemetry wired to PostgreSQL.
- `getForgeIQApi()` returns demo only under explicit `FORGEIQ_DEMO_MODE=true`; otherwise a live backend adapter with honest empty/unavailable states (never a silent demo fallback).

### Verification & gaps
- `pnpm typecheck`, `pnpm test`, `pnpm build` and `pnpm verify` pass across the workspace.
- PostgreSQL integration tests are opt-in and skipped without a configured test database; CI runs them on PostgreSQL 16 and 17.
- Several `ForgeIQApi` methods return honest empty/unavailable values until their backend endpoints are implemented (audit in `apps/web/src/lib/forgeiq/README.md`); live GitHub App publication and production PostgreSQL rollout remain deployment acceptance checks.
- Phase 3 is on `main` (merged via PR #43); PR #41 remains open upstream and is not merged automatically.

See `.env.example` for the new Phase 3 environment variables and `docs/PRODUCTION-OPERATIONS.md` for deployment, migration and rollback procedures.

## Phase 5 — Production readiness (in progress)

Roadmap phases are normalized as: Phase 1 Security Foundation, Phase 2 Malware & Code Quality, Phase 3 Multi-tenant SaaS & GitHub-connected Review, Phase 4 Automated Fix PRs, Phase 5 Production Readiness.

- **OPS-006 — GitHub App acceptance (MOCKED IMPLEMENTED AND VERIFIED; LIVE NOT EXECUTED)** — deterministic in-process acceptance suite in `packages/github/src/acceptance.test.ts` covers webhook intake and dedupe, worker claim/heartbeat, exact-head review and advisory check-run publication, stale/closed/draft safety, duplicate-head suppression, concurrent claim, lease loss and expired-lease recovery. The opt-in live runner (`FORGEIQ_GITHUB_ACCEPTANCE=1 pnpm test:live:github`) additionally verifies installation lifecycle and repository selection and writes a sanitized report. See `docs/LIVE-GITHUB-APP-ACCEPTANCE.md`.
- **OPS-007 — Benchmarks** — `pnpm bench` runs deterministic synthetic workloads for fingerprinting, SARIF, findings stores (in-memory plus optional PostgreSQL), Dependabot sync, remediation planning/patching/validation/review, the static pipeline and an end-to-end sweep. It reports ops/sec, mean/p50/p95/p99 latency, heap delta and workload size, and writes a `forgeiq.bench.report.v1` JSON report with `--json <path>`. Baseline and methodology: `docs/BENCHMARKS.md`, `docs/benchmarks/baseline.json`.
- **Deployment** — canonical split: `apps/web` (Next.js) on Vercel, `forgeiq-github-webhook`, `forgeiq-github-review-worker` and `forgeiq-postgres` on Render (`render.yaml`). PostgreSQL 16/17 integration suites and a disposable `pg_dump`/restore drill were executed and verified locally; live cloud deployment on Vercel/Render and Docker image builds are **NOT EXECUTED**; procedures are in `docs/PRODUCTION-OPERATIONS.md`.
