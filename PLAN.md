# ForgeIQ — AI Security Intelligence & Automated Fix PRs

**Ticket:** AI-powered repository security and code-quality intelligence — continuous vulnerability detection, malicious-dependency identification, GitHub security-alert monitoring, and verified remediation pull requests.

**Governing principle:** Detect deterministically, reason with AI, validate independently, and publish only authorized fixes.

**Architectural decision:** Do not build another AI code-review engine. Extend the existing reviewer, provider adapters, evidence validation, GitHub integration, and durable queue. The expansion moves from `AI code review → findings` to `continuous security intelligence → verified findings → AI remediation → tested fix branch → pull request`.

## Current state

- Repository: TypeScript monorepo (pnpm + turbo), Node.js 22+, v0.2.4
- Existing foundations: repository intelligence, dependency graph, incremental indexing, AI specialist review (incl. security), deterministic finding validation, OpenAI-compatible model adapters, GitHub App auth, webhook inbox + durable Postgres queue, PR review automation
- Phase 1 delivered in `ba0840b`: `@forgeiq/security` package + `forgeiq security-sync` CLI

## Phase status

| Phase | Scope | Status |
| --- | --- | --- |
| Phase 1 — Security foundation (P0) | SEC-001…SEC-007 | ✅ Complete (`ba0840b`) |
| Phase 2 — Malware & code quality (P1) | SEC-008…SEC-011, QLT-001…QLT-004 | ✅ Complete |
| Phase 3 — Multi-tenant SaaS & GitHub-connected review (P1) | AI-001…AI-007, TENANT-001…TENANT-007 | ✅ Complete (vertical slice) |
| Phase 4 — Automated fix PRs (P1) | PR-001…PR-007 | ✅ Complete (permission audit: all 8 trust boundaries verified) |
| Phase 5 — Production readiness (P2) | OPS-001…OPS-007 | 🔶 In progress |

## Phase 1 — Security foundation (DONE)

Delivered:

- `packages/security/src/types.ts` — normalized `SecurityFinding` contract (category, source attribution, severity, confidence, location, evidence, status lifecycle, preserved provider payload)
- `packages/security/src/fingerprint.ts` — stable SHA-256 fingerprints (`repository | provider | alertId`, ruleId+path+line fallback)
- `packages/security/src/github-alerts.ts` — Dependabot + code-scanning adapters, pagination, severity/state mapping, injectable fetch
- `packages/security/src/store.ts` — `SecurityFindingsStore` with InMemory / JSONL / Postgres implementations
- `packages/security/src/sync.ts` — idempotent sync + reconciliation; upstream-disappeared findings reported stale, never auto-dismissed
- `packages/security/src/report.ts` — markdown/JSON sync reports
- CLI: `forgeiq security-sync --owner <o> --repository <r> [--providers …] [--store <path>|postgres]`

Verified: 21 new tests pass; `pnpm build` + `pnpm test` green (20/20 turbo tasks).

## Phase 2 — Malware & code quality (P1) — COMPLETE

Delivered so far:

- [x] SEC-011 SARIF 2.1.0 ingestion (`sarif.ts` → `code-security`/`code-quality` findings, ruleIndex resolution, `security-severity` + level mapping, VCS commit attribution)
- [x] Secret scanning alerts adapter (`github:secret-scanning`, validity→confidence, `secret` category)
- [x] SEC-008 Malware intelligence provider interface (`MalwareIntelligenceProvider`)
- [x] SEC-009 `BlocklistMalwareProvider` + npm manifest inventory (`malware.ts`, node_modules/dist skipped)
- [x] Local ingestion wired into `security-sync`: `--sarif <files>`, `--malware [--blocklist <json>]`, `--providers none` for local-only runs
- [x] Human `dismissed` status is now sticky across syncs
- [x] SEC-010 CycloneDX 1.5 SBOM export (`sbom.ts`, `--sbom <path>`; declared ranges, not resolved versions)
- [x] QLT-002 `QualityScannerAdapter` contract + ESLint JSON adapter (`scanners.ts`, `--eslint <files>`)
- [x] QLT-003 Findings summary metrics (by category/severity/status/provider) in every sync report
- [x] QLT-004 Severity policy gate (`--gate-severity <sev>`, exit code 1 on open violations)

