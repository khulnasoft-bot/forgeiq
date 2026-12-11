import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  ChangedFile,
  FileContext,
  GitChangeSet,
  RepositoryContextReport,
  RepositoryIndex
} from "@repo-intel/contracts";
import { findRelatedTests } from "./test-mapper.js";

async function getExcerpts(
  root: string,
  filePath: string,
  changedRanges: Array<{ start: number; end: number }>,
  maxLines = 80
): Promise<Array<{ startLine: number; endLine: number; text: string }>> {
  if (changedRanges.length === 0) return [];
  try {
    const fullText = await readFile(path.join(root, filePath), "utf8");
    if (fullText.includes("\0")) return [];
    const lines = fullText.split(/\r?\n/);
    const excerpts: Array<{ startLine: number; endLine: number; text: string }> = [];
    let remaining = maxLines;
    for (const range of changedRanges) {
      if (remaining <= 0) break;
      const start = Math.max(1, range.start - 3);
      const end = Math.min(lines.length, range.end + 3, start + remaining - 1);
      if (end < start) continue;
      excerpts.push({
        startLine: start,
        endLine: end,
        text: lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join("\n")
      });
      remaining -= end - start + 1;
    }
    return excerpts;
  } catch {
    return [];
  }
}

function collectImpactedFiles(
  changedFiles: ChangedFile[],
  reverse: Map<string, Set<string>>,
  maxDepth = 4
): Array<{ path: string; changedDependencies: string[] }> {
  const changedPaths = new Set(changedFiles.map((file) => file.path));
  const impacted = new Map<string, Set<string>>();

  for (const changed of changedFiles) {
    const queue: Array<{ path: string; depth: number }> = [{ path: changed.path, depth: 0 }];
    const visited = new Set<string>([changed.path]);
    while (queue.length > 0) {
      const current = queue.shift();
      if (!current || current.depth >= maxDepth) continue;
      for (const importer of reverse.get(current.path) ?? []) {
        if (visited.has(importer)) continue;
        visited.add(importer);
        if (!changedPaths.has(importer)) {
          const dependencies = impacted.get(importer) ?? new Set<string>();
          dependencies.add(changed.path);
          impacted.set(importer, dependencies);
        }
        queue.push({ path: importer, depth: current.depth + 1 });
      }
    }
  }

  return [...impacted.entries()]
    .map(([filePath, dependencies]) => ({ path: filePath, changedDependencies: [...dependencies].sort() }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

export async function createRepositoryContextReport(
  index: RepositoryIndex,
  changeSet: GitChangeSet
): Promise<RepositoryContextReport> {
  const forward = new Map(index.files.map((file) => [file.path, new Set(file.resolvedImports)]));
  const reverse = new Map<string, Set<string>>();
  for (const [importer, dependencies] of forward) {
    for (const dependency of dependencies) {
      const importers = reverse.get(dependency) ?? new Set<string>();
      importers.add(importer);
      reverse.set(dependency, importers);
    }
  }
  const graph = { forward, reverse };
  const filesByPath = new Map(index.files.map((file) => [file.path, file]));
  const changedContexts: FileContext[] = [];

  for (const changed of changeSet.files) {
    const indexed = filesByPath.get(changed.path);
    const importedBy = [...(graph.reverse.get(changed.path) ?? new Set<string>())].sort();
    const relatedTests = findRelatedTests(changed.path, index.files, graph);
    const context: FileContext = {
      path: changed.path,
      status: changed.status,
      ...(changed.oldPath ? { oldPath: changed.oldPath } : {}),
      additions: changed.additions,
      deletions: changed.deletions,
      changedRanges: changed.changedRanges,
      symbols: indexed?.symbols ?? [],
      imports: indexed?.imports ?? [],
      resolvedImports: indexed?.resolvedImports ?? [],
      importedBy,
      relatedTests,
      excerpts: await getExcerpts(index.root, changed.path, changed.changedRanges)
    };
    changedContexts.push(context);
  }

  const impactedFiles = collectImpactedFiles(changeSet.files, graph.reverse);
  const relatedTestFiles = new Set(changedContexts.flatMap((file) => file.relatedTests.map((test) => test.path)));
  const unresolvedLocalImports = index.files.reduce((total, file) => total + file.unresolvedLocalImports.length, 0);
  const warnings: string[] = [];
  if (changeSet.files.length === 0) warnings.push("No changed files were found for the selected Git comparison.");
  if (unresolvedLocalImports > 0) warnings.push(`${unresolvedLocalImports} potential local import(s) could not be resolved. Check tsconfig paths, workspace exports, and source entry points.`);
  if (relatedTestFiles.size > 0) warnings.push("Related tests are heuristic candidates based on imports and file naming; this is not runtime coverage evidence.");
  if (index.files.length >= 10_000) warnings.push("The source-file scan reached its configured maximum. Increase --max-files to index larger repositories.");

  return {
    schemaVersion: "0.1.1",
    generatedAt: new Date().toISOString(),
    repository: {
      root: index.root,
      name: index.project.name,
      packageManager: index.project.packageManager,
      packageNames: index.project.packageNames,
      workspacePatterns: index.project.workspacePatterns,
      frameworks: index.project.frameworks
    },
    git: { base: changeSet.base, head: changeSet.head },
    summary: {
      indexedSourceFiles: index.project.sourceFileCount,
      indexedTestFiles: index.project.testFileCount,
      workspacePackages: index.workspaces.filter((workspace) => !workspace.isRoot).length,
      changedFiles: changeSet.files.length,
      additions: changeSet.files.reduce((total, file) => total + file.additions, 0),
      deletions: changeSet.files.reduce((total, file) => total + file.deletions, 0),
      impactedFiles: impactedFiles.length,
      relatedTestFiles: relatedTestFiles.size,
      resolvedImports: index.dependencyEdges.length,
      unresolvedLocalImports,
      cacheHits: index.cache.cacheHits,
      cacheMisses: index.cache.cacheMisses
    },
    cache: index.cache,
    workspaces: index.workspaces,
    packageEdges: index.packageEdges,
    tsconfigFiles: index.tsconfigFiles,
    changedFiles: changedContexts,
    impactedFiles,
    warnings,
    inventory: index.files.map((file) => ({
      path: file.path,
      language: file.language,
      packageName: file.packageName,
      lineCount: file.lineCount,
      isTestFile: file.isTestFile,
      imports: file.imports,
      resolvedImports: file.resolvedImports,
      exports: file.exports,
      symbols: file.symbols
    }))
  };
}

export function renderMarkdownReport(report: RepositoryContextReport): string {
  const lines: string[] = [
    `# Repository Context: ${report.repository.name}`,
    "",
    `- Generated: ${report.generatedAt}`,
    `- Root: \`${report.repository.root}\``,
    `- Package manager: ${report.repository.packageManager ?? "not detected"}`,
    `- Frameworks: ${report.repository.frameworks.join(", ") || "not detected"}`,
    `- Git comparison: ${report.git.base && report.git.head ? `\`${report.git.base}...${report.git.head}\`` : "working tree vs HEAD"}`,
    "",
    "## Summary",
    "",
    "| Metric | Value |",
    "|---|---:|",
    `| Indexed source files | ${report.summary.indexedSourceFiles} |`,
    `| Indexed test files | ${report.summary.indexedTestFiles} |`,
    `| Workspace packages | ${report.summary.workspacePackages} |`,
    `| Resolved imports | ${report.summary.resolvedImports} |`,
    `| Cache hits / misses | ${report.summary.cacheHits} / ${report.summary.cacheMisses} |`,
    `| Changed files | ${report.summary.changedFiles} |`,
    `| Additions / deletions | ${report.summary.additions} / ${report.summary.deletions} |`,
    `| Impacted files | ${report.summary.impactedFiles} |`,
    `| Related test candidates | ${report.summary.relatedTestFiles} |`,
    `| Unresolved local imports | ${report.summary.unresolvedLocalImports} |`,
    "",
    "## Repository inventory",
    ""
  ];

  if (report.inventory.length === 0) lines.push("No supported source files were indexed.", "");
  for (const file of report.inventory) {
    const labels = [file.isTestFile ? "test" : "source", file.language, `${file.lineCount} lines`].join(" · ");
    const symbolNames = file.symbols.slice(0, 8).map((symbol) => symbol.name).join(", ");
    lines.push(`- \`${file.path}\` — ${labels}${symbolNames ? ` — ${symbolNames}` : ""}`);
  }

  lines.push("", "## Workspace dependency graph", "");
  if (report.packageEdges.length === 0) lines.push("No workspace-to-workspace dependencies detected.", "");
  for (const edge of report.packageEdges) lines.push(`- \`${edge.from}\` → \`${edge.to}\``);
  lines.push("", "## Project configuration", "");
  lines.push(`- Workspace patterns: ${report.repository.workspacePatterns.join(", ") || "none detected"}`);
  lines.push(`- TypeScript configs: ${report.tsconfigFiles.map((file) => `\`${file}\``).join(", ") || "none detected"}`);
  lines.push(`- Persistent index cache: ${report.cache.enabled ? `enabled (${report.cache.cacheHits} hits, ${report.cache.cacheMisses} misses)` : "disabled"}`);

  lines.push("", "## Changed files", "");
  if (report.changedFiles.length === 0) lines.push("No changed files were found.", "");
  for (const file of report.changedFiles) {
    lines.push(`### ${file.path}`, "", `- Status: **${file.status}**`);
    if (file.oldPath) lines.push(`- Previous path: \`${file.oldPath}\``);
    lines.push(`- Diff: +${file.additions} / -${file.deletions}`);
    lines.push(`- Changed lines: ${file.changedRanges.map((range) => `${range.start}-${range.end}`).join(", ") || "none (e.g. deletion or unavailable diff)"}`);
    lines.push(`- Imports: ${file.imports.map((item) => `\`${item}\``).join(", ") || "none detected"}`);
    lines.push(`- Resolved local dependencies: ${file.resolvedImports.map((item) => `\`${item}\``).join(", ") || "none detected"}`);
    lines.push(`- Imported by: ${file.importedBy.map((item) => `\`${item}\``).join(", ") || "no direct importers detected"}`);

    if (file.symbols.length > 0) {
      lines.push("", "**Symbols:**");
      for (const symbol of file.symbols) {
        lines.push(`- \`${symbol.kind} ${symbol.name}\` — L${symbol.line}-L${symbol.endLine}${symbol.exported ? " (exported)" : ""}${symbol.async ? " (async)" : ""}`);
      }
    }
    if (file.relatedTests.length > 0) {
      lines.push("", "**Related test candidates:**");
      for (const test of file.relatedTests) lines.push(`- \`${test.path}\` — ${test.reason}, score ${test.score.toFixed(2)}`);
    }
    for (const excerpt of file.excerpts) {
      lines.push("", `**Excerpt (L${excerpt.startLine}-L${excerpt.endLine}):**`, "", "```text", excerpt.text, "```");
    }
    lines.push("");
  }

  lines.push("## Impacted files", "");
  if (report.impactedFiles.length === 0) lines.push("No transitive importers were detected.", "");
  for (const impacted of report.impactedFiles) {
    lines.push(`- \`${impacted.path}\` (depends on changed: ${impacted.changedDependencies.map((item) => `\`${item}\``).join(", ")})`);
  }
  lines.push("", "## Warnings", "");
  if (report.warnings.length === 0) lines.push("None.");
  else for (const warning of report.warnings) lines.push(`- ${warning}`);
  lines.push("");
  return lines.join("\n");
}
