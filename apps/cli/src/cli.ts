#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { OutputFormat, GitChangeSet, ReviewSeverity } from "@forgeiq/contracts";
import { measureChangedLineCoverage, readCoverageReport, renderChangedLineCoverageMarkdown, renderCoverageMarkdown } from "@forgeiq/coverage";
import { readGitChanges } from "@forgeiq/git";
import { fetchGitHubPullRequest, fetchPullRequestMergeState, renderGitHubPullRequestMarkdown } from "@forgeiq/github";
import { createRepositoryContextReport, readArchitecturePolicyDocument, renderMarkdownReport, scanRepository } from "@forgeiq/repository-intel";
import { PostgresFindingsStore, type FindingsStore } from "@forgeiq/repository-intel/findings-store.js";
import {
  eslintJsonAdapter,
  ruffJsonAdapter,
  clippyJsonAdapter,
  goVetJsonAdapter,
  semgrepJsonAdapter,
  buildCycloneDxSbom,
  collectNpmDependencyInventory,
  findResolvedVersion,
  resolveLockfileVersions,
  JsonlSecurityFindingsStore,
  PostgresSecurityFindingsStore,
  renderSecuritySyncMarkdown,
  syncRepositorySecurityAlerts,
  type SecurityAlertProvider,
  type SecurityFindingsStore,
  type MalwareBlocklistEntry,
  type QualityScannerAdapter
} from "@forgeiq/security";
import {
  createAiPatchGenerator,
  DEFAULT_REMEDIATION_POLICY,
  DockerSandboxExecutor,
  dockerAvailable,
  InMemoryRemediationAuditLog,
  InMemoryRemediationJobStore,
  JsonlRemediationAuditLog,
  JsonlRemediationJobStore,
  PostgresRemediationAuditLog,
  PostgresRemediationJobStore,
  publishRemediationJob,
  renderRemediationBatchMarkdown,
  runRemediationSweep,
  transition,
  type RemediationAuditLog,
  type RemediationExecutionCheck,
  type RemediationJob,
  type RemediationLockfileRegeneration,
  type RemediationJobStore
} from "@forgeiq/remediation";
import {
  AnthropicReviewProvider,
  GeminiReviewProvider,
  OpenAICompatibleReviewProvider,
  OpenAIResponsesReviewProvider,
  renderCodeReviewMarkdown,
  reviewRepository,
  type ReviewModelProvider
} from "@forgeiq/reviewer";
import { runSuperCommand } from "./super-command.js";

export interface CliOptions {
  command: "scan" | "analyze" | "review" | "github-pr" | "coverage" | "security-sync" | "security-remediate" | "security-publish" | "security-track";
  repo: string;
  base?: string;
  head?: string;
  format: OutputFormat;
  out?: string;
  maxFiles: number;
  noCache: boolean;
  cacheDirectory?: string;
  owner?: string;
  repository?: string;
  pullNumber?: number;
  tokenEnv: string;
  coverageReport?: string | undefined;
  providers?: SecurityAlertProvider[];
  store?: string;
  jobStore?: string;
  sarif?: string;
  eslint?: string;
  ruff?: string;
  clippy?: string;
  goVet?: string;
  semgrep?: string;
  sbom?: string;
  gateSeverity?: ReviewSeverity;
  finding?: string;
  blocklist?: string;
  malware: boolean;
  approve: boolean;
  ready: boolean;
  allowStale: boolean;
  allowCodePatch: boolean;
  validateCommand?: string;
  sandboxImage?: string;
  regenLockfile?: string;
  audit?: string;
  maxAttempts?: number;
  maxFindings?: number;
  maxSandboxRuns?: number;
  minSeverity?: ReviewSeverity;
  ai: boolean;
  provider: "openai-compatible" | "openai-responses" | "anthropic" | "gemini";
  model?: string;
  apiKeyEnv: string;
  baseUrl?: string;
  maxModelCalls: number;
  maxOutputTokens: number;
  maxAiFiles: number;
  maxAiContextFiles: number;
  maxAiInputChars: number;
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
  timeoutMs: number;
  maxRetries: number;
  structuredOutput: "json_schema" | "json_object";
  policy?: string;
}

const VALUE_OPTIONS = new Set([
  "repo", "base", "head", "format", "out", "max-files", "cache-dir", "owner", "repository", "pull",
  "token-env", "coverage-report", "min-severity", "model", "api-key-env", "base-url", "max-model-calls",
  "input-cost-per-1m", "output-cost-per-1m", "timeout-ms", "max-retries", "structured-output", "max-output-tokens",
  "max-ai-files", "max-ai-context-files", "max-ai-input-chars", "providers", "store", "job-store", "sarif", "blocklist",
  "eslint", "ruff", "clippy", "go-vet", "semgrep", "sbom", "gate-severity", "finding",
  "provider", "policy", "validate-command", "sandbox-image", "regen-lockfile", "audit", "max-attempts", "max-findings", "max-sandbox-runs"
]);

const BOOLEAN_OPTIONS = new Set([
  "no-cache", "ai", "malware", "approve", "ready", "allow-stale", "allow-code-patch"
]);

function parseOptionalRate(value: string | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`--${label} must be a non-negative number.`);
  return parsed;
}

