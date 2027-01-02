import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  computeSecurityFindingFingerprint,
  InMemorySecurityFindingsStore,
  parseSarifFindings,
  PostgresSecurityFindingsStore,
  syncRepositorySecurityAlerts,
  type GitHubAlertFetch,
  type PgPoolLike,
  type SecurityFinding
} from "@forgeiq/security";
import {
  createRemediationJob,
  deterministicDependencyBumpGenerator,
  InMemoryRemediationJobStore,
  pathMatchesPattern,
  planRemediation,
  reviewRemediationPatch,
  runRemediationPipeline,
  runRemediationSweep,
  transition,
  validatePatch,
  type GeneratedPatch,
  type RemediationPlan,
  type RemediationPolicy
} from "@forgeiq/remediation";

// ---------------------------------------------------------------------------
// Configuration (deterministic; machine-readable report is reproducible)
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);

function argumentValue(flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  return value === undefined || value.startsWith("--") ? undefined : value;
}

const quick = args.includes("--quick");
const scaleRaw = argumentValue("--scale") ?? process.env.FORGEIQ_BENCH_SCALE ?? (quick ? "0.1" : "1");
const scale = Number(scaleRaw);
if (!Number.isFinite(scale) || scale <= 0 || scale > 100) {
  throw new Error("Benchmark scale must be a number between 0 and 100 (for example 0.1 or 1).");
}
const warmupRaw = process.env.FORGEIQ_BENCH_WARMUP_SCALE ?? (quick ? "0.1" : "1");
const warmupScale = Number(warmupRaw);
if (!Number.isFinite(warmupScale) || warmupScale < 0 || warmupScale > 10) {
  throw new Error("FORGEIQ_BENCH_WARMUP_SCALE must be a number between 0 and 10.");
}
const jsonPath = argumentValue("--json") ?? process.env.FORGEIQ_BENCH_JSON?.trim() ?? null;
const postgresUrl = process.env.FORGEIQ_POSTGRES_URL?.trim() || null;

function iterations(base: number): number {
  return Math.max(1, Math.round(base * scale));
}

function warmup(base: number): number {
  return Math.max(0, Math.round(base * scale * warmupScale));
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface MemorySample {
  heapUsedBeforeMiB: number;
  heapUsedAfterMiB: number;
  heapDeltaMiB: number;
  rssAfterMiB: number;
}

interface BenchResult {
  status: "measured";
  name: string;
  category: "security" | "remediation";
  workload: string;
  iterations: number;
  warmupIterations: number;
  totalMs: number;
  opsPerSec: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  memory: MemorySample;
}

interface SkippedBenchResult {
  status: "skipped";
  name: string;
  category: "security" | "remediation";
  workload: string;
  reason: string;
}

type BenchReportEntry = BenchResult | SkippedBenchResult;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index]!;
}

function mib(bytes: number): number {
  return bytes / (1024 * 1024);
}

async function bench(
  definition: {
    name: string;
    category: BenchResult["category"];
    workload: string;
    iterations: number;
    warmup: number;
  },
  fn: (iteration: number) => Promise<void> | void
): Promise<BenchResult> {
  const samples: number[] = [];
  for (let i = 0; i < definition.warmup; i += 1) await fn(i);
  const heapUsedBeforeMiB = mib(process.memoryUsage().heapUsed);
  const start = performance.now();
  for (let i = 0; i < definition.iterations; i += 1) {
    const t0 = performance.now();
    await fn(i);
    samples.push(performance.now() - t0);
  }
  const totalMs = performance.now() - start;
  const heapUsedAfterMiB = mib(process.memoryUsage().heapUsed);
  samples.sort((a, b) => a - b);
  const meanMs = samples.reduce((a, b) => a + b, 0) / samples.length;
  return {
    status: "measured",
    name: definition.name,
    category: definition.category,
    workload: definition.workload,
    iterations: definition.iterations,
    warmupIterations: definition.warmup,
    totalMs,
    opsPerSec: (definition.iterations / totalMs) * 1000,
    meanMs,
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    p99Ms: percentile(samples, 99),
    memory: {
      heapUsedBeforeMiB,
      heapUsedAfterMiB,
      heapDeltaMiB: heapUsedAfterMiB - heapUsedBeforeMiB,
      rssAfterMiB: mib(process.memoryUsage().rss)
    }
  };
}

