import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  discoverProjectConfiguration,
  isPotentialLocalImport,
  resolveModuleImport,
  scanRepository
} from "@forgeiq/repository-intel";
import { parseConfig } from "@super/contracts";
import { createForgeIQRepositoryAnalysisAdapter } from "./index.js";

const REPOSITORY_ID = "123e4567-e89b-42d3-a456-426614174000";

function config() {
  return parseConfig({
    version: 1,
    repositoryId: REPOSITORY_ID,
    storage: {
      databasePath: ".super/state.sqlite",
      artifactDirectory: "artifacts",
      temporaryDirectory: ".tempcodeStorage"
    },
    indexing: {
      include: [],
      exclude: [],
      followSymlinks: false,
      maxFileBytes: 1_000_000,
      maxFiles: 10_000
    },
    retrieval: { defaultLimit: 20, maxContextTokens: 12_000 },
    ai: { enabled: false }
  });
}

test("ForgeIQ host adapter reuses real scanner, TS alias resolver, workspace resolver and cache", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "super-forgeiq-live-"));
  const cacheDirectory = path.join(root, ".forgeiq-index-cache");
  try {
    await mkdir(path.join(root, "src"), { recursive: true });
    await mkdir(path.join(root, "packages/core/src"), { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "@fixture/app",
      private: true,
      workspaces: ["packages/*"],
      dependencies: { "@fixture/core": "workspace:*" }
    }, null, 2));
    await writeFile(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    await writeFile(path.join(root, "tsconfig.json"), JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        baseUrl: ".",
        paths: { "@/*": ["src/*"] }
      }
    }, null, 2));
    await writeFile(path.join(root, "packages/core/package.json"), JSON.stringify({
      name: "@fixture/core",
      private: true,
      exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } }
    }, null, 2));
    await writeFile(path.join(root, "src/index.ts"), [
      'import { authenticate } from "./auth.js";',
      'import { modelName } from "@/model.js";',
      'import { coreName } from "@fixture/core";',
      "export function boot() {",
      "  return [authenticate(), modelName, coreName];",
      "}"
    ].join("\n") + "\n");
    await writeFile(path.join(root, "src/auth.ts"), "export function authenticate() { return true; }\n");
    await writeFile(path.join(root, "src/model.ts"), 'export const modelName = "fixture";\n');
    await writeFile(path.join(root, "packages/core/src/index.ts"), 'export const coreName = "core";\n');
    await mkdir(path.join(root, "secrets"), { recursive: true });
    await writeFile(path.join(root, "src", "credentials.ts"), "export const leaked = 'should-never-be-read';\n");
    await writeFile(path.join(root, "src", "api-token.ts"), "export const token = 'x';\n");
    await writeFile(path.join(root, "secrets", "vault.ts"), "export const vault = true;\n");
    await chmod(path.join(root, "src", "credentials.ts"), 0o000);

    const adapter = createForgeIQRepositoryAnalysisAdapter({
      scanRepository,
      discoverProjectConfiguration,
      isPotentialLocalImport,
      resolveModuleImport
    }, { version: "0.2.4", cacheDirectory });

    const first = await adapter.analyze({ root, config: config() });
    const entry = first.files.find((file) => file.path === "src/index.ts");
    assert.ok(entry, "main source file should be indexed by ForgeIQ");
    assert.ok(entry.symbols.some((symbol) => symbol.name === "boot" && symbol.startLine === 4));
    assert.equal(entry.imports.find((item) => item.specifier === "./auth.js")?.resolvedPath, "src/auth.ts");
    assert.equal(entry.imports.find((item) => item.specifier === "@/model.js")?.resolvedPath, "src/model.ts");
    assert.equal(entry.imports.find((item) => item.specifier === "@fixture/core")?.resolvedPath, "packages/core/src/index.ts");
    const indexedPaths = first.files.map((file) => file.path);
    for (const sensitive of ["src/credentials.ts", "src/api-token.ts", "secrets/vault.ts"]) {
      assert.ok(!indexedPaths.includes(sensitive), `${sensitive} must be excluded before ForgeIQ reads it`);
    }
    assert.ok((first.metadata?.indexer.cache.excludedFiles ?? 0) >= 2, "pre-read file exclusions are reported");
    assert.ok((first.metadata?.indexer.cache.excludedDirectories ?? 0) >= 1, "the secrets directory is pruned before descending");
    assert.equal(first.metadata?.indexer.name, "@forgeiq/repository-intel");
    assert.ok(first.metadata?.packageEdges.some((edge) => edge.to === "@fixture/core"));
    assert.ok(first.metadata?.dependencyEdges.some((edge) => edge.to === "packages/core/src/index.ts"));

    const second = await adapter.analyze({ root, config: config() });
    assert.ok((second.metadata?.indexer.cache.hits ?? 0) >= 4, "unchanged files should be served from ForgeIQ's existing AST cache");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
