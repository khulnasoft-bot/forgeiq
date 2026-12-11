import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  CodeReviewResult,
  ReviewFinding,
  ReviewSeverityCounts,
  RepositoryIndex
} from "@repo-intel/contracts";
import type { GitChangeSet } from "@repo-intel/contracts";
import { createRepositoryContextReport } from "@repo-intel/repository-intel";
import type { ChangedSourceContext, ReviewOptions } from "./types.js";
import { REVIEW_SEVERITY_ORDER, runStaticRules, severityAtLeast } from "./rules.js";
import { buildReviewProviderInput, validateModelFindings } from "./provider.js";

function createSeverityCounts(findings: ReviewFinding[]): ReviewSeverityCounts {
  const counts: ReviewSeverityCounts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const finding of findings) counts[finding.severity] += 1;
  return counts;
}

function compareFindings(a: ReviewFinding, b: ReviewFinding): number {
  const severityDifference = REVIEW_SEVERITY_ORDER.indexOf(a.severity) - REVIEW_SEVERITY_ORDER.indexOf(b.severity);
  return severityDifference || a.path.localeCompare(b.path) || a.startLine - b.startLine || a.ruleId.localeCompare(b.ruleId);
}

export interface ReviewRepositoryOptions extends ReviewOptions {
  maxFindings?: number;
}

export async function reviewRepository(
  index: RepositoryIndex,
  changeSet: GitChangeSet,
  options: ReviewRepositoryOptions = {}
): Promise<CodeReviewResult> {
  const contextReport = await createRepositoryContextReport(index, changeSet);
  const filesByPath = new Map(index.files.map((file) => [file.path, file]));
  const contexts: ChangedSourceContext[] = [];
  let filesSkipped = 0;

  for (const file of contextReport.changedFiles) {
    if (file.status === "deleted") { filesSkipped += 1; continue; }
    const absolutePath = path.resolve(index.root, file.path);
    const relative = path.relative(index.root, absolutePath);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      filesSkipped += 1;
      continue;
    }
    try {
      const source = await readFile(absolutePath, "utf8");
      if (source.includes("\0")) { filesSkipped += 1; continue; }
      const indexed = filesByPath.get(file.path);
      if (!indexed) { filesSkipped += 1; continue; }
      const relatedCandidates = [
        ...file.relatedTests.slice(0, 3).map((candidate) => ({ path: candidate.path, role: "test" as const })),
        ...file.resolvedImports.slice(0, 3).map((candidate) => ({ path: candidate, role: "dependency" as const })),
        ...file.importedBy.slice(0, 2).map((candidate) => ({ path: candidate, role: "importer" as const }))
      ];
      const seenRelated = new Set<string>([file.path]);
      const relatedContext: Array<{ path: string; role: "test" | "dependency" | "importer"; source: string }> = [];
      for (const candidate of relatedCandidates) {
        if (seenRelated.has(candidate.path)) continue;
        seenRelated.add(candidate.path);
        const candidatePath = path.resolve(index.root, candidate.path);
        const candidateRelative = path.relative(index.root, candidatePath);
        if (candidateRelative.startsWith("..") || path.isAbsolute(candidateRelative)) continue;
        try {
          const candidateSource = await readFile(candidatePath, "utf8");
          if (!candidateSource.includes("\0")) relatedContext.push({ path: candidate.path, role: candidate.role, source: candidateSource.slice(0, 8_000) });
        } catch { /* Missing or unreadable context is simply omitted. */ }
      }
      contexts.push({ ...file, source, relatedContext });
    } catch {
      filesSkipped += 1;
    }
  }

  const minimumSeverity = options.minSeverity ?? "info";
  const maxFindings = Math.max(1, Math.min(options.maxFindings ?? 100, 500));
  let findings = contexts.flatMap((context) => runStaticRules(context))
    .filter((finding) => severityAtLeast(finding.severity, minimumSeverity));
  const warnings: string[] = [...contextReport.warnings];
  if (!options.provider) warnings.push("No AI review provider was configured; findings contain deterministic static checks only.");

  if (options.provider && contexts.length > 0 && findings.length < maxFindings) {
    try {
      const raw = await options.provider.review(buildReviewProviderInput(index.project.name, contexts));
      const validated = validateModelFindings(raw, contexts, findings, minimumSeverity, maxFindings - findings.length);
      findings = findings.concat(validated.findings);
      if (validated.rejected > 0) warnings.push(`AI provider returned ${validated.rejected} finding(s) that failed local validation and were discarded.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`AI review provider '${options.provider.name}' failed: ${message.slice(0, 300)}`);
    }
  } else if (options.provider && contexts.length === 0) {
    warnings.push("AI review was not requested because no changed source files were available.");
  }

  const deduplicated = new Map<string, ReviewFinding>();
  for (const finding of findings) {
    if (!deduplicated.has(finding.fingerprint)) deduplicated.set(finding.fingerprint, finding);
  }
  findings = [...deduplicated.values()].sort(compareFindings).slice(0, maxFindings);
  const filesWithoutTestCandidates = contextReport.changedFiles.filter((file) => {
    const indexed = filesByPath.get(file.path);
    return indexed && !indexed.isTestFile && file.relatedTests.length === 0;
  }).length;
  const severityCounts = createSeverityCounts(findings);
  const result: CodeReviewResult = {
    schemaVersion: "0.2.0",
    generatedAt: new Date().toISOString(),
    repository: { root: index.root, name: index.project.name },
    git: { base: changeSet.base, head: changeSet.head },
    summary: {
      filesReviewed: contexts.length,
      filesSkipped,
      findings: findings.length,
      findingsBySeverity: severityCounts,
      staticFindings: findings.filter((finding) => finding.source === "static").length,
      aiFindings: findings.filter((finding) => finding.source === "ai").length,
      changedFilesWithoutTestCandidates: filesWithoutTestCandidates
    },
    findings,
    warnings
  };
  return result;
}