// ---------------------------------------------------------------------------
// Deterministic synthetic fixtures
// ---------------------------------------------------------------------------

const REPOSITORY = "acme/widgets";
const NOW = "2025-01-01T00:00:00.000Z";

function dependencyFinding(index: number): SecurityFinding {
  const fingerprint = computeSecurityFindingFingerprint({
    repository: REPOSITORY,
    provider: "github:dependabot",
    alertId: `dep-alert-${index}`
  });
  return {
    id: `finding-${index}`,
    fingerprint,
    repository: REPOSITORY,
    commitSha: "a".repeat(40),
    category: "dependency",
    source: { provider: "github:dependabot", alertId: `dep-alert-${index}` },
    severity: "high",
    confidence: 0.9,
    title: `Vulnerable dependency pkg-${index % 25}`,
    description: "Synthetic benchmark finding.",
    evidence: {
      ruleId: `GHSA-bench-${index % 25}`,
      affectedVersion: "4.17.20",
      fixedVersion: "4.17.21",
      references: ["https://example.com/advisory"]
    },
    status: "open",
    payload: {
      dependency: {
        package: { name: `pkg-${index % 25}` },
        security_advisory: { severity: "high" }
      }
    },
    createdAt: NOW,
    updatedAt: NOW,
    lastSeenAt: NOW
  };
}

function codeFinding(index: number): SecurityFinding {
  return {
    id: `code-finding-${index}`,
    fingerprint: computeSecurityFindingFingerprint({
      repository: REPOSITORY,
      provider: "forgeiq:static",
      ruleId: "security.sql-injection",
      path: "src/db/query.ts",
      startLine: 10 + (index % 5)
    }),
    repository: REPOSITORY,
    commitSha: "a".repeat(40),
    category: "code-security",
    source: { provider: "forgeiq:static", externalUrl: "https://example.com/finding" },
    severity: "high",
    confidence: 0.95,
    title: "Unparameterized SQL query",
    description: "Synthetic benchmark finding.",
    location: { path: "src/db/query.ts", startLine: 10 + (index % 5), endLine: 10 + (index % 5) },
    evidence: { ruleId: "security.sql-injection", references: ["https://example.com/advisory"] },
    status: "open",
    createdAt: NOW,
    updatedAt: NOW,
    lastSeenAt: NOW
  };
}

const PACKAGE_MANIFEST = JSON.stringify({
  name: "widgets",
  version: "1.0.0",
  dependencies: Object.fromEntries(
    Array.from({ length: 25 }, (_, i) => [`pkg-${i}`, "^1.0.0"])
  )
}, null, 2);

const CODE_SOURCE = [
  "export function loadUser(db: Db, id: string) {",
  "  return db.query(\"select * from users where id = \" + id);",
  "}"
].join("\n");

const WORKSPACE_FILES: Record<string, string> = {
  "package.json": PACKAGE_MANIFEST,
  "apps/web/package.json": PACKAGE_MANIFEST,
  "packages/core/package.json": PACKAGE_MANIFEST,
  "src/db/query.ts": CODE_SOURCE
};

function sarifDocument(resultCount: number, options: { ruleCount?: number; locationsPerResult?: number } = {}): unknown {
  const ruleCount = options.ruleCount ?? 20;
  const locationsPerResult = options.locationsPerResult ?? 1;
  return {
    version: "2.1.0",
    runs: [{
      tool: {
        driver: {
          name: "bench-scanner",
          version: "1.0.0",
          rules: Array.from({ length: ruleCount }, (_, i) => ({
            id: `RULE-${i}`,
            name: `Rule ${i}`,
            properties: { "security-severity": "7.5" }
          }))
        }
      },
      results: Array.from({ length: resultCount }, (_, i) => ({
        ruleId: `RULE-${i % ruleCount}`,
        level: "error",
        message: { text: `Synthetic finding ${i}` },
        locations: Array.from({ length: locationsPerResult }, (_, l) => ({
          physicalLocation: {
            artifactLocation: { uri: `src/file-${(i + l) % 50}.ts` },
            region: { startLine: ((i + l) % 200) + 1 }
          }
        }))
      }))
    }]
  };
}

