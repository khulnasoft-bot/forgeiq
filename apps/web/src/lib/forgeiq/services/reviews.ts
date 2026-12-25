import { requireOrganizationId, requireOrganizationRole, type Principal } from "../auth";
import { asDatabaseError, requirePool } from "../db";
import { ForgeIQServiceError } from "../errors";

export interface ListPullRequestsOptions {
  repository?: string;
  state?: "open" | "draft" | "merged" | "closed";
  search?: string;
  limit: number;
  offset: number;
}

export interface PullRequestSummary {
  id: string;
  number: number;
  title: string;
  description: string;
  repositoryId: string;
  repositoryFullName: string;
  authorLogin: string;
  authorAvatarUrl: string | null;
  headBranch: string;
  baseBranch: string;
  headSha: string;
  baseSha: string;
  state: "open" | "draft" | "merged" | "closed";
  draft: boolean;
  merged: boolean;
  additions: number;
  deletions: number;
  changedFiles: number;
  commits: number;
  ciStatus: "passing" | "failing" | "pending" | "neutral";
  reviewStatus: "queued" | "running" | "completed" | "failed" | "skipped";
  risk: "low" | "medium" | "high" | "critical";
  riskScore: number;
  htmlUrl: string;
  labels: string[];
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  latestRunId: string | null;
  latestRunStatus: string | null;
}

export interface ReviewRunSummary {
  id: string;
  pullRequestId: string;
  pullRequestNumber: number;
  title: string;
  repositoryId: string;
  repositoryFullName: string;
  authorLogin: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number;
  specialistsCompleted: number;
  specialistsTotal: number;
  findings: number;
  findingsBySeverity: Record<string, number>;
  inputTokens: number;
  outputTokens: number;
  confidence: number;
  risk: "low" | "medium" | "high" | "critical";
}

export interface ReviewSpecialistSummary {
  id: string;
  specialist: string;
  status: string;
  findingCount: number;
  durationMs: number;
  confidence: number;
  provider: string | null;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  summary: string;
}

export interface ReviewFindingRecord {
  id: string;
  fingerprint: string;
  ruleId: string;
  title: string;
  message: string;
  whyItMatters: string;
  severity: string;
  confidence: number;
  category: string;
  specialist: string;
  path: string;
  startLine: number;
  endLine: number;
  evidence: string;
  recommendation: string;
  suggestedPatch: string;
  source: string;
  resolution: string;
  createdAt: string;
}

