import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scanRepository } from "./scanner.js";

test("indexes path aliases, workspace packages, exports and dependency edges", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "repo-intel-workspaces-"));
  const cacheDirectory = await mkdtemp(path.join(os.tmpdir(), "repo-intel-cache-"));
  try {
    await mkdir(path.join(root, "apps/web/src/lib"), { recursive: true });
    await mkdir(path.join(root, "packages/core/src"), { recursive: true });
    await mkdir(path.join(root, "packages/utils/src"), { recursive: true });
    await mkdir(path.join(root, "apps/web/tests"), { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "fixture-root",
      private: true,
      workspaces: ["apps/*", "packages/*"]
    }));
    await writeFile(path.join(root, "tsconfig.base.json"), JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: { "@base/*": ["packages/*/src/*"] } }
    }));
    await writeFile(path.join(root, "apps/web/tsconfig.json"), JSON.stringify({
      extends: "../../tsconfig.base.json",
      compilerOptions: { paths: { "@web/*": ["apps/web/src/*"] } }
    }));
    await writeFile(path.join(root, "packages/core/package.json"), JSON.stringify({
      name: "@fixture/core",
      private: true,
      exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      dependencies: { "@fixture/utils": "workspace:*" }
    }));
    await writeFile(path.join(root, "packages/utils/package.json"), JSON.stringify({
      name: "@fixture/utils",
      private: true,
      exports: { ".": "./src/index.ts" }
    }));
    await writeFile(path.join(root, "apps/web/package.json"), JSON.stringify({ name: "@fixture/web" }));
    await writeFile(path.join(root, "apps/web/src/main.ts"), [
      'import { format } from "@web/lib/format";',
      'import { core } from "@fixture/core";',
      "export const start = () => format(core);"
    ].join("\n"));
    await writeFile(path.join(root, "apps/web/src/lib/format.ts"), 'export const format = (v: string) => v.trim();\n');
    await writeFile(path.join(root, "apps/web/tests/main.test.ts"), 'import { start } from "../src/main";\nvoid start;\n');
    await writeFile(path.join(root, "packages/core/src/index.ts"), 'export const core = "core";\n');
    await writeFile(path.join(root, "packages/utils/src/index.ts"), 'export const utility = true;\n');

    const index = await scanRepository(root, { cacheDirectory });
    const main = index.files.find((file) => file.path === "apps/web/src/main.ts");
    assert.ok(main);
    assert.deepEqual(main.resolvedImports.sort(), [
      "apps/web/src/lib/format.ts",
      "packages/core/src/index.ts"
    ]);
    assert.equal(main.unresolvedLocalImports.length, 0);
    assert.equal(main.packageName, "@fixture/web");
    assert.deepEqual(index.packageEdges, [{ from: "@fixture/core", to: "@fixture/utils" }]);
    assert.deepEqual(index.tsconfigFiles, ["apps/web/tsconfig.json", "tsconfig.base.json"]);
    assert.equal(index.workspaces.filter((item) => !item.isRoot).length, 3);
    assert.equal(index.cache.cacheMisses, 5);

    const second = await scanRepository(root, { cacheDirectory });
    assert.equal(second.cache.cacheHits, 5);
    assert.equal(second.cache.cacheMisses, 0);

    await writeFile(path.join(root, "apps/web/src/lib/format.ts"), 'export const format = (v: string) => v.toUpperCase();\n');
    const third = await scanRepository(root, { cacheDirectory });
    assert.equal(third.cache.cacheHits, 4);
    assert.equal(third.cache.cacheMisses, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(cacheDirectory, { recursive: true, force: true });
  }
});