function dependabotAlertFetch(total: number): GitHubAlertFetch {
  const alerts = Array.from({ length: total }, (_, i) => ({
    number: 1000 + i,
    state: "open",
    dependency: {
      package: { ecosystem: "npm", name: `pkg-${i % 25}` },
      manifest_path: "package.json",
      scope: "runtime"
    },
    security_advisory: {
      ghsa_id: `GHSA-bench-${i % 25}`,
      summary: `Synthetic advisory ${i % 25}`,
      description: "Synthetic benchmark advisory.",
      severity: "high",
      references: [{ url: "https://example.com/advisory" }]
    },
    security_vulnerability: {
      package: { ecosystem: "npm", name: `pkg-${i % 25}` },
      severity: "high",
      vulnerable_version_range: "< 4.17.21",
      first_patched_version: { identifier: "4.17.21" }
    },
    html_url: `https://github.com/${REPOSITORY}/security/dependabot/${1000 + i}`,
    created_at: "2025-12-01T00:00:00Z",
    updated_at: "2025-12-02T00:00:00Z"
  }));
  return async () => ({ ok: true, status: 200, json: async () => alerts });
}

const CODE_PATCH_POLICY: RemediationPolicy = {
  allowDependencyBump: true,
  allowCodePatch: true,
  escalateCategories: ["malware", "secret"],
  allowedPathPatterns: ["src/**/*.ts", "package.json"],
  maxPatchFiles: 10,
  maxPatchBytes: 512_000,
  requireApprovalForAll: true
};

