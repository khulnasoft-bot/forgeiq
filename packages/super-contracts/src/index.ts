import { z } from "zod";

export const ArtifactTypeSchema = z.enum(["repository", "architecture", "module", "task-context", "change-report", "report", "memory"]);
export type ArtifactType = z.infer<typeof ArtifactTypeSchema>;

export const SymbolKindSchema = z.enum(["function", "class", "interface", "type", "enum", "variable", "method", "unknown"]);
export type SymbolKind = z.infer<typeof SymbolKindSchema>;

export const EvidenceRefSchema = z.object({
  path: z.string().min(1),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
  symbol: z.string().optional()
}).strict();
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;

export const CodeSymbolSchema = z.object({
  name: z.string().min(1), kind: SymbolKindSchema, path: z.string().min(1),
  startLine: z.number().int().positive(), endLine: z.number().int().positive(),
  exported: z.boolean(), signature: z.string().max(500).optional()
}).strict();
export type CodeSymbol = z.infer<typeof CodeSymbolSchema>;

export const ImportRefSchema = z.object({
  specifier: z.string().min(1), resolvedPath: z.string().optional(), kind: z.enum(["import", "export", "require", "dynamic", "unknown"])
}).strict();
export type ImportRef = z.infer<typeof ImportRefSchema>;

export const AnalyzedFileSchema = z.object({
  path: z.string().min(1), contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  language: z.string().min(1), sizeBytes: z.number().int().nonnegative(),
  symbols: z.array(CodeSymbolSchema), imports: z.array(ImportRefSchema),
  analyzedAt: z.string().datetime()
}).strict();
export type AnalyzedFile = z.infer<typeof AnalyzedFileSchema>;

export const RepositoryAnalysisMetadataSchema = z.object({
  sourceIndexSchemaVersion: z.string().min(1),
  project: z.object({
    name: z.string().min(1),
    packageManager: z.string().nullable(),
    packageNames: z.array(z.string()),
    workspacePatterns: z.array(z.string()),
    frameworks: z.array(z.string()),
    sourceFileCount: z.number().int().nonnegative(),
    testFileCount: z.number().int().nonnegative()
  }).strict(),
  workspaces: z.array(z.object({
    name: z.string().min(1), root: z.string(), packageJsonPath: z.string(),
    isPrivate: z.boolean(), isRoot: z.boolean(),
    exports: z.unknown().optional(),
    types: z.string().nullable().optional(),
    typings: z.string().nullable().optional(),
    main: z.string().nullable().optional(),
    module: z.string().nullable().optional(),
    source: z.string().nullable().optional(),
    dependencies: z.array(z.string()), devDependencies: z.array(z.string()), peerDependencies: z.array(z.string())
  }).strict()),
  tsconfigFiles: z.array(z.string()),
  selection: z.object({ scannedIndexFiles: z.number().int().nonnegative(), selectedFiles: z.number().int().nonnegative(), filteredFiles: z.number().int().nonnegative() }).strict(),
  unresolvedLocalImports: z.array(z.object({ path: z.string(), specifiers: z.array(z.string()) }).strict()),
  packageEdges: z.array(z.object({ from: z.string(), to: z.string() }).strict()),
  dependencyEdges: z.array(z.object({ from: z.string(), to: z.string() }).strict()),
  languageCoverage: z.object({
    supported: z.record(z.number().int().nonnegative()),
    unsupported: z.record(z.number().int().nonnegative()),
    oversizedSkipped: z.number().int().nonnegative(),
    fileLimitReached: z.boolean()
  }).strict(),
  indexer: z.object({
    name: z.string().min(1),
    scannedFiles: z.number().int().nonnegative(),
    cache: z.object({
      enabled: z.boolean(), hits: z.number().int().nonnegative(),
      misses: z.number().int().nonnegative(), removedEntries: z.number().int().nonnegative(),
      discoveredFiles: z.number().int().nonnegative().optional(),
      excludedFiles: z.number().int().nonnegative().optional(),
      excludedDirectories: z.number().int().nonnegative().optional()
    }).strict()
  }).strict()
}).strict();
export type RepositoryAnalysisMetadata = z.infer<typeof RepositoryAnalysisMetadataSchema>;

