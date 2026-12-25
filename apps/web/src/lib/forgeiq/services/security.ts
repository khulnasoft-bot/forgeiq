import { PostgresSecurityFindingsStore, type SecurityFinding, type SecurityFindingCategory, type SecurityFindingStatus } from "@forgeiq/security";
import type { ReviewSeverity } from "@forgeiq/contracts";
import { recordAuditEvent } from "../audit";
import type { Principal } from "../auth";
import { asDatabaseError, requirePool } from "../db";
import { ForgeIQServiceError } from "../errors";

export const SEVERITY_ORDER: readonly ReviewSeverity[] = ["critical", "high", "medium", "low", "info"];
export const FINDING_STATUSES: readonly SecurityFindingStatus[] = ["open", "triaged", "fix-proposed", "fix-validated", "pr-open", "resolved", "dismissed"];
export const FINDING_CATEGORIES: readonly SecurityFindingCategory[] = ["malware", "dependency", "code-security", "secret", "code-quality"];
export const CLOSED_STATUSES: readonly SecurityFindingStatus[] = ["resolved", "dismissed"];

export function isOpenStatus(status: SecurityFindingStatus): boolean {
  return !CLOSED_STATUSES.includes(status);
}

export function severityRank(severity: ReviewSeverity): number {
  const index = SEVERITY_ORDER.indexOf(severity);
  return index === -1 ? 0 : SEVERITY_ORDER.length - index;
}

export interface SecurityFindingFilters {
  severity: ReviewSeverity[];
  status: SecurityFindingStatus[];
  category: SecurityFindingCategory[];
  provider?: string;
  repository?: string;
  search?: string;
  firstDetectedFrom?: string;
  firstDetectedTo?: string;
  sort: "first-detected" | "last-seen" | "severity";
  direction: "asc" | "desc";
  limit: number;
  offset: number;
  /** Tenant boundary for identity-provider principals. Local-dev (undefined) scans all rows. */
  organizationId?: string | null;
}

function escapeLike(value: string): string {
  return value.replace(/[%_\\]/g, (match) => `\\${match}`);
}

export async function listSecurityFindings(
  filters: SecurityFindingFilters
): Promise<{ findings: SecurityFinding[]; total: number }> {
  const pool = requirePool();
  try {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filters.severity.length > 0) {
      params.push(filters.severity);
      conditions.push(`severity = ANY($${params.length}::text[])`);
    }
    if (filters.status.length > 0) {
      params.push(filters.status);
      conditions.push(`status = ANY($${params.length}::text[])`);
    }
    if (filters.category.length > 0) {
      params.push(filters.category);
      conditions.push(`category = ANY($${params.length}::text[])`);
    }
    if (filters.provider) {
      params.push(filters.provider);
      conditions.push(`provider = $${params.length}`);
    }
    if (filters.repository) {
      params.push(filters.repository);
      conditions.push(`repository = $${params.length}`);
    }
    if (filters.organizationId) {
      params.push(filters.organizationId);
      conditions.push(`organization_id = $${params.length}`);
    }
    if (filters.search) {
      params.push(`%${escapeLike(filters.search)}%`);
      const p = `$${params.length}`;
      conditions.push(
        `(finding->>'title' ILIKE ${p} OR finding->>'description' ILIKE ${p} OR finding->'evidence'->>'ruleId' ILIKE ${p}
          OR finding->'location'->>'path' ILIKE ${p} OR repository ILIKE ${p})`
      );
    }
    if (filters.firstDetectedFrom) {
      params.push(filters.firstDetectedFrom);
      conditions.push(`(finding->>'createdAt')::timestamptz >= $${params.length}::timestamptz`);
    }
    if (filters.firstDetectedTo) {
      params.push(filters.firstDetectedTo);
      conditions.push(`(finding->>'createdAt')::timestamptz <= $${params.length}::timestamptz`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const dir = filters.direction === "asc" ? "ASC" : "DESC";
    const orderBy =
      filters.sort === "severity"
        ? `CASE severity WHEN 'critical' THEN 5 WHEN 'high' THEN 4 WHEN 'medium' THEN 3 WHEN 'low' THEN 2 ELSE 1 END ${dir}, last_seen_at DESC`
        : filters.sort === "last-seen"
          ? `last_seen_at ${dir}`
          : `created_at ${dir}, fingerprint ASC`;
    const totalResult = await pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM security_findings ${where}`, params);
    const rows = await pool.query(
      `SELECT finding FROM security_findings ${where} ORDER BY ${orderBy} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, filters.limit, filters.offset]
    );
    return { total: Number(totalResult.rows[0]?.count ?? 0), findings: rows.rows.map((row) => row.finding as SecurityFinding) };
  } catch (error) {
    throw asDatabaseError(error);
  }
}

