/**
 * Typed domain models for the ForgeIQ web application.
 *
 * Field names and enumerations mirror the existing backend contracts so the
 * demo provider can be swapped for a real adapter without touching the UI:
 * - `Severity`, `FindingCategory`, `ReviewFinding`, `ReviewModelCallUsage`
 *   mirror `@forgeiq/contracts`.
 * - `SecurityFindingRecord` mirrors `@forgeiq/security` `SecurityFinding`.
 * - `RemediationJobRecord` mirrors `@forgeiq/remediation` `RemediationJob`.
 */

export type Severity = "critical" | "high" | "medium" | "low" | "info";

export type FindingCategory =
  | "security"
  | "correctness"
  | "reliability"
  | "performance"
  | "testing"
  | "maintainability";

export type SpecialistId =
  | "security"
  | "correctness"
  | "reliability"
  | "performance"
  | "testing";

export type GitChangeStatus = "added" | "modified" | "deleted" | "renamed";

// ---------------------------------------------------------------------------
// Organization & repositories
// ---------------------------------------------------------------------------

export interface Organization {
  id: string;
  name: string;
  slug: string;
  plan: string;
  initials: string;
  memberCount: number;
  repositoryCount: number;
  billingEmail: string;
  securityContact: string;
  region: string;
  createdAt: string;
  dataRetentionDays: number;
  aiReviewOptIn: boolean;
}

export interface WorkspacePackageSummary {
  name: string;
  root: string;
  layer: "platform" | "core" | "application" | "tooling";
  private: boolean;
  dependencies: string[];
  exports: string[];
  indexedFiles: number;
}

export interface DependencyGraphNode {
  id: string;
  label: string;
  kind: "package" | "module" | "external";
  layer: string;
  detail: string;
  files: number;
  health: "healthy" | "attention" | "critical";
}

export interface DependencyGraphEdge {
  from: string;
  to: string;
  kind: "workspace" | "import" | "dependency";
}

export interface ArchitecturePolicySummary {
  id: string;
  title: string;
  severity: Severity;
  ruleType: "forbidden-file-import" | "forbidden-package-dependency" | "dependency-cycle";
  rule: string;
  violations: number;
  exemptions: number;
}

export interface RepositoryCommit {
  sha: string;
  message: string;
  author: string;
  at: string;
  filesChanged: number;
  additions: number;
  deletions: number;
}

export interface Repository {
  id: string;
  name: string;
  fullName: string;
  owner: string;
  description: string;
  visibility: "private" | "public";
  primaryLanguage: string;
  languages: { name: string; percent: number; bytes: number }[];
  defaultBranch: string;
  lastIndexedAt: string;
  lastReviewAt: string | null;
  indexedCommit: string;
  indexDurationMs: number;
  openFindings: number;
  criticalFindings: number;
  securityStatus: "healthy" | "attention" | "critical";
  healthScore: number;
  openPullRequests: number;
  fileCount: number;
  testFileCount: number;
  workspacePackages: WorkspacePackageSummary[];
  dependencyCount: number;
  dependencyGraph: { nodes: DependencyGraphNode[]; edges: DependencyGraphEdge[] };
  analysisLanguages: string[];
  unsupportedFiles: { extension: string; count: number }[];
  oversizedSkipped: number;
  fileLimitReached: boolean;
  cache: { hits: number; misses: number; enabled: boolean };
  frameworks: string[];
  architecturePolicies: ArchitecturePolicySummary[];
  recentCommits: RepositoryCommit[];
}

// ---------------------------------------------------------------------------
// Pull requests & AI review
// ---------------------------------------------------------------------------

export type PRState = "open" | "draft" | "merged" | "closed";
export type CIStatus = "passing" | "failing" | "pending" | "neutral";
export type AIReviewStatus = "queued" | "running" | "completed" | "failed" | "skipped";
export type RiskLevel = "low" | "medium" | "high" | "critical";

export interface PullRequestAuthor {
  login: string;
  name: string;
  initials: string;
  avatarTone: "indigo" | "emerald" | "amber" | "rose" | "slate";
}

export interface PullRequest {
  id: string;
  number: number;
  title: string;
  description: string;
  repositoryId: string;
  repositoryFullName: string;
  author: PullRequestAuthor;
  headBranch: string;
  baseBranch: string;
  headSha: string;
  baseSha: string;
  state: PRState;
  additions: number;
  deletions: number;
  changedFiles: number;
  commits: number;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  ciStatus: CIStatus;
  reviewStatus: AIReviewStatus;
  risk: RiskLevel;
  riskScore: number;
  htmlUrl: string;
  labels: string[];
  mergedAt: string | null;
  source: "github" | "remediation";
  remediationJobId?: string;
}

