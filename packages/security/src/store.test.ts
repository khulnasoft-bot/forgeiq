import assert from "node:assert/strict";
import test from "node:test";
import type { PgPoolLike } from "./store.js";
import { PostgresSecurityFindingsStore } from "./store.js";
import type { SecurityFinding } from "./types.js";

function finding(): SecurityFinding {
  return {
    id: "finding-1",
    fingerprint: "a".repeat(64),
    repository: "acme/widgets",
    commitSha: null,
    category: "dependency",
    source: { provider: "github:dependabot", alertId: "1" },
    severity: "high",
    confidence: 1,
    title: "Dependency finding",
    description: "Test finding",
    evidence: { references: [] },
    status: "open",
    payload: {},
    createdAt: "2026-12-25T11:00:00.000Z",
    updatedAt: "2026-12-25T11:00:00.000Z",
    lastSeenAt: "2026-12-25T11:00:00.000Z"
  };
}

test("PostgresSecurityFindingsStore waits for table initialization before upsert", async () => {
  let resolveSchema!: () => void;
  const schemaReady = new Promise<void>((resolve) => {
    resolveSchema = resolve;
  });
  const calls: string[] = [];
  const pool: PgPoolLike = {
    async query(sql: string) {
      calls.push(sql);
      if (sql.includes("CREATE TABLE IF NOT EXISTS security_findings")) {
        await schemaReady;
      }
      return { rows: [], rowCount: 0 };
    }
  };
  const store = new PostgresSecurityFindingsStore(pool);

  let upsertFinished = false;
  const upsert = store.upsert(finding()).then(() => {
    upsertFinished = true;
  });

  await Promise.resolve();
  assert.equal(upsertFinished, false);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /CREATE TABLE IF NOT EXISTS security_findings/);

  resolveSchema();
  await upsert;

  assert.equal(upsertFinished, true);
  assert.equal(calls.length, 2);
  assert.match(calls[1]!, /INSERT INTO security_findings/);
});

test("PostgresSecurityFindingsStore propagates table initialization failures", async () => {
  const pool: PgPoolLike = {
    async query() {
      throw new Error("schema unavailable");
    }
  };
  const store = new PostgresSecurityFindingsStore(pool);

  await assert.rejects(
    store.upsert(finding()),
    /schema unavailable/
  );
});