export const RepositoryAnalysisSchema = z.object({
  root: z.string().min(1), files: z.array(AnalyzedFileSchema),
  scannedAt: z.string().datetime(), adapter: z.object({ name: z.string(), version: z.string() }),
  metadata: RepositoryAnalysisMetadataSchema.optional()
}).strict();
export type RepositoryAnalysis = z.infer<typeof RepositoryAnalysisSchema>;

export const SuperConfigSchema = z.object({
  version: z.literal(1), repositoryId: z.string().uuid(),
  storage: z.object({ databasePath: z.string(), artifactDirectory: z.string(), temporaryDirectory: z.string() }).strict(),
  indexing: z.object({
    include: z.array(z.string()), exclude: z.array(z.string()), followSymlinks: z.boolean(),
    maxFileBytes: z.number().int().positive(), maxFiles: z.number().int().positive()
  }).strict(),
  retrieval: z.object({ defaultLimit: z.number().int().positive(), maxContextTokens: z.number().int().positive() }).strict(),
  ai: z.object({ enabled: z.boolean(), provider: z.string().optional(), model: z.string().optional(), baseUrl: z.string().url().optional(), apiKeyEnv: z.string().optional() }).strict()
}).strict();
export type SuperConfig = z.infer<typeof SuperConfigSchema>;

/** Minimal previous-index projection supplied to analysis adapters for incremental reuse. */
export interface PreviousAnalyzedFile {
  path: string;
  contentHash: string;
  analysis: AnalyzedFile;
}

/** Shared host-independent boundary between repository analysis and the Super engine. */
export interface AnalysisInput {
  root: string;
  config: SuperConfig;
  previousFiles?: PreviousAnalyzedFile[];
}

export interface RepositoryAnalysisAdapter {
  readonly name: string;
  readonly version: string;
  analyze(input: AnalysisInput): Promise<RepositoryAnalysis>;
}

export const ArtifactEnvelopeSchema = z.object({
  id: z.string().uuid(), type: ArtifactTypeSchema, schemaVersion: z.string().min(1),
  repositoryId: z.string().uuid(), snapshotId: z.string().min(1),
  createdAt: z.string().datetime(), contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  parentIds: z.array(z.string().uuid()), evidence: z.array(EvidenceRefSchema),
  payload: z.record(z.unknown())
}).strict();
export type ArtifactEnvelope = z.infer<typeof ArtifactEnvelopeSchema>;

export const SearchResultSchema = z.object({
  id: z.string(), kind: z.string(), path: z.string(), title: z.string(), body: z.string(), score: z.number()
}).strict();
export type SearchResult = z.infer<typeof SearchResultSchema>;

export const ContextPackSchema = z.object({
  query: z.string(), snapshotId: z.string(), estimatedTokens: z.number().int(), maxTokens: z.number().int(),
  items: z.array(z.object({ path: z.string(), title: z.string(), summary: z.string(), evidence: EvidenceRefSchema }).strict()),
  omissions: z.array(z.object({ path: z.string(), reason: z.string() }).strict())
}).strict();
export type ContextPack = z.infer<typeof ContextPackSchema>;

export const MemoryItemSchema = z.object({
  id: z.string().uuid(), repositoryId: z.string().uuid(), scope: z.enum(["repository", "agent", "task"]),
  key: z.string().min(1), value: z.string().min(1), evidence: z.array(EvidenceRefSchema),
  createdAt: z.string().datetime(), expiresAt: z.string().datetime().optional()
}).strict();
export type MemoryItem = z.infer<typeof MemoryItemSchema>;

export function parseConfig(value: unknown): SuperConfig { return SuperConfigSchema.parse(value); }
export function parseArtifact(value: unknown): ArtifactEnvelope { return ArtifactEnvelopeSchema.parse(value); }
