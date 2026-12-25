import { listPlatformAuditEvents, type PlatformAuditEvent } from "../audit";
import { getPlatformConfig } from "../config";
import { checkDatabaseReachable, requirePool, asDatabaseError } from "../db";
import { ForgeIQServiceError } from "../errors";
import { getQueueOverview } from "./operations";
import { getSecurityOverview } from "./security";

export type DataAvailability = "live" | "unavailable";

export interface LiveMetric {
  id: "repositories" | "open-prs" | "reviews" | "active-jobs" | "critical-findings" | "open-findings" | "pending-remediation" | "failed-jobs";
  label: string;
  value: number | null;
  availability: DataAvailability;
  hint: string;
  href: string;
}

export interface LiveDashboard {
  metrics: LiveMetric[];
  severityCounts: Record<string, number>;
  remediationStates: { state: string; count: number }[];
  recentActivity: PlatformAuditEvent[];
  generatedAt: string;
}

export interface PlatformStatus {
  mode: "live" | "unavailable";
  database: { configured: boolean; reachable: boolean; error?: string };
  auth: { mode: "local-dev" | "identity-provider" | "unconfigured"; role: string | null; productionIdentityIntegration: boolean };
  github: { appConfigured: boolean; publishTokenConfigured: boolean };
  aiReview: { optIn: boolean; providerConfigured: boolean; provider: string | null; model: string | null };
  capabilities: Record<string, DataAvailability>;
}

export async function getPlatformStatus(): Promise<PlatformStatus> {
  const config = getPlatformConfig();
  const health = config.databaseConfigured ? await checkDatabaseReachable() : { reachable: false as const };
  const live: DataAvailability = config.databaseConfigured && health.reachable ? "live" : "unavailable";
  return {
    mode: live,
    database: {
      configured: config.databaseConfigured,
      reachable: health.reachable,
      // Never leak raw database error messages or connection details to clients.
      ...(!health.reachable ? { error: "database unreachable" } : {}),
    },
    auth: {
      mode: config.authMode,
      role: config.authMode === "local-dev" ? (process.env.FORGEIQ_WEB_DEV_ROLE?.trim().toLowerCase() || "read-only") : null,
      productionIdentityIntegration: config.authMode === "identity-provider",
    },
    github: { appConfigured: config.githubAppConfigured, publishTokenConfigured: config.githubPublishTokenConfigured },
    aiReview: {
      optIn: config.aiReviewOptIn,
      providerConfigured: config.aiProviderConfigured,
      provider: config.aiProvider,
      model: config.aiModel,
    },
    capabilities: {
      dashboard: live,
      security: live,
      remediation: live,
      operations: live,
      audit: live,
      pullRequests: "unavailable",
      aiTelemetry: "unavailable",
      githubInstallation: config.githubAppConfigured ? "live" : "unavailable",
    },
  };
}

function unavailableMetric(
  id: LiveMetric["id"],
  label: string,
  hint: string,
  href: string
): LiveMetric {
  return { id, label, value: null, availability: "unavailable", hint, href };
}

