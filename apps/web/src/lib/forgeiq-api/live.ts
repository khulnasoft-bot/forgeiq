import type {
  AiProviderSettings,
  AIReviewStatus,
  AiUsageOverview,
  AssistantRequest,
  AssistantResponse,
  AuditEvent,
  DashboardData,
  EngineeringMetrics,
  FindingCategory,
  FindingResolution,
  GitHubIntegrationStatus,
  NotificationItem,
  OnboardingOptions,
  Organization,
  PRReviewDetail,
  PullRequest,
  Repository,
  ReviewPolicySettings,
  ReviewRunSummary,
  RiskLevel,
  SecurityFindingRecord,
  SecurityOverview,
  SecurityPolicySettings,
  Severity,
  SpecialistId,
  SpecialistStatus,
  TeamInvitation,
  TeamMember,
  TeamRole,
  RemediationJobRecord,
  SearchItem,
} from "./types";
import type { ForgeIQApi, ForgeIQApiMode } from "./types";
import type { OrganizationRole } from "@/lib/forgeiq/auth";
import type {
  PullRequestSummary as ServicePullRequestSummary,
  ReviewRunSummary as ServiceReviewRunSummary,
  PRReviewDetail as ServicePRReviewDetail,
  ReviewSpecialistSummary as ServiceReviewSpecialistSummary,
  ReviewFindingRecord as ServiceReviewFindingRecord,
} from "@/lib/forgeiq/services/reviews";
import type {
  MemberRecord as ServiceMemberRecord,
  OrganizationRecord as ServiceOrganizationRecord,
} from "@/lib/forgeiq/services/organizations";
import { isExplicitDemoMode, getPlatformConfig } from "@/lib/forgeiq/config";
import { ForgeIQServiceError } from "@/lib/forgeiq/errors";

const API_BASE = (process.env.FORGEIQ_API_URL || "").trim() || undefined;

async function fetchJson(path: string, options: RequestInit = {}): Promise<unknown> {
  const base = API_BASE ?? "";
  const url = base ? `${base}${path}` : path;
  let response: Response;
  try {
    response = await fetch(url, {
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...options.headers,
      },
      cache: "no-store",
      ...options,
    });
  } catch (error) {
    throw new ForgeIQServiceError(
      "SERVICE_UNAVAILABLE",
      "The ForgeIQ live backend is temporarily unreachable.",
      { cause: error }
    );
  }
  if (!response.ok) {
    const message = `Live backend request failed (HTTP ${response.status}).`;
    throw new ForgeIQServiceError("SERVICE_UNAVAILABLE", message, { details: { status: response.status, path } });
  }
  try {
    return await response.json();
  } catch {
    throw new ForgeIQServiceError("SERVICE_UNAVAILABLE", "The live backend returned an invalid response.");
  }
}

/** Extracts the `data` payload from a ForgeIQ API envelope `{ data, meta }`. */
function unwrap<T>(payload: unknown): T {
  const record = payload as { data?: unknown } | null;
  return (record?.data ?? null) as T;
}

function emptyDashboard(): DashboardData {
  return {
    metrics: [],
    reviewActivity: [],
    findingsBySeverity: [],
    findingsByCategory: [],
    repositoryRisk: [],
    remediationTrend: [],
    recentActivity: [],
    recentPullRequests: [],
    criticalFindings: [],
    pendingApprovals: [],
    recentReviews: [],
    repositoryHealth: [],
  };
}

function emptySecurityOverview(): SecurityOverview {
  return {
    severityCounts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
    categoryCounts: { malware: 0, dependency: 0, "code-security": 0, secret: 0, "code-quality": 0 },
    providerCounts: [],
    repositoryCounts: [],
    trend: [],
    activity: [],
    gate: { minSeverity: "high", openViolations: 0, passed: true },
    lastSyncAt: new Date(0).toISOString(),
    totalFindings: 0,
    openFindings: 0,
  };
}

