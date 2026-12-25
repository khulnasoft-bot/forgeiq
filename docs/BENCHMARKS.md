# ForgeIQ Benchmarks (OPS-007)

`@forgeiq/benchmarks` produces reproducible measurements for the security ingestion
and remediation pipeline. Benchmarks are deterministic synthetic workloads and run
separately from unit tests (`pnpm bench`, not `pnpm test`).

## Running

```bash
# Full run, terminal table only
pnpm bench

# Write the machine-readable JSON report next to the terminal table
pnpm bench -- --json docs/benchmarks/baseline.json

# Fast smoke run (10% of samples) for local iteration
pnpm bench -- --quick

# Tune sample size and warm-up
FORGEIQ_BENCH_SCALE=0.5 FORGEIQ_BENCH_WARMUP_SCALE=0.5 pnpm bench

# Measure the PostgreSQL findings store (opt-in; requires a migrated database)
FORGEIQ_POSTGRES_URL="postgresql://..." pnpm bench -- --json docs/benchmarks/postgres.json
```

Configuration:

| Setting | Default | Purpose |
| --- | --- | --- |
| `--scale <n>` / `FORGEIQ_BENCH_SCALE` | `1` (`0.1` with `--quick`) | Multiplier on sample counts |
| `FORGEIQ_BENCH_WARMUP_SCALE` | `1` (`0.1` with `--quick`) | Multiplier on warm-up iterations |
| `--json <path>` / `FORGEIQ_BENCH_JSON` | none | Writes `forgeiq.bench.report.v1` JSON report (relative to the invoking directory) |

## Methodology

- Each suite runs warm-up iterations (discarded) and then timed iterations.
- Every timed iteration is sampled individually to compute mean, p50, p95 and p99 latency.
- `ops/sec` is `iterations / totalMs * 1000` for the sampled region.
- Memory is the `process.memoryUsage()` heap delta across the sampled region plus the RSS
  after the suite. Node runs without `--expose-gc`, so heap deltas can be negative where
  garbage collection runs mid-suite; treat them as directional, not precise allocations.
- Fixtures are deterministic and generated in-process. No production repository data,
  credentials or network access is used. The Dependabot sync suite uses a deterministic
  in-memory HTTP transport.
- The PostgreSQL suites are skipped (reported as `skipped`) unless `FORGEIQ_POSTGRES_URL`
  is set. They write synthetic findings to the `security_findings` table; use a disposable
  database and never point them at production.
- No performance threshold is enforced. Compare against the recorded baseline below
  and establish a new baseline on the target hardware before adding gates.

## Baseline environment

Recorded from `docs/benchmarks/baseline.json`:

- Node `v24.16.0` (V8 `13.6.233.17-node.49`)
- Linux `6.18.67` x64, Intel(R) Xeon(R) Processor @ 2.90GHz, 4 vCPU, 8403 MiB RAM
- Scale `1`, warm-up scale `1`
- PostgreSQL store suites: executed separately on disposable Amazon Linux 2023 local clusters
  - PostgreSQL 16.16 → `docs/benchmarks/postgresql-16.json`
  - PostgreSQL 17.12 → `docs/benchmarks/postgresql-17.json`
  - Both use the default local configuration (TCP `127.0.0.1`, trust auth, no TLS). Do not
    compare these numbers with a TLS/networked production database.

Absolute numbers are hardware-specific. Re-run on your deployment class before using them
for capacity planning.

## Baseline results

