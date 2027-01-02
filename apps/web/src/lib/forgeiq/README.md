# ForgeIQ server integration layer

Server-only application service layer between the Next.js web console and the
ForgeIQ PostgreSQL stores. Browser components never import this directory
directly; they call the `/api/forgeiq/*` and `/api/auth/*` route handlers or
receive data from a server component.

## API gap audit (Phase 5)

The web console's `ForgeIQApi` surface is larger than the implemented backend routes.
Unimplemented methods keep honest empty/unavailable states; they never fabricate data or
return success for a missing operation. Nothing is fabricated here.

| Capability | Frontend contract | Backend route | Domain store / service | Status |
| --- | --- | --- | --- | --- |
| Repository detail | repository detail screens | `GET /api/forgeiq/github/installations` (list) | `forgeiq_organization_repositories`, `forgeiq_pull_requests` | Partial — list exists, per-repository detail endpoint not implemented |
| Engineering metrics | `getEngineeringMetrics()` | none (dashboard summary only) | `dashboard.ts` (org-scoped aggregates) | Unavailable — adapter returns empty metrics; dashboard route covers summary |
| AI provider policies | `getAiProviderSettings()` | none | `ai-pricing.ts`, `forgeiq_ai_usage_events`, worker env config | Unavailable — provider configuration is deployment env, not a stored org policy |
| Review policies | `getReviewPolicy()` | none | reviewer rules + worker env (`FORGEIQ_WORKER_CHECK_POLICY`) | Unavailable — policy is deployment config; UI shows honest state |
| Security policies | `getSecurityPolicy()` | none | security sync worker env (`FORGEIQ_SECURITY_SYNC_GATE_SEVERITY`) | Unavailable — no persisted org policy table |
| Team members | `getTeamMembers()` | `/api/forgeiq/organizations/[id]/members` (GET/POST/PATCH/DELETE) | `organizations.ts`, `forgeiq_organization_memberships` | Live adapter wired for listing; two-factor and per-member repository scopes report honest defaults (not tracked server-side) |
| Invitations | `listTeamInvitations()` | `/api/forgeiq/organizations/[id]/invitations`, `/api/forgeiq/invitations/accept` | `organizations.ts`, `forgeiq_organization_invitations` | Route implemented; live adapter returns `[]` (adapter wiring gap) |
| Notifications | `getNotifications()` | none | no notification store/table | Unavailable — no backend domain exists |
| Onboarding | `getOnboardingOptions()` | `/api/forgeiq/github/installations/connect`, `/api/forgeiq/organizations` | `installations.ts`, `organizations.ts` | Partial — install + org creation exist; adapter returns empty option lists and no onboarding state is persisted |
| Search | `getSearchIndex()` | `GET /api/forgeiq/reviews` (query params) | `reviews.ts`, `forgeiq_pull_requests` | Partial — PR inbox search works; global search index is unavailable (`[]`) |

This audit must be updated (and endpoints added) only when the backing domain data and
business operation exist. Billing/subscription is intentionally out of scope for this phase.

```
Browser / RSC
   │
   ▼
app/api/forgeiq/*  app/api/auth/*   routeHandler: request id, logs, errors, origin check
   │
   ▼
lib/forgeiq/services/*       ForgeIQ application service layer
   ├─ config.ts              auth modes, GitHub OAuth, demo flag, secrets/TTL
   ├─ auth.ts                permissions, principal, org role guards
   ├─ sessions.ts            opaque sessions, active-org validation, principals
   ├─ oauth.ts               GitHub OAuth login/callback/link helpers
   ├─ github-app.ts          GitHub App credentials + short-lived installation tokens
   ├─ audit.ts               platform audit table + remediation_audit
   ├─ dashboard.ts           live metrics + platform status
   ├─ security.ts            PostgresSecurityFindingsStore + read queries
   ├─ remediation.ts         PostgresRemediationJobStore + publishRemediationJob
   ├─ operations.ts          PostgresGitHubReviewQueue + queue read queries
   ├─ organizations.ts       orgs, members, invitations (tenant-scoped)
   ├─ installations.ts       GitHub installations, repos, sync, status
   ├─ reviews.ts             pull requests, review runs, review detail
   └─ ai-usage.ts            AI usage aggregations
   │
   ▼
ForgeIQ PostgreSQL           migration 007 multi-tenant schema + existing tables
```

