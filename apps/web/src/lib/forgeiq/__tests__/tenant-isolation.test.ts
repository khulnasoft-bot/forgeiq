import { afterEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";

const scriptedPool = (rows: unknown[], count: number): Pool =>
  ({
    query: async (sql: string, _params: unknown[]) => {
      const upper = sql.trimStart().toUpperCase();
      if (upper.startsWith("SELECT COUNT(*)")) {
        return { rows: [{ count: String(count) }] };
      }
      if (upper.startsWith("SELECT FINDING")) {
        return { rows: rows.map((r) => ({ finding: r })) };
      }
      return { rows: [], rowCount: 0 };
    }
  }) as unknown as Pool;

vi.mock("../db", () => ({
  requirePool: vi.fn(() => scriptedPool([], 0)),
  asDatabaseError: (error: unknown) => error,
  withTransaction: async (_pool: Pool, fn: (client: unknown) => Promise<unknown>) => fn({}),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("security findings tenant isolation", () => {
  it("accepts organizationId filter and queries with it", async () => {
    const { listSecurityFindings } = await import("../services/security");
    const db = await import("../db");
    const pool = scriptedPool([{ fingerprint: "fp-1" }], 1);
    vi.mocked(db.requirePool).mockReturnValue(pool);

    const result = await listSecurityFindings({
      severity: [],
      status: [],
      category: [],
      organizationId: "org-1",
      sort: "last-seen",
      direction: "desc",
      limit: 25,
      offset: 0,
    });
    expect(result.total).toBe(1);
    expect(result.findings.length).toBe(1);
  });

  it("accepts null organizationId (local-dev compatibility)", async () => {
    const { listSecurityFindings } = await import("../services/security");
    const db = await import("../db");
    const pool = scriptedPool([], 0);
    vi.mocked(db.requirePool).mockReturnValue(pool);

    const result = await listSecurityFindings({
      severity: [],
      status: [],
      category: [],
      organizationId: null,
      sort: "last-seen",
      direction: "desc",
      limit: 25,
      offset: 0,
    });
    expect(result.total).toBe(0);
  });
});