export interface DiffLine {
  kind: "context" | "add" | "del" | "hunk";
  oldLine: number | null;
  newLine: number | null;
  content: string;
}

export interface PRFileDiff {
  path: string;
  oldPath?: string;
  status: GitChangeStatus;
  language: string;
  additions: number;
  deletions: number;
  summary: string;
  lines: DiffLine[];
}

export type SpecialistStatus = "completed" | "running" | "queued" | "skipped" | "failed";

export interface ReviewSpecialist {
  id: SpecialistId;
  label: string;
  description: string;
  status: SpecialistStatus;
  findingCount: number;
  durationMs: number;
  confidence: number;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  summary: string;
}

export interface FindingComment {
  id: string;
  author: string;
  body: string;
  at: string;
}

export type FindingResolution = "open" | "resolved" | "dismissed";

export interface ReviewFinding {
  id: string;
  fingerprint: string;
  ruleId: string;
  title: string;
  message: string;
  whyItMatters: string;
  severity: Severity;
  confidence: number;
  category: FindingCategory;
  specialist: SpecialistId;
  path: string;
  startLine: number;
  endLine: number;
  evidence: string;
  recommendation: string;
  suggestedPatch: string;
  source: "static" | "ai";
  resolution: FindingResolution;
  comments: FindingComment[];
  createdAt: string;
}

export interface MergeRiskFactor {
  label: string;
  impact: "positive" | "negative" | "neutral";
  detail: string;
}

export interface PRReviewDetail {
  pullRequest: PullRequest;
  run: {
    id: string;
    status: AIReviewStatus;
    startedAt: string;
    completedAt: string | null;
    durationMs: number;
    confidence: number;
    summary: string;
    changeImpact: {
      areas: string[];
      blastRadius: string;
      filesImpacted: number;
      riskNotes: string[];
    };
    mergeRisk: {
      level: RiskLevel;
      score: number;
      rationale: string;
      factors: MergeRiskFactor[];
    };
    positives: string[];
    nextSteps: string[];
    specialists: ReviewSpecialist[];
    findings: ReviewFinding[];
    files: PRFileDiff[];
    modelUsage: {
      provider: string;
      model: string;
      calls: number;
      inputTokens: number;
      outputTokens: number;
      latencyMs: number;
    };
    deterministicRules: { ran: number; findings: number };
  };
}

export interface ReviewRunSummary {
  id: string;
  pullRequestId: string;
  pullRequestNumber: number;
  title: string;
  repositoryId: string;
  repositoryFullName: string;
  author: string;
  status: AIReviewStatus;
  startedAt: string;
  completedAt: string | null;
  durationMs: number;
  specialistsCompleted: number;
  specialistsTotal: number;
  findings: number;
  findingsBySeverity: Record<Severity, number>;
  inputTokens: number;
  outputTokens: number;
  confidence: number;
  mergeRisk: RiskLevel;
}

// ---------------------------------------------------------------------------
// Security findings
// ---------------------------------------------------------------------------

export type SecurityFindingCategory =
  | "malware"
  | "dependency"
  | "code-security"
  | "secret"
  | "code-quality";

export type SecurityFindingStatus =
  | "open"
  | "triaged"
  | "fix-proposed"
  | "fix-validated"
  | "pr-open"
  | "resolved"
  | "dismissed";

export interface SecurityFindingStatusEvent {
  status: SecurityFindingStatus;
  at: string;
  actor: string;
  note: string;
}

export interface SecurityFindingRecord {
  id: string;
  fingerprint: string;
  repository: string;
  commitSha: string | null;
  category: SecurityFindingCategory;
  source: {
    provider: string;
    label: string;
    alertId?: string;
    externalUrl?: string;
  };
  severity: Severity;
  confidence: number;
  title: string;
  description: string;
  location?: {
    path?: string;
    startLine?: number;
    endLine?: number;
    packageName?: string;
  };
  evidence: {
    ruleId?: string;
    affectedVersion?: string;
    fixedVersion?: string;
    references: string[];
  };
  status: SecurityFindingStatus;
  recommendedAction: string;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string;
  firstDetectedAt: string;
  statusHistory: SecurityFindingStatusEvent[];
}