## Reused ForgeIQ packages

| Module | Package |
| --- | --- |
| Security findings store, types | `@forgeiq/security` (`PostgresSecurityFindingsStore`, `SecurityFinding`) |
| Remediation job store, state machine, publish | `@forgeiq/remediation` (`PostgresRemediationJobStore`, `transition`, `publishRemediationJob`, `PostgresRemediationAuditLog`) |
| Review queue snapshot + dead-letter replay | `@forgeiq/github` (`PostgresGitHubReviewQueue.getOperationalSnapshot`, `requeueDeadLetter`) |
| GitHub platform store (installations, repos, review runs, usage) | `@forgeiq/github` (`GitHubPlatformStore`) |
| Severity contract | `@forgeiq/contracts` (`ReviewSeverity`) |

## Authentication

ForgeIQ supports two server-authoritative auth adapters:

- **`identity-provider`** — GitHub OAuth authorization-code flow. Sessions are opaque 256-bit tokens; PostgreSQL stores the SHA-256 hash, expiry and revocation state. Enabled whenever GitHub OAuth client credentials and PostgreSQL are configured (even outside production).
- **`local-dev`** — an explicit local operator (default outside production), role from `FORGEIQ_WEB_DEV_ROLE` (default `read-only`).
- **`unconfigured`** — production without an identity provider fails closed with `AUTH_NOT_CONFIGURED`; no homemade password auth.

Demo mode requires explicit `FORGEIQ_DEMO_MODE=true` and is never a silent fallback.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `FORGEIQ_POSTGRES_URL` (or `DATABASE_URL`) | PostgreSQL connection for all live reads/writes. Absent → live screens show **Unavailable**, never fabricated numbers. |
| `FORGEIQ_GITHUB_OAUTH_CLIENT_ID` / `FORGEIQ_GITHUB_OAUTH_CLIENT_SECRET` | GitHub OAuth client for console sign-in. Distinct from the GitHub App used for repository access. |
| `FORGEIQ_GITHUB_OAUTH_REDIRECT_URI` | Optional OAuth redirect override. |
| `FORGEIQ_SESSION_SECRET` | Session / state signing secret (at least 16 characters). |
| `FORGEIQ_SESSION_TTL_SECONDS` | Session lifetime in seconds (default 28800). |
| `FORGEIQ_WEB_AUTH_MODE` | `local-dev`, `identity-provider` or `unconfigured`. |
| `FORGEIQ_WEB_DEV_ROLE` | Local-dev role (default `read-only`). |
| `FORGEIQ_DEMO_MODE` | `true` enables the demo adapter explicitly. |
| `FORGEIQ_GITHUB_APP_ID` / `FORGEIQ_GITHUB_APP_PRIVATE_KEY[_FILE]` | GitHub App credentials for repository access (short-lived installation tokens only). |
| `FORGEIQ_GITHUB_APP_SLUG` | GitHub App slug for install links. |
| `FORGEIQ_GITHUB_WEBHOOK_SECRET` | GitHub webhook signing secret. |
| `FORGEIQ_WEBHOOK_PUBLIC_URL` | Public webhook URL for health reporting. |
| `FORGEIQ_INTERNAL_SECRET` | Optional trusted server-to-server bearer secret for internal mutations. |

## Routes

### Authentication
| Method | Route | Permission | Notes |
| --- | --- | --- | --- |
| GET | `/api/auth/github` | none | Starts GitHub OAuth sign-in; sets signed state cookie. |
| GET | `/api/auth/github/callback` | none | Exchanges code, creates session, sets session cookie. |
| POST | `/api/auth/logout` | none | Revokes session and clears cookies. |
| POST | `/api/auth/github/link` | authenticated | Links a GitHub account to the signed-in user. |