// ---------------------------------------------------------------------------
// Suites
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const results: BenchReportEntry[] = [];
  const findings = Array.from({ length: 100 }, (_, i) => dependencyFinding(i));

  // --- A. Fingerprint performance ---------------------------------------

  const fingerprintInputs = Array.from({ length: 100 }, (_, i) => ({
    repository: REPOSITORY,
    provider: "github:dependabot",
    alertId: `batch-alert-${i}`
  }));
  results.push(await bench({
    name: "security/fingerprint-batch(small)",
    category: "security",
    workload: "100 fingerprints per iteration",
    iterations: iterations(200),
    warmup: warmup(10)
  }, () => {
    for (const input of fingerprintInputs) computeSecurityFindingFingerprint(input);
  }));

  const largeFingerprintInputs = Array.from({ length: 10_000 }, (_, i) => ({
    repository: REPOSITORY,
    provider: "github:dependabot",
    alertId: `large-alert-${i}`
  }));
  results.push(await bench({
    name: "security/fingerprint-batch(large)",
    category: "security",
    workload: "10,000 SHA-256 fingerprints per iteration",
    iterations: iterations(10),
    warmup: warmup(2)
  }, () => {
    for (const input of largeFingerprintInputs) computeSecurityFindingFingerprint(input);
  }));

  // --- B. SARIF ingestion ------------------------------------------------

  const sarifSmall = sarifDocument(50, { ruleCount: 10 });
  results.push(await bench({
    name: "security/sarif-parse(small)",
    category: "security",
    workload: "50 results, 10 rules, 1 location each",
    iterations: iterations(300),
    warmup: warmup(10)
  }, () => {
    parseSarifFindings(sarifSmall, REPOSITORY);
  }));

  const sarifMedium = sarifDocument(200, { ruleCount: 20 });
  results.push(await bench({
    name: "security/sarif-parse(medium)",
    category: "security",
    workload: "200 results, 20 rules, 1 location each",
    iterations: iterations(150),
    warmup: warmup(10)
  }, () => {
    parseSarifFindings(sarifMedium, REPOSITORY);
  }));

  const sarifLarge = sarifDocument(2_000, { ruleCount: 20 });
  results.push(await bench({
    name: "security/sarif-parse(large)",
    category: "security",
    workload: "2,000 results, 20 rules, 1 location each",
    iterations: iterations(20),
    warmup: warmup(2)
  }, () => {
    parseSarifFindings(sarifLarge, REPOSITORY);
  }));

  const sarifLargeLocations = sarifDocument(500, { ruleCount: 20, locationsPerResult: 20 });
  results.push(await bench({
    name: "security/sarif-parse(large-locations)",
    category: "security",
    workload: "500 results, 20 rules, 20 locations each (10,000 locations)",
    iterations: iterations(20),
    warmup: warmup(2)
  }, () => {
    parseSarifFindings(sarifLargeLocations, REPOSITORY);
  }));

  // --- C. Security store (in-memory baseline + optional PostgreSQL) ------

  const memoryStore = new InMemorySecurityFindingsStore();
  results.push(await bench({
    name: "security/store-memory-upsert",
    category: "security",
    workload: "1 finding upsert",
    iterations: iterations(5_000),
    warmup: warmup(100)
  }, async (i) => {
    await memoryStore.upsert(dependencyFinding(i % 500));
  }));
  results.push(await bench({
    name: "security/store-memory-duplicate-upsert",
    category: "security",
    workload: "1 duplicate-fingerprint upsert",
    iterations: iterations(5_000),
    warmup: warmup(100)
  }, async () => {
    await memoryStore.upsert(dependencyFinding(7));
  }));
  results.push(await bench({
    name: "security/store-memory-batch-upsert(500)",
    category: "security",
    workload: "500 finding upserts per iteration",
    iterations: iterations(100),
    warmup: warmup(5)
  }, async () => {
    const batchStore = new InMemorySecurityFindingsStore();
    for (let i = 0; i < 500; i += 1) await batchStore.upsert(dependencyFinding(i));
  }));

  const queryStore = new InMemorySecurityFindingsStore();
  for (let i = 0; i < 500; i += 1) await queryStore.upsert(dependencyFinding(i));
  results.push(await bench({
    name: "security/store-memory-query(500 findings)",
    category: "security",
    workload: "listByRepository over 500 findings",
    iterations: iterations(500),
    warmup: warmup(20)
  }, async () => {
    await queryStore.listByRepository(REPOSITORY);
  }));
  await memoryStore.close?.();
  await queryStore.close?.();

  if (postgresUrl) {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: postgresUrl, max: 4 });
    try {
      const pgStore = new PostgresSecurityFindingsStore(pool as unknown as PgPoolLike);
      // Warm the schema/table creation and connection pool before measuring.
      await pgStore.upsert(dependencyFinding(0));
      results.push(await bench({
        name: "security/store-postgres-upsert",
        category: "security",
        workload: "1 PostgreSQL finding upsert",
        iterations: iterations(500),
        warmup: warmup(10)
      }, async (i) => {
        await pgStore.upsert(dependencyFinding(i % 500));
      }));
      results.push(await bench({
        name: "security/store-postgres-duplicate-upsert",
        category: "security",
        workload: "1 PostgreSQL duplicate-fingerprint upsert",
        iterations: iterations(500),
        warmup: warmup(10)
      }, async () => {
        await pgStore.upsert(dependencyFinding(3));
      }));
      results.push(await bench({
        name: "security/store-postgres-batch-upsert(100)",
        category: "security",
        workload: "100 PostgreSQL finding upserts per iteration",
        iterations: iterations(20),
        warmup: warmup(2)
      }, async () => {
        for (let i = 0; i < 100; i += 1) await pgStore.upsert(dependencyFinding(1_000 + i));
      }));
      results.push(await bench({
        name: "security/store-postgres-query(100 findings)",
        category: "security",
        workload: "PostgreSQL listByRepository over 100 findings",
        iterations: iterations(200),
        warmup: warmup(10)
      }, async () => {
        await pgStore.listByRepository(REPOSITORY);
      }));
    } finally {
      await pool.end();
    }
  } else {
    results.push({
      status: "skipped",
      name: "security/store-postgres-*",
      category: "security",
      workload: "PostgreSQL upsert / duplicate / batch / query",
      reason: "FORGEIQ_POSTGRES_URL is not configured"
    });
  }

  // --- D. Remediation ---------------------------------------------------

  results.push(await bench({
    name: "remediation/plan",
    category: "remediation",
    workload: "1 finding remediation plan",
    iterations: iterations(50_000),
    warmup: warmup(1_000)
  }, (i) => {
    planRemediation(findings[i % findings.length]!);
  }));

  const plan: RemediationPlan = {
    findingFingerprint: findings[0]!.fingerprint,
    action: "dependency-bump",
    rationale: "benchmark",
    targetPaths: ["package.json"],
    requiresApproval: true
  };
  results.push(await bench({
    name: "remediation/dependency-patch",
    category: "remediation",
    workload: "1 dependency-bump patch generation",
    iterations: iterations(10_000),
    warmup: warmup(200)
  }, async (i) => {
    await deterministicDependencyBumpGenerator.generate({
      plan,
      finding: findings[i % findings.length]!,
      files: WORKSPACE_FILES,
      baseCommitSha: null
    });
  }));

  const patch: GeneratedPatch = await deterministicDependencyBumpGenerator.generate({
    plan,
    finding: dependencyFinding(0),
    files: WORKSPACE_FILES,
    baseCommitSha: null
  });

  const allowlistPaths = Array.from({ length: 100 }, (_, i) =>
    i % 2 === 0 ? `apps/web/package.json` : `src/modules/file-${i}.ts`
  );
  results.push(await bench({
    name: "remediation/path-allowlist",
    category: "remediation",
    workload: "100 paths × 6 allowlist patterns",
    iterations: iterations(5_000),
    warmup: warmup(100)
  }, () => {
    for (const candidate of allowlistPaths) {
      for (const pattern of ["**/package.json", "package.json", "pnpm-lock.yaml", "src/**/*.ts", "src/*.ts", "docs/**"]) {
        pathMatchesPattern(candidate, pattern);
      }
    }
  }));

  results.push(await bench({
    name: "remediation/manifest-validation",
    category: "remediation",
    workload: "validate dependency manifest patch against base files",
    iterations: iterations(20_000),
    warmup: warmup(500)
  }, () => {
    validatePatch(patch, { baseFiles: WORKSPACE_FILES });
  }));

  const codePlan = planRemediation(codeFinding(0));
  const codePatch: GeneratedPatch = {
    plan: { ...codePlan, targetPaths: ["src/db/query.ts"] },
    files: [{
      path: "src/db/query.ts",
      content: [
        "export function loadUser(db: Db, id: string) {",
        "  return db.query(\"select * from users where id = $1\", [id]);",
        "}"
      ].join("\n")
    }],
    generator: "benchmark:code-patch",
    baseCommitSha: null
  };
  results.push(await bench({
    name: "remediation/code-patch-validation",
    category: "remediation",
    workload: "validate source-code patch against allowlist + base files",
    iterations: iterations(20_000),
    warmup: warmup(500)
  }, () => {
    validatePatch(codePatch, { baseFiles: WORKSPACE_FILES, policy: CODE_PATCH_POLICY });
  }));

  let reviewJob = createRemediationJob({
    id: "bench-job",
    repository: REPOSITORY,
    findingFingerprint: findings[0]!.fingerprint,
    now: new Date(NOW)
  });
  reviewJob = { ...reviewJob, plan };
  reviewJob = transition(reviewJob, "patch-generated", { now: new Date(NOW) });
  reviewJob = transition(reviewJob, "validating", { now: new Date(NOW) });
  reviewJob = { ...reviewJob, patch, validation: validatePatch(patch, { baseFiles: WORKSPACE_FILES }) };
  results.push(await bench({
    name: "remediation/independent-review",
    category: "remediation",
    workload: "1 independent review of a validated patch",
    iterations: iterations(50_000),
    warmup: warmup(1_000)
  }, () => {
    reviewRemediationPatch(reviewJob, patch, { now: new Date(NOW) });
  }));

  // --- E. Full pipeline -------------------------------------------------

  results.push(await bench({
    name: "security/sync-dependabot(50 alerts)",
    category: "security",
    workload: "50 Dependabot alerts ingested into in-memory store",
    iterations: iterations(30),
    warmup: warmup(3)
  }, async (i) => {
    const store = new InMemorySecurityFindingsStore();
    await syncRepositorySecurityAlerts({
      owner: "acme",
      repository: "widgets",
      token: "benchmark-token",
      providers: ["dependabot"],
      store,
      fetch: dependabotAlertFetch(50),
      now: new Date(1_700_000_000_000 + i)
    });
    await store.close?.();
  }));

  results.push(await bench({
    name: "remediation/pipeline(static)",
    category: "remediation",
    workload: "1 static remediation pipeline run (plan → patch → validate → review)",
    iterations: iterations(2_000),
    warmup: warmup(50)
  }, async (i) => {
    await runRemediationPipeline(findings[i % findings.length]!, {
      repository: REPOSITORY,
      files: WORKSPACE_FILES,
      validation: { baseFiles: WORKSPACE_FILES },
      headCommitSha: null
    });
  }));

  // --- F. End-to-end sweep over a temp checkout --------------------------

  const checkout = await mkdtemp(path.join(os.tmpdir(), "forgeiq-bench-"));
  try {
    await mkdir(path.join(checkout, "apps", "web"), { recursive: true });
    await mkdir(path.join(checkout, "packages", "core"), { recursive: true });
    await mkdir(path.join(checkout, "src", "db"), { recursive: true });
    await writeFile(path.join(checkout, "package.json"), PACKAGE_MANIFEST);
    await writeFile(path.join(checkout, "apps", "web", "package.json"), PACKAGE_MANIFEST);
    await writeFile(path.join(checkout, "packages", "core", "package.json"), PACKAGE_MANIFEST);
    await writeFile(path.join(checkout, "src", "db", "query.ts"), CODE_SOURCE);

    const sweepFindings = Array.from({ length: 25 }, (_, i) => dependencyFinding(i));
    results.push(await bench({
      name: "remediation/sweep(25 findings)",
      category: "remediation",
      workload: "25 findings swept end to end over a temp checkout",
      iterations: iterations(30),
      warmup: warmup(2)
    }, async () => {
      const findingsStore = new InMemorySecurityFindingsStore();
      const jobStore = new InMemoryRemediationJobStore();
      for (const finding of sweepFindings) {
        await findingsStore.upsert(finding);
      }
      await runRemediationSweep({
        repository: REPOSITORY,
        checkoutDir: checkout,
        findingsStore,
        jobStore,
        pipeline: { headCommitSha: null }
      });
      await findingsStore.close?.();
      await jobStore.close?.();
    }));
  } finally {
    await rm(checkout, { recursive: true, force: true });
  }

  // --- Report -----------------------------------------------------------

  const measured = results.filter((entry): entry is BenchResult => entry.status === "measured");
  const skipped = results.filter((entry): entry is SkippedBenchResult => entry.status === "skipped");

  console.log("# ForgeIQ benchmarks\n");
  console.log(
    `Runtime: node ${process.version}, ${os.platform()} ${os.release()} ${os.arch()}, `
    + `${os.cpus().length} CPU, ${Math.round(os.totalmem() / (1024 * 1024))} MiB RAM, scale ${scale}`
  );
  console.log("");
  console.log("| Suite | Workload | Iterations | ops/sec | mean ms | p50 ms | p95 ms | p99 ms | heap Δ MiB |");
  console.log("|---|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const r of measured) {
    console.log(
      `| ${r.name} | ${r.workload} | ${r.iterations} | ${r.opsPerSec.toFixed(0)} | ${r.meanMs.toFixed(3)}`
      + ` | ${r.p50Ms.toFixed(3)} | ${r.p95Ms.toFixed(3)} | ${r.p99Ms.toFixed(3)} | ${r.memory.heapDeltaMiB.toFixed(2)} |`
    );
  }
  for (const r of skipped) {
    console.log(`| ${r.name} | ${r.workload} | skipped | - | - | - | - | - | - |`);
  }
  console.log("");
  for (const r of skipped) console.log(`SKIPPED ${r.name}: ${r.reason}`);

  const report = {
    schemaVersion: "forgeiq.bench.report.v1",
    generatedAt: new Date().toISOString(),
    runtime: {
      node: process.version,
      v8: process.versions.v8,
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      cpuModel: os.cpus()[0]?.model ?? "unknown",
      cpuCount: os.cpus().length,
      totalMemoryMiB: Math.round(os.totalmem() / (1024 * 1024))
    },
    configuration: {
      scale,
      warmupScale,
      quick,
      postgresConfigured: postgresUrl !== null
    },
    results
  };

  if (jsonPath) {
    // pnpm runs filtered scripts from the package directory; INIT_CWD keeps user paths repo-relative.
    const resolved = path.resolve(process.env.INIT_CWD ?? process.cwd(), jsonPath);
    await mkdir(path.dirname(resolved), { recursive: true });
    await writeFile(resolved, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(`JSON report: ${resolved}`);
  } else {
    console.log("Set --json <path> or FORGEIQ_BENCH_JSON to write the machine-readable JSON report.");
  }
}

await main();
