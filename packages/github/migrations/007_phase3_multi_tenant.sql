-- ForgeIQ Phase 3 multi-tenant SaaS schema.
-- Idempotent, non-destructive migration for PostgreSQL 16+.
-- Existing platform rows keep NULL organization_id and are only visible to
-- legacy local development; tenant-scoped requests always filter by organization.

CREATE TABLE IF NOT EXISTS forgeiq_users (
  id text PRIMARY KEY,
  email text NOT NULL,
  display_name text NOT NULL,
  avatar_url text,
  email_verified boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS forgeiq_users_email_lower_uidx
  ON forgeiq_users (lower(email));

CREATE TABLE IF NOT EXISTS forgeiq_identities (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES forgeiq_users(id) ON DELETE CASCADE,
  provider text NOT NULL,
  provider_subject text NOT NULL,
  email text,
  email_verified boolean NOT NULL DEFAULT false,
  profile jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT forgeiq_identities_provider_subject_uidx UNIQUE (provider, provider_subject)
);

CREATE INDEX IF NOT EXISTS forgeiq_identities_user_idx ON forgeiq_identities (user_id);

CREATE TABLE IF NOT EXISTS forgeiq_sessions (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES forgeiq_users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  user_agent text,
  CONSTRAINT forgeiq_sessions_expiry_after_creation CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS forgeiq_sessions_user_idx ON forgeiq_sessions (user_id, expires_at DESC);
CREATE INDEX IF NOT EXISTS forgeiq_sessions_active_idx ON forgeiq_sessions (expires_at) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS forgeiq_organizations (
  id text PRIMARY KEY,
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  plan text NOT NULL DEFAULT 'starter',
  billing_email text,
  security_contact text,
  region text NOT NULL DEFAULT 'us',
  data_retention_days integer NOT NULL DEFAULT 30 CHECK (data_retention_days BETWEEN 1 AND 3650),
  ai_review_opt_in boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS forgeiq_organization_memberships (
  organization_id text NOT NULL REFERENCES forgeiq_organizations(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES forgeiq_users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('OWNER', 'ADMIN', 'DEVELOPER', 'SECURITY_REVIEWER', 'READ_ONLY')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);

CREATE INDEX IF NOT EXISTS forgeiq_memberships_user_idx ON forgeiq_organization_memberships (user_id);

CREATE TABLE IF NOT EXISTS forgeiq_organization_invitations (
  id text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES forgeiq_organizations(id) ON DELETE CASCADE,
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('OWNER', 'ADMIN', 'DEVELOPER', 'SECURITY_REVIEWER', 'READ_ONLY')),
  token_hash text NOT NULL UNIQUE,
  invited_by_user_id text REFERENCES forgeiq_users(id) ON DELETE SET NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by_user_id text REFERENCES forgeiq_users(id) ON DELETE SET NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS forgeiq_invitations_pending_uidx
  ON forgeiq_organization_invitations (organization_id, lower(email))
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS forgeiq_invitations_org_idx
  ON forgeiq_organization_invitations (organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS forgeiq_github_installations (
  id text PRIMARY KEY,
  organization_id text REFERENCES forgeiq_organizations(id) ON DELETE SET NULL,
  github_installation_id bigint NOT NULL UNIQUE,
  account_id bigint,
  account_login text,
  account_type text,
  repository_selection text NOT NULL DEFAULT 'selected'
    CHECK (repository_selection IN ('all', 'selected')),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'deleted')),
  permissions jsonb NOT NULL DEFAULT '{}'::jsonb,
  events jsonb NOT NULL DEFAULT '[]'::jsonb,
  installed_at timestamptz,
  suspended_at timestamptz,
  deleted_at timestamptz,
  last_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS forgeiq_installations_org_idx
  ON forgeiq_github_installations (organization_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS forgeiq_installation_events (
  id text PRIMARY KEY,
  github_installation_id bigint NOT NULL,
  organization_id text REFERENCES forgeiq_organizations(id) ON DELETE SET NULL,
  delivery_id text,
  event_type text NOT NULL,
  action text,
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS forgeiq_installation_events_delivery_uidx
  ON forgeiq_installation_events (delivery_id, event_type) WHERE delivery_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS forgeiq_installation_events_install_idx
  ON forgeiq_installation_events (github_installation_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS forgeiq_organization_repositories (
  id text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES forgeiq_organizations(id) ON DELETE CASCADE,
  installation_id text NOT NULL REFERENCES forgeiq_github_installations(id) ON DELETE CASCADE,
  github_repository_id bigint NOT NULL,
  name text NOT NULL,
  full_name text NOT NULL,
  owner_login text NOT NULL,
  private boolean NOT NULL DEFAULT true,
  default_branch text NOT NULL DEFAULT 'main',
  html_url text,
  language text,
  archived boolean NOT NULL DEFAULT false,
  disabled boolean NOT NULL DEFAULT false,
  selected boolean NOT NULL DEFAULT true,
  last_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT forgeiq_org_repositories_github_uidx UNIQUE (installation_id, github_repository_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS forgeiq_org_repositories_org_full_name_uidx
  ON forgeiq_organization_repositories (organization_id, lower(full_name));
CREATE INDEX IF NOT EXISTS forgeiq_org_repositories_org_idx
  ON forgeiq_organization_repositories (organization_id, full_name);
CREATE INDEX IF NOT EXISTS forgeiq_org_repositories_installation_idx
  ON forgeiq_organization_repositories (installation_id);

CREATE TABLE IF NOT EXISTS forgeiq_repository_access (
  id text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES forgeiq_organizations(id) ON DELETE CASCADE,
  repository_id text NOT NULL REFERENCES forgeiq_organization_repositories(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES forgeiq_users(id) ON DELETE CASCADE,
  access_level text NOT NULL DEFAULT 'read' CHECK (access_level IN ('read', 'write', 'admin')),
  granted_by_user_id text REFERENCES forgeiq_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT forgeiq_repository_access_repo_user_uidx UNIQUE (repository_id, user_id)
);

CREATE INDEX IF NOT EXISTS forgeiq_repository_access_org_idx
  ON forgeiq_repository_access (organization_id, user_id);

CREATE TABLE IF NOT EXISTS forgeiq_pull_requests (
  id text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES forgeiq_organizations(id) ON DELETE CASCADE,
  repository_id text NOT NULL REFERENCES forgeiq_organization_repositories(id) ON DELETE CASCADE,
  installation_id text NOT NULL REFERENCES forgeiq_github_installations(id) ON DELETE CASCADE,
  number integer NOT NULL CHECK (number > 0),
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  author_login text NOT NULL DEFAULT 'unknown',
  author_name text,
  author_avatar_url text,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'draft', 'merged', 'closed')),
  draft boolean NOT NULL DEFAULT false,
  head_branch text NOT NULL DEFAULT '',
  base_branch text NOT NULL DEFAULT 'main',
  head_sha text NOT NULL DEFAULT '',
  base_sha text NOT NULL DEFAULT '',
  additions integer NOT NULL DEFAULT 0,
  deletions integer NOT NULL DEFAULT 0,
  changed_files integer NOT NULL DEFAULT 0,
  commits integer NOT NULL DEFAULT 0,
  ci_status text NOT NULL DEFAULT 'neutral' CHECK (ci_status IN ('passing', 'failing', 'pending', 'neutral')),
  html_url text NOT NULL DEFAULT '',
  labels jsonb NOT NULL DEFAULT '[]'::jsonb,
  merged_at timestamptz,
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT forgeiq_pull_requests_repo_number_uidx UNIQUE (repository_id, number)
);

CREATE INDEX IF NOT EXISTS forgeiq_pull_requests_org_activity_idx
  ON forgeiq_pull_requests (organization_id, last_activity_at DESC, number DESC);
CREATE INDEX IF NOT EXISTS forgeiq_pull_requests_org_state_idx
  ON forgeiq_pull_requests (organization_id, state);

CREATE TABLE IF NOT EXISTS forgeiq_review_runs (
  id text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES forgeiq_organizations(id) ON DELETE CASCADE,
  installation_id text NOT NULL REFERENCES forgeiq_github_installations(id) ON DELETE CASCADE,
  repository_id text NOT NULL REFERENCES forgeiq_organization_repositories(id) ON DELETE CASCADE,
  pull_request_number integer NOT NULL CHECK (pull_request_number > 0),
  pull_request_id text,
  repository_full_name text NOT NULL DEFAULT '',
  title text NOT NULL DEFAULT '',
  author_login text,
  head_sha text NOT NULL,
  base_sha text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  worker_id text,
  lease_token text,
  lease_expires_at timestamptz,
  summary text,
  risk_level text CHECK (risk_level IS NULL OR risk_level IN ('low', 'medium', 'high', 'critical')),
  risk_score integer CHECK (risk_score IS NULL OR risk_score BETWEEN 0 AND 100),
  confidence numeric(5, 4) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  model_usage jsonb,
  deterministic_rules jsonb,
  diagnostics jsonb NOT NULL DEFAULT '{}'::jsonb,
  failure_code text,
  failure_message text,
  started_at timestamptz,
  completed_at timestamptz,
  failed_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT forgeiq_review_runs_dedupe_uidx
    UNIQUE (installation_id, repository_id, pull_request_number, head_sha),
  CONSTRAINT forgeiq_review_runs_terminal_time_chk CHECK (
    (status = 'completed' AND completed_at IS NOT NULL)
    OR (status = 'failed' AND failed_at IS NOT NULL)
    OR (status = 'cancelled' AND cancelled_at IS NOT NULL)
    OR status IN ('queued', 'running')
  )
);

CREATE INDEX IF NOT EXISTS forgeiq_review_runs_org_created_idx
  ON forgeiq_review_runs (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS forgeiq_review_runs_pr_idx
  ON forgeiq_review_runs (repository_id, pull_request_number, created_at DESC);
CREATE INDEX IF NOT EXISTS forgeiq_review_runs_active_idx
  ON forgeiq_review_runs (lease_expires_at) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS forgeiq_review_specialist_runs (
  id text PRIMARY KEY,
  review_run_id text NOT NULL REFERENCES forgeiq_review_runs(id) ON DELETE CASCADE,
  organization_id text NOT NULL REFERENCES forgeiq_organizations(id) ON DELETE CASCADE,
  specialist text NOT NULL CHECK (specialist IN ('security', 'correctness', 'reliability', 'performance', 'testing')),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'skipped', 'failed')),
  provider text,
  model text,
  summary text,
  confidence numeric(5, 4) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  error_code text,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT forgeiq_review_specialist_runs_uidx UNIQUE (review_run_id, specialist)
);

CREATE INDEX IF NOT EXISTS forgeiq_review_specialist_runs_org_idx
  ON forgeiq_review_specialist_runs (organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS forgeiq_review_findings (
  id text PRIMARY KEY,
  review_run_id text NOT NULL REFERENCES forgeiq_review_runs(id) ON DELETE CASCADE,
  organization_id text NOT NULL REFERENCES forgeiq_organizations(id) ON DELETE CASCADE,
  fingerprint text NOT NULL,
  rule_id text NOT NULL DEFAULT '',
  specialist text NOT NULL CHECK (specialist IN ('security', 'correctness', 'reliability', 'performance', 'testing')),
  category text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
  confidence numeric(5, 4) NOT NULL DEFAULT 0 CHECK (confidence BETWEEN 0 AND 1),
  title text NOT NULL,
  message text NOT NULL,
  why_it_matters text NOT NULL DEFAULT '',
  path text NOT NULL,
  start_line integer NOT NULL DEFAULT 1 CHECK (start_line >= 1),
  end_line integer NOT NULL DEFAULT 1 CHECK (end_line >= 1),
  evidence text NOT NULL DEFAULT '',
  recommendation text NOT NULL DEFAULT '',
  suggested_patch text NOT NULL DEFAULT '',
  source text NOT NULL CHECK (source IN ('static', 'ai')),
  resolution text NOT NULL DEFAULT 'open' CHECK (resolution IN ('open', 'resolved', 'dismissed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT forgeiq_review_findings_dedupe_uidx UNIQUE (review_run_id, fingerprint)
);

CREATE INDEX IF NOT EXISTS forgeiq_review_findings_org_idx
  ON forgeiq_review_findings (organization_id, severity, created_at DESC);
CREATE INDEX IF NOT EXISTS forgeiq_review_findings_run_idx
  ON forgeiq_review_findings (review_run_id);

CREATE TABLE IF NOT EXISTS forgeiq_ai_usage_events (
  id text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES forgeiq_organizations(id) ON DELETE CASCADE,
  review_run_id text REFERENCES forgeiq_review_runs(id) ON DELETE SET NULL,
  specialist_run_id text REFERENCES forgeiq_review_specialist_runs(id) ON DELETE SET NULL,
  repository_id text REFERENCES forgeiq_organization_repositories(id) ON DELETE SET NULL,
  provider text NOT NULL,
  model text NOT NULL,
  specialist text CHECK (specialist IS NULL OR specialist IN ('security', 'correctness', 'reliability', 'performance', 'testing')),
  operation text NOT NULL CHECK (operation IN ('review_specialist', 'review_assistant')),
  request_id text,
  input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  latency_ms integer NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  status text NOT NULL DEFAULT 'success' CHECK (status IN ('success', 'error')),
  error_code text,
  estimated_cost_usd numeric(14, 6) CHECK (estimated_cost_usd IS NULL OR estimated_cost_usd >= 0),
  pricing_source text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT forgeiq_ai_usage_events_cost_explicit_chk CHECK (
    estimated_cost_usd IS NULL OR pricing_source IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS forgeiq_ai_usage_events_org_created_idx
  ON forgeiq_ai_usage_events (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS forgeiq_ai_usage_events_run_idx
  ON forgeiq_ai_usage_events (review_run_id) WHERE review_run_id IS NOT NULL;

-- Explicit cost pricing is optional configuration, never inferred from a
-- provider name or embedded in usage events. Rows only exist when an operator
-- has recorded prices for a provider/model pair.
CREATE TABLE IF NOT EXISTS forgeiq_ai_pricing (
  provider text NOT NULL,
  model text NOT NULL,
  input_usd_per_million numeric(14, 6) NOT NULL CHECK (input_usd_per_million >= 0),
  output_usd_per_million numeric(14, 6) NOT NULL CHECK (output_usd_per_million >= 0),
  effective_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, model)
);

-- Add nullable organization ownership to previously global platform tables.
-- Existing rows remain readable to legacy local-dev only; tenant requests filter.
DO $$
BEGIN
  IF to_regclass('public.security_findings') IS NOT NULL THEN
    ALTER TABLE security_findings ADD COLUMN IF NOT EXISTS organization_id text REFERENCES forgeiq_organizations(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS security_findings_org_idx ON security_findings (organization_id, status);
  END IF;
  IF to_regclass('public.remediation_jobs') IS NOT NULL THEN
    ALTER TABLE remediation_jobs ADD COLUMN IF NOT EXISTS organization_id text REFERENCES forgeiq_organizations(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS remediation_jobs_org_idx ON remediation_jobs (organization_id, state);
  END IF;
  IF to_regclass('public.remediation_audit') IS NOT NULL THEN
    ALTER TABLE remediation_audit ADD COLUMN IF NOT EXISTS organization_id text REFERENCES forgeiq_organizations(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS remediation_audit_org_idx ON remediation_audit (organization_id, at DESC);
  END IF;
  IF to_regclass('public.forgeiq_platform_audit') IS NOT NULL THEN
    ALTER TABLE forgeiq_platform_audit ADD COLUMN IF NOT EXISTS organization_id text REFERENCES forgeiq_organizations(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS forgeiq_platform_audit_org_idx ON forgeiq_platform_audit (organization_id, at DESC);
  END IF;
END
$$;