export interface SecurityOverview {
  severityCounts: Record<Severity, number>;
  categoryCounts: Record<SecurityFindingCategory, number>;
  providerCounts: { provider: string; label: string; count: number; open: number }[];
  repositoryCounts: {
    repository: string;
    critical: number;
    high: number;
    medium: number;
    low: number;
    open: number;
  }[];
  trend: { date: string; critical: number; high: number; medium: number; low: number }[];
  activity: {
    id: string;
    at: string;
    provider: string;
    repository: string;
    description: string;
    outcome: "synced" | "skipped" | "failed";
  }[];
  gate: {
    minSeverity: Severity;
    openViolations: number;
    passed: boolean;
  };
  lastSyncAt: string;
  totalFindings: number;
  openFindings: number;
}

// ---------------------------------------------------------------------------
// Remediation
// ---------------------------------------------------------------------------

export type RemediationState =
  | "planned"
  | "patch-generated"
  | "validating"
  | "validated"
  | "approved"
  | "published"
  | "failed"
  | "rejected"
  | "escalated";

export type RemediationAction =
  | "dependency-bump"
  | "code-patch"
  | "remove-dependency"
  | "escalate"
  | "none";

export interface RemediationValidationCheck {
  name: string;
  passed: boolean;
  detail: string;
}

