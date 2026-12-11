import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  IndexedSourceFile,
  ProjectMetadata,
  RepositoryIndex,
  WorkspacePackage
} from "@repo-intel/contracts";
import { indexSourceFile } from "./ast-indexer.js";
import { createDependencyGraph, isPotentialLocalImport, resolveModuleImport } from "./module-resolution.js";
import { discoverProjectConfiguration } from "./project-config.js";
import { getIndexCachePath, loadIndexCache, saveIndexCache, type CachedSourceRecord } from "./index-cache.js";
import { walkSourceFiles } from "./walk.js";


async function mapConcurrent<T, R>(items: T[], concurrency: number, callback: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const output = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      const item = items[index];
      if (item !== undefined) output[index] = await callback(item, index);
    }
  }));
  return output;
}

const FRAMEWORK_CANDIDATES = new Set([
  "next", "react", "vue", "svelte", "angular", "fastify", "express",
  "nestjs", "hono", "vitest", "jest", "playwright", "astro", "nuxt"
]);

function packageForFile(filePath: string, workspaces: WorkspacePackage[]): string | null {
  const candidates = workspaces
    .filter((workspace) => !workspace.isRoot && (filePath === workspace.root || filePath.startsWith(`${workspace.root}/`)))
    .sort((a, b) => b.root.length - a.root.length);
  return candidates[0]?.name ?? workspaces.find((workspace) => workspace.isRoot)?.name ?? null;
}

function buildProjectMetadata(
  root: string,
  files: IndexedSourceFile[],
  workspaces: WorkspacePackage[],
  workspacePatterns: string[],
  packageManager: string | null,
  indexedAt: string
): ProjectMetadata {
  const rootPackage = workspaces.find((workspace) => workspace.isRoot);
  const packageNames = workspaces.map((workspace) => workspace.name).sort();
  const allDependencies = new Set(workspaces.flatMap((workspace) => [
    ...workspace.dependencies,
    ...workspace.devDependencies,
    ...workspace.peerDependencies
  ]));
  const frameworks = [...FRAMEWORK_CANDIDATES].filter((name) => allDependencies.has(name)).sort();
  return {
    name: rootPackage?.name ?? path.basename(root),
    packageManager,
    packageNames,
    workspacePatterns,
    frameworks,
    sourceFileCount: files.length,
    testFileCount: files.filter((file) => file.isTestFile).length,
    indexedAt
  };
}

async function detectPackageManager(root: string): Promise<string | null> {
  const checks: Array<[string, string]> = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lockb", "bun"],
    ["bun.lock", "bun"],
    ["package-lock.json", "npm"]
  ];
  for (const [file, manager] of checks) {
    try {
      await readFile(path.join(root, file));
      return manager;
    } catch {
      // Keep checking known lockfile names only.
    }
  }
  return null;
}

export interface ScanRepositoryOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  cache?: boolean;
  cacheDirectory?: string;
}

export async function scanRepository(repoPath: string, options: ScanRepositoryOptions = {}): Promise<RepositoryIndex> {
  const root = path.resolve(repoPath);
  const cacheEnabled = options.cache !== false;
  const [walkedFiles, projectConfig, cached] = await Promise.all([
    walkSourceFiles(root, options),
    discoverProjectConfiguration(root),
    cacheEnabled ? loadIndexCache(root, options.cacheDirectory) : Promise.resolve(null)
  ]);

  const nextCache: Record<string, CachedSourceRecord> = {};
  let cacheHits = 0;
  let cacheMisses = 0;
  const filesBeforeResolution = await mapConcurrent(walkedFiles, 16, async (file): Promise<IndexedSourceFile> => {
    const content = await readFile(file.absolutePath, "utf8");
    const contentHash = createHash("sha256").update(content).digest("hex");
    const previous = cached?.files[file.relativePath];
    let indexed: IndexedSourceFile;
    if (previous?.contentHash === contentHash) {
      cacheHits += 1;
      indexed = { ...previous.indexed, bytes: file.bytes, contentHash };
    } else {
      cacheMisses += 1;
      indexed = await indexSourceFile(file, content, contentHash);
    }
    const packageName = packageForFile(file.relativePath, projectConfig.workspaces);
    const withPackage = { ...indexed, packageName };
    nextCache[file.relativePath] = { contentHash, indexed: withPackage };
    return withPackage;
  });

  const graph = createDependencyGraph(filesBeforeResolution, {
    root,
    tsconfigs: projectConfig.tsconfigs,
    workspaces: projectConfig.workspaces
  });
  const known = new Set(filesBeforeResolution.map((file) => file.path));
  const files = filesBeforeResolution.map((file) => {
    const resolvedImports = [...(graph.forward.get(file.path) ?? new Set<string>())].sort();
    const unresolvedLocalImports = file.imports
      .filter((specifier) => isPotentialLocalImport(specifier, projectConfig.workspaces, projectConfig.tsconfigs))
      .filter((specifier) => resolveModuleImport(file.path, specifier, {
        root,
        knownFiles: known,
        tsconfigs: projectConfig.tsconfigs,
        workspaces: projectConfig.workspaces
      }) === null);
    return { ...file, resolvedImports, unresolvedLocalImports };
  });

  const currentPaths = new Set(files.map((file) => file.path));
  const removedEntries = cached ? Object.keys(cached.files).filter((filePath) => !currentPaths.has(filePath)).length : 0;
  const cachePath = cacheEnabled ? (cached?.cachePath ?? getIndexCachePath(root, options.cacheDirectory)) : null;
  const cache = {
    enabled: cacheEnabled,
    cachePath,
    scannedFiles: walkedFiles.length,
    cacheHits,
    cacheMisses,
    removedEntries
  };
  if (cacheEnabled && cachePath) await saveIndexCache(cachePath, root, nextCache);

  const declaredPackageManager = projectConfig.rootPackage?.packageManager;
  const packageManager = typeof declaredPackageManager === "string"
    ? declaredPackageManager
    : await detectPackageManager(root);
  const project = buildProjectMetadata(
    root,
    files,
    projectConfig.workspaces,
    projectConfig.workspacePatterns,
    packageManager,
    new Date().toISOString()
  );
  return {
    schemaVersion: "0.1.1",
    root,
    project,
    workspaces: projectConfig.workspaces,
    packageEdges: projectConfig.packageEdges,
    tsconfigFiles: projectConfig.tsconfigFiles,
    cache,
    files,
    dependencyEdges: [...graph.forward.entries()].flatMap(([from, targets]) =>
      [...targets].map((to) => ({ from, to }))
    ).sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
  };
}

