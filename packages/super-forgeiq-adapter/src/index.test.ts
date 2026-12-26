import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "@super/contracts";
import {
  ForgeIQRepositoryAnalysisAdapter,
  type ForgeIQRepositoryIndex,
  type ForgeIQRepositoryIntelApi
} from "./index.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const ROOT = "/work/fixture";

function config(overrides: { include?: string[]; exclude?: string[]; followSymlinks?: boolean } = {}) {
  return parseConfig({
    version: 1,
    repositoryId: "123e4567-e89b-42d3-a456-426614174000",
    storage: { databasePath: ".super/state.sqlite", artifactDirectory: "artifacts", temporaryDirectory: ".tempcodeStorage" },
    indexing: {
      include: overrides.include ?? [],
      exclude: overrides.exclude ?? ["**/generated/**"],
      followSymlinks: overrides.followSymlinks ?? false,
      maxFileBytes: 900_000,
      maxFiles: 5_000
    },
    retrieval: { defaultLimit: 20, maxContextTokens: 12_000 },
    ai: { enabled: false }
  });
}

function forgeIndex(): ForgeIQRepositoryIndex {
  return {
    schemaVersion: "0.1.1",
    root: ROOT,
    project: {
      name: "fixture",
      packageManager: "pnpm",
      packageNames: ["fixture"],
      workspacePatterns: [],
      frameworks: ["vitest"],
      sourceFileCount: 3,
      testFileCount: 0,
      indexedAt: "2026-12-26T00:00:00.000Z"
    },
    workspaces: [{
      name: "@fixture/core", root: "packages/core", packageJsonPath: "packages/core/package.json",
      isPrivate: true, isRoot: false, exports: { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } },
      types: "./dist/index.d.ts", typings: null, main: "./dist/index.js", module: null, source: "./src/index.ts",
      dependencies: [], devDependencies: [], peerDependencies: []
    }],
    packageEdges: [{ from: "@fixture/app", to: "@fixture/core" }],
    tsconfigFiles: ["tsconfig.json"],
    cache: { enabled: true, cachePath: "/tmp/forgeiq-cache.json", scannedFiles: 3, cacheHits: 2, cacheMisses: 1, removedEntries: 0 },
    files: [
      {
        path: "src/index.ts",
        language: "typescript",
        bytes: 120,
        contentHash: HASH_A,
        lineCount: 7,
        isTestFile: false,
        packageName: "fixture",
        imports: ["./auth.js", "@forgeiq/contracts", "@fixture/missing"],
        exports: ["start"],
        symbols: [{ name: "start", kind: "function", line: 3, endLine: 6, exported: true, async: true }],
        resolvedImports: ["src/auth.ts"],
        unresolvedLocalImports: ["@fixture/missing"]
      },
      {
        path: "src/auth.ts",
        language: "typescript",
        bytes: 80,
        contentHash: HASH_B,
        lineCount: 4,
        isTestFile: false,
        packageName: "fixture",
        imports: [],
        exports: ["authenticate"],
        symbols: [{ name: "authenticate", kind: "function", line: 1, endLine: 4, exported: true, async: false }],
        resolvedImports: [],
        unresolvedLocalImports: []
      },
      {
        path: "src/generated/client.ts",
        language: "typescript",
        bytes: 64,
        contentHash: "c".repeat(64),
        lineCount: 2,
        isTestFile: false,
        packageName: "fixture",
        imports: [],
        exports: [],
        symbols: [],
        resolvedImports: [],
        unresolvedLocalImports: []
      }
    ],
    dependencyEdges: [{ from: "src/index.ts", to: "src/auth.ts" }, { from: "src/index.ts", to: "src/generated/client.ts" }],
    languageCoverage: { supported: { typescript: 3 }, unsupported: {}, oversizedSkipped: 0, fileLimitReached: false }
  };
}

