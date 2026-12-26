export const CONTRACTS_VERSION = "0.2.4" as const;

export type SourceLanguage = "typescript" | "tsx" | "javascript" | "jsx" | "python" | "rust" | "go" | "unknown";
export type GitChangeStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "unknown";
export type SymbolKind = "function" | "class" | "interface" | "type" | "enum" | "variable" | "method";
export type OutputFormat = "markdown" | "json";

export interface SourceSymbol {
  name: string;
  kind: SymbolKind;
  line: number;
  endLine: number;
  exported: boolean;
  async: boolean;
}

export interface IndexedSourceFile {
  path: string;
  language: SourceLanguage;
  bytes: number;
  contentHash: string;
  lineCount: number;
  isTestFile: boolean;
  packageName: string | null;
  imports: string[];
  exports: string[];
  symbols: SourceSymbol[];
  resolvedImports: string[];
  unresolvedLocalImports: string[];
}

export interface WorkspacePackage {
  name: string;
  root: string;
  packageJsonPath: string;
  isPrivate: boolean;
  isRoot: boolean;
  exports: unknown;
  types: string | null;
  typings: string | null;
  main: string | null;
  module: string | null;
  source: string | null;
  dependencies: string[];
  devDependencies: string[];
  peerDependencies: string[];
}

export interface IndexCacheStats {
  enabled: boolean;
  cachePath: string | null;
  scannedFiles: number;
  cacheHits: number;
  cacheMisses: number;
  removedEntries: number;
  /** Walked source files plus policy-excluded files; present when a path policy ran. */
  discoveredFiles?: number;
  /** Files rejected by the path policy before any content read; present when a path policy ran. */
  excludedFiles?: number;
  /** Directories pruned by the path policy before descending; present when a path policy ran. */
  excludedDirectories?: number;
}

export interface ProjectMetadata {
  name: string;
  packageManager: string | null;
  packageNames: string[];
  workspacePatterns: string[];
  frameworks: string[];
  sourceFileCount: number;
  testFileCount: number;
  indexedAt: string;
}

export interface RepositoryLanguageCoverage {
  /** Indexed file counts grouped by language. */
  supported: Record<string, number>;
  /** Recognized source files without an analysis adapter, grouped by file extension. */
  unsupported: Record<string, number>;
  /** Recognized source files skipped for exceeding the configured size limit. */
  oversizedSkipped: number;
  /** The walk reached the configured file limit, so coverage may be incomplete. */
  fileLimitReached: boolean;
}

export interface RepositoryIndex {
  schemaVersion: "0.1.1";
  root: string;
  project: ProjectMetadata;
  workspaces: WorkspacePackage[];
  packageEdges: Array<{ from: string; to: string }>;
  tsconfigFiles: string[];
  cache: IndexCacheStats;
  files: IndexedSourceFile[];
  dependencyEdges: Array<{ from: string; to: string }>;
  languageCoverage: RepositoryLanguageCoverage;
}

export interface ChangedLineRange {
  start: number;
  end: number;
}

export interface ChangedFile {
  path: string;
  status: GitChangeStatus;
  oldPath?: string;
  additions: number;
  deletions: number;
  changedRanges: ChangedLineRange[];
}

export interface GitChangeSet {
  repositoryRoot: string;
  base: string | null;
  head: string | null;
  files: ChangedFile[];
}

export interface RelatedTest {
  path: string;
  score: number;
  reason: "direct-import" | "transitive-import" | "name-match" | "path-match";
  distance: number | null;
}

export interface FileContext {
  path: string;
  status: GitChangeStatus;
  oldPath?: string;
  additions: number;
  deletions: number;
  changedRanges: ChangedLineRange[];
  symbols: SourceSymbol[];
  imports: string[];
  resolvedImports: string[];
  importedBy: string[];
  relatedTests: RelatedTest[];
  excerpts: Array<{ startLine: number; endLine: number; text: string }>;
}

export interface RepositoryContextReport {
  schemaVersion: "0.1.1";
  generatedAt: string;
  repository: {
    root: string;
    name: string;
    packageManager: string | null;
    packageNames: string[];
    workspacePatterns: string[];
    frameworks: string[];
  };
  git: {
    base: string | null;
    head: string | null;
  };
  summary: {
    indexedSourceFiles: number;
    indexedTestFiles: number;
    workspacePackages: number;
    changedFiles: number;
    additions: number;
    deletions: number;
    impactedFiles: number;
    relatedTestFiles: number;
    resolvedImports: number;
    unresolvedLocalImports: number;
    cacheHits: number;
    cacheMisses: number;
  };
  cache: IndexCacheStats;
  workspaces: WorkspacePackage[];
  packageEdges: Array<{ from: string; to: string }>;
  tsconfigFiles: string[];
  changedFiles: FileContext[];
  impactedFiles: Array<{ path: string; changedDependencies: string[] }>;
  languageCoverage?: RepositoryLanguageCoverage;
  policyEvaluation?: ArchitecturePolicyEvaluation;
  warnings: string[];
  inventory: Array<{
    path: string;
    language: SourceLanguage;
    packageName: string | null;
    lineCount: number;
    isTestFile: boolean;
    imports: string[];
    resolvedImports: string[];
    exports: string[];
    symbols: SourceSymbol[];
  }>;
}

export interface GitHubPullRequestFile {
  path: string;
  previousPath: string | null;
  status: GitChangeStatus;
  additions: number;
  deletions: number;
  changes: number;
  patch: string | null;
}