function emptyAiUsage(): AiUsageOverview {
  return {
    totals: { calls: 0, inputTokens: 0, outputTokens: 0, avgLatencyMs: 0 },
    byDay: [],
    byProvider: [],
    bySpecialist: [],
    recentCalls: [],
    runtime: {
      aiReviewOptIn: false,
      maxModelCalls: 0,
      requestTimeoutMs: 0,
      maxRetries: 0,
      maxOutputTokens: 0,
      maxInputTokens: 0,
      structuredOutput: true,
      pricingConfigured: false,
    },
  };
}

function emptyGitHubIntegration(): GitHubIntegrationStatus {
  return {
    mode: "github-app",
    connected: false,
    appSlug: "not-configured",
    installationId: null,
    account: "Not connected",
    installedAt: null,
    repositorySelection: "selected",
    repositories: [],
    permissions: [],
    events: [],
    webhook: {
      url: "/api/github/webhook",
      secretConfigured: false,
      health: "not-configured",
      lastDeliveryAt: null,
      deliveriesLast24h: 0,
      failedLast24h: 0,
    },
    sync: {
      securitySyncEnabled: false,
      intervalMinutes: 0,
      providers: [],
      lastSyncAt: null,
      lastSyncStatus: "not-run",
      findingsCreatedLastSync: 0,
    },
    recentActivity: [],
    remediation: { fixPrPublishingEnabled: false, requireHumanApproval: true, draftByDefault: true },
  };
}

function emptyEngineeringMetrics(): EngineeringMetrics {
  return {
    totals: {
      reviews: 0,
      avgReviewTimeMs: 0,
      findingsPerReview: 0,
      repeatedFindings: 0,
      remediationCompletionRate: 0,
      fixPrsPublished: 0,
    },
    reviewVolume: [],
    avgReviewTime: [],
    findingsBySeverity: [],
    findingsByCategory: [],
    repeatedFindings: [],
    remediationOutcomes: [],
    remediationTrend: [],
    ai: emptyAiUsage(),
  };
}

function emptyAiProviderSettings(): AiProviderSettings {
  return { providers: [], defaultProviderId: null, specialistRouting: [], runtime: { aiReviewOptIn: false, maxModelCalls: 0, requestTimeoutMs: 0, maxRetries: 0, maxOutputTokens: 0, maxInputTokens: 0, structuredOutput: true, pricingConfigured: false }, updatedAt: new Date(0).toISOString(), updatedBy: "system" };
}

function emptyReviewPolicy(): ReviewPolicySettings {
  return {
    version: 1,
    minimumSeverity: "medium",
    requiredSpecialists: [],
    securityReviewEnforced: false,
    autoReviewOnOpen: false,
    skipDraftPullRequests: false,
    commentSeverityThreshold: "medium",
    forbiddenDependencies: [],
    forbiddenFileImports: [],
    dependencyCyclePolicy: { enabled: false, scope: "packages", severity: "low" },
    exemptions: [],
    reviewInstructions: "",
    updatedAt: new Date(0).toISOString(),
    updatedBy: "system",
    violations: [],
  };
}

function emptySecurityPolicy(): SecurityPolicySettings {
  return {
    version: 1,
    gateSeverity: "high",
    requireHumanApproval: true,
    allowAutonomousMerge: false,
    malwareHandling: "always-escalate",
    secretHandling: { allowPatchPublishing: false, recommendRevocation: true, neverCommitReplacementSecrets: true },
    stalePatchHandling: "reject",
    maxPatchFiles: 0,
    maxPatchBytes: 0,
    maxFindingsPerSweep: 0,
    maxSandboxRuns: 0,
    blockedPackages: [],
    disclosure: { aiReviewOptInDefault: false, sendSourceToProviderOnlyWhenEnabled: false, storeProviderPayloads: false, retentionDays: 0 },
    updatedAt: new Date(0).toISOString(),
    updatedBy: "system",
  };
}

