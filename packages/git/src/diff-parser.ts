import type { ChangedLineRange } from "@repo-intel/contracts";

export interface ParsedDiffStats {
  additions: number;
  deletions: number;
  ranges: ChangedLineRange[];
}

/** Parse changed-line locations from `git diff --unified=0` output. */
export function parseUnifiedDiffStats(diffText: string): Map<string, ParsedDiffStats> {
  const result = new Map<string, ParsedDiffStats>();
  let currentPath: string | null = null;
  let previousPath: string | null = null;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("--- a/")) {
      previousPath = line.slice("--- a/".length);
      continue;
    }
    if (line.startsWith("--- /dev/null")) {
      previousPath = null;
      continue;
    }
    if (line.startsWith("+++ b/")) {
      currentPath = line.slice("+++ b/".length);
      previousPath = null;
      if (currentPath !== "/dev/null") {
        result.set(currentPath, result.get(currentPath) ?? { additions: 0, deletions: 0, ranges: [] });
      }
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentPath = previousPath;
      if (currentPath) result.set(currentPath, result.get(currentPath) ?? { additions: 0, deletions: 0, ranges: [] });
      continue;
    }
    if (!currentPath) continue;

    const stats = result.get(currentPath) ?? { additions: 0, deletions: 0, ranges: [] };
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      const newStart = Number(hunk[2]);
      const newCount = hunk[3] === undefined ? 1 : Number(hunk[3]);
      if (newCount > 0) stats.ranges.push({ start: newStart, end: newStart + newCount - 1 });
      result.set(currentPath, stats);
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) stats.additions += 1;
    if (line.startsWith("-") && !line.startsWith("---")) stats.deletions += 1;
    result.set(currentPath, stats);
  }

  for (const stats of result.values()) {
    stats.ranges = mergeRanges(stats.ranges);
  }
  return result;
}

export function mergeRanges(ranges: ChangedLineRange[]): ChangedLineRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: ChangedLineRange[] = [];
  for (const range of sorted) {
    const previous = merged.at(-1);
    if (!previous || range.start > previous.end + 1) {
      merged.push({ ...range });
    } else if (range.end > previous.end) {
      previous.end = range.end;
    }
  }
  return merged;
}