export interface GitHubPullRequestSnapshot {
  provider: "github";
  repository: {
    owner: string;
    name: string;
    fullName: string;
    htmlUrl: string;
    defaultBranch: string | null;
  };
  pullRequest: {
    number: number;
    title: string;
    body: string | null;
    state: "open" | "closed";
    draft: boolean;
    htmlUrl: string;
    author: string;
    base: { ref: string; sha: string };
    head: { ref: string; sha: string };
  };
  files: GitHubPullRequestFile[];
  filesTruncated: boolean;
}

export type CoverageReportFormat = "lcov" | "istanbul";

export interface CoverageCounts {
  found: number;
  hit: number;
}

export interface CoverageLineHit {
  line: number;
  hits: number;
}

export interface FileCoverage {
  path: string;
  format: CoverageReportFormat;
  lines: CoverageCounts;
  statements: CoverageCounts;
  functions: CoverageCounts;
  branches: CoverageCounts;
  /** Executable lines reported by the coverage tool, sorted by line number. */
  executableLines: CoverageLineHit[];
}

export interface CoverageReport {
  schemaVersion: "0.1.0";
  format: CoverageReportFormat;
  generatedAt: string;
  files: FileCoverage[];
  totals: {
    lines: CoverageCounts;
    statements: CoverageCounts;
    functions: CoverageCounts;
    branches: CoverageCounts;
  };
  warnings: string[];
}

export interface ChangedLineCoverageFile {
  path: string;
  status: GitChangeStatus;
  changedLines: number;
  executableChangedLines: number;
  coveredChangedLines: number;
  missedChangedLines: number;
  nonExecutableChangedLines: number;
  /** Changed lines in a file with no matching coverage record. */
  unmappedChangedLines: number;
  /** Null when the changed lines contain no known executable line. */
  coveragePercent: number | null;
  missedLines: number[];
}

export interface ChangedLineCoverageReport {
  schemaVersion: "0.1.0";
  generatedAt: string;
  repository: {
    root: string;
    base: string | null;
    head: string | null;
  };
  summary: {
    changedFiles: number;
    changedLines: number;
    executableChangedLines: number;
    coveredChangedLines: number;
    missedChangedLines: number;
    nonExecutableChangedLines: number;
    unmappedChangedLines: number;
    changedLineCoveragePercent: number | null;
    overallLineCoveragePercent: number | null;
    coveredFiles: number;
    uncoveredFiles: number;
    filesWithoutCoverage: number;
  };
  files: ChangedLineCoverageFile[];
  warnings: string[];
}


export type ReviewSeverity = "critical" | "high" | "medium" | "low" | "info";
export type ReviewCategory = "security" | "correctness" | "reliability" | "maintainability" | "testing" | "performance";
export type ReviewFindingSource = "static" | "ai";

export interface ReviewFinding {
  id: string;
  fingerprint: string;
  ruleId: string;
  title: string;
  message: string;
  severity: ReviewSeverity;
  confidence: number;
  category: ReviewCategory;
  path: string;
  startLine: number;
  endLine: number;
  evidence: string;
  recommendation: string;
  source: ReviewFindingSource;
}

export type ArchitecturePolicyRuleType = "forbidden-file-import" | "forbidden-package-dependency" | "dependency-cycle";

export type ArchitecturePolicyRule =
  | { type: "forbidden-file-import"; from: string; to: string }
  | { type: "forbidden-package-dependency"; from: string; to: string }
  | { type: "dependency-cycle"; scope?: "packages" | "files"; path?: string };

export interface ArchitecturePolicyExemption {
  /** Exact `"from->to"` edge the exemption applies to. */
  edge?: string;
  /** Path glob the exemption applies to (file-level violations). */
  path?: string;
  actor: string;
  reason: string;
  /** ISO-8601 date/datetime after which the exemption no longer applies. */
  expires?: string;
}

export interface ArchitecturePolicy {
  id: string;
  title?: string;
  severity: ReviewSeverity;
  description?: string;
  rule: ArchitecturePolicyRule;
  exemptions?: ArchitecturePolicyExemption[];
}

export interface ArchitecturePolicyDocument {
  version: 1;
  policies: ArchitecturePolicy[];
}

export interface PolicySuppression {
  policyId: string;
  fingerprint: string;
  actor: string;
  reason: string;
  expires: string | null;
}

export interface PolicyViolation {
  id: string;
  fingerprint: string;
  policyId: string;
  ruleType: ArchitecturePolicyRuleType;
  title: string;
  message: string;
  severity: ReviewSeverity;
  /** File path for file-level violations; package name for package-level violations. */
  path: string;
  evidence: string;
  recommendation: string;
}

export interface ArchitecturePolicyEvaluation {
  evaluatedPolicies: number;
  violations: PolicyViolation[];
  suppressed: PolicySuppression[];
  warnings: string[];
}

export interface ReviewSeverityCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
}

export interface ReviewModelCallUsage {
  specialist: "correctness" | "security" | "reliability" | "performance" | "testing";
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  latencyMs: number;
  estimatedCostUsd: number | null;
  requestId: string | null;
}

export interface ReviewModelUsageSummary {
  providerCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  latencyMs: number;
  /** Null means at least one provider call had no configured price information. */
  estimatedCostUsd: number | null;
  calls: ReviewModelCallUsage[];
}

export interface CodeReviewResult {
  schemaVersion: "0.2.4";
  generatedAt: string;
  repository: {
    root: string;
    name: string;
  };
  git: {
    base: string | null;
    head: string | null;
  };
  summary: {
    filesReviewed: number;
    filesSkipped: number;
    findings: number;
    findingsBySeverity: ReviewSeverityCounts;
    staticFindings: number;
    aiFindings: number;
    changedFilesWithoutTestCandidates: number;
  };
  findings: ReviewFinding[];
  modelUsage: ReviewModelUsageSummary | null;
  policyEvaluation?: ArchitecturePolicyEvaluation;
  warnings: string[];
}