Remaining:

- [x] Quality metrics trend reporting across syncs (`computeTrend` in sync.ts, `SecuritySyncTrend` in types.ts, trend included in `SecuritySyncReport`)
- [x] QLT-001 Audit existing deterministic quality rules — 9 TS-compiler-API rules in `reviewer/src/rules.ts` (5 security, 1 reliability, 2 maintainability, 1 correctness); 5 scanner adapters (ESLint, Ruff, Clippy, go vet, Semgrep) in `packages/security/src/scanners.ts`

**Exit criteria:** reproducible security and quality findings with source evidence.

## Phase 3 — Multi-tenant SaaS & GitHub-connected review (P1) — COMPLETE (vertical slice)

A production multi-tenant layer was added on top of the existing review/security/remediation/queue engines:

- **Production identity** — GitHub OAuth authorization-code flow (Node `crypto`/`fetch`, no new auth dependency), opaque DB-backed sessions (SHA-256 hashes), expiration/revocation, account linking via verified email, protected routes, fail-closed when unconfigured. OAuth login is distinct from GitHub App install.
- **Multi-tenant schema** — migration `packages/github/migrations/007_phase3_multi_tenant.sql` (users, identities, sessions, organizations, memberships, invitations, installations, repositories, repository_access, review_runs/specialist_runs/findings, ai_usage_events/pricing, nullable `organization_id` on legacy tables). Roles: `OWNER`, `ADMIN`, `DEVELOPER`, `SECURITY_REVIEWER`, `READ_ONLY`.
- **Tenant authorization** — `requireOrganizationId`/`requireOrganizationRole`; organization-scoped reads across dashboard, security, operations, remediation, audit, reviews and AI usage; active-org selection validated against membership.
- **GitHub App lifecycle webhooks** — `installation`/`installation_repositories` persisted idempotently by delivery ID; repo sync/selection; org association; short-lived installation tokens never persisted.
- **Review persistence** — dedupe by `(installation_id, repository_id, pull_request_number, head_sha)`; worker lease fencing; lifecycle queued/running/completed/failed/cancelled.
- **API routes** — auth (login/callback/logout/link), organizations, members/invitations, GitHub installations/repositories, pull requests/review runs, AI usage. Assistant requires `assistant:use`.
- **Frontend API boundary** — demo only under explicit `FORGEIQ_DEMO_MODE=true`; otherwise live backend adapter with honest unavailable states.
- **Tests** — OAuth state signing/verification, next-path sanitization, session tokens and cookie parsing; full typecheck/test/build green.

Remaining gaps (tracked honestly): PostgreSQL integration tests are opt-in locally (they run in CI on PostgreSQL 16/17); several `ForgeIQApi` methods return honest empty/unavailable values until their backend endpoints exist (audited in `apps/web/src/lib/forgeiq/README.md`); `@forgeiq/security` dist needed a `turbopackIgnore` workaround for Next.js turbopack; live GitHub App publication and production PostgreSQL rollout remain deployment acceptance checks. Phase 3 landed on `main` through PR #43; PR #41 remains open upstream and is not merged automatically.

## Phase 4 — Automated fix PRs (P1): remediation engine — COMPLETE

Delivered (`@forgeiq/remediation` package):

- [x] AI-001 Remediation contracts + strict state machine (`planned → patch-generated → validating → validated → approved → published`, plus `failed`/`rejected`/`escalated`)
- [x] AI-007 Remediation policy implementing the PR-generation table (malware/secret always escalate; dep bumps allowed; code patches off by default; path allowlist + size limits; approval required for all)
- [x] AI-002 Finding→remediation planner (`planRemediation`, deterministic, side-effect free)
- [x] AI-003 `PatchGenerator` interface + deterministic dependency-bump generator (format-preserving manifest rewrite, fixedVersion from advisory evidence, range-operator prefix preserved — `^4.17.20` → `^4.17.21`)
- [x] AI-005 Deterministic patch validation (non-empty, size, path allowlist, manifest parseability, dependency-scope verification against base files)
- [x] AI-006 Independent review pass (fingerprint linkage, state, validation-gate re-check)
- [x] Pipeline orchestration `runRemediationPipeline` → jobs stop at `validated`, never publish/merge
- [x] Batch reporting (`buildRemediationBatchReport`, markdown + JSON) and `forgeiq security-remediate` CLI command (dependency findings from the findings store → validated patches; `--finding` for single runs). Verified end-to-end against a fixture checkout.
- [x] Durable remediation job store (`RemediationJobStore`: InMemory/JSONL/Postgres `remediation_jobs` table) + `--job-store` CLI option; validated findings transition to `fix-validated`; re-runs skip already-remediated findings
- [x] AI-003 AI patch providers: `createAiPatchGenerator` wraps any `ReviewModelProvider` (OpenAI/Anthropic/Gemini) for `code-patch` actions — untrusted output filtered to target paths, then deterministic validation + independent review; `generators` per-action dispatch in the pipeline
- [x] CLI wiring: `security-remediate --allow-code-patch` (requires `--ai --model`) enables code-security/code-quality findings — loads referenced source files (≤256KB) as patch context, applies an expanded path allowlist policy, and routes `code-patch` plans to the AI generator while dependency bumps stay deterministic

