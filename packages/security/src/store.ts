import type { SecurityFinding, SecurityFindingStatus } from "./types.js";

export interface SecurityFindingsStore {
  findByFingerprint(fingerprint: string): Promise<SecurityFinding | null>;
  listByRepository(repository: string): Promise<SecurityFinding[]>;
  /** Inserts or replaces the finding record keyed by fingerprint. */
  upsert(finding: SecurityFinding): Promise<void>;
  updateStatus(
    fingerprint: string,
    status: SecurityFindingStatus,
    meta?: { actor?: string; note?: string }
  ): Promise<void>;
  close?(): Promise<void>;
}

// ---------------------------------------------------------------------------
// In-memory store (tests, one-shot CLI runs)
// ---------------------------------------------------------------------------

export class InMemorySecurityFindingsStore implements SecurityFindingsStore {
  private readonly findings = new Map<string, SecurityFinding>();

  async findByFingerprint(fingerprint: string): Promise<SecurityFinding | null> {
    return this.findings.get(fingerprint) ?? null;
  }

  async listByRepository(repository: string): Promise<SecurityFinding[]> {
    const needle = repository.toLowerCase();
    return [...this.findings.values()]
      .filter((finding) => finding.repository.toLowerCase() === needle)
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  }

  async upsert(finding: SecurityFinding): Promise<void> {
    this.findings.set(finding.fingerprint, structuredClone(finding));
  }

  async updateStatus(
    fingerprint: string,
    status: SecurityFindingStatus
  ): Promise<void> {
    const existing = this.findings.get(fingerprint);
    if (!existing) return;
    existing.status = status;
    existing.updatedAt = new Date().toISOString();
  }

  async close(): Promise<void> {}
}

// ---------------------------------------------------------------------------
// JSONL store (single-node deployments, no external services)
// ---------------------------------------------------------------------------

export class JsonlSecurityFindingsStore implements SecurityFindingsStore {
  private readonly filePath: string;
  private cache: Map<string, SecurityFinding> | null = null;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private async load(): Promise<Map<string, SecurityFinding>> {
    if (this.cache) return this.cache;
    const map = new Map<string, SecurityFinding>();
    try {
      const fs = await import("node:fs/promises");
      const data = await fs.readFile(this.filePath, "utf8");
      for (const line of data.split("\n")) {
        if (!line.trim()) continue;
        const record = JSON.parse(line) as SecurityFinding;
        if (typeof record.fingerprint === "string") map.set(record.fingerprint, record);
      }
    } catch {
      // Missing file is a valid empty store.
    }
    this.cache = map;
    return map;
  }

  private async save(map: Map<string, SecurityFinding>): Promise<void> {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const lines = [...map.values()].map((finding) => JSON.stringify(finding)).join("\n");
    await fs.writeFile(this.filePath, lines.length > 0 ? `${lines}\n` : "", "utf8");
  }

  async findByFingerprint(fingerprint: string): Promise<SecurityFinding | null> {
    return (await this.load()).get(fingerprint) ?? null;
  }

  async listByRepository(repository: string): Promise<SecurityFinding[]> {
    const needle = repository.toLowerCase();
    return [...(await this.load()).values()]
      .filter((finding) => finding.repository.toLowerCase() === needle)
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  }

  async upsert(finding: SecurityFinding): Promise<void> {
    const map = await this.load();
    map.set(finding.fingerprint, finding);
    await this.save(map);
  }

  async updateStatus(fingerprint: string, status: SecurityFindingStatus): Promise<void> {
    const map = await this.load();
    const existing = map.get(fingerprint);
    if (!existing) return;
    existing.status = status;
    existing.updatedAt = new Date().toISOString();
    await this.save(map);
  }

  async close(): Promise<void> {}
}

// ---------------------------------------------------------------------------
// Postgres store (shared with the durable worker deployments)
// ---------------------------------------------------------------------------

export interface PgPoolLike {
  query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export class PostgresSecurityFindingsStore implements SecurityFindingsStore {
  private readonly ready: Promise<void>;

  constructor(private readonly pool: PgPoolLike) {
    this.ready = this.ensureTable();
  }

  private async ensureTable(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS security_findings (
        fingerprint VARCHAR(64) PRIMARY KEY,
        repository VARCHAR(255) NOT NULL,
        provider VARCHAR(100) NOT NULL,
        alert_id VARCHAR(100),
        category VARCHAR(50) NOT NULL,
        severity VARCHAR(20) NOT NULL,
        status VARCHAR(30) NOT NULL,
        finding JSONB NOT NULL,
        last_seen_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_security_findings_repository ON security_findings(repository);
      CREATE INDEX IF NOT EXISTS idx_security_findings_status ON security_findings(status);
    `);
  }

  async findByFingerprint(fingerprint: string): Promise<SecurityFinding | null> {
    await this.ready;
    const result = await this.pool.query(
      "SELECT finding FROM security_findings WHERE fingerprint = $1",
      [fingerprint]
    );
    const row = result.rows[0];
    return row ? (row.finding as SecurityFinding) : null;
  }

  async listByRepository(repository: string): Promise<SecurityFinding[]> {
    await this.ready;
    const result = await this.pool.query(
      "SELECT finding FROM security_findings WHERE repository = $1 ORDER BY last_seen_at DESC",
      [repository]
    );
    return result.rows.map((row: any) => row.finding as SecurityFinding);
  }

  async upsert(finding: SecurityFinding): Promise<void> {
    await this.ready;
    await this.pool.query(
      `INSERT INTO security_findings (fingerprint, repository, provider, alert_id, category, severity, status, finding, last_seen_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::timestamptz, now())
       ON CONFLICT (fingerprint) DO UPDATE SET
         repository = EXCLUDED.repository,
         provider = EXCLUDED.provider,
         alert_id = EXCLUDED.alert_id,
         category = EXCLUDED.category,
         severity = EXCLUDED.severity,
         status = EXCLUDED.status,
         finding = EXCLUDED.finding,
         last_seen_at = EXCLUDED.last_seen_at,
         updated_at = now()`,
      [
        finding.fingerprint,
        finding.repository,
        finding.source.provider,
        finding.source.alertId ?? null,
        finding.category,
        finding.severity,
        finding.status,
        JSON.stringify(finding),
        finding.lastSeenAt
      ]
    );
  }

  async updateStatus(fingerprint: string, status: SecurityFindingStatus): Promise<void> {
    await this.ready;
    await this.pool.query(
      `UPDATE security_findings
       SET status = $2,
           finding = jsonb_set(finding, '{status}', to_jsonb($2::text)),
           updated_at = now()
       WHERE fingerprint = $1`,
      [fingerprint, status]
    );
  }

  async close(): Promise<void> {}
}