export async function getLiveDashboard(organizationId?: string | null): Promise<LiveDashboard> {
  const pool = requirePool();
  try {
    const [security, queue] = await Promise.all([
      getSecurityOverview(organizationId),
      getQueueOverview({ organizationId }),
    ]);
    const orgParams: unknown[] = [];
    let orgCondition = "";
    if (organizationId) {
      orgParams.push(organizationId);
      orgCondition = `WHERE organization_id = $1`;
    }
    const counts = await pool.query<{
      remediation_pending: string;
      remediation_states: { state: string; count: number }[] | null;
    }>(
      `SELECT
         (SELECT count(*)::text FROM remediation_jobs ${orgCondition} AND state IN ('planned','patch-generated','validating','validated','approved')) AS remediation_pending,
         (SELECT json_agg(json_build_object('state', state, 'count', total) ORDER BY state)
            FROM (SELECT state, count(*)::int AS total FROM remediation_jobs ${orgCondition} GROUP BY state) AS grouped) AS remediation_states`,
      orgParams
    );
    const row = counts.rows[0];
    const [trackedRepositories, audit] = await Promise.all([
      countTrackedRepositories(pool, organizationId),
      listPlatformAuditEvents({ limit: 8, offset: 0, organizationId: organizationId ?? undefined }),
    ]);

    const metrics: LiveMetric[] = [
      {
        id: "repositories",
        label: "Tracked Repositories",
        value: trackedRepositories,
        availability: "live",
        hint: "Distinct repositories observed in security findings or remediation jobs (not GitHub installations).",
        href: "/app/security/findings",
      },
      unavailableMetric(
        "open-prs",
        "Open Pull Requests",
        "Pull request state is not persisted by the ForgeIQ engine yet; only queued review jobs are tracked (see Operations).",
        "/app/operations"
      ),
      {
        id: "reviews",
        label: "Reviews Completed",
        value: queue.completed,
        availability: "live",
        hint: "Completed GitHub review queue jobs",
        href: "/app/operations",
      },
      {
        id: "active-jobs",
        label: "Active Review Jobs",
        value: queue.active,
        availability: "live",
        hint: `${queue.queued} queued · ${queue.expiredLeases} expired lease${queue.expiredLeases === 1 ? "" : "s"}`,
        href: "/app/operations",
      },
      {
        id: "critical-findings",
        label: "Critical Security Findings",
        value: security.totals.open === 0 ? 0 : await countOpenBySeverity(pool, "critical"),
        availability: "live",
        hint: "Open findings at critical severity",
        href: "/app/security/findings?severity=critical",
      },
      {
        id: "open-findings",
        label: "Open Security Findings",
        value: security.totals.open,
        availability: "live",
        hint: `${security.totals.dismissed} dismissed · ${security.totals.resolved} resolved · ${security.totals.stale} stale`,
        href: "/app/security",
      },
      {
        id: "pending-remediation",
        label: "Pending Remediation",
        value: Number(row?.remediation_pending ?? 0),
        availability: "live",
        hint: "Remediation jobs that have not reached a terminal state",
        href: "/app/remediation",
      },
      {
        id: "failed-jobs",
        label: "Failed Jobs",
        value: queue.deadLetters,
        availability: "live",
        hint: `${queue.failures} job${queue.failures === 1 ? "" : "s"} with a recorded failure code`,
        href: "/app/operations?state=dead_letter",
      },
    ];

    return {
      metrics,
      severityCounts: security.bySeverity,
      remediationStates: row?.remediation_states ?? [],
      recentActivity: audit.events,
      generatedAt: new Date().toISOString(),
    };
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}

/**
 * Counts distinct repositories actually observed in ForgeIQ data (security
 * findings or remediation jobs). There is no canonical GitHub installations
 * table in the engine, so this intentionally does not report "connected
 * repositories" — it reports repositories with observed activity.
 */
export async function countTrackedRepositories(pool: import("pg").Pool, organizationId?: string | null): Promise<number> {
  const orgParams: unknown[] = [];
  let orgCondition = "";
  if (organizationId) {
    orgParams.push(organizationId);
    orgCondition = `WHERE organization_id = $1`;
  }
  const result = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM (
       SELECT repository FROM security_findings ${orgCondition}
       UNION
       SELECT repository FROM remediation_jobs ${orgCondition}
     ) AS tracked`,
    orgParams
  );
  return Number(result.rows[0]?.count ?? 0);
}

async function countOpenBySeverity(pool: import("pg").Pool, severity: string): Promise<number> {
  const result = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM security_findings WHERE severity = $1 AND status NOT IN ('resolved','dismissed')",
    [severity]
  );
  return Number(result.rows[0]?.count ?? 0);
}
