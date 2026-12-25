import { requireOrganizationId, requireOrganizationRole, type Principal } from "../auth";
import { asDatabaseError, requirePool } from "../db";

export interface AiUsageRecord {
  id: string;
  at: string;
  provider: string;
  model: string;
  specialist: string | null;
  repository: string | null;
  pullRequestNumber: number | null;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  status: string;
  estimatedCostUsd: number | null;
  pricingSource: string | null;
}

export interface ProviderUsageSummary {
  provider: string;
  model: string;
  specialist: string | null;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  avgLatencyMs: number;
  errorRate: number;
}

export interface AiUsageOverview {
  totals: {
    calls: number;
    inputTokens: number;
    outputTokens: number;
    avgLatencyMs: number;
    estimatedCostUsd: number | null;
  };
  byDay: { date: string; inputTokens: number; outputTokens: number; calls: number }[];
  byProvider: ProviderUsageSummary[];
  bySpecialist: { specialist: string; calls: number; tokens: number }[];
  recentCalls: AiUsageRecord[];
  runtime: {
    aiReviewOptIn: boolean;
    pricingConfigured: boolean;
  };
}

export interface ListAiUsageOptions {
  provider?: string;
  specialist?: string;
  repository?: string;
  from?: string;
  to?: string;
  limit: number;
  offset: number;
}

type Row = Record<string, unknown>;

function num(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : new Date(String(value)).toISOString();
}

function mapAiUsageRecord(row: Row): AiUsageRecord {
  return {
    id: String(row.id ?? ""),
    at: isoOrNull(row.created_at) ?? new Date(0).toISOString(),
    provider: String(row.provider ?? ""),
    model: String(row.model ?? ""),
    specialist: str(row.specialist),
    repository: str(row.repository_id),
    pullRequestNumber: row.pull_request_number === null || row.pull_request_number === undefined ? null : num(row.pull_request_number),
    inputTokens: num(row.input_tokens),
    outputTokens: num(row.output_tokens),
    latencyMs: num(row.latency_ms),
    status: String(row.status ?? "success"),
    estimatedCostUsd: row.estimated_cost_usd === null || row.estimated_cost_usd === undefined ? null : num(row.estimated_cost_usd),
    pricingSource: str(row.pricing_source),
  };
}