### Multi-tenant
| Method | Route | Permission | Notes |
| --- | --- | --- | --- |
| GET | `/api/forgeiq/organizations` | `organization:read` | List orgs for the active user. |
| POST | `/api/forgeiq/organizations` | `organization:manage` | Create an organization (creator becomes OWNER). |
| GET/PATCH | `/api/forgeiq/organizations/[id]` | `organization:read` / `organization:manage` | Get or update an organization. |
| GET | `/api/forgeiq/organizations/[id]/members` | `members:read` | List members. |
| POST | `/api/forgeiq/organizations/[id]/members` | `members:manage` | Invite a member. |
| PATCH/DELETE | `/api/forgeiq/organizations/[id]/members/[userId]` | `members:manage` | Update role / remove a member. |
| GET/POST | `/api/forgeiq/organizations/[id]/invitations` | `members:read` / `members:manage` | List / revoke invitations. |
| POST | `/api/forgeiq/invitations/accept` | `organization:read` | Accept an invitation by token. |

### GitHub App
| Method | Route | Permission | Notes |
| --- | --- | --- | --- |
| GET | `/api/forgeiq/github` | `github:read` | Installation status + webhook/sync health. |
| GET | `/api/forgeiq/github/installations` | `github:read` | Installations + repositories for the active org. |
| POST | `/api/forgeiq/github/installations/connect` | `github:manage` | Complete an App installation setup callback. |
| POST | `/api/forgeiq/github/installations/[id]/sync` | `github:manage` | Sync repositories from GitHub. |
| POST | `/api/forgeiq/github/repositories/[id]/select` | `github:manage` | Select/deselect a repository. |
| POST | `/api/forgeiq/github/repositories/[id]/refresh` | `github:manage` | Refresh pull requests from GitHub. |

### Reviews & AI usage
| Method | Route | Permission | Notes |
| --- | --- | --- | --- |
| GET | `/api/forgeiq/reviews` | `reviews:read` | PR inbox (search/filter/sort/pagination). |
| GET | `/api/forgeiq/reviews/runs` | `reviews:read` | Review run summaries. |
| GET | `/api/forgeiq/reviews/[id]` | `reviews:read` | Review workspace detail (run, specialists, findings). |
| GET | `/api/forgeiq/ai-usage` | `usage:read` | AI usage aggregations (explicit pricing only). |

Existing routes (`/api/forgeiq/dashboard`, `security/*`, `remediation/*`, `operations/queue`, `audit`, `status`, `assistant`) remain; `assistant` now requires `assistant:use`.

Responses use `{ data, meta: { requestId, pagination? } }`; errors use
`{ error: { code, message, requestId, details? } }`.

## Permissions

Roles: `OWNER`, `ADMIN`, `DEVELOPER`, `SECURITY_REVIEWER`, `READ_ONLY` (mapped to platform roles `owner`, `admin`, `developer`, `security-reviewer`, `read-only`).
Permissions are enforced in `authorize()` on the server for every route; tenant scope is derived from the authenticated principal's active organization, never from the client.

## New storage (migration `007_phase3_multi_tenant.sql`)

Idempotent, non-destructive. Adds `forgeiq_users`, `forgeiq_identities`,
`forgeiq_sessions`, `forgeiq_organizations`, `forgeiq_organization_memberships`,
`forgeiq_organization_invitations`, `forgeiq_github_installations`,
`forgeiq_installation_events`, `forgeiq_organization_repositories`,
`forgeiq_repository_access`, `forgeiq_pull_requests`, `forgeiq_review_runs`,
`forgeiq_review_specialist_runs`, `forgeiq_review_findings`,
`forgeiq_ai_usage_events`, `forgeiq_ai_pricing`, and nullable `organization_id`
on legacy platform tables (`security_findings`, `remediation_jobs`,
`remediation_audit`, `forgeiq_platform_audit`). Existing rows keep `NULL`
`organization_id`; tenant-scoped requests filter by organization.

## Honest gaps (not implemented yet)

- PostgreSQL integration tests are opt-in and skipped without `DATABASE_URL`/`FORGEIQ_POSTGRES_URL` (no local server/client).
- Several `ForgeIQApi` methods (repository detail, engineering metrics, AI/provider/review/security policy, team members/invitations, notifications, onboarding, search) return honest empty/unavailable values until their backend endpoints exist.
- Live GitHub App publication and production PostgreSQL rollout remain separate deployment acceptance checks.
