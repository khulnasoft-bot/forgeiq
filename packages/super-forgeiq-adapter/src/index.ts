import path from "node:path";
import {
  AnalyzedFileSchema,
  RepositoryAnalysisSchema,
  type AnalyzedFile,
  type RepositoryAnalysis,
  type SuperConfig,
  type AnalysisInput,
  type RepositoryAnalysisAdapter
} from "@super/contracts";

/** Public, structural subset of ForgeIQ's @forgeiq/contracts WorkspacePackage. */
export interface ForgeIQWorkspacePackage {
  name: string;
  root: string;
  packageJsonPath: string;
  isPrivate: boolean;
  isRoot: boolean;
  exports: unknown;
  types: string | null;
  typings: string | null;
  main: string | null;
  module: string | null;
  source: string | null;
  dependencies: string[];
  devDependencies: string[];
  peerDependencies: string[];
}

/** Public, structural subset of ForgeIQ's IndexedSourceFile contract. */
export interface ForgeIQIndexedSourceFile {
  path: string;
  language: string;
  bytes: number;
  contentHash: string;
  lineCount: number;
  isTestFile: boolean;
  packageName: string | null;
  imports: string[];
  exports: string[];
  symbols: Array<{
    name: string;
    kind: string;
    line: number;
    endLine: number;
    exported: boolean;
    async: boolean;
  }>;
  resolvedImports: string[];
  unresolvedLocalImports: string[];
}

/** Public, structural subset of ForgeIQ's RepositoryIndex contract. */
export interface ForgeIQRepositoryIndex {
  schemaVersion: string;
  root: string;
  project: {
    name: string;
    packageManager: string | null;
    packageNames: string[];
    workspacePatterns: string[];
    frameworks: string[];
    sourceFileCount: number;
    testFileCount: number;
    indexedAt: string;
  };
  workspaces: ForgeIQWorkspacePackage[];
  packageEdges: Array<{ from: string; to: string }>;
  tsconfigFiles: string[];
  cache: {
    enabled: boolean;
    cachePath: string | null;
    scannedFiles: number;
    cacheHits: number;
    cacheMisses: number;
    removedEntries: number;
    discoveredFiles?: number;
    excludedFiles?: number;
    excludedDirectories?: number;
  };
  files: ForgeIQIndexedSourceFile[];
  dependencyEdges: Array<{ from: string; to: string }>;
  languageCoverage: {
    supported: Record<string, number>;
    unsupported: Record<string, number>;
    oversizedSkipped: number;
    fileLimitReached: boolean;
  };
}

export interface ForgeIQScanOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  cache?: boolean;
  cacheDirectory?: string;
  shouldIncludePath?: (relativePath: string, kind: "file" | "directory") => boolean;
}

/** The minimal public project-config result required for ForgeIQ's own resolver. */
export interface ForgeIQProjectConfiguration<TTsConfig> {
  tsconfigs: TTsConfig[];
}

export interface ForgeIQResolveOptions<TTsConfig> {
  root: string;
  knownFiles: Set<string>;
  tsconfigs: TTsConfig[];
  workspaces: ForgeIQWorkspacePackage[];
}

/**
 * Dependency-injected surface of @forgeiq/repository-intel.
 * This keeps the Super package independently buildable while allowing the host
 * to pass the real public ForgeIQ exports without copying or reimplementing them.
 */
export interface ForgeIQRepositoryIntelApi<TTsConfig = unknown> {
  scanRepository(root: string, options?: ForgeIQScanOptions): Promise<ForgeIQRepositoryIndex>;
  discoverProjectConfiguration(root: string): Promise<ForgeIQProjectConfiguration<TTsConfig>>;
  resolveModuleImport(
    fromPath: string,
    specifier: string,
    options: ForgeIQResolveOptions<TTsConfig>
  ): string | null;
  isPotentialLocalImport(
    specifier: string,
    workspaces: ForgeIQWorkspacePackage[],
    tsconfigs: TTsConfig[]
  ): boolean;
}

export interface ForgeIQAdapterOptions {
  /** Optional location for ForgeIQ's existing AST cache. Leave undefined for ForgeIQ's OS-cache default. */
  cacheDirectory?: string;
  /** Reported in artifact provenance; pin this to the installed ForgeIQ package version. */
  version?: string;
}

const SUPPORTED_SYMBOL_KINDS = new Set([
  "function", "class", "interface", "type", "enum", "variable", "method"
]);
const SECRET_NAME = /(^|[._-])(secrets?|credentials?|private[-_]?keys?|tokens?|id_rsa|id_ed25519|service[-_]?account)([._-]|$)/i;
const SECRET_EXTENSION = /\.(?:pem|key|p12|pfx|jks|keystore)$/i;
const SECRET_PATH = /(^|\/)(?:\.env(?:\.|$)|\.npmrc$|\.netrc$|\.pypirc$|\.aws\/credentials$|\.docker\/config\.json$)/i;