export async function getAiUsageOverview(principal: Principal): Promise<AiUsageOverview> {
  requireOrganizationId(principal);
  requireOrganizationRole(principal, ["OWNER", "ADMIN", "DEVELOPER", "SECURITY_REVIEWER", "READ_ONLY"]);
  const pool = requirePool();
  try {
    const orgId = principal.organizationId!;
    const totalsResult = await pool.query<Row>(
      `SELECT
         count(*)::text AS calls,
         COALESCE(sum(input_tokens),0)::text AS input_tokens,
         COALESCE(sum(output_tokens),0)::text AS output_tokens,
         COALESCE(avg(latency_ms),0)::text AS avg_latency_ms,
         COALESCE(sum(estimated_cost_usd),0)::text AS estimated_cost_usd
       FROM forgeiq_ai_usage_events
       WHERE organization_id = $1`,
      [orgId]
    );
    const row = totalsResult.rows[0];
    const estimatedCostUsd = row && row.estimated_cost_usd !== null && row.estimated_cost_usd !== undefined ? num(row.estimated_cost_usd) : null;

    const byDay = await pool.query<Row>(
      `SELECT
         to_char(created_at, 'YYYY-MM-DD') AS date,
         COALESCE(sum(input_tokens),0)::text AS input_tokens,
         COALESCE(sum(output_tokens),0)::text AS output_tokens,
         count(*)::text AS calls
       FROM forgeiq_ai_usage_events
       WHERE organization_id = $1
       GROUP BY 1
       ORDER BY 1 DESC
       LIMIT 30`,
      [orgId]
    );

    const byProvider = await pool.query<Row>(
      `SELECT
         provider, model, specialist,
         count(*)::text AS calls,
         COALESCE(sum(input_tokens),0)::text AS input_tokens,
         COALESCE(sum(output_tokens),0)::text AS output_tokens,
         COALESCE(avg(latency_ms),0)::text AS avg_latency_ms,
         count(*) FILTER (WHERE status = 'error')::text AS errors
       FROM forgeiq_ai_usage_events
       WHERE organization_id = $1
       GROUP BY provider, model, specialist
       ORDER BY calls DESC`,
      [orgId]
    );

    const bySpecialist = await pool.query<Row>(
      `SELECT
         COALESCE(specialist, 'assistant') AS specialist,
         count(*)::text AS calls,
         COALESCE(sum(input_tokens + output_tokens),0)::text AS tokens
       FROM forgeiq_ai_usage_events
       WHERE organization_id = $1
       GROUP BY 1
       ORDER BY calls DESC`,
      [orgId]
    );

    const recent = await pool.query<Row>(
      `SELECT id, created_at, provider, model, specialist, repository_id, pull_request_number,
              input_tokens, output_tokens, latency_ms, status, estimated_cost_usd, pricing_source
       FROM forgeiq_ai_usage_events
       WHERE organization_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [orgId]
    );

    const pricingConfigured = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM forgeiq_ai_pricing"
    );

    return {
      totals: {
        calls: num(row?.calls),
        inputTokens: num(row?.input_tokens),
        outputTokens: num(row?.output_tokens),
        avgLatencyMs: num(row?.avg_latency_ms),
        estimatedCostUsd,
      },
      byDay: byDay.rows.map((r) => ({
        date: String(r.date ?? ""),
        inputTokens: num(r.input_tokens),
        outputTokens: num(r.output_tokens),
        calls: num(r.calls),
      })),
      byProvider: byProvider.rows.map((r) => ({
        provider: String(r.provider ?? ""),
        model: String(r.model ?? ""),
        specialist: str(rowSpecialist(r)),
        calls: num(r.calls),
        inputTokens: num(r.input_tokens),
        outputTokens: num(r.output_tokens),
        avgLatencyMs: num(r.avg_latency_ms),
        errorRate: num(r.calls) > 0 ? num(r.errors) / num(r.calls) : 0,
      })),
      bySpecialist: bySpecialist.rows.map((r) => ({
        specialist: String(r.specialist ?? "assistant"),
        calls: num(r.calls),
        tokens: num(r.tokens),
      })),
      recentCalls: recent.rows.map(mapAiUsageRecord),
      runtime: {
        aiReviewOptIn: false,
        pricingConfigured: num(pricingConfigured.rows[0]?.n) > 0,
      },
    };
  } catch (error) {
    throw asDatabaseError(error);
  }
}

function rowSpecialist(r: Row): unknown {
  return r.specialist;
}

export async function listAiUsageEvents(principal: Principal, options: ListAiUsageOptions): Promise<{ events: AiUsageRecord[]; total: number }> {
  requireOrganizationId(principal);
  requireOrganizationRole(principal, ["OWNER", "ADMIN", "DEVELOPER", "SECURITY_REVIEWER", "READ_ONLY"]);
  const pool = requirePool();
  try {
    const conditions: string[] = ["organization_id = $1"];
    const params: unknown[] = [principal.organizationId!];
    let paramIndex = 1;
    if (options.provider) { paramIndex += 1; params.push(options.provider); conditions.push(`provider = $${paramIndex}`); }
    if (options.specialist) { paramIndex += 1; params.push(options.specialist); conditions.push(`specialist = $${paramIndex}`); }
    if (options.repository) { paramIndex += 1; params.push(options.repository); conditions.push(`repository_id = $${paramIndex}`); }
    if (options.from) { paramIndex += 1; params.push(options.from); conditions.push(`created_at >= $${paramIndex}::timestamptz`); }
    if (options.to) { paramIndex += 1; params.push(options.to); conditions.push(`created_at <= $${paramIndex}::timestamptz`); }
    const where = conditions.join(" AND ");
    paramIndex += 1; params.push(options.limit);
    paramIndex += 1; params.push(options.offset);
    const totalResult = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM forgeiq_ai_usage_events WHERE ${where}`,
      params.slice(0, -2)
    );
    const rows = await pool.query<Row>(
      `SELECT id, created_at, provider, model, specialist, repository_id, pull_request_number,
              input_tokens, output_tokens, latency_ms, status, estimated_cost_usd, pricing_source
       FROM forgeiq_ai_usage_events WHERE ${where}
       ORDER BY created_at DESC
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      params
    );
    return {
      total: num(totalResult.rows[0]?.count),
      events: rows.rows.map(mapAiUsageRecord),
    };
  } catch (error) {
    throw asDatabaseError(error);
  }
}
