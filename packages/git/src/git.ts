import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import type { ChangedFile, GitChangeSet, GitChangeStatus } from "@repo-intel/contracts";
import { parseUnifiedDiffStats } from "./diff-parser.js";

const execFileAsync = promisify(execFile);

interface GitNameStatusEntry {
  status: GitChangeStatus;
  path: string;
  oldPath?: string;
}

function normalizeStatus(raw: string): GitChangeStatus {
  switch (raw[0]) {
    case "A": return "added";
    case "M": return "modified";
    case "D": return "deleted";
    case "R": return "renamed";
    case "C": return "copied";
    default: return "unknown";
  }
}

function parseNameStatusZ(output: string): GitNameStatusEntry[] {
  const tokens = output.split("\0").filter(Boolean);
  const entries: GitNameStatusEntry[] = [];
  for (let index = 0; index < tokens.length;) {
    const statusToken = tokens[index++];
    if (!statusToken) break;
    if (statusToken.startsWith("R") || statusToken.startsWith("C")) {
      const oldPath = tokens[index++];
      const newPath = tokens[index++];
      if (oldPath && newPath) entries.push({ status: normalizeStatus(statusToken), path: newPath, oldPath });
    } else {
      const filePath = tokens[index++];
      if (filePath) entries.push({ status: normalizeStatus(statusToken), path: filePath });
    }
  }
  return entries;
}

async function runGit(repoRoot: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true
    });
    return stdout;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Git command failed: git ${args.join(" ")}\n${message}`, { cause: error });
  }
}

export async function findGitRoot(repoPath: string): Promise<string> {
  const resolved = path.resolve(repoPath);
  const root = (await runGit(resolved, ["rev-parse", "--show-toplevel"])).trim();
  if (!root) throw new Error(`No Git repository found at ${resolved}`);
  return path.resolve(root);
}

export interface ReadGitChangesOptions {
  base?: string;
  head?: string;
}

/** Read-only Git diff ingestion. No hooks, scripts, or repository code are executed. */
export async function readGitChanges(repoPath: string, options: ReadGitChangesOptions = {}): Promise<GitChangeSet> {
  if ((options.base && !options.head) || (!options.base && options.head)) {
    throw new Error("Both --base and --head must be supplied together.");
  }
  const repositoryRoot = await findGitRoot(repoPath);
  const rangeArgs = options.base && options.head
    ? [`${options.base}...${options.head}`]
    : ["HEAD"];
  const nameStatus = await runGit(repositoryRoot, ["diff", "--name-status", "-z", "--find-renames", ...rangeArgs, "--"]);
  const unifiedDiff = await runGit(repositoryRoot, ["diff", "--no-ext-diff", "--unified=0", ...rangeArgs, "--"]);
  const entries = parseNameStatusZ(nameStatus);

  if (!options.base) {
    const untrackedOutput = await runGit(repositoryRoot, ["ls-files", "--others", "--exclude-standard", "-z"]);
    for (const filePath of untrackedOutput.split("\0").filter(Boolean)) {
      if (!entries.some((entry) => entry.path === filePath)) entries.push({ status: "added", path: filePath });
    }
  }

  const diffStats = parseUnifiedDiffStats(unifiedDiff);
  const files: ChangedFile[] = [];
  for (const entry of entries) {
    const stats = diffStats.get(entry.path);
    let additions = stats?.additions ?? 0;
    let deletions = stats?.deletions ?? 0;
    let changedRanges = stats?.ranges ?? [];

    if (entry.status === "added" && !stats) {
      try {
        const source = await import("node:fs/promises").then((fs) => fs.readFile(path.join(repositoryRoot, entry.path), "utf8"));
        const lineCount = source.length === 0 ? 0 : source.split(/\r?\n/).length;
        additions = lineCount;
        changedRanges = lineCount > 0 ? [{ start: 1, end: lineCount }] : [];
      } catch {
        // A newly added binary or unreadable file is still represented in the change set.
      }
    }

    files.push({
      path: entry.path,
      status: entry.status,
      ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
      additions,
      deletions,
      changedRanges
    });
  }

  return {
    repositoryRoot,
    base: options.base ?? null,
    head: options.head ?? null,
    files: files.sort((a, b) => a.path.localeCompare(b.path))
  };
}