function globToRegExp(glob: string): RegExp {
  const normalized = glob.replaceAll("\\", "/").replace(/^\/+/, "");
  let expression = "^";
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index]!;
    if (character === "*") {
      if (normalized[index + 1] === "*") {
        index += 1;
        if (normalized[index + 1] === "/") {
          index += 1;
          expression += "(?:.*/)?";
        } else {
          expression += ".*";
        }
      } else {
        expression += "[^/]*";
      }
    } else if (character === "?") {
      expression += "[^/]";
    } else {
      expression += character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${expression}$`);
}

function normalizeRepoRelativePath(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    throw new Error(`ForgeIQ returned a non-relative repository path: ${value}`);
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === ".." || segment === "")) {
    throw new Error(`ForgeIQ returned an unsafe repository path: ${value}`);
  }
  const canonical = path.posix.normalize(normalized);
  if (canonical === "." || canonical === ".." || canonical.startsWith("../")) {
    throw new Error(`ForgeIQ returned a repository path that escapes the root: ${value}`);
  }
  return canonical;
}

function isSecretPath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/");
  const segments = normalized.split("/");
  const basename = path.posix.basename(normalized);
  return segments.some((segment) => SECRET_NAME.test(segment))
    || SECRET_PATH.test(normalized)
    || SECRET_EXTENSION.test(basename);
}

function isIncludedBySuper(relativePath: string, config: SuperConfig): boolean {
  const normalized = relativePath.replaceAll("\\", "/");
  if (isSecretPath(normalized)) return false;
  const included = config.indexing.include.some((glob) => globToRegExp(glob).test(normalized));
  if (config.indexing.include.length > 0 && !included) return false;
  const excluded = config.indexing.exclude.some((glob) => globToRegExp(glob).test(normalized));
  return !excluded || included;
}

/**
 * Pre-read path policy handed to ForgeIQ's walker. Files reuse the exact
 * post-scan predicate; directories are pruned only when an exclude glob
 * provably covers every descendant (`dir/` prefix form) or the directory
 * itself is a secret path. When include patterns are configured they can
 * override exclusions for matching files, so directory pruning is disabled
 * entirely — descendants are still filtered individually before any read.
 */
function createSuperPathPolicy(config: SuperConfig): (relativePath: string, kind: "file" | "directory") => boolean {
  return (relativePath, kind) => {
    const normalized = relativePath.replaceAll("\\", "/");
    if (kind === "directory") {
      if (isSecretPath(normalized)) return false;
      if (config.indexing.include.length > 0) return true;
      return !config.indexing.exclude.some((glob) => globToRegExp(glob).test(`${normalized}/`));
    }
    return isIncludedBySuper(normalized, config);
  };
}

function toAnalyzedFile(
  file: ForgeIQIndexedSourceFile,
  scannedAt: string,
  knownFiles: Set<string>,
  isLocalImport: (specifier: string) => boolean,
  resolveImport: (fromPath: string, specifier: string) => string | null
): AnalyzedFile {
  const resolvedBySpecifier = file.imports.map((specifier) => {
    if (!isLocalImport(specifier)) return { specifier, kind: "unknown" as const };
    const target = resolveImport(file.path, specifier);
    return target && file.resolvedImports.includes(target) && knownFiles.has(target)
      ? { specifier, resolvedPath: target, kind: "unknown" as const }
      : { specifier, kind: "unknown" as const };
  });

  return AnalyzedFileSchema.parse({
    path: file.path,
    contentHash: file.contentHash,
    language: file.language,
    sizeBytes: file.bytes,
    symbols: file.symbols.map((symbol) => ({
      name: symbol.name,
      kind: SUPPORTED_SYMBOL_KINDS.has(symbol.kind) ? symbol.kind : "unknown",
      path: file.path,
      startLine: symbol.line,
      endLine: symbol.endLine,
      exported: symbol.exported
      // ForgeIQ's shared SourceSymbol contract intentionally has no source
      // signature. Do not synthesize one or re-read files just to invent it.
    })),
    imports: resolvedBySpecifier,
    analyzedAt: scannedAt
  });
}

/**
 * Adapts ForgeIQ's real scanner/indexer output to the Super brain contract.
 * ForgeIQ owns traversal, language parsers, resolver, AST cache and workspace graph.
 * Super only normalizes that result and persists its own snapshot/artifacts.
 */
export class ForgeIQRepositoryAnalysisAdapter<TTsConfig = unknown> implements RepositoryAnalysisAdapter {
  readonly name = "forgeiq-repository-intel";
  readonly version: string;

  constructor(
    private readonly api: ForgeIQRepositoryIntelApi<TTsConfig>,
    private readonly options: ForgeIQAdapterOptions = {}
  ) {
    this.version = options.version ?? "0.2.4";
  }

  async analyze(input: AnalysisInput): Promise<RepositoryAnalysis> {
    if (input.config.indexing.followSymlinks) {
      throw new Error("ForgeIQ repository-intel does not expose a followSymlinks option; set Super indexing.followSymlinks=false.");
    }

    const scanOptions: ForgeIQScanOptions = {
      maxFiles: input.config.indexing.maxFiles,
      maxFileBytes: input.config.indexing.maxFileBytes,
      cache: true,
      shouldIncludePath: createSuperPathPolicy(input.config),
      ...(this.options.cacheDirectory ? { cacheDirectory: this.options.cacheDirectory } : {})
    };

    // This is the only repository scan. All parsing and cache reuse happen in ForgeIQ.
    const index = await this.api.scanRepository(input.root, scanOptions);
    if (path.resolve(index.root) !== path.resolve(input.root)) {
      throw new Error(`ForgeIQ returned an index for a different repository root: ${index.root}`);
    }
    // Treat ForgeIQ's paths as untrusted input at the storage boundary. The host
    // scanner should already return normalized relative paths; fail closed if it
    // ever violates that contract rather than persisting an escaping reference.
    const selectedFiles = index.files
      .map((file) => ({ ...file, path: normalizeRepoRelativePath(file.path) }))
      .filter((file) => isIncludedBySuper(file.path, input.config));
    const knownFiles = new Set(selectedFiles.map((file) => file.path));
    const hasImports = selectedFiles.some((file) => file.imports.length > 0);
    // ForgeIQ's resolver requires parsed tsconfig contexts. Avoid the second
    // configuration discovery entirely for repositories with no imports.
    const projectConfiguration = hasImports
      ? await this.api.discoverProjectConfiguration(index.root)
      : { tsconfigs: [] as TTsConfig[] };

    const files = selectedFiles.map((file) => toAnalyzedFile(
      file,
      index.project.indexedAt,
      knownFiles,
      (specifier) => this.api.isPotentialLocalImport(specifier, index.workspaces, projectConfiguration.tsconfigs),
      (fromPath, specifier) => this.api.resolveModuleImport(fromPath, specifier, {
        root: index.root,
        knownFiles,
        tsconfigs: projectConfiguration.tsconfigs,
        workspaces: index.workspaces
      })
    ));

    const metadata = {
      sourceIndexSchemaVersion: index.schemaVersion,
      project: {
        name: index.project.name,
        packageManager: index.project.packageManager,
        packageNames: index.project.packageNames,
        workspacePatterns: index.project.workspacePatterns,
        frameworks: index.project.frameworks,
        sourceFileCount: index.project.sourceFileCount,
        testFileCount: index.project.testFileCount
      },
      workspaces: index.workspaces.map((workspace) => ({
        name: workspace.name,
        root: workspace.root,
        packageJsonPath: workspace.packageJsonPath,
        isPrivate: workspace.isPrivate,
        isRoot: workspace.isRoot,
        exports: workspace.exports,
        types: workspace.types,
        typings: workspace.typings,
        main: workspace.main,
        module: workspace.module,
        source: workspace.source,
        dependencies: workspace.dependencies,
        devDependencies: workspace.devDependencies,
        peerDependencies: workspace.peerDependencies
      })),
      tsconfigFiles: index.tsconfigFiles,
      selection: {
        scannedIndexFiles: index.files.length,
        selectedFiles: selectedFiles.length,
        filteredFiles: index.files.length - selectedFiles.length
      },
      unresolvedLocalImports: selectedFiles
        .filter((file) => file.unresolvedLocalImports.length > 0)
        .map((file) => ({ path: file.path, specifiers: file.unresolvedLocalImports })),
      packageEdges: index.packageEdges,
      // Keep the Super projection closed over its selected file set. ForgeIQ's
      // complete graph remains authoritative in the host index; this normalized
      // projection must not reference files omitted by Super policy.
      dependencyEdges: index.dependencyEdges.filter((edge) => knownFiles.has(edge.from) && knownFiles.has(edge.to)),
      languageCoverage: index.languageCoverage,
      indexer: {
        name: "@forgeiq/repository-intel",
        scannedFiles: index.cache.scannedFiles,
        cache: {
          enabled: index.cache.enabled,
          hits: index.cache.cacheHits,
          misses: index.cache.cacheMisses,
          removedEntries: index.cache.removedEntries,
          ...(index.cache.discoveredFiles !== undefined ? { discoveredFiles: index.cache.discoveredFiles } : {}),
          ...(index.cache.excludedFiles !== undefined ? { excludedFiles: index.cache.excludedFiles } : {}),
          ...(index.cache.excludedDirectories !== undefined ? { excludedDirectories: index.cache.excludedDirectories } : {})
        }
      }
    };

    return RepositoryAnalysisSchema.parse({
      root: index.root,
      files,
      scannedAt: index.project.indexedAt,
      adapter: { name: this.name, version: this.version },
      metadata
    });
  }
}

/** Build a typed adapter from the public functions exported by @forgeiq/repository-intel. */
export function createForgeIQRepositoryAnalysisAdapter<TTsConfig>(
  api: ForgeIQRepositoryIntelApi<TTsConfig>,
  options: ForgeIQAdapterOptions = {}
): ForgeIQRepositoryAnalysisAdapter<TTsConfig> {
  return new ForgeIQRepositoryAnalysisAdapter(api, options);
}