export function parseCliArgs(argv: string[]): CliOptions {
  const args = argv.filter((arg) => arg !== "--");
  const commandToken = args[0] ?? "help";
  if (commandToken === "help" || commandToken === "--help" || commandToken === "-h") throw new Error("HELP");
  if (!["scan", "analyze", "review", "github-pr", "coverage", "security-sync", "security-remediate", "security-publish", "security-track"].includes(commandToken)) {
    throw new Error(`Unknown command: ${commandToken}. Expected 'scan', 'analyze', 'review', 'github-pr', 'coverage', 'security-sync', 'security-remediate', 'security-publish', or 'security-track'.`);
  }

  const values = new Map<string, string>();
  for (let index = 1; index < args.length; index += 1) {
    const token = args[index];
    if (!token?.startsWith("--")) throw new Error(`Unexpected argument: ${token ?? ""}`);
    const key = token.slice(2);
    if (["help", "h"].includes(key)) throw new Error("HELP");
    if (BOOLEAN_OPTIONS.has(key)) {
      if (values.has(key)) throw new Error(`Duplicate flag: --${key}`);
      values.set(key, "true");
      continue;
    }
    if (!VALUE_OPTIONS.has(key)) throw new Error(`Unknown option: --${key}`);
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${key}`);
    values.set(key, value);
    index += 1;
  }

  const formatValue = values.get("format") ?? "markdown";
  if (formatValue !== "markdown" && formatValue !== "json") throw new Error("--format must be 'markdown' or 'json'.");
  const maxFiles = Number(values.get("max-files") ?? "10000");
  if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 100_000) throw new Error("--max-files must be an integer between 1 and 100000.");
  const maxAttemptsRaw = values.get("max-attempts");
  if (maxAttemptsRaw !== undefined) {
    const n = Number(maxAttemptsRaw);
    if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error("--max-attempts must be an integer between 1 and 100.");
  }
  for (const flag of ["max-findings", "max-sandbox-runs"] as const) {
    const raw = values.get(flag);
    if (raw !== undefined) {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 100_000) throw new Error(`--${flag} must be an integer between 1 and 100000.`);
    }
  }
  const base = values.get("base");
  const head = values.get("head");
  if ((base && !head) || (!base && head)) throw new Error("Provide both --base and --head, or neither.");
  if (commandToken === "scan" && (base || head)) throw new Error("The scan command does not accept --base or --head; use analyze or review.");
  if (commandToken === "github-pr" && (base || head)) throw new Error("The github-pr command does not accept --base or --head.");
  if ((commandToken === "github-pr" || commandToken === "coverage") && values.has("policy")) {
    throw new Error(`The ${commandToken} command does not accept --policy.`);
  }

  const pullNumber = values.has("pull") ? Number(values.get("pull")) : undefined;
  if (commandToken === "github-pr" && (!values.get("owner") || !values.get("repository") || !Number.isSafeInteger(pullNumber) || (pullNumber ?? 0) < 1)) {
    throw new Error("The github-pr command requires --owner, --repository, and a positive --pull number.");
  }

  let providers: SecurityAlertProvider[] | undefined;
  if (values.has("providers")) {
    if (values.get("providers")!.trim() === "none") {
      providers = [];
    } else {
      const allowed = new Set<SecurityAlertProvider>(["dependabot", "code-scanning", "secret-scanning"]);
      providers = values.get("providers")!.split(",").map((item) => item.trim()).filter((item) => item.length > 0)
        .map((item) => {
          if (!allowed.has(item as SecurityAlertProvider)) {
            throw new Error(`--providers entries must be 'dependabot', 'code-scanning', 'secret-scanning', or 'none' (got '${item}').`);
          }
          return item as SecurityAlertProvider;
        });
      if (providers.length === 0) throw new Error("--providers must list at least one provider.");
    }
  }
  if ((commandToken === "security-sync" || commandToken === "security-remediate" || commandToken === "security-publish" || commandToken === "security-track") && (!values.get("owner") || !values.get("repository"))) {
    throw new Error(`The ${commandToken} command requires --owner and --repository.`);
  }
  const minSeverityValue = values.get("min-severity");
  const allowedSeverities = new Set<ReviewSeverity>(["critical", "high", "medium", "low", "info"]);
  if (minSeverityValue && !allowedSeverities.has(minSeverityValue as ReviewSeverity)) throw new Error("--min-severity must be critical, high, medium, low, or info.");
  const gateSeverityValue = values.get("gate-severity");
  if (gateSeverityValue && !allowedSeverities.has(gateSeverityValue as ReviewSeverity)) {
    throw new Error("--gate-severity must be critical, high, medium, low, or info.");
  }

  const tokenEnv = values.get("token-env") ?? "GITHUB_TOKEN";
  const provider = (values.get("provider") ?? process.env.FORGEIQ_PROVIDER ?? "openai-compatible") as CliOptions["provider"];
  if (!["openai-compatible", "openai-responses", "anthropic", "gemini"].includes(provider)) {
    throw new Error("--provider must be openai-compatible, openai-responses, anthropic, or gemini.");
  }
  const defaultApiKeyEnv = provider === "anthropic"
    ? "ANTHROPIC_API_KEY"
    : provider === "gemini"
      ? "GEMINI_API_KEY"
      : "OPENAI_API_KEY";
  const apiKeyEnv = values.get("api-key-env") ?? process.env.FORGEIQ_API_KEY_ENV ?? defaultApiKeyEnv;
  for (const [label, value] of [["--token-env", tokenEnv], ["--api-key-env", apiKeyEnv]] as const) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error(`${label} must be a valid environment variable name.`);
  }

  const ai = values.has("ai");
  const model = values.get("model") ?? process.env.FORGEIQ_MODEL;
  const baseUrl = values.get("base-url") ?? process.env.FORGEIQ_BASE_URL;
  if (ai && commandToken !== "review") throw new Error("--ai is only supported with the review command.");
  if (ai && !model) throw new Error("--ai requires --model <model-name> or the FORGEIQ_MODEL environment variable.");

  const maxModelCalls = Number(values.get("max-model-calls") ?? "5");
  if (!Number.isInteger(maxModelCalls) || maxModelCalls < 1 || maxModelCalls > 5) throw new Error("--max-model-calls must be an integer between 1 and 5.");
  const timeoutMs = Number(values.get("timeout-ms") ?? "45000");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 180_000) throw new Error("--timeout-ms must be an integer between 1000 and 180000.");
  const maxRetries = Number(values.get("max-retries") ?? "2");
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) throw new Error("--max-retries must be an integer between 0 and 5.");
  const maxOutputTokens = Number(values.get("max-output-tokens") ?? process.env.FORGEIQ_MAX_OUTPUT_TOKENS ?? "2500");
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 128 || maxOutputTokens > 16_000) throw new Error("--max-output-tokens must be an integer between 128 and 16000.");
  const structuredOutput = values.get("structured-output") ?? "json_schema";
  if (structuredOutput !== "json_schema" && structuredOutput !== "json_object") throw new Error("--structured-output must be json_schema or json_object.");
  const parsePositiveInt = (raw: string | undefined, fallback: number, label: string, max: number): number => {
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) throw new Error(`${label} must be an integer between 1 and ${max}.`);
    return parsed;
  };
  const maxAiFiles = parsePositiveInt(values.get("max-ai-files") ?? process.env.FORGEIQ_MAX_AI_FILES, 20, "--max-ai-files", 1_000);
  const maxAiContextFiles = parsePositiveInt(values.get("max-ai-context-files") ?? process.env.FORGEIQ_MAX_AI_CONTEXT_FILES, 40, "--max-ai-context-files", 10_000);
  const maxAiInputChars = parsePositiveInt(values.get("max-ai-input-chars") ?? process.env.FORGEIQ_MAX_AI_INPUT_CHARS, 400_000, "--max-ai-input-chars", 50_000_000);
  const inputCostPerMillion = parseOptionalRate(values.get("input-cost-per-1m") ?? process.env.FORGEIQ_INPUT_USD_PER_1M, "input-cost-per-1m");
  const outputCostPerMillion = parseOptionalRate(values.get("output-cost-per-1m") ?? process.env.FORGEIQ_OUTPUT_USD_PER_1M, "output-cost-per-1m");
  if ((inputCostPerMillion === undefined) !== (outputCostPerMillion === undefined)) {
    throw new Error("Provide both --input-cost-per-1m and --output-cost-per-1m (or both matching FORGEIQ_* environment variables) to estimate model cost.");
  }

  const owner = values.get("owner");
  const repository = values.get("repository");
  return {
    command: commandToken as CliOptions["command"],
    repo: path.resolve(values.get("repo") ?? process.cwd()),
    ...(base ? { base } : {}),
    ...(head ? { head } : {}),
    format: formatValue,
    ...(values.get("out") ? { out: path.resolve(values.get("out")!) } : {}),
    maxFiles,
    noCache: values.has("no-cache"),
    ...(values.get("cache-dir") ? { cacheDirectory: path.resolve(values.get("cache-dir")!) } : {}),
    ...(owner ? { owner } : {}),
    ...(repository ? { repository } : {}),
    ...(pullNumber ? { pullNumber } : {}),
    tokenEnv,
    ...(minSeverityValue ? { minSeverity: minSeverityValue as ReviewSeverity } : {}),
    ai,
    provider,
    ...(model ? { model } : {}),
    apiKeyEnv,
    ...(baseUrl ? { baseUrl } : {}),
    maxModelCalls,
    maxAiFiles,
    maxAiContextFiles,
    maxAiInputChars,
    timeoutMs,
    maxRetries,
    maxOutputTokens,
    structuredOutput,
    ...(inputCostPerMillion !== undefined ? { inputCostPerMillion } : {}),
    ...(outputCostPerMillion !== undefined ? { outputCostPerMillion } : {}),
    coverageReport: values.get("coverage-report") ?? undefined,
    ...(providers ? { providers } : {}),
    ...(values.get("store") ? { store: values.get("store")! } : {}),
    ...(values.get("job-store") ? { jobStore: values.get("job-store")! } : {}),
    ...(values.get("sarif") ? { sarif: values.get("sarif")! } : {}),
    ...(values.get("eslint") ? { eslint: values.get("eslint")! } : {}),
    ...(values.get("sbom") ? { sbom: path.resolve(values.get("sbom")!) } : {}),
    ...(gateSeverityValue ? { gateSeverity: gateSeverityValue as ReviewSeverity } : {}),
    ...(values.get("finding") ? { finding: values.get("finding")! } : {}),
    ...(values.get("blocklist") ? { blocklist: path.resolve(values.get("blocklist")!) } : {}),
    malware: values.has("malware"),
    approve: values.has("approve"),
    ready: values.has("ready"),
    allowStale: values.has("allow-stale"),
    allowCodePatch: values.has("allow-code-patch"),
    ...(values.get("validate-command") ? { validateCommand: values.get("validate-command")! } : {}),
    ...(values.get("sandbox-image") ? { sandboxImage: values.get("sandbox-image")! } : {}),
    ...(values.get("regen-lockfile") ? { regenLockfile: values.get("regen-lockfile")! } : {}),
    ...(values.get("audit") ? { audit: values.get("audit")! } : {}),
    ...(values.get("max-attempts") ? { maxAttempts: Number(values.get("max-attempts")) } : {}),
    ...(values.get("max-findings") ? { maxFindings: Number(values.get("max-findings")) } : {}),
    ...(values.get("max-sandbox-runs") ? { maxSandboxRuns: Number(values.get("max-sandbox-runs")) } : {}),
    ...(values.get("policy") ? { policy: path.resolve(values.get("policy")!) } : {})
  };
}

function emptyChangeSet(root: string): GitChangeSet {
  return { repositoryRoot: root, base: null, head: null, files: [] };
}

function helpText(): string {
  return [
    "ForgeIQ v0.2.4 — AI Engineering Intelligence",
    "",
    "Usage:",
    "  forgeiq scan [--repo <path>] [--format markdown|json] [--out <path>] [--max-files <n>] [--cache-dir <path>] [--no-cache]",
    "  forgeiq analyze [--repo <path>] [--base <ref> --head <ref>] [--format markdown|json] [--out <path>]",
    "  forgeiq review [--repo <path>] [--base <ref> --head <ref>] [--ai --model <model>] [--api-key-env OPENAI_API_KEY] [--base-url <url>] [--max-model-calls 1..5]",
    "  forgeiq github-pr --owner <owner> --repository <repo> --pull <number> [--token-env GITHUB_TOKEN] [--format markdown|json] [--out <path>]",
    "  forgeiq coverage [--coverage-report <path>]",
    "  forgeiq security-sync --owner <owner> --repository <repo> [--providers dependabot,code-scanning,secret-scanning|none] [--sarif <file[,file...]>] [--eslint <file[,file...]>] [--malware [--blocklist <json>]] [--sbom <path>] [--gate-severity <sev>] [--store <path>|postgres] [--token-env GITHUB_TOKEN] [--format markdown|json] [--out <path>]",
    "  forgeiq security-remediate --owner <owner> --repository <repo> [--repo <checkout>] [--finding <fingerprint>] [--ai --model <model>] [--allow-code-patch] [--store <path>|postgres] [--job-store <path>|postgres] [--format markdown|json] [--out <path>]",
    "  forgeiq security-publish --owner <owner> --repository <repo> [--base <branch>] [--finding <fingerprint>] [--approve] [--ready] [--allow-stale] [--store <path>|postgres] [--job-store <path>|postgres] [--token-env GITHUB_TOKEN] [--format markdown|json] [--out <path>]",
    "  forgeiq security-track --owner <owner> --repository <repo> [--finding <fingerprint>] [--store <path>|postgres] [--job-store <path>|postgres] [--token-env GITHUB_TOKEN] [--format markdown|json] [--out <path>]",
    "  forgeiq super <init|index|status|search|context|artifact|memory|validate|clean> [--repo <path>] [--json]",
    "",
    "AI review configuration:",
    "  --ai                       Enable live specialist model review (off by default).",
    "  --provider <name>          openai-compatible (default), openai-responses, anthropic, or gemini.",
    "  --model <name>             Model identifier; may also be set with FORGEIQ_MODEL.",
    "  --api-key-env <name>       Environment variable holding the API key (default OPENAI_API_KEY).",
    "  --base-url <url>           OpenAI-compatible API root (default https://api.openai.com/v1).",
    "  --max-model-calls <n>      Specialist pass limit, 1–5 (default 5).",
    "  --timeout-ms <n>           Per-request timeout, 1000–180000 (default 45000).",
    "  --max-retries <n>          Retry limit, 0–5 (default 2).",
    "  --max-output-tokens <n>    Maximum model output tokens, 128–16000 (default 2500).",
    "  --max-ai-files <n>         Changed files per model request, 1–1000 (default 20).",
    "  --max-ai-context-files <n> Related-context entries per review, 1–10000 (default 40).",
    "  --max-ai-input-chars <n>   Aggregate source/context characters per request, 1–50000000 (default 400000).",
    "  --structured-output <v>    json_schema (default) or json_object.",
    "  --input-cost-per-1m <usd>  Optional input-token price per million tokens.",
    "  --output-cost-per-1m <usd> Optional output-token price per million tokens.",
    "",
    "Coverage configuration:",
    "  --coverage-report <path>   Path to coverage report (LCOV or Istanbul JSON).",
    "",
    "Security sync configuration:",
    "  --providers <list>         Comma-separated alert providers: dependabot, code-scanning, secret-scanning (default all).",
    "  --sarif <paths>            Comma-separated SARIF 2.1.0 files to ingest as findings.",
    "  --eslint <paths>           Comma-separated ESLint JSON (-f json) report files to ingest.",
    "  --ruff <paths>             Comma-separated Ruff JSON (--output-format json) report files to ingest.",
    "  --clippy <paths>           Comma-separated Clippy JSON (--message-format json) report files to ingest.",
    "  --go-vet <paths>           Comma-separated go vet JSON (-json) report files to ingest.",
    "  --semgrep <paths>          Comma-separated Semgrep JSON (--json) report files to ingest.",
    "  --malware                  Scan package.json dependency manifests for blocklisted malicious packages.",
    "  --blocklist <path>         JSON array of malicious-package entries used with --malware.",
    "  --sbom <path>              Write a CycloneDX 1.5 SBOM of npm dependencies to this path.",
    "  --gate-severity <sev>      Fail (exit 1) when open findings at or above this severity exist.",
    "  --store <path>             JSONL findings store path, or 'postgres' to use FORGEIQ_POSTGRES_URL.",
    "  --job-store <path>         JSONL remediation-job store path, 'postgres', or omitted for in-memory.",
    "",
    "Remediation configuration:",
    "  --finding <fingerprint>    Remediate a single finding (default: all open dependency findings).",
    "  --allow-code-patch         Enable AI code patches for code-security/code-quality findings (requires --ai --model).",
    "  --validate-command <cmd>   Run <cmd> via the image shell in an isolated Docker sandbox (no network, resource limits) against the patched workspace; non-zero exit fails validation. Requires Docker.",
    "  --sandbox-image <image>    Container image for --validate-command/--regen-lockfile (default: node:22-alpine).",
    "  --regen-lockfile <cmd>     Regenerate lockfiles in the sandbox (bridge network for registry access) and merge them into dependency-bump patches, e.g. 'npm install --package-lock-only --ignore-scripts'.",
    "  --audit <path>|postgres    Append-only remediation audit log (JSONL path or 'postgres').",
    "  --max-attempts <n>         Failed-job retry limit before dead-lettering (default 3).",
    "  --max-findings <n>         Max findings processed per run; the rest defer to the next run.",
    "  --max-sandbox-runs <n>     Max container executions across --validate-command/--regen-lockfile.",
    "  security-remediate runs the validation pipeline only — it never creates branches or PRs.",
    "",
    "Publish configuration:",
    "  --approve                  Transition 'validated' jobs to 'approved' before publishing.",
    "  --ready                    Create the fix PR ready-for-review (default: draft).",
    "  --allow-stale              Publish even when the patch base commit differs from the base head.",
    "  security-publish creates fix branches and draft PRs for 'approved' jobs; it never merges.",
    "  security-track polls published fix PRs and marks findings 'resolved' when merged.",
    "",
    "Architecture policies:",
    "  --policy <path>            JSON policy document (version 1) evaluated against the repository graph.",
    "",
    "Security: API keys are read from environment variables, never CLI values or report files.",
    "The review engine validates each model finding against changed lines and exact source evidence.",
    ""
  ].join("\n");
}

async function createPostgresPool(): Promise<import("pg").Pool> {
  const connectionString = process.env.FORGEIQ_POSTGRES_URL;
  if (!connectionString) throw new Error("FORGEIQ_POSTGRES_URL is required when using the postgres store.");
  const { Pool } = await import("pg");
  const sslMode = (process.env.FORGEIQ_POSTGRES_SSL ?? "disable").toLowerCase();
  const ssl = sslMode === "require" || sslMode === "true"
    ? { rejectUnauthorized: true }
    : sslMode === "no-verify"
      ? { rejectUnauthorized: false }
      : false;
  return new Pool({ connectionString, ssl });
}

async function createSecurityFindingsStore(storeOption: string | undefined): Promise<SecurityFindingsStore> {
  const usePostgres = storeOption === "postgres" || (!storeOption && process.env.FORGEIQ_SECURITY_STORE === "postgres");
  if (usePostgres) {
    return new PostgresSecurityFindingsStore(await createPostgresPool());
  }
  const storePath = path.resolve(
    storeOption ?? process.env.FORGEIQ_SECURITY_FINDINGS_PATH ?? "./security-findings.jsonl"
  );
  return new JsonlSecurityFindingsStore(storePath);
}

async function createRemediationAuditLog(option: string | undefined): Promise<RemediationAuditLog> {
  if (!option) return new InMemoryRemediationAuditLog();
  if (option === "postgres") return new PostgresRemediationAuditLog(await createPostgresPool());
  return new JsonlRemediationAuditLog(path.resolve(option));
}

async function createRemediationJobStore(jobStoreOption: string | undefined): Promise<RemediationJobStore> {
  const usePostgres = jobStoreOption === "postgres" || (!jobStoreOption && process.env.FORGEIQ_REMEDIATION_STORE === "postgres");
  if (usePostgres) {
    return new PostgresRemediationJobStore(await createPostgresPool());
  }
  if (!jobStoreOption) return new InMemoryRemediationJobStore();
  return new JsonlRemediationJobStore(path.resolve(jobStoreOption));
}

function createCliModelProvider(options: CliOptions): ReviewModelProvider | undefined {
  if (!options.ai) return undefined;
  const apiKey = process.env[options.apiKeyEnv];
  if (!apiKey) throw new Error(`Environment variable ${options.apiKeyEnv} is not set. Set it in your shell or secret manager; do not pass API keys as command-line arguments.`);
  const common = {
    apiKey,
    model: options.model!,
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    timeoutMs: options.timeoutMs,
    maxRetries: options.maxRetries,
    maxOutputTokens: options.maxOutputTokens,
    ...(options.inputCostPerMillion !== undefined && options.outputCostPerMillion !== undefined
      ? { pricing: { inputUsdPerMillion: options.inputCostPerMillion, outputUsdPerMillion: options.outputCostPerMillion } }
      : {})
  };
  if (options.provider === "openai-responses") {
    return new OpenAIResponsesReviewProvider({ ...common, structuredOutput: options.structuredOutput });
  }
  if (options.provider === "anthropic") {
    return new AnthropicReviewProvider(common);
  }
  if (options.provider === "gemini") {
    return new GeminiReviewProvider(common);
  }
  return new OpenAICompatibleReviewProvider({ ...common, structuredOutput: options.structuredOutput });
}

async function run(options: CliOptions): Promise<void> {
  if (options.command === "security-sync") {
    const githubProviders = options.providers ?? ["dependabot", "code-scanning", "secret-scanning"];
    const hasLocalWork = Boolean(options.sarif) || options.malware || Boolean(options.eslint) || Boolean(options.ruff) || Boolean(options.clippy) || Boolean(options.goVet) || Boolean(options.semgrep) || Boolean(options.sbom);
    const token = githubProviders.length > 0 ? process.env[options.tokenEnv] : undefined;
    if (githubProviders.length > 0 && !token) {
      throw new Error(`Environment variable ${options.tokenEnv} is not set.`);
    }
    if (githubProviders.length === 0 && !hasLocalWork) {
      throw new Error("security-sync with --providers none requires --sarif and/or --malware.");
    }
    const store = await createSecurityFindingsStore(options.store);
    try {
      let blocklist: MalwareBlocklistEntry[] | undefined;
      if (options.blocklist) {
        const parsed: unknown = JSON.parse(await readFile(options.blocklist, "utf8"));
        if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "object" || entry === null || typeof (entry as { name?: unknown }).name !== "string")) {
          throw new Error("--blocklist must point to a JSON array of { name, ecosystem?, severity?, reason?, reference? } entries.");
        }
        blocklist = parsed as MalwareBlocklistEntry[];
      }
      const sarifFiles = options.sarif
        ?.split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
        .map((item) => path.resolve(item));
      // Collect all scanner adapter report files into a single list.
      const scannerReports: Array<{ adapter: QualityScannerAdapter; files: string[] }> = [];
      const addScannerReport = (adapter: QualityScannerAdapter, value?: string) => {
        if (value) {
          scannerReports.push({
            adapter,
            files: value.split(",").map((item) => item.trim()).filter((item) => item.length > 0).map((item) => path.resolve(item))
          });
        }
      };
      addScannerReport(eslintJsonAdapter, options.eslint);
      addScannerReport(ruffJsonAdapter, options.ruff);
      addScannerReport(clippyJsonAdapter, options.clippy);
      addScannerReport(goVetJsonAdapter, options.goVet);
      addScannerReport(semgrepJsonAdapter, options.semgrep);
      const report = await syncRepositorySecurityAlerts({
        owner: options.owner!,
        repository: options.repository!,
        token: token ?? "",
        store,
        ...(options.providers ? { providers: options.providers } : {}),
        ...(sarifFiles && sarifFiles.length > 0 ? { sarifFiles } : {}),
        ...(scannerReports.length > 0 ? { scannerReports } : {}),
        ...(options.gateSeverity ? { gate: options.gateSeverity } : {}),
        ...(options.malware
          ? {
              malwareScan: {
                root: options.repo,
                ...(blocklist && blocklist.length > 0 ? { blocklist } : {})
              }
            }
          : {})
      });
      const output = options.format === "json"
        ? `${JSON.stringify(report, null, 2)}\n`
        : renderSecuritySyncMarkdown(report);
      if (options.out) {
        await writeFile(options.out, output, "utf8");
        process.stdout.write(`Wrote ${options.format} security sync report to ${options.out}\n`);
      } else process.stdout.write(output);
      if (options.sbom) {
        const inventory = await collectNpmDependencyInventory(options.repo);
        const resolutions = await resolveLockfileVersions(options.repo);
        for (const manifest of inventory) {
          for (const dep of manifest.dependencies) {
            const resolved = findResolvedVersion(resolutions, dep.name);
            if (resolved) dep.resolvedVersion = resolved;
          }
        }
        const sbom = buildCycloneDxSbom(inventory, { name: `${options.owner}/${options.repository}` });
        await writeFile(options.sbom, `${JSON.stringify(sbom, null, 2)}\n`, "utf8");
        process.stdout.write(`Wrote CycloneDX SBOM (${sbom.components.length} components) to ${options.sbom}\n`);
      }
      if (report.gate && !report.gate.passed) {
        process.exitCode = 1;
      }
    } finally {
      await store.close?.();
    }
    return;
  }

  if (options.command === "security-remediate") {
    const store = await createSecurityFindingsStore(options.store);
    try {
      const repository = `${options.owner}/${options.repository}`;
      const codePatchEnabled = options.allowCodePatch && options.ai;
      const modelProvider = codePatchEnabled ? createCliModelProvider(options) : undefined;
      const codePatchPolicy = codePatchEnabled
        ? { ...DEFAULT_REMEDIATION_POLICY, allowCodePatch: true, allowedPathPatterns: [...DEFAULT_REMEDIATION_POLICY.allowedPathPatterns, "**"] }
        : undefined;
      // One executor per run enforces the sandbox run budget across both
      // lockfile regeneration and execution validation.
      const sandboxExecutor = (options.validateCommand || options.regenLockfile)
        ? new DockerSandboxExecutor({ ...(options.maxSandboxRuns ? { maxExecutions: options.maxSandboxRuns } : {}) })
        : undefined;
      let execution: RemediationExecutionCheck | undefined;
      if (options.validateCommand) {
        if (!(await dockerAvailable())) {
          throw new Error("--validate-command requires a working Docker daemon (AI-004 isolated execution).");
        }
        execution = {
          executor: sandboxExecutor!,
          // Run via the image's shell so quoting/arguments work naturally.
          command: ["/bin/sh", "-c", options.validateCommand],
          ...(options.sandboxImage ? { image: options.sandboxImage } : {})
        };
      }
      let lockfile: RemediationLockfileRegeneration | undefined;
      if (options.regenLockfile) {
        if (!(await dockerAvailable())) {
          throw new Error("--regen-lockfile requires a working Docker daemon.");
        }
        lockfile = {
          executor: sandboxExecutor!,
          command: ["/bin/sh", "-c", options.regenLockfile],
          network: "bridge",
          timeoutMs: 300_000,
          ...(options.sandboxImage ? { image: options.sandboxImage } : {})
        };
      }
      const jobStore = await createRemediationJobStore(options.jobStore);
      const audit = await createRemediationAuditLog(options.audit);
      let sweep;
      try {
        sweep = await runRemediationSweep({
          repository,
          checkoutDir: options.repo,
          findingsStore: store,
          jobStore,
          ...(options.finding ? { findingFingerprint: options.finding } : {}),
          includeCodeFindings: codePatchEnabled,
          audit,
          ...(options.maxAttempts ? { maxAttempts: options.maxAttempts } : {}),
          ...(options.maxFindings ? { maxFindings: options.maxFindings } : {}),
          pipeline: {
            headCommitSha: null,
            ...(codePatchPolicy ? { policy: codePatchPolicy } : {}),
            ...(modelProvider
              ? { generators: { "code-patch": createAiPatchGenerator({ provider: modelProvider }) } }
              : {}),
            ...(execution ? { execution } : {}),
            ...(lockfile ? { lockfile } : {})
          },
          actor: "forgeiq-remediate"
        });
      } finally {
        await jobStore.close?.();
      }
      if (sweep.candidates === 0) {
        process.stdout.write(`No remediable findings for ${repository}.\n`);
        return;
      }
      const { results, report } = sweep;
      const output = options.format === "json"
        ? `${JSON.stringify({ report, jobs: results.map((r) => r.job) }, null, 2)}\n`
        : renderRemediationBatchMarkdown(report);
      if (options.out) {
        await writeFile(options.out, output, "utf8");
        process.stdout.write(`Wrote ${options.format} remediation report to ${options.out}\n`);
      } else process.stdout.write(output);
    } finally {
      await store.close?.();
    }
    return;
  }

  if (options.command === "security-publish") {
    const token = process.env[options.tokenEnv];
    if (!token) throw new Error(`Environment variable ${options.tokenEnv} is not set.`);
    const repository = `${options.owner}/${options.repository}`;
    const baseRef = options.base ?? "main";
    const jobStore = await createRemediationJobStore(options.jobStore);
    const audit = await createRemediationAuditLog(options.audit);
    const published: Array<{ fingerprint: string; pullRequest: number; url: string; created: boolean }> = [];
    const skipped: Array<{ fingerprint: string; reason: string }> = [];
    try {
      const jobs = (await jobStore.listByRepository(repository))
        .filter((job) => !options.finding || job.findingFingerprint === options.finding);
      // Resolve the current base head once for stale-patch protection.
      let baseHead: string | null = null;
      try {
        const res = await fetch(
          `https://api.github.com/repos/${encodeURIComponent(options.owner!)}/${encodeURIComponent(options.repository!)}/git/ref/heads/${baseRef}`,
          { headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" } }
        );
        if (res.ok) {
          const data = await res.json() as { object?: { sha?: string } };
          baseHead = data.object?.sha ?? null;
        }
      } catch {
        baseHead = null; // staleness check is best-effort; publisher still binds to patch baseSha
      }
      for (const stored of jobs) {
        let job: RemediationJob = stored;
        try {
          if (job.state === "validated" && options.approve) {
            job = transition(job, "approved", { actor: "forgeiq-cli", note: "approved via security-publish --approve" });
            await jobStore.save(job);
            await audit.record({
              repository,
              jobId: job.id,
              findingFingerprint: job.findingFingerprint,
              action: "job.approved",
              actor: "forgeiq-cli",
              detail: { via: "security-publish --approve" }
            });
          }
          if (job.state !== "approved") {
            skipped.push({ fingerprint: job.findingFingerprint, reason: `state '${job.state}' is not publishable` });
            await audit.record({
              repository,
              jobId: job.id,
              findingFingerprint: job.findingFingerprint,
              action: "publish.skipped",
              actor: "forgeiq-cli",
              detail: { reason: `state '${job.state}' is not publishable` }
            });
            continue;
          }
          const patchBase = job.patch?.baseCommitSha ?? null;
          if (patchBase && baseHead && patchBase !== baseHead && !options.allowStale) {
            skipped.push({ fingerprint: job.findingFingerprint, reason: `stale patch (base ${patchBase.slice(0, 12)} vs head ${baseHead.slice(0, 12)}); rerun security-remediate or pass --allow-stale` });
            continue;
          }
          const result = await publishRemediationJob(job, {
            token,
            baseRef,
            draft: !options.ready,
            audit,
            actor: "forgeiq-cli"
          });
          await jobStore.save(result.job);
          published.push({
            fingerprint: job.findingFingerprint,
            pullRequest: result.publication.pullRequestNumber,
            url: result.publication.pullRequestHtmlUrl,
            created: result.publication.createdPullRequest
          });
        } catch (error) {
          skipped.push({
            fingerprint: job.findingFingerprint,
            reason: error instanceof Error ? error.message : String(error)
          });
        }
      }
    } finally {
      await jobStore.close?.();
    }
    // Reflect published fixes on the findings store when configured.
    if (published.length > 0 && options.store) {
      const findingsStore = await createSecurityFindingsStore(options.store);
      try {
        for (const entry of published) {
          await findingsStore.updateStatus(entry.fingerprint, "pr-open", { actor: "forgeiq-publish" });
        }
      } finally {
        await findingsStore.close?.();
      }
    }
    const report = { repository, baseRef, published, skipped };
    const output = options.format === "json"
      ? `${JSON.stringify(report, null, 2)}\n`
      : [
          `# ForgeIQ Fix PR publication — ${repository}`,
          "",
          `Base ref: \`${baseRef}\``,
          "",
          "## Published",
          "",
          ...(published.length === 0 ? ["None."] : published.map((p) => `- \`${p.fingerprint.slice(0, 12)}…\` → PR #${p.pullRequest} (${p.created ? "created" : "existing"}): ${p.url}`)),
          "",
          "## Skipped",
          "",
          ...(skipped.length === 0 ? ["None."] : skipped.map((s) => `- \`${s.fingerprint.slice(0, 12)}…\`: ${s.reason}`)),
          "",
          "ForgeIQ never merges its own remediation PRs; human review and branch protection apply."
        ].join("\n") + "\n";
    if (options.out) {
      await writeFile(options.out, output, "utf8");
      process.stdout.write(`Wrote ${options.format} publish report to ${options.out}\n`);
    } else process.stdout.write(output);
    return;
  }

  if (options.command === "security-track") {
    const token = process.env[options.tokenEnv];
    if (!token) throw new Error(`Environment variable ${options.tokenEnv} is not set.`);
    const repository = `${options.owner}/${options.repository}`;
    const jobStore = await createRemediationJobStore(options.jobStore);
    const audit = await createRemediationAuditLog(options.audit);
    const tracked: Array<{ fingerprint: string; pullRequest: number; state: string; merged: boolean }> = [];
    const skipped: Array<{ fingerprint: string; reason: string }> = [];
    try {
      const jobs = (await jobStore.listByRepository(repository))
        .filter((job) => job.state === "published" && job.publication)
        .filter((job) => !options.finding || job.findingFingerprint === options.finding);
      for (const job of jobs) {
        const publication = job.publication!;
        try {
          const mergeState = await fetchPullRequestMergeState({
            owner: options.owner!,
            repository: options.repository!,
            pullNumber: publication.pullRequestNumber,
            token
          });
          if (mergeState.merged && !publication.mergedAt) {
            const updated: RemediationJob = {
              ...job,
              publication: { ...publication, mergedAt: mergeState.mergedAt ?? new Date().toISOString() },
              updatedAt: new Date().toISOString()
            };
            await jobStore.save(updated);
            await audit.record({
              repository,
              jobId: job.id,
              findingFingerprint: job.findingFingerprint,
              action: "track.merged",
              actor: "forgeiq-track",
              detail: { pullRequestNumber: publication.pullRequestNumber, pullRequestUrl: publication.pullRequestHtmlUrl }
            });
            tracked.push({ fingerprint: job.findingFingerprint, pullRequest: publication.pullRequestNumber, state: "merged", merged: true });
          } else {
            tracked.push({ fingerprint: job.findingFingerprint, pullRequest: publication.pullRequestNumber, state: mergeState.state, merged: mergeState.merged });
          }
        } catch (error) {
          skipped.push({ fingerprint: job.findingFingerprint, reason: error instanceof Error ? error.message : String(error) });
        }
      }
    } finally {
      await jobStore.close?.();
    }
    // Mark findings resolved for merged fix PRs.
    const mergedFingerprints = tracked.filter((t) => t.merged).map((t) => t.fingerprint);
    if (mergedFingerprints.length > 0 && options.store) {
      const findingsStore = await createSecurityFindingsStore(options.store);
      try {
        for (const fingerprint of mergedFingerprints) {
          await findingsStore.updateStatus(fingerprint, "resolved", { actor: "forgeiq-track" });
        }
      } finally {
        await findingsStore.close?.();
      }
    }
    const report = { repository, tracked, resolved: mergedFingerprints.length, skipped };
    const output = options.format === "json"
      ? `${JSON.stringify(report, null, 2)}\n`
      : [
          `# ForgeIQ Fix PR tracking — ${repository}`,
          "",
          "| Finding | PR | State | Merged |",
          "| --- | --- | --- | --- |",
          ...tracked.map((t) => `| \`${t.fingerprint.slice(0, 12)}…\` | #${t.pullRequest} | ${t.state} | ${t.merged ? "yes" : "no"} |`),
          "",
          `Resolved findings: ${mergedFingerprints.length}`
        ].join("\n") + "\n";
    if (options.out) {
      await writeFile(options.out, output, "utf8");
      process.stdout.write(`Wrote ${options.format} track report to ${options.out}\n`);
    } else process.stdout.write(output);
    return;
  }

  if (options.command === "github-pr") {
    const token = process.env[options.tokenEnv];
    if (!token) throw new Error(`Environment variable ${options.tokenEnv} is not set.`);
    const snapshot = await fetchGitHubPullRequest({ owner: options.owner!, repository: options.repository!, pullNumber: options.pullNumber!, token });
    const output = options.format === "json" ? `${JSON.stringify(snapshot, null, 2)}\n` : renderGitHubPullRequestMarkdown(snapshot);
    if (options.out) {
      await writeFile(options.out, output, "utf8");
      process.stdout.write(`Wrote ${options.format} GitHub pull-request snapshot to ${options.out}\n`);
    } else process.stdout.write(output);
    return;
  }

  if (options.command === "coverage") {
    const resolvedPath = path.resolve(options.coverageReport ?? process.env.FORGEIQ_COVERAGE_REPORT ?? "");
    const coverageReport = await readCoverageReport(resolvedPath);
    const markdown = renderCoverageMarkdown(coverageReport);
    process.stdout.write(markdown);
    return;
  }

  const changes = options.command === "analyze" || options.command === "review"
    ? await readGitChanges(options.repo, { ...(options.base ? { base: options.base } : {}), ...(options.head ? { head: options.head } : {}) })
    : null;
  const scanRoot = changes?.repositoryRoot ?? options.repo;
  const policies = options.policy ? await readArchitecturePolicyDocument(options.policy) : undefined;
  const index = await scanRepository(scanRoot, {
    maxFiles: options.maxFiles,
    cache: !options.noCache,
    ...(options.cacheDirectory ? { cacheDirectory: options.cacheDirectory } : {})
  });

  // Initialize findings store for persistent lifecycle management
  let findingsStore: FindingsStore | undefined;
  if (process.env.FORGEIQ_FINDINGS_STORE === "postgres") {
    const { Pool } = await import("pg");
    const sslMode = (process.env.FORGEIQ_POSTGRES_SSL ?? "disable").toLowerCase();
    const ssl =
      sslMode === "require" || sslMode === "true"
        ? { rejectUnauthorized: true }
        : sslMode === "no-verify"
          ? { rejectUnauthorized: false }
          : false;
    const pool = new Pool({
      connectionString: process.env.FORGEIQ_POSTGRES_URL!,
      ssl,
    });
    findingsStore = new PostgresFindingsStore(pool);
  } else if (process.env.FORGEIQ_FINDINGS_STORE === "jsonl") {
    findingsStore = new (await import("@forgeiq/repository-intel/findings-store.js")).JsonlFindingsStore(
      "./findings.jsonl"
    );
  }
  const effectiveChanges = changes ?? emptyChangeSet(index.root);
  const provider = createCliModelProvider(options);
  let output: string;
  if (options.command === "review") {
    const report = await reviewRepository(index, effectiveChanges, {
      ...(options.minSeverity ? { minSeverity: options.minSeverity } : {}),
      maxModelCalls: options.maxModelCalls,
      budget: {
        maxChangedFiles: options.maxAiFiles,
        maxRelatedContextFiles: options.maxAiContextFiles,
        maxInputCharacters: options.maxAiInputChars
      },
      ...(provider ? { provider } : {}),
      ...(policies ? { policies } : {})
    });
    output = options.format === "json"
      ? `${JSON.stringify(report, null, 2)}\n`
      : renderCodeReviewMarkdown(report as Awaited<ReturnType<typeof reviewRepository>>);
  } else {
    const report = await createRepositoryContextReport(index, effectiveChanges, {
      ...(policies ? { policies } : {})
    });
    output = options.format === "json"
      ? `${JSON.stringify(report, null, 2)}\n`
      : renderMarkdownReport(report as Awaited<ReturnType<typeof createRepositoryContextReport>>);
  }

  if (options.out) {
    await writeFile(options.out, output, "utf8");
    process.stdout.write(`Wrote ${options.format} report to ${options.out}\n`);
  } else process.stdout.write(output);
}

async function main(): Promise<void> {
  try {
    const argv = process.argv.slice(2);
    if (argv[0] === "super") {
      await runSuperCommand(argv.slice(1));
      return;
    }
    const options = parseCliArgs(argv);
    await run(options);
  } catch (error) {
    if (error instanceof Error && error.message === "HELP") {
      process.stdout.write(helpText());
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`forgeiq: ${message}\n\n${helpText()}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