export interface RemediationJobRecord {
  id: string;
  repository: string;
  repositoryId: string;
  targetBranch: string;
  finding: {
    fingerprint: string;
    title: string;
    severity: Severity;
    category: SecurityFindingCategory;
    source: string;
  };
  state: RemediationState;
  plan: {
    action: RemediationAction;
    rationale: string;
    targetPaths: string[];
    requiresApproval: boolean;
  };
  baseCommitSha: string | null;
  stale: boolean;
  patch: {
    generator: string;
    baseCommitSha: string | null;
    metadata: Record<string, string>;
    files: { path: string; content: string }[];
    additions: number;
    deletions: number;
  } | null;
  diffFiles: { path: string; lines: DiffLine[]; beforeLabel: string; afterLabel: string }[];
  validation: {
    passed: boolean;
    ranAt: string;
    checks: RemediationValidationCheck[];
  } | null;
  independentReview: {
    passed: boolean;
    ranAt: string;
    reviewer: string;
    findings: string[];
  } | null;
  approval: {
    required: boolean;
    approvedBy: string | null;
    approvedAt: string | null;
    rejectedBy: string | null;
    rejectedAt: string | null;
    note: string | null;
  };
  publication: {
    branch: string;
    commitSha: string;
    pullRequestNumber: number;
    pullRequestUrl: string;
    publishedAt: string;
    mergedAt: string | null;
  } | null;
  history: {
    from: RemediationState | null;
    to: RemediationState;
    at: string;
    actor: string;
    note: string;
  }[];
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Analytics, AI usage & audit
// ---------------------------------------------------------------------------

export interface ModelUsageRecord {
  id: string;
  at: string;
  provider: string;
  model: string;
  specialist: SpecialistId;
  repository: string;
  pullRequestNumber: number | null;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  requestId: string;
}

export interface ProviderUsageSummary {
  provider: string;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  avgLatencyMs: number;
  errorRate: number;
}

export interface AiRuntimeConfig {
  aiReviewOptIn: boolean;
  maxModelCalls: number;
  requestTimeoutMs: number;
  maxRetries: number;
  maxOutputTokens: number;
  maxInputTokens: number;
  structuredOutput: boolean;
  pricingConfigured: boolean;
}

export interface AiUsageOverview {
  totals: {
    calls: number;
    inputTokens: number;
    outputTokens: number;
    avgLatencyMs: number;
  };
  byDay: { date: string; inputTokens: number; outputTokens: number; calls: number }[];
  byProvider: ProviderUsageSummary[];
  bySpecialist: { specialist: SpecialistId; calls: number; tokens: number }[];
  recentCalls: ModelUsageRecord[];
  runtime: AiRuntimeConfig;
}

export interface EngineeringMetrics {
  totals: {
    reviews: number;
    avgReviewTimeMs: number;
    findingsPerReview: number;
    repeatedFindings: number;
    remediationCompletionRate: number;
    fixPrsPublished: number;
  };
  reviewVolume: { date: string; reviews: number; findings: number }[];
  avgReviewTime: { date: string; minutes: number }[];
  findingsBySeverity: { severity: Severity; count: number }[];
  findingsByCategory: { category: string; count: number }[];
  repeatedFindings: {
    fingerprint: string;
    title: string;
    repository: string;
    occurrences: number;
    lastSeenAt: string;
  }[];
  remediationOutcomes: { state: RemediationState; count: number }[];
  remediationTrend: {
    week: string;
    planned: number;
    validated: number;
    published: number;
    failed: number;
  }[];
  ai: AiUsageOverview;
}

export type AuditAction =
  | "review.started"
  | "review.completed"
  | "finding.dismissed"
  | "remediation.created"
  | "patch.validated"
  | "approval.granted"
  | "fix-pr.published"
  | "job.failed"
  | "job.escalated"
  | "sync.completed"
  | "policy.updated";

export interface AuditEvent {
  id: string;
  at: string;
  actor: { name: string; type: "user" | "system" | "github-app" };
  action: AuditAction;
  repository: string;
  repositoryId: string;
  reference: string;
  description: string;
  metadata: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

export interface DashboardMetric {
  id: string;
  label: string;
  value: string;
  rawValue: number;
  hint: string;
  trend: { label: string; direction: "up" | "down" | "flat"; good: boolean } | null;
  href: string;
}

export interface DashboardData {
  metrics: DashboardMetric[];
  reviewActivity: { date: string; reviews: number; findings: number }[];
  findingsBySeverity: { severity: Severity; count: number }[];
  findingsByCategory: { category: string; count: number }[];
  repositoryRisk: {
    repositoryId: string;
    name: string;
    fullName: string;
    riskScore: number;
    openFindings: number;
    criticalFindings: number;
    healthScore: number;
  }[];
  remediationTrend: {
    week: string;
    validated: number;
    published: number;
  }[];
  recentActivity: AuditEvent[];
  recentPullRequests: PullRequest[];
  criticalFindings: SecurityFindingRecord[];
  pendingApprovals: RemediationJobRecord[];
  recentReviews: ReviewRunSummary[];
  repositoryHealth: {
    repositoryId: string;
    name: string;
    fullName: string;
    healthScore: number;
    securityStatus: Repository["securityStatus"];
    openFindings: number;
    lastIndexedAt: string;
  }[];
}

// ---------------------------------------------------------------------------
// Settings & integration
// ---------------------------------------------------------------------------

export type ProviderKind = "openai" | "openai-compatible" | "anthropic" | "gemini";

export interface AiProviderConfig {
  id: string;
  name: string;
  kind: ProviderKind;
  endpoint: string;
  models: string[];
  selectedModel: string;
  status: "connected" | "not-configured" | "error";
  apiKeyConfigured: boolean;
  keyHint: string | null;
  isDefault: boolean;
  specialists: SpecialistId[];
  error: string | null;
}

export interface AiProviderSettings {
  providers: AiProviderConfig[];
  defaultProviderId: string | null;
  specialistRouting: { specialist: SpecialistId; providerId: string; model: string }[];
  runtime: AiRuntimeConfig;
  updatedAt: string;
  updatedBy: string;
}

export interface ReviewPolicySettings {
  version: 1;
  minimumSeverity: Severity;
  requiredSpecialists: SpecialistId[];
  securityReviewEnforced: boolean;
  autoReviewOnOpen: boolean;
  skipDraftPullRequests: boolean;
  commentSeverityThreshold: Severity;
  forbiddenDependencies: { id: string; package: string; reason: string; severity: Severity }[];
  forbiddenFileImports: {
    id: string;
    from: string;
    to: string;
    reason: string;
    severity: Severity;
  }[];
  dependencyCyclePolicy: {
    enabled: boolean;
    scope: "packages" | "files";
    severity: Severity;
  };
  exemptions: {
    id: string;
    scope: string;
    actor: string;
    reason: string;
    expiresAt: string | null;
  }[];
  reviewInstructions: string;
  updatedAt: string;
  updatedBy: string;
  violations: {
    policyId: string;
    fingerprint: string;
    title: string;
    repository: string;
    severity: Severity;
    evidence: string;
    status: "open" | "suppressed";
  }[];
}

export interface SecurityPolicySettings {
  version: 1;
  gateSeverity: Severity;
  requireHumanApproval: boolean;
  allowAutonomousMerge: false;
  malwareHandling: "always-escalate";
  secretHandling: {
    allowPatchPublishing: false;
    recommendRevocation: boolean;
    neverCommitReplacementSecrets: true;
  };
  stalePatchHandling: "reject";
  maxPatchFiles: number;
  maxPatchBytes: number;
  maxFindingsPerSweep: number;
  maxSandboxRuns: number;
  blockedPackages: { packageName: string; reason: string }[];
  disclosure: {
    aiReviewOptInDefault: boolean;
    sendSourceToProviderOnlyWhenEnabled: boolean;
    storeProviderPayloads: boolean;
    retentionDays: number;
  };
  updatedAt: string;
  updatedBy: string;
}

export interface GitHubIntegrationStatus {
  mode: "demo-fixture" | "github-app";
  connected: boolean;
  appSlug: string;
  installationId: string | null;
  account: string;
  installedAt: string | null;
  repositorySelection: "selected" | "all";
  repositories: {
    fullName: string;
    selected: boolean;
    defaultBranch: string;
    lastSyncedAt: string | null;
  }[];
  permissions: { name: string; level: "read" | "write"; reason: string }[];
  events: string[];
  webhook: {
    url: string;
    secretConfigured: boolean;
    health: "healthy" | "degraded" | "not-configured";
    lastDeliveryAt: string | null;
    deliveriesLast24h: number;
    failedLast24h: number;
  };
  sync: {
    securitySyncEnabled: boolean;
    intervalMinutes: number;
    providers: string[];
    lastSyncAt: string | null;
    lastSyncStatus: "success" | "partial" | "failed" | "not-run";
    findingsCreatedLastSync: number;
  };
  recentActivity: {
    id: string;
    at: string;
    kind: string;
    description: string;
    status: "success" | "failed" | "skipped";
  }[];
  remediation: {
    fixPrPublishingEnabled: boolean;
    requireHumanApproval: true;
    draftByDefault: boolean;
  };
}

export type TeamRole = "Owner" | "Admin" | "Maintainer" | "Member" | "Auditor";
export type InvitableRole = Exclude<TeamRole, "Owner">;

export interface TeamMember {
  id: string;
  name: string;
  email: string;
  initials: string;
  role: TeamRole;
  twoFactor: boolean;
  lastActiveAt: string;
  joinedAt: string;
  repositories: string;
}

export interface TeamInvitation {
  id: string;
  email: string;
  role: InvitableRole;
  invitedBy: string;
  invitedAt: string;
  expiresAt: string;
  repositoryAccess: string;
}

export interface NotificationItem {
  id: string;
  at: string;
  title: string;
  body: string;
  kind: "critical" | "approval" | "review" | "sync";
  href: string;
  read: boolean;
}

export interface SearchItem {
  id: string;
  label: string;
  description: string;
  href: string;
  group: "Pull requests" | "Repositories" | "Security findings" | "Pages";
  keywords: string;
}

export interface OnboardingOptions {
  repositories: {
    id: string;
    fullName: string;
    description: string;
    primaryLanguage: string;
    analysisLanguages: string[];
  }[];
  providers: { id: string; name: string; kind: ProviderKind; model: string }[];
}

export interface AssistantRequest {
  pullRequestId: string;
  findingId: string | null;
  question: string;
  history: { role: "user" | "assistant"; content: string }[];
}

export interface AssistantResponse {
  answer: string;
  mode: "demo";
  sources: { label: string; path?: string; line?: number }[];
}

// ---------------------------------------------------------------------------
// API adapter contract
// ---------------------------------------------------------------------------

export type ForgeIQApiMode = "demo" | "backend";

export interface ForgeIQApi {
  readonly mode: ForgeIQApiMode;
  isDemo(): boolean;

