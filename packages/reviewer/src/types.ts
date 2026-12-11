import type { FileContext, ReviewFinding, ReviewSeverity } from "@forgeiq/contracts";

export type ReviewSpecialist = "correctness" | "security" | "reliability" | "performance" | "testing";

export interface ReviewProviderInput {
  repositoryName: string;
  specialist: ReviewSpecialist;
  changedFiles: Array<{
    path: string;
    changedRanges: Array<{ start: number; end: number }>;
    source: string;
    relatedTests: string[];
    importedBy: string[];
    relatedContext: Array<{ path: string; role: "test" | "dependency" | "importer"; source: string }>;
  }>;
  instructions: string;
}

export interface ReviewProviderTokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/** Metadata envelope returned by real providers. Findings remain untrusted until locally validated. */
export interface ReviewModelResponse {
  findings: unknown;
  provider: string;
  model: string;
  usage?: ReviewProviderTokenUsage;
  requestId?: string | null;
  latencyMs?: number;
  estimatedCostUsd?: number | null;
}

/** Provider output is deliberately unknown until it passes local validation. */
export interface ReviewModelProvider {
  readonly name: string;
  review(input: ReviewProviderInput): Promise<unknown>;
}

export interface ReviewOptions {
  provider?: ReviewModelProvider;
  minSeverity?: ReviewSeverity;
  maxFindings?: number;
  /** Number of specialist passes to run. Passes run sequentially to bound provider pressure. */
  maxModelCalls?: number;
  specialists?: ReviewSpecialist[];
  includeInfo?: boolean;
}

export interface ChangedSourceContext extends FileContext {
  source: string;
  relatedContext?: Array<{ path: string; role: "test" | "dependency" | "importer"; source: string }>;
}

export interface UntrustedModelFinding {
  path: string;
  line: number;
  endLine?: number;
  ruleId?: string;
  title: string;
  message: string;
  severity: ReviewSeverity;
  confidence: number;
  category: "security" | "correctness" | "reliability" | "maintainability" | "testing" | "performance";
  evidence: string;
  recommendation: string;
}

export type ValidatedModelFinding = ReviewFinding;