export interface PRReviewDetail {
  pullRequest: PullRequestSummary;
  run: {
    id: string;
    status: string;
    startedAt: string | null;
    completedAt: string | null;
    durationMs: number;
    confidence: number;
    summary: string | null;
    riskLevel: string | null;
    riskScore: number | null;
  } | null;
  specialists: ReviewSpecialistSummary[];
  findings: ReviewFindingRecord[];
  modelUsage: {
    provider: string;
    model: string;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    latencyMs: number;
  } | null;
}

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : new Date(String(value)).toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export async function listPullRequests(principal: Principal, options: ListPullRequestsOptions): Promise<{ pullRequests: PullRequestSummary[]; total: number }> {
  requireOrganizationId(principal);
  requireOrganizationRole(principal, ["OWNER", "ADMIN", "DEVELOPER", "SECURITY_REVIEWER", "READ_ONLY"]);
  const pool = requirePool();
  try {
    const conditions: string[] = ["p.organization_id = $1"];
    const params: unknown[] = [principal.organizationId!];
    let paramIndex = 1;
    if (options.repository) {
      paramIndex += 1;
      params.push(options.repository);
      conditions.push(`p.repository_id = $${paramIndex}`);
    }
    if (options.state) {
      paramIndex += 1;
      params.push(options.state);
      conditions.push(`p.state = $${paramIndex}`);
    }
    if (options.search) {
      paramIndex += 1;
      params.push(`%${options.search.replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
      conditions.push(`(p.title ILIKE $${paramIndex} OR p.author_login ILIKE $${paramIndex})`);
    }
    const where = conditions.join(" AND ");
    paramIndex += 1;
    params.push(options.limit);
    paramIndex += 1;
    params.push(options.offset);
    const totalResult = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM forgeiq_pull_requests p WHERE ${where}`,
      params.slice(0, -2)
    );
    const rows = await pool.query(
      `SELECT p.*, r.full_name AS repository_full_name,
              (SELECT status FROM forgeiq_review_runs rr
               WHERE rr.repository_id = p.repository_id AND rr.pull_request_number = p.number
               ORDER BY rr.created_at DESC LIMIT 1) AS latest_run_status,
              (SELECT id FROM forgeiq_review_runs rr
               WHERE rr.repository_id = p.repository_id AND rr.pull_request_number = p.number
               ORDER BY rr.created_at DESC LIMIT 1) AS latest_run_id
       FROM forgeiq_pull_requests p
       JOIN forgeiq_organization_repositories r ON r.id = p.repository_id
       WHERE ${where}
       ORDER BY p.last_activity_at DESC, p.number DESC
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      params
    );
    return {
      total: Number(totalResult.rows[0]?.count ?? 0),
      pullRequests: rows.rows.map((row) => mapPullRequest(row as Record<string, unknown>)),
    };
  } catch (error) {
    throw asDatabaseError(error);
  }
}

function mapPullRequest(row: Record<string, unknown>): PullRequestSummary {
  const labels = asArray(row.labels);
  const state = String(row.state);
  const merged = state === "merged";
  const draft = row.draft === true;
  const reviewStatus = String(row.latest_run_status ?? "queued") as PullRequestSummary["reviewStatus"];
  const risk = deriveRiskLabel(Number(row.risk_score ?? 0));
  return {
    id: `${row.repository_id}:${row.number}`,
    number: Number(row.number),
    title: String(row.title),
    description: String(row.body),
    repositoryId: String(row.repository_id),
    repositoryFullName: String(row.repository_full_name),
    authorLogin: String(row.author_login),
    authorAvatarUrl: row.author_avatar_url === null ? null : String(row.author_avatar_url),
    headBranch: String(row.head_branch),
    baseBranch: String(row.base_branch),
    headSha: String(row.head_sha),
    baseSha: String(row.base_sha),
    state: (merged ? "merged" : draft ? "draft" : state === "closed" ? "closed" : "open") as PullRequestSummary["state"],
    draft,
    merged,
    additions: Number(row.additions ?? 0),
    deletions: Number(row.deletions ?? 0),
    changedFiles: Number(row.changed_files ?? 0),
    commits: Number(row.commits ?? 0),
    ciStatus: "neutral",
    reviewStatus,
    risk,
    riskScore: Number(row.risk_score ?? 0),
    htmlUrl: String(row.html_url),
    labels: labels.map((l) => String(asRecord(l)?.name ?? l)),
    createdAt: isoOrNull(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: isoOrNull(row.updated_at) ?? new Date(0).toISOString(),
    lastActivityAt: isoOrNull(row.last_activity_at) ?? new Date(0).toISOString(),
    latestRunId: row.latest_run_id === null ? null : String(row.latest_run_id),
    latestRunStatus: row.latest_run_status === null ? null : String(row.latest_run_status),
  };
}

function deriveRiskLabel(score: number): "low" | "medium" | "high" | "critical" {
  if (score >= 70) return "critical";
  if (score >= 40) return "high";
  if (score >= 15) return "medium";
  return "low";
}

export async function listReviewRuns(principal: Principal): Promise<ReviewRunSummary[]> {
  requireOrganizationId(principal);
  requireOrganizationRole(principal, ["OWNER", "ADMIN", "DEVELOPER", "SECURITY_REVIEWER", "READ_ONLY"]);
  const pool = requirePool();
  try {
    const result = await pool.query(
      `SELECT rr.*, r.full_name AS repository_full_name,
              (SELECT count(*) FROM forgeiq_review_specialist_rs WHERE review_run_id = rr.id AND status = 'completed') AS specialists_completed,
              (SELECT count(*) FROM forgeiq_review_specialist_runs WHERE review_run_id = rr.id) AS specialists_total,
              (SELECT count(*) FROM forgeiq_review_findings WHERE review_run_id = rr.id) AS findings,
              COALESCE((SELECT json_object_agg(severity, cnt) FROM (
                SELECT severity, count(*)::int AS cnt FROM forgeiq_review_findings WHERE review_run_id = rr.id GROUP BY severity
              ) s), '{}'::jsonb) AS findings_by_severity,
              (SELECT COALESCE(sum(input_tokens),0) FROM forgeiq_ai_usage_events WHERE review_run_id = rr.id AND operation = 'review_specialist') AS input_tokens,
              (SELECT COALESCE(sum(output_tokens),0) FROM forgeiq_ai_usage_events WHERE review_run_id = rr.id AND operation = 'review_specialist') AS output_tokens
       FROM forgeiq_review_runs rr
       JOIN forgeiq_organization_repositories r ON r.id = rr.repository_id
       WHERE rr.organization_id = $1
       ORDER BY rr.created_at DESC
       LIMIT 100`,
      [principal.organizationId!]
    );
    return result.rows.map((row) => mapReviewRun(row as Record<string, unknown>));
  } catch (error) {
    throw asDatabaseError(error);
  }
}

function mapReviewRun(row: Record<string, unknown>): ReviewRunSummary {
  const findingsBySeverity: Record<string, number> = {};
  try {
    const obj = asArray(row.findings_by_severity);
    // json_object_agg returns a JSON object, not array; handle both.
  } catch {}
  return {
    id: String(row.id),
    pullRequestId: `${row.repository_id}:${row.pull_request_number}`,
    pullRequestNumber: Number(row.pull_request_number),
    title: String(row.title),
    repositoryId: String(row.repository_id),
    repositoryFullName: String(row.repository_full_name),
    authorLogin: String(row.author_login ?? ""),
    status: String(row.status) as ReviewRunSummary["status"],
    startedAt: isoOrNull(row.started_at),
    completedAt: isoOrNull(row.completed_at),
    durationMs: Number(row.duration_ms ?? 0),
    specialistsCompleted: Number(row.specialists_completed ?? 0),
    specialistsTotal: Number(row.specialists_total ?? 0),
    findings: Number(row.findings ?? 0),
    findingsBySeverity: typeof row.findings_by_severity === "object" && row.findings_by_severity !== null
      ? (row.findings_by_severity as Record<string, number>)
      : {},
    inputTokens: Number(row.input_tokens ?? 0),
    outputTokens: Number(row.output_tokens ?? 0),
    confidence: Number(row.confidence ?? 0),
    risk: deriveRiskLabel(Number(row.risk_score ?? 0)),
  };
}

export async function getPullRequestReview(principal: Principal, pullRequestId: string): Promise<PRReviewDetail | null> {
  requireOrganizationId(principal);
  requireOrganizationRole(principal, ["OWNER", "ADMIN", "DEVELOPER", "SECURITY_REVIEWER", "READ_ONLY"]);
  const pool = requirePool();
  try {
    const [prId, prNumber] = pullRequestId.split(":");
    const number = Number(prNumber);
    if (!prId || !Number.isFinite(number)) return null;
    const prResult = await pool.query(
      `SELECT p.*, r.full_name AS repository_full_name FROM forgeiq_pull_requests p
       JOIN forgeiq_organization_repositories r ON r.id = p.repository_id
       WHERE p.repository_id = $1 AND p.number = $2 AND p.organization_id = $3`,
      [prId, number, principal.organizationId!]
    );
    const prRow = prResult.rows[0];
    if (!prRow) return null;
    const pullRequest = mapPullRequest(prRow as Record<string, unknown>);

    const runResult = await pool.query(
      `SELECT rr.* FROM forgeiq_review_runs rr
       WHERE rr.repository_id = $1 AND rr.pull_request_number = $2 AND rr.organization_id = $3
       ORDER BY rr.created_at DESC LIMIT 1`,
      [prId, number, principal.organizationId!]
    );
    const runRow = runResult.rows[0];

    let run: PRReviewDetail["run"] = null;
    let specialists: ReviewSpecialistSummary[] = [];
    let findings: ReviewFindingRecord[] = [];
    let modelUsage: PRReviewDetail["modelUsage"] = null;

    if (runRow) {
      const runId = String(runRow.id);
      run = {
        id: runId,
        status: String(runRow.status),
        startedAt: isoOrNull(runRow.started_at),
        completedAt: isoOrNull(runRow.completed_at),
        durationMs: Number(runRow.duration_ms ?? 0),
        confidence: Number(runRow.confidence ?? 0),
        summary: rowNullable(runRow.summary),
        riskLevel: rowNullable(runRow.risk_level),
        riskScore: Number(runRow.risk_score ?? 0),
      };

      const specResult = await pool.query(
        `SELECT * FROM forgeiq_review_specialist_runs WHERE review_run_id = $1 ORDER BY specialist`,
        [runId]
      );
      specialists = specResult.rows.map((row) => mapSpecialist(row as Record<string, unknown>));

      const findingResult = await pool.query(
        `SELECT * FROM forgeiq_review_findings WHERE review_run_id = $1 ORDER BY severity, path, start_line`,
        [runId]
      );
      findings = findingResult.rows.map((row) => mapFinding(row as Record<string, unknown>));

      const modelUsageRaw = asRecord(runRow.model_usage);
      if (modelUsageRaw) {
        const calls = asArray(modelUsageRaw.calls) as Record<string, unknown>[];
        modelUsage = {
          provider: String(modelUsageRaw.provider ?? ""),
          model: String(modelUsageRaw.model ?? ""),
          calls: calls.length,
          inputTokens: calls.reduce((sum, c) => sum + Number(asRecord(c)?.input_tokens ?? 0), 0),
          outputTokens: calls.reduce((sum, c) => sum + Number(asRecord(c)?.output_tokens ?? 0), 0),
          latencyMs: calls.reduce((sum, c) => sum + Number(asRecord(c)?.latency_ms ?? 0), 0),
        };
      }
    }

    return { pullRequest, run, specialists, findings, modelUsage };
  } catch (error) {
    throw asDatabaseError(error);
  }
}

function rowNullable(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function mapSpecialist(row: Record<string, unknown>): ReviewSpecialistSummary {
  return {
    id: String(row.id),
    specialist: String(row.specialist),
    status: String(row.status),
    findingCount: 0,
    durationMs: Number(row.duration_ms ?? 0),
    confidence: Number(row.confidence ?? 0),
    provider: row.provider === null ? null : String(row.provider),
    model: row.model === null ? null : String(row.model),
    inputTokens: Number(row.input_tokens ?? 0),
    outputTokens: Number(row.output_tokens ?? 0),
    summary: String(row.summary ?? ""),
  };
}

function mapFinding(row: Record<string, unknown>): ReviewFindingRecord {
  return {
    id: String(row.id),
    fingerprint: String(row.fingerprint),
    ruleId: String(row.rule_id),
    title: String(row.title),
    message: String(row.message),
    whyItMatters: String(row.why_it_matters),
    severity: String(row.severity),
    confidence: Number(row.confidence ?? 0),
    category: String(row.category),
    specialist: String(row.specialist),
    path: String(row.path),
    startLine: Number(row.start_line ?? 1),
    endLine: Number(row.end_line ?? 1),
    evidence: String(row.evidence),
    recommendation: String(row.recommendation),
    suggestedPatch: String(row.suggested_patch),
    source: String(row.source),
    resolution: String(row.resolution ?? "open"),
    createdAt: isoOrNull(row.created_at) ?? new Date(0).toISOString(),
  };
}
