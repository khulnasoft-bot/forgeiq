import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Principal } from "./auth";
import { asDatabaseError, requirePool, withTransaction } from "./db";

export type AuditOutcome = "success" | "failure" | "denied";

export interface PlatformAuditEvent {
  id: string;
  at: string;
  actor: string;
  actorRole: string | null;
  correlationId: string | null;
  action: string;
  resourceType: string;
  resourceId: string;
  repository: string | null;
  organizationId: string | null;
  outcome: AuditOutcome;
  metadata: Record<string, unknown>;
}

const SENSITIVE_KEY_PATTERN = /(token|secret|password|passwd|authorization|credential|api[_-]?key|private[_-]?key|connection[_-]?string)/i;
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /ghp_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /ghs_[A-Za-z0-9]{20,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /Bearer\s+[A-Za-z0-9._-]{10,}/gi,
];

/** Removes secret-shaped values before they can enter an audit payload. */
export function redactAuditValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[truncated]";
  if (typeof value === "string") {
    let sanitized = value;
    for (const pattern of SECRET_VALUE_PATTERNS) sanitized = sanitized.replace(pattern, "[redacted]");
    return sanitized.length > 1000 ? `${sanitized.slice(0, 1000)}…` : sanitized;
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactAuditValue(item, depth + 1));
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        output[key] = "[redacted]";
        continue;
      }
      output[key] = redactAuditValue(entry, depth + 1);
    }
    return output;
  }
  return value;
}

const AUDIT_DDL = `
CREATE TABLE IF NOT EXISTS forgeiq_platform_audit (
  id TEXT PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL,
  actor TEXT NOT NULL,
  actor_role TEXT,
  correlation_id TEXT,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  repository TEXT,
  organization_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'denied')),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS forgeiq_platform_audit_at_idx ON forgeiq_platform_audit (at DESC);
CREATE INDEX IF NOT EXISTS forgeiq_platform_audit_repo_idx ON forgeiq_platform_audit (repository, at DESC);
CREATE INDEX IF NOT EXISTS forgeiq_platform_audit_correlation_idx ON forgeiq_platform_audit (correlation_id) WHERE correlation_id IS NOT NULL;
ALTER TABLE forgeiq_platform_audit ADD COLUMN IF NOT EXISTS organization_id TEXT;
CREATE INDEX IF NOT EXISTS forgeiq_platform_audit_org_idx ON forgeiq_platform_audit (organization_id, at DESC);
`;

const ensuredPools = new WeakSet<object>();

export async function ensureAuditSchema(pool: Pool | PoolClient): Promise<void> {
  if (ensuredPools.has(pool)) return;
  await pool.query(AUDIT_DDL);
  ensuredPools.add(pool);
}

export interface RecordAuditInput {
  action: string;
  resourceType: string;
  resourceId: string;
  repository?: string | null;
  outcome: AuditOutcome;
  metadata?: Record<string, unknown>;
  principal: Principal | null;
  /** Required server-derived tenant boundary for identity-provider requests. */
  organizationId?: string | null;
  correlationId?: string | null;
}

/** Smallest compatible backend audit abstraction: one append-only table for web-originated operations. */
export async function recordAuditEvent(input: RecordAuditInput, client?: PoolClient): Promise<PlatformAuditEvent> {
  const event: PlatformAuditEvent = {
    id: randomUUID(),
    at: new Date().toISOString(),
    actor: input.principal?.id ?? "anonymous",
    actorRole: input.principal?.role ?? null,
    correlationId: input.correlationId ?? null,
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    repository: input.repository ?? null,
    organizationId: input.organizationId ?? input.principal?.organizationId ?? null,
    outcome: input.outcome,
    metadata: redactAuditValue(input.metadata ?? {}) as Record<string, unknown>,
  };

  const run = async (c: PoolClient) => {
    await ensureAuditSchema(c);
    await c.query(
      `INSERT INTO forgeiq_platform_audit (id, at, actor, actor_role, correlation_id, action, resource_type, resource_id, repository, organization_id, outcome, metadata)
       VALUES ($1, $2::timestamptz, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)`,
      [
        event.id,
        event.at,
        event.actor,
        event.actorRole,
        event.correlationId,
        event.action,
        event.resourceType,
        event.resourceId,
        event.repository,
        event.organizationId,
        event.outcome,
        JSON.stringify(event.metadata),
      ]
    );
    return event;
  };

  try {
    if (client) {
      return await run(client);
    }
    return await withTransaction(requirePool(), run);
  } catch (error) {
    throw asDatabaseError(error);
  }
}

export async function listPlatformAuditEvents(options: {
  limit: number;
  offset: number;
  repository?: string;
  action?: string;
  organizationId?: string;
}): Promise<{ events: PlatformAuditEvent[]; total: number }> {
  const pool = requirePool();
  try {
    await ensureAuditSchema(pool);
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (options.repository) {
      params.push(options.repository);
      conditions.push(`repository = $${params.length}`);
    }
    if (options.action) {
      params.push(options.action);
      conditions.push(`action = $${params.length}`);
    }
    if (options.organizationId) {
      params.push(options.organizationId);
      conditions.push(`organization_id = $${params.length}`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const countResult = await pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM forgeiq_platform_audit ${where}`, params);
    const rows = await pool.query(
      `SELECT id, at, actor, actor_role, correlation_id, action, resource_type, resource_id, repository, outcome, metadata
       FROM forgeiq_platform_audit ${where}
       ORDER BY at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, options.limit, options.offset]
    );
    return {
      total: Number(countResult.rows[0]?.count ?? 0),
      events: rows.rows.map((row) => ({
        id: String(row.id),
        at: row.at instanceof Date ? row.at.toISOString() : String(row.at),
        actor: String(row.actor),
        actorRole: row.actor_role === null ? null : String(row.actor_role),
        correlationId: row.correlation_id === null ? null : String(row.correlation_id),
        action: String(row.action),
        resourceType: String(row.resource_type),
        resourceId: String(row.resource_id),
        repository: row.repository === null ? null : String(row.repository),
        organizationId: row.organization_id === null || row.organization_id === undefined ? null : String(row.organization_id),
        outcome: row.outcome as AuditOutcome,
        metadata: (row.metadata as Record<string, unknown>) ?? {},
      })),
    };
  } catch (error) {
    throw asDatabaseError(error);
  }
}