function fakeApi(calls: { scan: number; config: number; resolve: number }): ForgeIQRepositoryIntelApi<{ configPath: string }> {
  return {
    async scanRepository(root, options) {
      calls.scan += 1;
      assert.equal(root, ROOT);
      assert.equal(options?.maxFiles, 5_000);
      assert.equal(options?.maxFileBytes, 900_000);
      assert.equal(options?.cache, true);
      assert.equal(typeof options?.shouldIncludePath, "function", "Super must pass a pre-read path policy to ForgeIQ");
      return forgeIndex();
    },
    isPotentialLocalImport(specifier, workspaces, tsconfigs) {
      assert.ok(Array.isArray(workspaces));
      assert.ok(Array.isArray(tsconfigs));
      return specifier.startsWith(".") || specifier.startsWith("@fixture/");
    },
    async discoverProjectConfiguration(root) {
      calls.config += 1;
      assert.equal(root, ROOT);
      return { tsconfigs: [{ configPath: "tsconfig.json" }] };
    },
    resolveModuleImport(fromPath, specifier, options) {
      calls.resolve += 1;
      assert.equal(options.root, ROOT);
      assert.ok(options.knownFiles.has("src/index.ts"));
      assert.deepEqual(options.tsconfigs, [{ configPath: "tsconfig.json" }]);
      if (fromPath === "src/index.ts" && specifier === "./auth.js" && options.knownFiles.has("src/auth.ts")) return "src/auth.ts";
      return null;
    }
  };
}

test("adapter delegates scanning and resolution to ForgeIQ and normalizes its index", async () => {
  const calls = { scan: 0, config: 0, resolve: 0 };
  const adapter = new ForgeIQRepositoryAnalysisAdapter(fakeApi(calls), { version: "0.2.4" });
  const result = await adapter.analyze({ root: ROOT, config: config() });

  assert.equal(calls.scan, 1, "one ForgeIQ scan only");
  assert.equal(calls.config, 1, "project config is loaded for ForgeIQ's resolver");
  assert.equal(result.adapter.name, "forgeiq-repository-intel");
  assert.equal(result.adapter.version, "0.2.4");
  assert.equal(result.files.length, 2, "Super exclude patterns filter artifacts after ForgeIQ scan");
  const source = result.files.find((file) => file.path === "src/index.ts");
  if (!source) throw new Error("expected indexed source file");
  assert.deepEqual(source.imports, [
    { specifier: "./auth.js", resolvedPath: "src/auth.ts", kind: "unknown" },
    { specifier: "@forgeiq/contracts", kind: "unknown" },
    { specifier: "@fixture/missing", kind: "unknown" }
  ]);
  assert.deepEqual(source.symbols, [{
    name: "start", kind: "function", path: "src/index.ts", startLine: 3, endLine: 6, exported: true
  }]);
  assert.equal(calls.resolve, 2, "only local-looking imports are sent through the ForgeIQ resolver");
  assert.deepEqual(result.metadata?.project.packageNames, ["fixture"]);
  assert.deepEqual(result.metadata?.packageEdges, [{ from: "@fixture/app", to: "@fixture/core" }]);
  assert.deepEqual(result.metadata?.dependencyEdges, [{ from: "src/index.ts", to: "src/auth.ts" }], "filtered files must not remain in Super dependency projections");
  assert.deepEqual(result.metadata?.tsconfigFiles, ["tsconfig.json"]);
  assert.deepEqual(result.metadata?.selection, { scannedIndexFiles: 3, selectedFiles: 2, filteredFiles: 1 });
  assert.deepEqual(result.metadata?.unresolvedLocalImports, [{ path: "src/index.ts", specifiers: ["@fixture/missing"] }]);
  assert.equal((result.metadata?.workspaces[0] as { source?: string } | undefined)?.source, "./src/index.ts");
  assert.equal(result.metadata?.indexer.cache.hits, 2);
  assert.equal(result.metadata?.languageCoverage.supported.typescript, 3);
});

test("adapter passes a pre-read policy that prunes excluded dirs without breaking include semantics", async () => {
  const calls = { scan: 0, config: 0, resolve: 0 };
  let policy: ((relativePath: string, kind: "file" | "directory") => boolean) | undefined;
  const api = fakeApi(calls);
  api.scanRepository = async (_root, options) => {
    calls.scan += 1;
    policy = options?.shouldIncludePath;
    return forgeIndex();
  };
  const adapter = new ForgeIQRepositoryAnalysisAdapter(api);
  await adapter.analyze({ root: ROOT, config: config() });
  assert.ok(policy);
  assert.equal(policy!("src/generated", "directory"), false, "excluded directory is pruned before descending");
  assert.equal(policy!("src", "directory"), true, "non-excluded directories are still traversed");
  assert.equal(policy!("docs", "directory"), true);
  assert.equal(policy!("src/generated/client.ts", "file"), false, "excluded file is rejected pre-read");
  assert.equal(policy!("src/index.ts", "file"), true);
  assert.equal(policy!("src/api-token.ts", "file"), false, "secret filenames are always rejected");
  assert.equal(policy!("src/tokenizer.ts", "file"), true, "legitimate tokenizer code is not caught by secret heuristics");
});