export async function getSecurityFinding(fingerprint: string): Promise<SecurityFinding> {
  const pool = requirePool();
  try {
    const finding = await new PostgresSecurityFindingsStore(pool).findByFingerprint(fingerprint);
    if (!finding) throw new ForgeIQServiceError("NOT_FOUND", `Security finding '${fingerprint}' was not found.`);
    return finding;
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}

export async function dismissSecurityFinding(fingerprint: string, principal: Principal, note?: string): Promise<SecurityFinding> {
  const pool = requirePool();
  try {
    const store = new PostgresSecurityFindingsStore(pool);
    const finding = await store.findByFingerprint(fingerprint);
    if (!finding) throw new ForgeIQServiceError("NOT_FOUND", `Security finding '${fingerprint}' was not found.`);
    if (principal.organizationId) {
      const owner = await pool.query<{ org: string | null }>(
        "SELECT organization_id AS org FROM security_findings WHERE finding->>'fingerprint' = $1 LIMIT 1",
        [finding.fingerprint]
      );
      if (owner.rows[0]?.org !== null && owner.rows[0]?.org !== principal.organizationId) {
        throw new ForgeIQServiceError("FORBIDDEN", "This finding belongs to a different organization.");
      }
    }
    if (CLOSED_STATUSES.includes(finding.status)) {
      throw new ForgeIQServiceError("CONFLICT", `Finding is already '${finding.status}' and cannot be dismissed.`, {
        details: { status: finding.status },
      });
    }
    await store.updateStatus(fingerprint, "dismissed");
    await recordAuditEvent({
      action: "security.finding.dismissed",
      resourceType: "security_finding",
      resourceId: fingerprint,
      repository: finding.repository,
      outcome: "success",
      principal,
      metadata: { previousStatus: finding.status, severity: finding.severity, category: finding.category, note: note ?? null },
    });
    return { ...finding, status: "dismissed", updatedAt: new Date().toISOString() };
  } catch (error) {
    if (error instanceof ForgeIQServiceError) throw error;
    throw asDatabaseError(error);
  }
}

export interface SecurityOverviewSummary {
  totals: { total: number; open: number; dismissed: number; resolved: number; stale: number };
  bySeverity: Record<string, number>;
  byStatus: Record<string, number>;
  byCategory: Record<string, number>;
  byProvider: { provider: string; count: number; open: number }[];
  byRepository: { repository: string; critical: number; high: number; medium: number; low: number; open: number }[];
  trend: { date: string; critical: number; high: number; medium: number; low: number }[];
  gate: { minSeverity: ReviewSeverity; openViolations: number; passed: boolean };
  lastObservedAt: string | null;
}

/**
 * "Stale" means a finding the upstream sync has not re-observed recently while
 * still open; it is distinct from resolved/dismissed and never auto-dismissed.
 */
export function staleCutoffIso(days = Number(process.env.FORGEIQ_SECURITY_STALE_DAYS ?? 14)): string {
  const safeDays = Number.isFinite(days) && days > 0 ? days : 14;
  return new Date(Date.now() - safeDays * 86_400_000).toISOString();
}

export function resolveGateSeverity(): ReviewSeverity {
  const configured = process.env.FORGEIQ_SECURITY_GATE_SEVERITY?.trim().toLowerCase();
  return (SEVERITY_ORDER as readonly string[]).includes(configured ?? "") ? (configured as ReviewSeverity) : "high";
}

export async function getSecurityOverview(organizationId?: string | null): Promise<SecurityOverviewSummary> {
  const pool = requirePool();
  try {
    const staleBefore = staleCutoffIso();
    const orgParams: unknown[] = [staleBefore];
    let orgCondition = "";
    if (organizationId) {
      orgParams.push(organizationId);
      orgCondition = `AND organization_id = $${orgParams.length}`;
    }
    const totals = await pool.query<{
      total: string;
      open: string;
      dismissed: string;
      resolved: string;
      stale: string;
      last_seen: Date | null;
    }>(
      `SELECT
         count(*)::text AS total,
         count(*) FILTER (WHERE status NOT IN ('resolved', 'dismissed'))::text AS open,
         count(*) FILTER (WHERE status = 'dismissed')::text AS dismissed,
         count(*) FILTER (WHERE status = 'resolved')::text AS resolved,
         count(*) FILTER (WHERE status NOT IN ('resolved', 'dismissed') AND last_seen_at < $1::timestamptz ${orgCondition})::text AS stale,
         max(last_seen_at) AS last_seen
       FROM security_findings
       WHERE 1 = 1 ${orgCondition}`,
      orgParams
    );
    const bySeverity = await pool.query<{ severity: string; count: string }>(
      `SELECT severity, count(*)::text AS count FROM security_findings WHERE 1 = 1 ${orgCondition} GROUP BY severity`,
      organizationId ? [organizationId] : []
    );
    const byStatus = await pool.query<{ status: string; count: string }>(
      `SELECT status, count(*)::text AS count FROM security_findings WHERE 1 = 1 ${orgCondition} GROUP BY status`,
      organizationId ? [organizationId] : []
    );
    const byCategory = await pool.query<{ category: string; count: string }>(
      `SELECT category, count(*)::text AS count FROM security_findings WHERE 1 = 1 ${orgCondition} GROUP BY category`,
      organizationId ? [organizationId] : []
    );
    const byProvider = await pool.query<{ provider: string; count: string; open: string }>(
      `SELECT provider, count(*)::text AS count,
              count(*) FILTER (WHERE status NOT IN ('resolved', 'dismissed'))::text AS open
       FROM security_findings WHERE 1 = 1 ${orgCondition} GROUP BY provider ORDER BY count(*) DESC`,
      organizationId ? [organizationId] : []
    );
    const byRepository = await pool.query(
      `SELECT repository,
              count(*) FILTER (WHERE severity = 'critical' AND status NOT IN ('resolved', 'dismissed'))::text AS critical,
              count(*) FILTER (WHERE severity = 'high' AND status NOT IN ('resolved', 'dismissed'))::text AS high,
              count(*) FILTER (WHERE severity = 'medium' AND status NOT IN ('resolved', 'dismissed'))::text AS medium,
              count(*) FILTER (WHERE severity = 'low' AND status NOT IN ('resolved', 'dismissed'))::text AS low,
              count(*) FILTER (WHERE status NOT IN ('resolved', 'dismissed'))::text AS open
       FROM security_findings WHERE 1 = 1 ${orgCondition} GROUP BY repository ORDER BY count(*) DESC`,
      organizationId ? [organizationId] : []
    );
    const trendRows = await pool.query<{ day: Date; severity: string; count: string }>(
      `SELECT date_trunc('day', (finding->>'createdAt')::timestamptz) AS day, severity, count(*)::text AS count
       FROM security_findings
       WHERE (finding->>'createdAt')::timestamptz >= now() - interval '14 days' ${orgCondition}
       GROUP BY 1, 2 ORDER BY 1 ASC`,
      organizationId ? [organizationId] : []
    );
    const severityCounts: Record<string, number> = {};
    for (const row of bySeverity.rows) severityCounts[row.severity] = Number(row.count);
    const statusCounts: Record<string, number> = {};
    for (const row of byStatus.rows) statusCounts[row.status] = Number(row.count);
    const categoryCounts: Record<string, number> = {};
    for (const row of byCategory.rows) categoryCounts[row.category] = Number(row.count);

    const trendMap = new Map<string, { date: string; critical: number; high: number; medium: number; low: number }>();
    for (let i = 13; i >= 0; i -= 1) {
      const date = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
      trendMap.set(date, { date, critical: 0, high: 0, medium: 0, low: 0 });
    }
    for (const row of trendRows.rows) {
      const date = (row.day instanceof Date ? row.day : new Date(row.day)).toISOString().slice(0, 10);
      const entry = trendMap.get(date);
      if (!entry) continue;
      const key = row.severity as "critical" | "high" | "medium" | "low";
      if (key in entry) entry[key] = Number(row.count);
    }

    const minSeverity = resolveGateSeverity();
    const minRank = severityRank(minSeverity);
    const violatingSeverities = SEVERITY_ORDER.filter((severity) => severityRank(severity) >= minRank);
    const violations = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM security_findings
       WHERE status NOT IN ('resolved', 'dismissed') AND severity = ANY($1::text[]) ${organizationId ? "AND organization_id = $2" : ""}`,
      organizationId ? [violatingSeverities, organizationId] : [violatingSeverities]
    );
    const total = Number(totals.rows[0]?.total ?? 0);
    const lastSeen = totals.rows[0]?.last_seen;
    return {
      totals: {
        total,
        open: Number(totals.rows[0]?.open ?? 0),
        dismissed: Number(totals.rows[0]?.dismissed ?? 0),
        resolved: Number(totals.rows[0]?.resolved ?? 0),
        stale: Number(totals.rows[0]?.stale ?? 0),
      },
      bySeverity: severityCounts,
      byStatus: statusCounts,
      byCategory: categoryCounts,
      byProvider: byProvider.rows.map((row) => ({ provider: row.provider, count: Number(row.count), open: Number(row.open) })),
      byRepository: byRepository.rows.map((row) => ({
        repository: String(row.repository),
        critical: Number(row.critical),
        high: Number(row.high),
        medium: Number(row.medium),
        low: Number(row.low),
        open: Number(row.open),
      })),
      trend: [...trendMap.values()],
      gate: {
        minSeverity,
        openViolations: Number(violations.rows[0]?.count ?? 0),
        passed: Number(violations.rows[0]?.count ?? 0) === 0,
      },
      lastObservedAt: lastSeen ? (lastSeen instanceof Date ? lastSeen.toISOString() : new Date(lastSeen).toISOString()) : null,
    };
  } catch (error) {
    throw asDatabaseError(error);
  }
}
