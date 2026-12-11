import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { IndexedSourceFile } from "@repo-intel/contracts";

const CACHE_SCHEMA_VERSION = 1;

export interface CachedSourceRecord {
  contentHash: string;
  indexed: IndexedSourceFile;
}

interface SerializedIndexCache {
  schemaVersion: number;
  root: string;
  files: Record<string, CachedSourceRecord>;
}

export interface LoadedIndexCache {
  cachePath: string;
  files: Record<string, CachedSourceRecord>;
}

function defaultCacheRoot(): string {
  if (process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, "repo-intel", "cache");
  if (process.env.XDG_CACHE_HOME) return path.join(process.env.XDG_CACHE_HOME, "repo-intel");
  return path.join(os.homedir(), ".cache", "repo-intel");
}

export function getIndexCachePath(repositoryRoot: string, cacheDirectory?: string): string {
  const rootHash = createHash("sha256").update(path.resolve(repositoryRoot)).digest("hex").slice(0, 24);
  const directory = path.resolve(cacheDirectory ?? defaultCacheRoot());
  return path.join(directory, rootHash, "index-v0.1.1.json");
}

function isIndexedSourceFile(value: unknown): value is IndexedSourceFile {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.path === "string"
    && typeof record.contentHash === "string"
    && typeof record.bytes === "number"
    && Array.isArray(record.imports)
    && Array.isArray(record.exports)
    && Array.isArray(record.symbols);
}

export async function loadIndexCache(repositoryRoot: string, cacheDirectory?: string): Promise<LoadedIndexCache> {
  const cachePath = getIndexCachePath(repositoryRoot, cacheDirectory);
  try {
    const parsed: unknown = JSON.parse(await readFile(cachePath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return { cachePath, files: {} };
    const cache = parsed as Partial<SerializedIndexCache>;
    if (cache.schemaVersion !== CACHE_SCHEMA_VERSION || cache.root !== path.resolve(repositoryRoot) || typeof cache.files !== "object" || cache.files === null) {
      return { cachePath, files: {} };
    }
    const validFiles: Record<string, CachedSourceRecord> = {};
    for (const [filePath, entry] of Object.entries(cache.files)) {
      if (typeof entry !== "object" || entry === null) continue;
      const candidate = entry as Partial<CachedSourceRecord>;
      if (typeof candidate.contentHash === "string" && isIndexedSourceFile(candidate.indexed)) {
        validFiles[filePath] = { contentHash: candidate.contentHash, indexed: candidate.indexed };
      }
    }
    return { cachePath, files: validFiles };
  } catch {
    return { cachePath, files: {} };
  }
}

export async function saveIndexCache(
  cachePath: string,
  repositoryRoot: string,
  files: Record<string, CachedSourceRecord>
): Promise<void> {
  await mkdir(path.dirname(cachePath), { recursive: true });
  const temporaryPath = `${cachePath}.${process.pid}.tmp`;
  const payload: SerializedIndexCache = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    root: path.resolve(repositoryRoot),
    files
  };
  await writeFile(temporaryPath, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporaryPath, cachePath);
}
