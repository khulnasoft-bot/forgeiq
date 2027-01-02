import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { AnalyzedFile, CodeSymbol } from "@super/contracts";
import { SuperDatabase } from "./index.js";

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function symbol(filePath: string, name: string, signature = ""): CodeSymbol {
  return { name, kind: "function", path: filePath, startLine: 1, endLine: 5, exported: true, ...(signature ? { signature } : {}) };
}

function analyzedFile(filePath: string, symbols: CodeSymbol[], language = "typescript"): AnalyzedFile {
  return {
    path: filePath,
    contentHash: hash(filePath),
    language,
    sizeBytes: 128,
    symbols,
    imports: [],
    analyzedAt: new Date().toISOString()
  };
}

async function fixture(): Promise<{ db: SuperDatabase; snapshotId: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "super-search-"));
  const db = await SuperDatabase.open(path.join(dir, "state.sqlite"));
  const snapshotId = randomUUID();
  const files: AnalyzedFile[] = [
    analyzedFile("src/auth.ts", [
      symbol("src/auth.ts", "authenticate", "function authenticate(token: string): boolean"),
      symbol("src/auth.ts", "authorize", "function authorize(user: string, role: string): boolean"),
      symbol("src/auth.ts", "hasRole", "function hasRole(user: string, role: string): boolean")
    ]),
    analyzedFile("src/security.ts", [
      symbol("src/security.ts", "validateToken", "function validateToken(token: string): boolean"),
      symbol("src/security.ts", "checkPermissions", "function checkPermissions(user: string): boolean")
    ]),
    analyzedFile("src/scheduler.ts", [
      symbol("src/scheduler.ts", "scheduleJob", "function scheduleJob(name: string, at: number): void"),
      symbol("src/scheduler.ts", "runtimeTick", "function runtimeTick(interval: number): void")
    ]),
    analyzedFile("src/config.ts", [
      symbol("src/config.ts", "updateConfig", "function updateConfig(values: object): void"),
      symbol("src/config.ts", "loadConfig", "function loadConfig(path: string): object")
    ]),
    analyzedFile("docs/architecture.md", [
      { name: "RepositoryArchitecture", kind: "type", path: "docs/architecture.md", startLine: 1, endLine: 40, exported: true, signature: "repository architecture overview: modules, edges and snapshots" },
      { name: "ModuleBoundaries", kind: "type", path: "docs/architecture.md", startLine: 41, endLine: 80, exported: true }
    ], "markdown"),
    analyzedFile("docs/scheduler-guide.md", [
      { name: "SchedulerGuide", kind: "type", path: "docs/scheduler-guide.md", startLine: 1, endLine: 30, exported: true, signature: "runtime scheduler placement and queue limits" }
    ], "markdown")
  ];
  db.persistSnapshot({
    id: snapshotId,
    repositoryId: randomUUID(),
    commitSha: null,
    branch: null,
    fingerprint: hash("fixture"),
    createdAt: new Date().toISOString(),
    files
  });
  db.rebuildSearchIndex(snapshotId);
  return { db, snapshotId, cleanup: async () => { db.close(); await rm(dir, { recursive: true, force: true }); } };
}

test("single-term search keeps working and prefers title matches", async () => {
  const { db, snapshotId, cleanup } = await fixture();
  try {
    const results = db.searchRows(snapshotId, "auth", 20);
    assert.ok(results.length > 0);
    assert.equal(results[0]?.path, "src/auth.ts");
    assert.ok(results.every(row => row.path === "src/auth.ts" || row.score <= results[0]!.score));
  } finally { await cleanup(); }
});

test("multi-term query falls back to OR and ranks all-term matches first", async () => {
  const { db, snapshotId, cleanup } = await fixture();
  try {
    const results = db.searchRows(snapshotId, "runtime scheduler", 20);
    assert.ok(results.length > 0);
    assert.equal(results[0]?.path, "docs/scheduler-guide.md");
    assert.ok(results.some(row => row.path === "src/scheduler.ts"));
  } finally { await cleanup(); }
});

test("task-style query with stopwords returns relevant results", async () => {
  const { db, snapshotId, cleanup } = await fixture();
  try {
    const results = db.searchRows(snapshotId, "implement authentication", 20);
    assert.ok(results.length > 0);
    assert.equal(results[0]?.path, "src/auth.ts");
    const routes = db.searchRows(snapshotId, "add authorization checks to api routes", 20);
    assert.ok(routes.some(row => row.path === "src/auth.ts"));
  } finally { await cleanup(); }
});

test("exact phrase match outranks partial coverage", async () => {
  const { db, snapshotId, cleanup } = await fixture();
  try {
    const results = db.searchRows(snapshotId, "repository architecture", 20);
    assert.equal(results[0]?.path, "docs/architecture.md");
    assert.equal(results[0]?.title, "RepositoryArchitecture");
  } finally { await cleanup(); }
});

test("auth security returns both domains ranked by relevance", async () => {
  const { db, snapshotId, cleanup } = await fixture();
  try {
    const results = db.searchRows(snapshotId, "auth security", 20);
    const paths = new Set(results.map(row => row.path));
    assert.ok(paths.has("src/auth.ts"));
    assert.ok(paths.has("src/security.ts"));
    assert.ok(results.filter(row => row.path === "src/auth.ts").length >= 2);
  } finally { await cleanup(); }
});

test("empty, malformed and unknown queries return empty results", async () => {
  const { db, snapshotId, cleanup } = await fixture();
  try {
    assert.deepEqual(db.searchRows(snapshotId, "", 20), []);
    assert.deepEqual(db.searchRows(snapshotId, "   ", 20), []);
    assert.deepEqual(db.searchRows(snapshotId, "!!! ??? ---", 20), []);
    assert.deepEqual(db.searchRows(snapshotId, "nonexistentterm", 20), []);
  } finally { await cleanup(); }
});

test("stopword-only query falls back to raw terms", async () => {
  const { db, snapshotId, cleanup } = await fixture();
  try {
    const results = db.searchRows(snapshotId, "update", 20);
    assert.ok(results.some(row => row.title === "updateConfig"));
  } finally { await cleanup(); }
});

test("limits are respected and ordering is deterministic", async () => {
  const { db, snapshotId, cleanup } = await fixture();
  try {
    const limited = db.searchRows(snapshotId, "auth", 1);
    assert.equal(limited.length, 1);
    const first = db.searchRows(snapshotId, "auth security scheduler runtime", 50);
    const second = db.searchRows(snapshotId, "auth security scheduler runtime", 50);
    assert.deepEqual(first, second);
    const ids = first.map(row => row.id);
    assert.equal(new Set(ids).size, ids.length);
  } finally { await cleanup(); }
});
