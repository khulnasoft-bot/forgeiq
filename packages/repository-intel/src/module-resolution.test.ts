import test from "node:test";
import assert from "node:assert/strict";
import { createDependencyGraph, resolveRelativeImport } from "./module-resolution.js";
import { findRelatedTests } from "./test-mapper.js";
import type { IndexedSourceFile } from "@repo-intel/contracts";

test("resolves relative imports against known source files", () => {
  const known = new Set(["src/auth/login.ts", "src/auth/session.ts", "src/index.ts"]);
  assert.equal(resolveRelativeImport("src/index.ts", "./auth/login", known), "src/auth/login.ts");
  assert.equal(resolveRelativeImport("src/index.ts", "./auth/login.js", known), "src/auth/login.ts");
  assert.equal(resolveRelativeImport("src/index.ts", "react", known), null);
});

test("maps direct importing tests ahead of filename-only candidates", () => {
  const files: IndexedSourceFile[] = [
    { path: "src/auth/login.ts", language: "typescript", bytes: 40, contentHash: "fixture", packageName: null, lineCount: 2, isTestFile: false, imports: [], exports: [], symbols: [], resolvedImports: [], unresolvedLocalImports: [] },
    { path: "tests/auth-flow.test.ts", language: "typescript", bytes: 40, contentHash: "fixture", packageName: null, lineCount: 2, isTestFile: true, imports: ["../src/auth/login"], exports: [], symbols: [], resolvedImports: [], unresolvedLocalImports: [] },
    { path: "tests/login.test.ts", language: "typescript", bytes: 40, contentHash: "fixture", packageName: null, lineCount: 2, isTestFile: true, imports: [], exports: [], symbols: [], resolvedImports: [], unresolvedLocalImports: [] }
  ];
  const graph = createDependencyGraph(files);
  const candidates = findRelatedTests("src/auth/login.ts", files, graph);
  assert.equal(candidates[0]?.path, "tests/auth-flow.test.ts");
  assert.equal(candidates[0]?.reason, "direct-import");
  assert.ok(candidates.some((candidate) => candidate.path === "tests/login.test.ts"));
});

import ts from "typescript";
import { resolveModuleImport } from "./module-resolution.js";

test("resolves tsconfig path aliases against indexed source files", () => {
  const known = new Set(["apps/web/src/lib/date.ts", "apps/web/src/main.ts"]);
  const resolved = resolveModuleImport("apps/web/src/main.ts", "@/lib/date", {
    root: "/repo",
    knownFiles: known,
    tsconfigs: [{
      path: "/repo/apps/web/tsconfig.json",
      directory: "/repo/apps/web",
      options: {
        baseUrl: "/repo/apps/web",
        paths: { "@/*": ["src/*"] }
      } as ts.CompilerOptions
    }],
    workspaces: []
  });
  assert.equal(resolved, "apps/web/src/lib/date.ts");
});

test("resolves workspace package exports to source entry points", () => {
  const known = new Set([
    "packages/shared/src/index.ts",
    "packages/shared/src/math/add.ts",
    "apps/api/src/main.ts"
  ]);
  const resolvedRoot = resolveModuleImport("apps/api/src/main.ts", "@demo/shared", {
    root: "/repo",
    knownFiles: known,
    tsconfigs: [],
    workspaces: [{
      name: "@demo/shared",
      root: "packages/shared",
      packageJsonPath: "packages/shared/package.json",
      isPrivate: true,
      isRoot: false,
      exports: {
        ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
        "./math/*": "./src/math/*.ts"
      },
      types: null,
      typings: null,
      main: null,
      module: null,
      source: null,
      dependencies: [],
      devDependencies: [],
      peerDependencies: []
    }]
  });
  const resolvedSubpath = resolveModuleImport("apps/api/src/main.ts", "@demo/shared/math/add", {
    root: "/repo",
    knownFiles: known,
    tsconfigs: [],
    workspaces: [{
      name: "@demo/shared",
      root: "packages/shared",
      packageJsonPath: "packages/shared/package.json",
      isPrivate: true,
      isRoot: false,
      exports: {
        ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
        "./math/*": "./src/math/*.ts"
      },
      types: null,
      typings: null,
      main: null,
      module: null,
      source: null,
      dependencies: [],
      devDependencies: [],
      peerDependencies: []
    }]
  });
  assert.equal(resolvedRoot, "packages/shared/src/index.ts");
  assert.equal(resolvedSubpath, "packages/shared/src/math/add.ts");
});