// ---------------------------------------------------------------------------
// Service-type → API-type mapping
//
// The API routes return service-internal types (PullRequestSummary,
// ReviewRunSummary, PRReviewDetail). The ForgeIQApi interface uses the
// richer API contract types (PullRequest, ReviewRunSummary, PRReviewDetail
// from types.ts). These mappers convert between them, filling sensible
// defaults for fields the service does not populate.
// ---------------------------------------------------------------------------

function avatarToneForLogin(login: string): "indigo" | "emerald" | "amber" | "rose" | "slate" {
  const tones: readonly ["indigo", "emerald", "amber", "rose", "slate"] = [
    "indigo", "emerald", "amber", "rose", "slate",
  ];
  let hash = 0;
  for (let i = 0; i < login.length; i += 1) {
    hash = ((hash << 5) - hash + login.charCodeAt(i)) | 0;
  }
  return tones[Math.abs(hash) % tones.length] ?? "indigo";
}

function initialsForName(name: string, login: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${(parts[0]?.[0] ?? "")}${(parts[parts.length - 1]?.[0] ?? "")}`.toUpperCase();
  }
  if (parts.length === 1) {
    return parts[0]!.slice(0, 2).toUpperCase();
  }
  return login.slice(0, 2).toUpperCase();
}

function mapOrganization(source: ServiceOrganizationRecord): Organization {
  return {
    ...source,
    initials: initialsForName(source.name, source.slug),
    billingEmail: source.billingEmail ?? "",
    securityContact: source.securityContact ?? "",
  };
}

const TEAM_ROLE_BY_ORGANIZATION_ROLE: Record<OrganizationRole, TeamRole> = {
  OWNER: "Owner",
  ADMIN: "Admin",
  DEVELOPER: "Member",
  SECURITY_REVIEWER: "Maintainer",
  READ_ONLY: "Auditor",
};

function mapTeamMember(source: ServiceMemberRecord): TeamMember {
  const role = TEAM_ROLE_BY_ORGANIZATION_ROLE[source.role] ?? "Auditor";
  const name = source.displayName.trim() || source.email;
  return {
    id: source.userId,
    name,
    email: source.email,
    initials: initialsForName(name, source.email),
    role,
    // No two-factor enrollment is recorded server-side yet, so report not-enrolled rather than assume enabled.
    twoFactor: false,
    // Membership rows only store the last login; use the join date when the member has never signed in.
    lastActiveAt: source.lastLoginAt ?? source.joinedAt,
    joinedAt: source.joinedAt,
    // Membership grants organization-wide repository access; per-member repository scoping does not exist yet.
    repositories: role === "Auditor" ? "Read-only · all repositories" : "All repositories",
  };
}

function mapPullRequestSummary(source: ServicePullRequestSummary): PullRequest {
  const authorName = source.authorLogin;
  return {
    id: source.id,
    number: source.number,
    title: source.title,
    description: source.description,
    repositoryId: source.repositoryId,
    repositoryFullName: source.repositoryFullName,
    author: {
      login: source.authorLogin,
      name: authorName,
      initials: initialsForName(authorName, source.authorLogin),
      avatarTone: avatarToneForLogin(source.authorLogin),
    },
    headBranch: source.headBranch,
    baseBranch: source.baseBranch,
    headSha: source.headSha,
    baseSha: source.baseSha,
    state: source.state,
    additions: source.additions,
    deletions: source.deletions,
    changedFiles: source.changedFiles,
    commits: source.commits,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
    lastActivityAt: source.lastActivityAt,
    ciStatus: source.ciStatus,
    reviewStatus: source.reviewStatus,
    risk: source.risk,
    riskScore: source.riskScore,
    htmlUrl: source.htmlUrl,
    labels: source.labels,
    mergedAt: source.merged ? source.updatedAt : null,
    source: "github",
  };
}

function mapReviewRunSummary(source: ServiceReviewRunSummary): ReviewRunSummary {
  const status: AIReviewStatus =
    source.status === "cancelled" ? "skipped" : (source.status as AIReviewStatus);
  return {
    id: source.id,
    pullRequestId: source.pullRequestId,
    pullRequestNumber: source.pullRequestNumber,
    title: source.title,
    repositoryId: source.repositoryId,
    repositoryFullName: source.repositoryFullName,
    author: source.authorLogin,
    status,
    startedAt: source.startedAt ?? new Date(0).toISOString(),
    completedAt: source.completedAt,
    durationMs: source.durationMs,
    specialistsCompleted: source.specialistsCompleted,
    specialistsTotal: source.specialistsTotal,
    findings: source.findings,
    findingsBySeverity: source.findingsBySeverity as Record<Severity, number>,
    inputTokens: source.inputTokens,
    outputTokens: source.outputTokens,
    confidence: source.confidence,
    mergeRisk: source.risk,
  };
}

function mapPRReviewDetail(source: ServicePRReviewDetail): PRReviewDetail {
  const specialistFor = (s: string): SpecialistId => {
    const valid: SpecialistId[] = ["security", "correctness", "reliability", "performance", "testing"];
    return valid.includes(s as SpecialistId) ? (s as SpecialistId) : "correctness";
  };
  return {
    pullRequest: mapPullRequestSummary(source.pullRequest),
    run: source.run
      ? {
          id: source.run.id,
          status: source.run.status === "cancelled" ? "skipped" : (source.run.status as AIReviewStatus),
          startedAt: source.run.startedAt ?? new Date(0).toISOString(),
          completedAt: source.run.completedAt ?? null,
          durationMs: source.run.durationMs,
          confidence: source.run.confidence,
          summary: source.run.summary ?? "",
          changeImpact: {
            areas: [],
            blastRadius: "unknown",
            filesImpacted: 0,
            riskNotes: [],
          },
          mergeRisk: {
            level: (source.run.riskLevel ?? "low") as RiskLevel,
            score: source.run.riskScore ?? 0,
            rationale: "",
            factors: [],
          },
          positives: [],
          nextSteps: [],
          specialists: source.specialists.map((s: ServiceReviewSpecialistSummary) => ({
            id: specialistFor(s.specialist),
            label: s.specialist.charAt(0).toUpperCase() + s.specialist.slice(1),
            description: s.summary,
            status: s.status as SpecialistStatus,
            findingCount: s.findingCount,
            durationMs: s.durationMs,
            confidence: s.confidence,
            provider: s.provider ?? "",
            model: s.model ?? "",
            inputTokens: s.inputTokens,
            outputTokens: s.outputTokens,
            summary: s.summary,
          })),
          findings: source.findings.map((f: ServiceReviewFindingRecord) => ({
            id: f.id,
            fingerprint: f.fingerprint,
            ruleId: f.ruleId,
            title: f.title,
            message: f.message,
            whyItMatters: f.whyItMatters,
            severity: f.severity as Severity,
            confidence: f.confidence,
            category: f.category as FindingCategory,
            specialist: specialistFor(f.specialist),
            path: f.path,
            startLine: f.startLine,
            endLine: f.endLine,
            evidence: f.evidence,
            recommendation: f.recommendation,
            suggestedPatch: f.suggestedPatch,
            source: f.source as "static" | "ai",
            resolution: f.resolution as FindingResolution,
            comments: [],
            createdAt: f.createdAt,
          })),
          files: [],
          modelUsage: source.modelUsage
            ? {
                provider: source.modelUsage.provider,
                model: source.modelUsage.model,
                calls: source.modelUsage.calls,
                inputTokens: source.modelUsage.inputTokens,
                outputTokens: source.modelUsage.outputTokens,
                latencyMs: source.modelUsage.latencyMs,
              }
            : { provider: "", model: "", calls: 0, inputTokens: 0, outputTokens: 0, latencyMs: 0 },
          deterministicRules: { ran: 0, findings: 0 },
        }
      : {
          id: "",
          status: "queued",
          startedAt: new Date(0).toISOString(),
          completedAt: null,
          durationMs: 0,
          confidence: 0,
          summary: "",
          changeImpact: { areas: [], blastRadius: "unknown", filesImpacted: 0, riskNotes: [] },
          mergeRisk: { level: "low", score: 0, rationale: "", factors: [] },
          positives: [],
          nextSteps: [],
          specialists: [],
          findings: [],
          files: [],
          modelUsage: { provider: "", model: "", calls: 0, inputTokens: 0, outputTokens: 0, latencyMs: 0 },
          deterministicRules: { ran: 0, findings: 0 },
        },
  };
}

// ---------------------------------------------------------------------------
export class LiveForgeIQApi implements ForgeIQApi {
  readonly mode: ForgeIQApiMode = "backend";

  isDemo(): boolean {
    return false;
  }

  async getOrganizations(): Promise<Organization[]> {
    const config = getPlatformConfig();
    if (!config.databaseConfigured) return [];
    const payload = await fetchJson("/api/forgeiq/organizations");
    const data = unwrap<{ organizations: ServiceOrganizationRecord[] }>(payload);
    return (data?.organizations ?? []).map(mapOrganization);
  }

  async getRepositories(): Promise<Repository[]> {
    const config = getPlatformConfig();
    if (!config.databaseConfigured) return [];
    const payload = await fetchJson("/api/forgeiq/github/installations");
    const data = unwrap<{ repositories: Repository[] }>(payload);
    return data?.repositories ?? [];
  }

  async getRepository(_id: string): Promise<Repository | null> {
    return null;
  }

  async listPullRequests(): Promise<PullRequest[]> {
    const config = getPlatformConfig();
    if (!config.databaseConfigured) return [];
    const payload = await fetchJson("/api/forgeiq/reviews");
    const data = unwrap<{ pullRequests: ServicePullRequestSummary[]; total: number }>(payload);
    return (data?.pullRequests ?? []).map(mapPullRequestSummary);
  }

  async getPullRequestReview(_id: string): Promise<PRReviewDetail | null> {
    const config = getPlatformConfig();
    if (!config.databaseConfigured) return null;
    try {
      const payload = await fetchJson(`/api/forgeiq/reviews/${encodeURIComponent(_id)}`);
      const data = unwrap<{ detail: ServicePRReviewDetail | null }>(payload);
      if (!data?.detail) return null;
      return mapPRReviewDetail(data.detail);
    } catch (error) {
      if (error instanceof ForgeIQServiceError && error.details?.status === 404) return null;
      throw error;
    }
  }

  async listReviewRuns(): Promise<ReviewRunSummary[]> {
    const config = getPlatformConfig();
    if (!config.databaseConfigured) return [];
    const payload = await fetchJson("/api/forgeiq/reviews/runs");
    const data = unwrap<ServiceReviewRunSummary[]>(payload);
    return (data ?? []).map(mapReviewRunSummary);
  }

  async listSecurityFindings(): Promise<SecurityFindingRecord[]> {
    const config = getPlatformConfig();
    if (!config.databaseConfigured) return [];
    const payload = await fetchJson("/api/forgeiq/security/findings");
    return unwrap<SecurityFindingRecord[]>(payload) ?? [];
  }

  async getSecurityFinding(_id: string): Promise<SecurityFindingRecord | null> {
    return null;
  }

  async getSecurityOverview(): Promise<SecurityOverview> {
    const config = getPlatformConfig();
    if (!config.databaseConfigured) {
      return emptySecurityOverview();
    }
    const payload = await fetchJson("/api/forgeiq/security/overview");
    return unwrap<SecurityOverview>(payload) ?? emptySecurityOverview();
  }

  async listRemediationJobs(): Promise<RemediationJobRecord[]> {
    const config = getPlatformConfig();
    if (!config.databaseConfigured) return [];
    const payload = await fetchJson("/api/forgeiq/remediation/jobs");
    return unwrap<RemediationJobRecord[]>(payload) ?? [];
  }

  async getRemediationJob(_id: string): Promise<RemediationJobRecord | null> {
    return null;
  }

  async getDashboard(): Promise<DashboardData> {
    const config = getPlatformConfig();
    if (!config.databaseConfigured) return emptyDashboard();
    const payload = await fetchJson("/api/forgeiq/dashboard");
    return unwrap<DashboardData>(payload) ?? emptyDashboard();
  }

  async getEngineeringMetrics(): Promise<EngineeringMetrics> {
    return emptyEngineeringMetrics();
  }

  async getAiUsage(): Promise<AiUsageOverview> {
    const config = getPlatformConfig();
    if (!config.databaseConfigured) return emptyAiUsage();
    const payload = await fetchJson("/api/forgeiq/ai-usage");
    return unwrap<AiUsageOverview>(payload) ?? emptyAiUsage();
  }

  async listAuditEvents(): Promise<AuditEvent[]> {
    const config = getPlatformConfig();
    if (!config.databaseConfigured) return [];
    const payload = await fetchJson("/api/forgeiq/audit");
    return unwrap<AuditEvent[]>(payload) ?? [];
  }

  async getAiProviderSettings(): Promise<AiProviderSettings> {
    return emptyAiProviderSettings();
  }

  async getReviewPolicy(): Promise<ReviewPolicySettings> {
    return emptyReviewPolicy();
  }

  async getSecurityPolicy(): Promise<SecurityPolicySettings> {
    return emptySecurityPolicy();
  }

  async getGitHubIntegration(): Promise<GitHubIntegrationStatus> {
    const config = getPlatformConfig();
    if (!config.databaseConfigured) {
      return emptyGitHubIntegration();
    }
    const payload = await fetchJson("/api/forgeiq/github");
    return unwrap<GitHubIntegrationStatus>(payload) ?? emptyGitHubIntegration();
  }

  async getTeamMembers(): Promise<TeamMember[]> {
    const config = getPlatformConfig();
    if (!config.databaseConfigured) return [];
    const organizations = await this.getOrganizations();
    const organizationId = organizations[0]?.id;
    if (!organizationId) return [];
    const payload = await fetchJson(`/api/forgeiq/organizations/${encodeURIComponent(organizationId)}/members`);
    const data = unwrap<{ members: ServiceMemberRecord[] }>(payload);
    return (data?.members ?? []).map(mapTeamMember);
  }

  async listTeamInvitations(): Promise<TeamInvitation[]> {
    return [];
  }

  async getNotifications(): Promise<NotificationItem[]> {
    return [];
  }

  async getOnboardingOptions(): Promise<OnboardingOptions> {
    return { repositories: [], providers: [] };
  }

  async getSearchIndex(): Promise<SearchItem[]> {
    return [];
  }

  async answerAssistant(request: AssistantRequest): Promise<AssistantResponse> {
    const config = getPlatformConfig();
    if (!config.databaseConfigured) {
      throw new ForgeIQServiceError(
        "SERVICE_UNAVAILABLE",
        "The review assistant requires a configured ForgeIQ backend."
      );
    }
    const payload = await fetchJson("/api/assistant", {
      method: "POST",
      body: JSON.stringify(request),
    });
    return unwrap<AssistantResponse>(payload);
  }

}

const liveForgeIQApi = new LiveForgeIQApi();

/**
 * Resolves the active API adapter. Demo mode is only used when explicitly
 * enabled via FORGEIQ_DEMO_MODE=true; otherwise the live backend adapter is
 * used. When no backend is configured, live methods return honest empty/unavailable
 * values instead of silently falling back to demo fixtures.
 */
export function getForgeIQApi(): ForgeIQApi {
  if (isExplicitDemoMode()) {
    const { demoForgeIQApi } = require("./demo/client");
    return demoForgeIQApi;
  }
  return liveForgeIQApi;
}

export function isDemoMode(): boolean {
  return getForgeIQApi().isDemo();
}

export function getReadOnlyBackendConfig(): { apiUrl: string | null } {
  return { apiUrl: process.env.FORGEIQ_API_URL ?? null };
}
