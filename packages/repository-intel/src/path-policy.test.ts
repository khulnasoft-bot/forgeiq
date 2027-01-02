import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scanRepository } from "./scanner.js";
import type { RepositoryPathKind } from "./walk.js";

const SECRET_FILE = /secret|credential|token/i;

function denySecrets(relativePath: string, kind: RepositoryPathKind): boolean {
  if (kind === "directory") return relativePath !== "vault";
  return !SECRET_FILE.test(relativePath);
}

async function fixture(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "forgeiq-policy-"));
  await mkdir(path.join(root, "src", "deep", "nested"), { recursive: true });
  await mkdir(path.join(root, "vault"), { recursive: true });
  await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "policy-fixture", private: true }));
  await writeFile(path.join(root, "src", "index.ts"), "export function start() { return 1; }\n");
  await writeFile(path.join(root, "src", "auth.ts"), "export function authenticate() { return true; }\n");
  await writeFile(path.join(root, "src", "deep", "nested", "leaf.ts"), "export const leaf = 42;\n");
  await writeFile(path.join(root, "src", "credentials.ts"), "export const token = 'sk-live';\n");
  await writeFile(path.join(root, "src", "api-token.ts"), "export const apiToken = 'x';\n");
  await writeFile(path.join(root, "vault", "hidden.ts"), "export const hidden = true;\n");
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function paths(index: Awaited<ReturnType<typeof scanRepository>>): string[] {
  return index.files.map((file) => file.path).sort();
}

test("path policy excludes sensitive files before they are read or indexed", async () => {
  const { root, cleanup } = await fixture();
  try {
    const secretPath = path.join(root, "src", "credentials.ts");
    await chmod(secretPath, 0o000);
    try {
      const index = await scanRepository(root, { cache: false, shouldIncludePath: denySecrets });
      assert.ok(!paths(index).some((filePath) => SECRET_FILE.test(filePath)), "excluded files must be absent from scanner output");
      assert.ok(paths(index).includes("src/index.ts"), "included files are still indexed");
      assert.ok(index.cache.excludedFiles !== undefined && index.cache.excludedFiles >= 2, "excluded file counter is reported");
    } finally {
      await chmod(secretPath, 0o600);
    }
  } finally { await cleanup(); }
});

test("path policy prunes excluded directories before descending", async () => {
  const { root, cleanup } = await fixture();
  try {
    const index = await scanRepository(root, { cache: false, shouldIncludePath: denySecrets });
    assert.ok(!paths(index).includes("vault/hidden.ts"));
    assert.ok(index.cache.excludedDirectories === 1, "pruned directory is counted once");
    assert.ok(index.cache.excludedFiles === 2, "only files inside traversed directories are counted as excluded files");
  } finally { await cleanup(); }
});

test("include-style policies do not prune directories that may hold matches", async () => {
  const { root, cleanup } = await fixture();
  try {
    const index = await scanRepository(root, {
      cache: false,
      shouldIncludePath: (relativePath, kind) => kind === "directory" || relativePath.startsWith("src/")
    });
    assert.ok(paths(index).includes("src/deep/nested/leaf.ts"), "nested included files survive directory traversal");
    assert.ok(!paths(index).some((filePath) => filePath.startsWith("vault/")));
  } finally { await cleanup(); }
});

test("excluded files never enter the AST cache and stale entries are removed", async () => {
  const { root, cleanup } = await fixture();
  const cacheDirectory = await mkdtemp(path.join(os.tmpdir(), "forgeiq-policy-cache-"));
  try {
    const first = await scanRepository(root, { cacheDirectory });
    assert.ok(paths(first).includes("src/credentials.ts"), "baseline scan caches every file");

    const second = await scanRepository(root, { cacheDirectory, shouldIncludePath: denySecrets });
    assert.ok(!paths(second).includes("src/credentials.ts"));
    assert.ok((second.cache.removedEntries ?? 0) >= 2, "previously cached excluded files are reported as removed");

    const cacheFile = second.cache.cachePath;
    assert.ok(cacheFile);
    const cached = JSON.parse(await readFile(cacheFile, "utf8")) as { files: Record<string, unknown> };
    assert.ok(!Object.keys(cached.files).some((filePath) => SECRET_FILE.test(filePath)), "excluded content must not remain in the cache");
    assert.ok(Object.keys(cached.files).includes("src/index.ts"), "included files remain cached");
  } finally {
    await cleanup();
    await rm(cacheDirectory, { recursive: true, force: true });
  }
});

test("unchanged included files still produce cache hits under a path policy", async () => {
  const { root, cleanup } = await fixture();
  const cacheDirectory = await mkdtemp(path.join(os.tmpdir(), "forgeiq-policy-cache-"));
  try {
    await scanRepository(root, { cacheDirectory, shouldIncludePath: denySecrets });
    const second = await scanRepository(root, { cacheDirectory, shouldIncludePath: denySecrets });
    assert.ok(second.cache.cacheHits >= 3, "included files reuse the AST cache");
    assert.equal(second.cache.cacheMisses, 0);
  } finally {
    await cleanup();
    await rm(cacheDirectory, { recursive: true, force: true });
  }
});

test("default scanner behavior is unchanged without a path policy", async () => {
  const { root, cleanup } = await fixture();
  try {
    const index = await scanRepository(root, { cache: false });
    const all = paths(index);
    assert.ok(all.includes("src/credentials.ts"));
    assert.ok(all.includes("src/api-token.ts"));
    assert.ok(all.includes("vault/hidden.ts"));
    assert.equal(index.cache.excludedFiles, undefined, "no policy counters are emitted without a policy");
    assert.equal(index.cache.excludedDirectories, undefined);
  } finally { await cleanup(); }
});

test("symlinked directories remain untraversed with a path policy", async () => {
  const { root, cleanup } = await fixture();
  try {
    await symlink(path.join(root, "src"), path.join(root, "linked-src"));
    const index = await scanRepository(root, { cache: false, shouldIncludePath: denySecrets });
    assert.ok(!paths(index).some((filePath) => filePath.startsWith("linked-src/")), "symlinks are never followed");
  } finally { await cleanup(); }
});

test("excluded files do not consume the maxFiles quota", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "forgeiq-policy-quota-"));
  try {
    await writeFile(path.join(root, "a-secret.ts"), "export const s = 1;\n");
    await writeFile(path.join(root, "z-ok.ts"), "export const ok = 1;\n");
    const index = await scanRepository(root, {
      cache: false,
      maxFiles: 1,
      shouldIncludePath: (relativePath, kind) => kind === "directory" || !SECRET_FILE.test(relativePath)
    });
    assert.deepEqual(paths(index), ["z-ok.ts"], "the single quota slot goes to the eligible file");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("mixed include and exclude policies are deterministic across runs", async () => {
  const { root, cleanup } = await fixture();
  try {
    const policy = (relativePath: string, kind: RepositoryPathKind): boolean => {
      if (kind === "directory") return relativePath !== "vault";
      if (relativePath.startsWith("src/")) return !SECRET_FILE.test(relativePath);
      return false;
    };
    const first = await scanRepository(root, { cache: false, shouldIncludePath: policy });
    const second = await scanRepository(root, { cache: false, shouldIncludePath: policy });
    assert.deepEqual(paths(first), paths(second));
    assert.deepEqual(paths(first), ["src/auth.ts", "src/deep/nested/leaf.ts", "src/index.ts"]);
  } finally { await cleanup(); }
});