Remaining:

- [x] AI-004 Isolated execution: `SandboxExecutor` interface + `DockerSandboxExecutor` (`--network none`, read-only rootfs, tmpfs `/tmp`, non-root user, memory/CPU/PID limits, hard timeout with container force-removal, workspace path-traversal guard). Pipeline `execution` option runs the patched workspace post-static-validation and appends a `sandbox-execution` check. CLI: `security-remediate --validate-command "<cmd>" [--sandbox-image <img>]`.
- [x] Test/lint/typecheck execution during validation via `--validate-command` (sandbox-first; note `--network none` means dependency installs can't run inside — use images with preinstalled toolchains/deps)
- [x] Lockfile regeneration: pipeline `lockfile` step runs a fixed command in the sandbox post-patch (bridge network for registry egress only), collects `package-lock.json`/`npm-shrinkwrap.json`/`yarn.lock`/`pnpm-lock.yaml`, merges them into the patch before validation. CLI: `security-remediate --regen-lockfile "<cmd>"`. Sandbox gained `collectPaths` (rw workspace only when collecting) and per-request `network` mode; lockfiles exempt from per-file size cap and excluded from dependency-scope JSON checks.
- [x] Worker integration: `runRemediationSweep` shared sweep (CLI `security-remediate` now delegates to it) + worker `FORGEIQ_REMEDIATION_*` config — periodic sweeps over `owner/name=/checkout` repos using the shared Postgres findings/job stores; optional AI code patches reuse the worker's review provider; sandbox validate/lockfile commands supported

## Phase 4 — Automated fix PRs (P1): publication and permission audit — COMPLETE (all 8 trust boundaries verified)

Delivered:

- [x] PR-001/002/003 `publishFixPullRequest` in `@forgeiq/github` — Git Data API flow (tree → commit → ref → PR), draft-by-default, atomic multi-file patches, injectable fetch
- [x] PR-004 PR body includes action/rationale, per-check validation results, finding fingerprint reference, and safety notice
- [x] PR-006 Duplicate-PR protection (existing open PR for the head branch is reused) + stale-patch guard in `security-publish` (skips when patch base ≠ base head unless `--allow-stale`)
- [x] `publishRemediationJob` — enforces `approved` state + passed validation/review before publishing; transitions job to `published` with branch/commit/PR metadata
- [x] `forgeiq security-publish` — `--approve` (validated→approved), `--ready` (non-draft), `--allow-stale`, `--finding`; updates findings to `pr-open`

- [x] PR-005 `createRemediationCheckRun` publishes a `forgeiq/remediation-validation` success check run on the fix head commit (advisory, linked to the PR); best-effort during publish
- [x] PR-007 `forgeiq security-track` polls published fix PRs via `fetchPullRequestMergeState`; merged PRs stamp `publication.mergedAt` and move findings to `resolved` (poll-based; webhook-driven tracking remains an option)
- [x] GitHub App permission audit: manifest now requests `contents:write` + `pull_requests:write` + `checks:write` (fix publishing) and `vulnerability_alerts`/`code_scanning_alerts`/`secret_scanning_alerts` read (alert ingestion). Fixed a real bug: `dependabot_alerts` is not a valid GitHub App permission — the correct slug is `vulnerability_alerts`

### Phase 4 Permission Audit — all 8 trust boundaries verified

| Trust boundary | Status | Implementation |
|---|---|---|
| 1. Isolated execution for untrusted code — containers | ✅ | `DockerSandboxExecutor` (`--network none`, read-only rootfs, tmpfs, non-root, memory/CPU/PID limits, hard timeout, force-removal) |
| 2. Source/comments/READMEs are untrusted AI input | ✅ | `SAFE_PATH` regex in `fix-pr-publisher.ts`; findings validated against changed lines and exact source evidence |
| 3. Separate alert-read from branch-write/PR-create permissions | ✅ | OPS-004: `FORGEIQ_SECURITY_SYNC_TOKEN_ENV` (read-only PAT) vs `FORGEIQ_SECURITY_SYNC_INSTALLATION_ID` (scoped App token); fix publishing uses separate write token |
| 4. Patch path allowlists; CPU/memory/time/egress limits | ✅ | `SAFE_PATH` regex; sandbox resource limits; `maxExecutions` budget |
| 5. No tokens/credentials exposed to repository code | ✅ | Tokens via env vars/options only; never embedded in patches or PR content |
| 6. Explicit approval for high-risk changes; full audit trail | ✅ | `publishRemediationJob` requires state `approved`; `security-publish --approve` explicitly transitions; `RemediationAuditLog` records all publish events |
| 7. Remediation bound to original commit SHA; stale patches rejected | ✅ | `baseSha` 40-char SHA validation; stale-patch detection comparing patch base vs base head; `--allow-stale` override |
| 8. No autonomous merging | ✅ | PRs draft by default; `--ready` required for ready-for-review; check runs advisory by default; PR body states "ForgeIQ never merges its own remediation PRs" |

## Phase 5 — Production readiness (P2)

- [x] OPS-002 Remediation audit logs — `RemediationAuditLog` (InMemory/JSONL/Postgres `remediation_audit` table); events for sweep outcomes, approvals, publishes, skips, merges, dead-letters; CLI `--audit <path>|postgres` on security-remediate/publish/track; worker always audits to Postgres
- [x] OPS-003 Retry/recovery/dead-letter — failed jobs retry on subsequent sweeps with grafted history (attempt counts accumulate); `maxAttempts` (default 3, `--max-attempts`, `FORGEIQ_REMEDIATION_MAX_ATTEMPTS`) dead-letters exhausted findings with a `sweep.dead-letter` audit event; terminal `escalated`/`rejected` states no longer retry; targeted `--finding` reruns bypass dead-letter
- [x] OPS-001 Security sync monitoring — periodic `syncRepositorySecurityAlerts` sweeps in the worker (`FORGEIQ_SECURITY_SYNC_ENABLED`, interval/REPOS/PROVIDERS/GATE_SEVERITY), structured `security_sync_sweep_complete` logs per repo with provider/findings/stale/gate status, per-repo failures isolated and logged
- [x] OPS-004 Tenant/repository permission isolation — sync credential is configurable per deployment: read-only PAT via `FORGEIQ_SECURITY_SYNC_TOKEN_ENV` (recommended, isolates sync from write creds) or scoped GitHub App installation token via `FORGEIQ_SECURITY_SYNC_INSTALLATION_ID` (least-privilege read perms); synced repos are an explicit allowlist, credentials never logged
- [x] OPS-005 Cost/execution budgets — `maxFindings` per sweep (deferred candidates reported), `DockerSandboxExecutor.maxExecutions` shared across lockfile+validation runs, `FORGEIQ_REMEDIATION_MAX_FINDINGS_PER_SWEEP`/`MAX_SANDBOX_RUNS` worker env, CLI `--max-findings`/`--max-sandbox-runs`; AI patch calls bounded by maxFindings (1 model call per code finding)
- [x] OPS-006 End-to-end GitHub App acceptance (MOCKED IMPLEMENTED AND VERIFIED; LIVE NOT EXECUTED) — deterministic in-process acceptance suite `packages/github/src/acceptance.test.ts` runs signed webhook intake → dedupe → worker claim/heartbeat → PR fetch → analysis → persistence hook → inline review + advisory check run at the exact head → ack, plus stale/closed/draft safety, duplicate-head suppression, concurrent claim, lease loss and expired-lease recovery. Installation lifecycle parsing covers created/suspended/unsuspended/deleted/repo added/removed. The opt-in live runner (`pnpm test:live:github`, `FORGEIQ_GITHUB_ACCEPTANCE=1`) now also verifies installation account/permissions/suspension/repository selection and writes a sanitized JSON report (`docs/LIVE-GITHUB-APP-ACCEPTANCE.md`). Live acceptance is **NOT EXECUTED** — no disposable GitHub App installation, credentials or HTTPS receiver were available.
- [x] OPS-007 Security and AI remediation benchmarks — `@forgeiq/benchmarks` package (`pnpm bench`): deterministic synthetic workloads measuring small/large fingerprint batches, small/medium/large/large-location SARIF ingestion, in-memory findings-store upserts/duplicates/batches/queries, optional PostgreSQL store suites (skipped unless `FORGEIQ_POSTGRES_URL` is set), Dependency sync, remediation planning, dependency patch generation, path allowlists, manifest and code-patch validation, independent review, the static pipeline, and an end-to-end sweep over a temp checkout. Reports ops/sec, mean/p50/p95/p99 latency, heap delta, workload size and runtime metadata; writes a machine-readable `forgeiq.bench.report.v1` JSON report with `--json <path>`. Reproducible baseline and hardware assumptions are recorded in `docs/BENCHMARKS.md` and `docs/benchmarks/baseline.json`; PostgreSQL store suites were executed locally on PostgreSQL 16.16 and 17.12 (`docs/benchmarks/postgresql-16.json`, `docs/benchmarks/postgresql-17.json`).
- [ ] Production deployment acceptance — canonical hosting split: `apps/web` on Vercel (linked project, root `apps/web`), webhook/worker/PostgreSQL on Render via `render.yaml`. Executed locally on disposable PostgreSQL clusters: PostgreSQL 16.16 integration suite 11/11 × 3 runs, PostgreSQL 17.12 integration suite 11/11 × 3 runs, and a disposable `pg_dump`/restore verification (row counts, 78 indexes, 32 foreign keys, lease/fencing and organization-scoped data intact; disposables destroyed). Live cloud deployment on Vercel/Render remains **NOT EXECUTED**; CI runs the PostgreSQL 16/17 matrix.

## Trust boundaries (mandatory for Phases 3–4)

1. Isolated execution for untrusted repository code — containers, not just timeouts
2. Source files, comments, READMEs, dependency metadata are untrusted AI input
3. Separate alert-read permissions from branch-write/PR-create permissions
4. Patch path allowlists; CPU/memory/time/egress limits
5. No GitHub tokens or model credentials exposed to repository code
6. Explicit approval for high-risk changes; full audit trail
7. Remediation bound to original commit SHA; stale patches rejected
8. **No autonomous merging** — branch protection and human review preserved

## PR generation policy

| Finding | Automated action |
| --- | --- |
| Vulnerable dep, safe upgrade | Dependency-update PR |
| Missing security validation | Code patch PR |
| Insecure API usage | Minimal remediation PR |
| Code-quality issue | Quality improvement PR |
| Confirmed malicious dep | Block retention; propose removal/replacement |
| Uncertain malware finding | Escalate to human review |
| Secret exposure | Recommend revocation; never commit replacement secrets |

## Release gates

| Metric | Target |
| --- | --- |
| Alert ingestion completeness | 100% of supported fixtures |
| Duplicate findings | 0 |
| Source attribution | 100% |
| Critical finding evidence | 100% |
| Patch validation | 100% of published fix PRs |
| Unauthorized PR creation / stale patches / autonomous merges | 0 |
| Security regression tests | All pass |

Required adversarial scenarios: duplicate webhook delivery, revoked tokens, rate limits, malware false ±, prompt injection via repo content, breaking upgrades, patches introducing new vulns, malicious install scripts, worker crashes mid-remediation, concurrent remediation on same commit, repo drift during patching, failed CI.

## Known follow-ups

- Webhook ingestion of `dependabot_alert` / `code_scanning_alert` / `secret_scanning_alert` events (sync is currently pull-based; push events can reuse the durable queue)
- Install-script/suspicious-behavior heuristics for malware detection (blocklist is name-based only)
- SARIF findings from dropped `--sarif` inputs are not tracked as stale (local ingestions are opt-in per run)