| Suite | Workload | Iterations | ops/sec | mean ms | p50 ms | p95 ms | p99 ms | heap delta MiB |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| security/fingerprint-batch(small) | 100 fingerprints per iteration | 200 | 5783 | 0.172 | 0.143 | 0.271 | 0.831 | -0.20 |
| security/fingerprint-batch(large) | 10,000 SHA-256 fingerprints per iteration | 10 | 82 | 12.205 | 11.689 | 13.208 | 13.208 | 2.00 |
| security/sarif-parse(small) | 50 results, 10 rules, 1 location each | 300 | 4841 | 0.206 | 0.181 | 0.342 | 0.598 | 2.00 |
| security/sarif-parse(medium) | 200 results, 20 rules, 1 location each | 150 | 1271 | 0.786 | 0.707 | 1.192 | 1.434 | -0.39 |
| security/sarif-parse(large) | 2,000 results, 20 rules, 1 location each | 20 | 121 | 8.290 | 8.173 | 10.585 | 11.212 | -3.34 |
| security/sarif-parse(large-locations) | 500 results, 20 rules, 20 locations each (10,000 locations) | 20 | 337 | 2.968 | 2.596 | 4.748 | 4.831 | 4.88 |
| security/store-memory-upsert | 1 finding upsert | 5000 | 89842 | 0.011 | 0.010 | 0.011 | 0.014 | -6.01 |
| security/store-memory-duplicate-upsert | 1 duplicate-fingerprint upsert | 5000 | 95460 | 0.010 | 0.010 | 0.011 | 0.011 | 8.68 |
| security/store-memory-batch-upsert(500) | 500 finding upserts per iteration | 100 | 193 | 5.172 | 4.866 | 6.767 | 7.121 | -8.26 |
| security/store-memory-query(500 findings) | listByRepository over 500 findings | 500 | 28183 | 0.035 | 0.033 | 0.038 | 0.046 | 2.73 |
| security/store-postgres-* | PostgreSQL upsert / duplicate / batch / query | skipped | - | - | - | - | - | - |
| remediation/plan | 1 finding remediation plan | 50000 | 3211097 | 0.000 | 0.000 | 0.000 | 0.000 | -3.51 |
| remediation/dependency-patch | 1 dependency-bump patch generation | 10000 | 74770 | 0.013 | 0.013 | 0.015 | 0.021 | 3.76 |
| remediation/path-allowlist | 100 paths × 6 allowlist patterns | 5000 | 1704 | 0.587 | 0.573 | 0.611 | 0.818 | -5.00 |
| remediation/manifest-validation | validate dependency manifest patch against base files | 20000 | 22911 | 0.044 | 0.043 | 0.046 | 0.055 | -6.23 |
| remediation/code-patch-validation | validate source-code patch against allowlist + base files | 20000 | 327861 | 0.003 | 0.003 | 0.003 | 0.005 | -16.36 |
| remediation/independent-review | 1 independent review of a validated patch | 50000 | 893108 | 0.001 | 0.001 | 0.001 | 0.002 | 21.46 |
| security/sync-dependabot(50 alerts) | 50 Dependabot alerts ingested into in-memory store | 30 | 846 | 1.182 | 1.144 | 1.516 | 1.516 | 12.81 |
| remediation/pipeline(static) | 1 static remediation pipeline run (plan → patch → validate → review) | 2000 | 15158 | 0.066 | 0.062 | 0.081 | 0.094 | -4.91 |
| remediation/sweep(25 findings) | 25 findings swept end to end over a temp checkout | 30 | 241 | 4.142 | 4.056 | 5.663 | 5.857 | 3.04 |

## PostgreSQL store baseline (disposable local clusters)

| Suite | Workload | PG 16.16 ops/sec | PG 16 p50 ms | PG 16 p95 ms | PG 17.12 ops/sec | PG 17 p50 ms | PG 17 p95 ms |
|---|---|---:|---:|---:|---:|---:|---:|
| security/store-postgres-upsert | 1 PostgreSQL finding upsert | 3824 | 0.241 | 0.377 | 3707 | 0.251 | 0.361 |
| security/store-postgres-duplicate-upsert | 1 duplicate-fingerprint upsert | 4635 | 0.205 | 0.252 | 4675 | 0.206 | 0.242 |
| security/store-postgres-batch-upsert(100) | 100 upserts per iteration | 47 | 21.170 | 23.528 | 45 | 21.469 | 24.913 |
| security/store-postgres-query(100 findings) | listByRepository over 100 findings | 321 | 2.880 | 4.320 | 306 | 2.885 | 4.795 |

Both clusters ran on the same sandbox hardware documented above. Numbers reflect a single
local client over loopback without TLS; production network/TLS latency will dominate for
remote databases. Re-run with `FORGEIQ_POSTGRES_URL` pointing at a disposable database
before relying on these for capacity planning.

## Interpreting the baseline

- Fingerprinting and deterministic planning are effectively free at the batch sizes
  ForgeIQ handles; ingestion and store round-trips dominate.
- The PostgreSQL suite is the meaningful store measurement. The in-memory numbers exist
  to detect algorithmic regressions in the store logic itself.
- `remediation/sweep(25 findings)` includes filesystem reads/writes over a temp checkout
  and is the closest proxy for a worker remediation pass without a sandbox execution.

## Report format

`forgeiq.bench.report.v1` JSON contains:

```jsonc
{
  "schemaVersion": "forgeiq.bench.report.v1",
  "generatedAt": "…",
  "runtime": { "node": "…", "v8": "…", "platform": "…", "cpuModel": "…", "cpuCount": 4, "totalMemoryMiB": 8403 },
  "configuration": { "scale": 1, "warmupScale": 1, "quick": false, "postgresConfigured": false },
  "results": [
    {
      "status": "measured",
      "name": "…", "category": "security", "workload": "…",
      "iterations": 200, "warmupIterations": 10,
      "totalMs": 34.5, "opsPerSec": 5783, "meanMs": 0.17, "p50Ms": 0.14, "p95Ms": 0.27, "p99Ms": 0.83,
      "memory": { "heapUsedBeforeMiB": 40, "heapUsedAfterMiB": 40, "heapDeltaMiB": -0.2, "rssAfterMiB": 120 }
    }
  ]
}
```
