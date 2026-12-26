import { readdir, stat } from "node:fs/promises";
import path from "node:path";

const IGNORED_DIRECTORIES = new Set([
  ".git", ".hg", ".svn", "node_modules", "dist", "build", "coverage",
  ".next", ".turbo", ".cache", "vendor", "target", "out"
]);

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

/**
 * Source-file extensions recognized for language-coverage reporting. Adapters
 * claim a subset of these for indexing; the remainder are counted as
 * unsupported so reports never silently treat them as analyzed. Prune entries
 * as language adapters are added.
 */
export const RECOGNIZED_SOURCE_EXTENSIONS = new Set([
  ...SOURCE_EXTENSIONS,
  ".py", ".pyi",
  ".go", ".rs", ".java", ".kt", ".kts", ".scala", ".groovy",
  ".rb", ".php", ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".cs",
  ".swift", ".m", ".mm", ".dart", ".lua", ".r", ".jl", ".ex", ".exs",
  ".erl", ".hrl", ".clj", ".cljs", ".edn", ".hs", ".lhs", ".ml", ".mli",
  ".fs", ".fsx", ".fsr", ".vb", ".pl", ".pm",
  ".sh", ".bash", ".zsh", ".fish", ".ps1", ".psm1", ".bat", ".cmd",
  ".sql", ".html", ".htm", ".css", ".scss", ".sass", ".less",
  ".vue", ".svelte", ".astro", ".graphql", ".gql", ".proto", ".tf", ".hcl", ".nix"
]);

export type RepositoryPathKind = "file" | "directory";

export interface WalkOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  /** File extensions to collect; defaults to the TypeScript/JavaScript set. */
  extensions?: Iterable<string>;
  /**
   * Optional pre-read path policy evaluated during traversal. Return false to
   * skip a file before it is stat'ed or read, or to prune a directory before
   * descending into it. Paths are repository-relative with forward slashes.
   * When omitted, traversal behavior is unchanged.
   */
  shouldIncludePath?: (relativePath: string, kind: RepositoryPathKind) => boolean;
}

export interface WalkedFile {
  absolutePath: string;
  relativePath: string;
  bytes: number;
}

export interface WalkResult {
  files: WalkedFile[];
  /** Recognized source files skipped because they exceeded `maxFileBytes`. */
  oversizedSkipped: number;
  /** Files rejected by `shouldIncludePath` before any content read. */
  excludedFiles: number;
  /** Directories pruned by `shouldIncludePath` before descending. */
  excludedDirectories: number;
}

export async function walkSourceFilesDetailed(root: string, options: WalkOptions = {}): Promise<WalkResult> {
  const maxFiles = options.maxFiles ?? 10_000;
  const maxFileBytes = options.maxFileBytes ?? 1_000_000;
  const extensions = new Set(
    options.extensions ? [...options.extensions].map((extension) => extension.toLowerCase()) : SOURCE_EXTENSIONS
  );
  const results: WalkedFile[] = [];
  let oversizedSkipped = 0;
  let excludedFiles = 0;
  let excludedDirectories = 0;
  const shouldIncludePath = options.shouldIncludePath;

  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) return;
      const absolutePath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      const relativePath = path.relative(root, absolutePath).split(path.sep).join("/");
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) continue;
        if (shouldIncludePath && !shouldIncludePath(relativePath, "directory")) {
          excludedDirectories += 1;
          continue;
        }
        await visit(absolutePath);
      } else if (entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase())) {
        if (shouldIncludePath && !shouldIncludePath(relativePath, "file")) {
          excludedFiles += 1;
          continue;
        }
        const fileStat = await stat(absolutePath);
        if (fileStat.size <= maxFileBytes) {
          results.push({
            absolutePath,
            relativePath,
            bytes: fileStat.size
          });
        } else {
          oversizedSkipped += 1;
        }
      }
    }
  }

  await visit(root);
  return { files: results, oversizedSkipped, excludedFiles, excludedDirectories };
}

export async function walkSourceFiles(root: string, options: WalkOptions = {}): Promise<WalkedFile[]> {
  return (await walkSourceFilesDetailed(root, options)).files;
}

export function isTestPath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return /(^|\/)(__tests__|tests?|specs?)\//i.test(normalized)
    || /\.(test|spec)\.[cm]?[jt]sx?$/i.test(normalized)
    || /(?:^|\/)test_[^/]*\.py$/i.test(normalized)
    || /(?:^|\/)[^/]*_test\.py$/i.test(normalized)
    || /(?:^|\/)[^/]*_test\.rs$/i.test(normalized)
    || /(?:^|\/)[^/]*_test\.go$/i.test(normalized);
}
