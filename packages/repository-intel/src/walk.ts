import { readdir, stat } from "node:fs/promises";
import path from "node:path";

const IGNORED_DIRECTORIES = new Set([
  ".git", ".hg", ".svn", "node_modules", "dist", "build", "coverage",
  ".next", ".turbo", ".cache", "vendor", "target", "out"
]);

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

export interface WalkOptions {
  maxFiles?: number;
  maxFileBytes?: number;
}

export interface WalkedFile {
  absolutePath: string;
  relativePath: string;
  bytes: number;
}

export async function walkSourceFiles(root: string, options: WalkOptions = {}): Promise<WalkedFile[]> {
  const maxFiles = options.maxFiles ?? 10_000;
  const maxFileBytes = options.maxFileBytes ?? 1_000_000;
  const results: WalkedFile[] = [];

  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) return;
      const absolutePath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) await visit(absolutePath);
      } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        const fileStat = await stat(absolutePath);
        if (fileStat.size <= maxFileBytes) {
          results.push({
            absolutePath,
            relativePath: path.relative(root, absolutePath).split(path.sep).join("/"),
            bytes: fileStat.size
          });
        }
      }
    }
  }

  await visit(root);
  return results;
}

export function isTestPath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return /(^|\/)(__tests__|tests?|specs?)\//i.test(normalized)
    || /\.(test|spec)\.[cm]?[jt]sx?$/i.test(normalized);
}
