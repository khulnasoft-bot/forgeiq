import path from "node:path";
import type { IndexedSourceFile, RelatedTest } from "@repo-intel/contracts";
import type { DependencyGraph } from "./module-resolution.js";

function sourceStem(filePath: string): string {
  return path.posix.basename(filePath).replace(/\.(test|spec)\.[cm]?[jt]sx?$/i, "").replace(/\.[cm]?[jt]sx?$/i, "");
}

function relatedByName(changedPath: string, testPath: string): boolean {
  const changedStem = sourceStem(changedPath).toLowerCase();
  const testStem = sourceStem(testPath).toLowerCase();
  return changedStem.length > 1 && changedStem === testStem;
}

function relatedByPath(changedPath: string, testPath: string): boolean {
  const changedParts = changedPath.toLowerCase().split("/");
  const testParts = testPath.toLowerCase().split("/");
  const stem = sourceStem(changedPath).toLowerCase();
  return testParts.some((part) => part.includes(stem))
    || (changedParts.length > 1 && changedParts.at(-2) === testParts.at(-2));
}

export function findRelatedTests(
  changedPath: string,
  files: IndexedSourceFile[],
  graph: DependencyGraph,
  maxDepth = 4
): RelatedTest[] {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const candidates = new Map<string, RelatedTest>();
  const queue: Array<{ path: string; distance: number }> = [{ path: changedPath, distance: 0 }];
  const visited = new Set<string>([changedPath]);

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) continue;
    const importers = graph.reverse.get(current.path) ?? new Set<string>();
    for (const importer of importers) {
      if (visited.has(importer)) continue;
      visited.add(importer);
      const distance = current.distance + 1;
      const importedFile = byPath.get(importer);
      if (importedFile?.isTestFile) {
        const reason = distance === 1 ? "direct-import" : "transitive-import";
        const score = distance === 1 ? 1 : Math.max(0.55, 0.9 - (distance - 2) * 0.12);
        candidates.set(importer, { path: importer, score, reason, distance });
      } else if (distance < maxDepth) {
        queue.push({ path: importer, distance });
      }
    }
  }

  for (const file of files) {
    if (!file.isTestFile || candidates.has(file.path)) continue;
    if (relatedByName(changedPath, file.path)) {
      candidates.set(file.path, { path: file.path, score: 0.7, reason: "name-match", distance: null });
    } else if (relatedByPath(changedPath, file.path)) {
      candidates.set(file.path, { path: file.path, score: 0.45, reason: "path-match", distance: null });
    }
  }

  return [...candidates.values()].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
}