  getOrganizations(): Promise<Organization[]>;
  getRepositories(): Promise<Repository[]>;
  getRepository(id: string): Promise<Repository | null>;

  listPullRequests(): Promise<PullRequest[]>;
  getPullRequestReview(id: string): Promise<PRReviewDetail | null>;
  listReviewRuns(): Promise<ReviewRunSummary[]>;

  listSecurityFindings(): Promise<SecurityFindingRecord[]>;
  getSecurityFinding(id: string): Promise<SecurityFindingRecord | null>;
  getSecurityOverview(): Promise<SecurityOverview>;

  listRemediationJobs(): Promise<RemediationJobRecord[]>;
  getRemediationJob(id: string): Promise<RemediationJobRecord | null>;

  getDashboard(): Promise<DashboardData>;
  getEngineeringMetrics(): Promise<EngineeringMetrics>;
  getAiUsage(): Promise<AiUsageOverview>;
  listAuditEvents(): Promise<AuditEvent[]>;

  getAiProviderSettings(): Promise<AiProviderSettings>;
  getReviewPolicy(): Promise<ReviewPolicySettings>;
  getSecurityPolicy(): Promise<SecurityPolicySettings>;
  getGitHubIntegration(): Promise<GitHubIntegrationStatus>;
  getTeamMembers(): Promise<TeamMember[]>;
  listTeamInvitations(): Promise<TeamInvitation[]>;
  getNotifications(): Promise<NotificationItem[]>;
  getOnboardingOptions(): Promise<OnboardingOptions>;
  getSearchIndex(): Promise<SearchItem[]>;

  answerAssistant(request: AssistantRequest): Promise<AssistantResponse>;
}