test("adapter never prunes directories when include patterns can override exclusions", async () => {
  const calls = { scan: 0, config: 0, resolve: 0 };
  let policy: ((relativePath: string, kind: "file" | "directory") => boolean) | undefined;
  const api = fakeApi(calls);
  api.scanRepository = async (_root, options) => {
    calls.scan += 1;
    policy = options?.shouldIncludePath;
    return forgeIndex();
  };
  const adapter = new ForgeIQRepositoryAnalysisAdapter(api);
  await adapter.analyze({ root: ROOT, config: config({ include: ["src/**"], exclude: ["**/generated/**"] }) });
  assert.ok(policy);
  assert.equal(policy!("src/generated", "directory"), true, "include patterns may match descendants, so the directory must be traversed");
  assert.equal(policy!("src/generated/client.ts", "file"), true, "include overrides exclude for files, matching post-scan semantics");
  assert.equal(policy!("lib/auth.ts", "file"), false, "files outside include patterns are still rejected pre-read");
});

test("adapter enforces include/exclude and always blocks credential paths", async () => {
  const index = forgeIndex();
  index.files.push({
    path: "src/api-token.ts",
    language: "typescript",
    bytes: 10,
    contentHash: "d".repeat(64),
    lineCount: 1,
    isTestFile: false,
    packageName: "fixture",
    imports: [], exports: [], symbols: [], resolvedImports: [], unresolvedLocalImports: []
  });
  const calls = { scan: 0, config: 0, resolve: 0 };
  const api = fakeApi(calls);
  api.scanRepository = async () => { calls.scan += 1; return index; };
  const adapter = new ForgeIQRepositoryAnalysisAdapter(api);
  const result = await adapter.analyze({ root: ROOT, config: config({ include: ["src/index.ts"], exclude: ["**/auth.ts"] }) });
  assert.deepEqual(result.files.map((file) => file.path), ["src/index.ts"]);
});

test("adapter fails closed when unsupported symlink following is requested", async () => {
  const calls = { scan: 0, config: 0, resolve: 0 };
  const adapter = new ForgeIQRepositoryAnalysisAdapter(fakeApi(calls));
  await assert.rejects(
    adapter.analyze({ root: ROOT, config: config({ followSymlinks: true }) }),
    /does not expose a followSymlinks option/
  );
  assert.equal(calls.scan, 0, "no scan is started with an unsupported filesystem policy");
});


test("adapter does not rediscover project configuration for repositories without imports", async () => {
  const calls = { scan: 0, config: 0, resolve: 0 };
  const api = fakeApi(calls);
  api.scanRepository = async () => {
    calls.scan += 1;
    const index = forgeIndex();
    for (const file of index.files) file.imports = [];
    return index;
  };
  const adapter = new ForgeIQRepositoryAnalysisAdapter(api);
  const result = await adapter.analyze({ root: ROOT, config: config() });
  assert.equal(calls.scan, 1);
  assert.equal(calls.config, 0);
  assert.equal(calls.resolve, 0);
  assert.ok(result.metadata);
});


test("adapter rejects absolute and traversal paths before creating Super records", async () => {
  for (const unsafePath of ["../outside.ts", "/etc/passwd.ts", "C:/secrets.ts"]) {
    const calls = { scan: 0, config: 0, resolve: 0 };
    const api = fakeApi(calls);
    api.scanRepository = async () => {
      calls.scan += 1;
      const index = forgeIndex();
      index.files.push({
        path: unsafePath,
        language: "typescript",
        bytes: 1,
        contentHash: "e".repeat(64),
        lineCount: 1,
        isTestFile: false,
        packageName: null,
        imports: [], exports: [], symbols: [], resolvedImports: [], unresolvedLocalImports: []
      });
      return index;
    };
    const adapter = new ForgeIQRepositoryAnalysisAdapter(api);
    await assert.rejects(adapter.analyze({ root: ROOT, config: config() }), /unsafe repository path|non-relative repository path|escapes the root/);
  }
});
