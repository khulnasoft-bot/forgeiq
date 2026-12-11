import type { FileContext, ReviewFinding, ReviewSeverity } from "@repo-intel/contracts";

export interface ReviewProviderInput {
  repositoryName: string;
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

/** Provider output is deliberately unknown until it passes local validation. */
export interface ReviewModelProvider {
  readonly name: string;
  review(input: ReviewProviderInput): Promise<unknown>;
}

export interface ReviewOptions {
  provider?: ReviewModelProvider;
  minSeverity?: ReviewSeverity;
  maxFindings?: number;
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
