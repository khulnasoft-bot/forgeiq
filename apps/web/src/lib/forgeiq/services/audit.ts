import { PostgresRemediationAuditLog } from "@forgeiq/remediation";
import { listPlatformAuditEvents, type AuditOutcome, type PlatformAuditEvent } from "../audit";
import { asDatabaseError, requirePool } from "../db";

export interface CombinedAuditEvent {
  id: string;
  at: string;
  actor: string;
  action: string;
  resourceType: string;
  resourceId: string;
  repository: string | null;
  outcome: AuditOutcome;
  metadata: Record<string, unknown>;
  source: "platform" | "remediation";
}

function remediationOutcome(action: string): AuditOutcome {
  if (/(failed|dead-letter|skip|stale)/i.test(action)) return "failure";
  return "success";
}

/**
 * Reads both the web-originated platform audit table and the worker's
 * `remediation_audit` table so the activity view reflects real recorded events.
 */
export async function listAuditActivity(options: {
  repository?: string;
  action?: string;
  limit: number;
  offset: number;
  /** Tenant boundary for identity-provider principals. Local-dev (undefined) scans all rows. */
  organizationId?: string | null;
}): Promise<{ events: CombinedAuditEvent[]; total: number; sources: { platform: number; remediation: number } }> {
  const pool = requirePool();
  try {
    const platform = await listPlatformAuditEvents({
      limit: options.limit,
      offset: 0,
      repository: options.repository,
      action: options.action,
      organizationId: options.organizationId ?? undefined,
    });
    const remediationLog = new PostgresRemediationAuditLog(pool);
    const remediationRaw = await remediationLog.list({
      ...(options.repository ? { repository: options.repository } : {}),
      limit: 200,
    });
    const remediation: CombinedAuditEvent[] = remediationRaw
      .filter((event) => !options.action || event.action === options.action)
      .map((event) => ({
        id: event.id,
        at: event.at,
        actor: event.actor,
        action: event.action,
        resourceType: "remediation_job",
        resourceId: event.jobId ?? event.findingFingerprint ?? "—",
        repository: event.repository,
        outcome: remediationOutcome(event.action),
        metadata: event.detail ?? {},
        source: "remediation" as const,
      }));
    const combined = [
      ...platform.events.map((event: PlatformAuditEvent) => ({ ...event, source: "platform" as const })),
      ...remediation,
    ].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    const total = platform.total + remediation.length;
    return {
      events: combined.slice(options.offset, options.offset + options.limit),
      total,
      sources: { platform: platform.total, remediation: remediation.length },
    };
  } catch (error) {
    throw asDatabaseError(error);
  }
}
