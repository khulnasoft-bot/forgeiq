import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scanRepository } from "@forgeiq/repository-intel";
import type { GitChangeSet, ReviewFinding } from "@forgeiq/contracts";
import { reviewRepository } from "./reviewer.js";
import { OpenAICompatibleReviewProvider } from "./openai-provider.js";
import { validateModelFindings } from "./provider.js";
import type { ChangedSourceContext } from "./types.js";

async function fixture(source: string): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "forgeiq-review-"));
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "review-fixture", version: "1.0.0" }));
  await writeFile(path.join(root, "src", "danger.ts"), source);
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("detects eval, empty catch, unsafe any and debugger only on changed lines", async () => {
  const source = [
    "export function run(input: string) {",
    "  const value = eval(input);",
    "  try { return value as any; } catch {}",
    "  debugger;",
    "}"
  ].join("\n");
  const { root, cleanup } = await fixture(source);
  try {
    const index = await scanRepository(root, { cache: false });
    const changes: GitChangeSet = {
      repositoryRoot: root, base: "main", head: "feature",
      files: [{ path: "src/danger.ts", status: "modified", additions: 3, deletions: 0, changedRanges: [{ start: 2, end: 4 }] }]
    };
    const result = await reviewRepository(index, changes);
    assert.equal(result.schemaVersion, "0.2.1");
    assert.ok(result.findings.some((finding) => finding.ruleId === "security/no-eval"));
    assert.ok(result.findings.some((finding) => finding.ruleId === "reliability/empty-catch"));
    assert.ok(result.findings.some((finding) => finding.ruleId === "correctness/unsafe-any-assertion"));
    assert.ok(result.findings.some((finding) => finding.ruleId === "maintainability/debugger-statement"));
    assert.ok(result.findings.every((finding) => finding.startLine >= 2 && finding.startLine <= 4));
  } finally { await cleanup(); }
});

test("detects risky imported shell execution and interpolated SQL", async () => {
  const source = [
    'import { exec } from "node:child_process";',
    'export function run(input: string) {',
    '  exec(`git status ${input}`);',
    '  return `SELECT * FROM users WHERE id = ${input}`;',
    '}'
  ].join("\n");
  const { root, cleanup } = await fixture(source);
  try {
    const index = await scanRepository(root, { cache: false });
    const changes: GitChangeSet = { repositoryRoot: root, base: null, head: null, files: [{ path: "src/danger.ts", status: "modified", additions: 2, deletions: 0, changedRanges: [{ start: 3, end: 4 }] }] };
    const result = await reviewRepository(index, changes);
    assert.ok(result.findings.some((finding) => finding.ruleId === "security/dynamic-child-process-command"));
    assert.ok(result.findings.some((finding) => finding.ruleId === "security/interpolated-sql"));
  } finally { await cleanup(); }
});

test("detects hard-coded credential-like values but ignores obvious placeholders", async () => {
  const source = [
    'export const apiKey = "sk_live_1234567890abcdef";',
    'export const secret = "change-me-placeholder";'
  ].join("\n");
  const { root, cleanup } = await fixture(source);
  try {
    const index = await scanRepository(root, { cache: false });
    const changes: GitChangeSet = { repositoryRoot: root, base: null, head: null, files: [{ path: "src/danger.ts", status: "modified", additions: 2, deletions: 0, changedRanges: [{ start: 1, end: 2 }] }] };
    const result = await reviewRepository(index, changes);
    assert.equal(result.findings.filter((finding) => finding.ruleId === "security/hardcoded-credential").length, 1);
    assert.ok(result.findings.find((finding) => finding.ruleId === "security/hardcoded-credential")?.evidence.includes("[REDACTED]"));
    assert.ok(!result.findings.some((finding) => finding.evidence.includes("sk_live_1234567890abcdef")));
  } finally { await cleanup(); }
});

test("filters AI findings to changed lines with exact source evidence", async () => {
  const source = "export function greet(name: string) {\n  return `hello ${name}`;\n}\n";
  const context: ChangedSourceContext = {
    path: "src/greet.ts", status: "modified", additions: 1, deletions: 0, changedRanges: [{ start: 2, end: 2 }],
    symbols: [], imports: [], resolvedImports: [], importedBy: [], relatedTests: [],
    excerpts: [], source
  };
  const existing: ReviewFinding[] = [];
  const validated = validateModelFindings([
    { path: "src/greet.ts", line: 2, title: "Unsafe output", message: "The output is not escaped.", severity: "medium", confidence: 0.8, category: "security", evidence: "return `hello ${name}`;", recommendation: "Escape output." },
    { path: "src/greet.ts", line: 1, title: "Off-diff", message: "Not changed.", severity: "high", confidence: 0.9, category: "correctness", evidence: "export function greet(name: string) {", recommendation: "Fix." },
    { path: "src/greet.ts", line: 2, title: "Hallucinated evidence", message: "Unsupported.", severity: "high", confidence: 0.9, category: "security", evidence: "eval(userInput)", recommendation: "Remove it." },
    { path: "../outside.ts", line: 2, title: "Outside", message: "No.", severity: "high", confidence: 0.9, category: "security", evidence: "return `hello ${name}`;", recommendation: "No." }
  ], [context], existing, "info");
  assert.equal(validated.findings.length, 1);
  assert.equal(validated.rejected, 3);
  assert.equal(validated.findings[0]?.source, "ai");
});

test("provider failure is recorded as a warning and does not fail static review", async () => {
  const source = "export function run(input: string) { return eval(input); }\n";
  const { root, cleanup } = await fixture(source);
  try {
    const index = await scanRepository(root, { cache: false });
    const changes: GitChangeSet = { repositoryRoot: root, base: null, head: null, files: [{ path: "src/danger.ts", status: "modified", additions: 1, deletions: 0, changedRanges: [{ start: 1, end: 1 }] }] };
    const result = await reviewRepository(index, changes, {
      provider: { name: "mock-provider", review: async () => { throw new Error("provider offline"); } }
    });
    assert.ok(result.findings.some((finding) => finding.ruleId === "security/no-eval"));
    assert.ok(result.warnings.some((warning) => warning.includes("provider offline")));
  } finally { await cleanup(); }
});


test("minimum severity filter keeps only qualifying findings", async () => {
  const source = [
    "export function run(input: string) {",
    "  const result = eval(input);",
    "  debugger;",
    "  return result as any;",
    "}"
  ].join("\n");
  const { root, cleanup } = await fixture(source);
  try {
    const index = await scanRepository(root, { cache: false });
    const changes: GitChangeSet = { repositoryRoot: root, base: null, head: null, files: [{ path: "src/danger.ts", status: "modified", additions: 3, deletions: 0, changedRanges: [{ start: 2, end: 4 }] }] };
    const result = await reviewRepository(index, changes, { minSeverity: "high" });
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0]?.ruleId, "security/no-eval");
  } finally { await cleanup(); }
});


test("runs specialist passes sequentially, reconciles duplicates and aggregates usage", async () => {
  const source = "export function findUser(id: string) {\n  return normalizeUserId(id);\n}\n";
  const { root, cleanup } = await fixture(source);
  try {
    const index = await scanRepository(root, { cache: false });
    const changes: GitChangeSet = { repositoryRoot: root, base: null, head: null, files: [{ path: "src/danger.ts", status: "modified", additions: 1, deletions: 0, changedRanges: [{ start: 2, end: 2 }] }] };
    const specialists: string[] = [];
    const result = await reviewRepository(index, changes, {
      maxModelCalls: 3,
      provider: {
        name: "mock-router",
        review: async (input) => {
          specialists.push(input.specialist);
          return {
            provider: "mock-provider",
            model: "mock-model",
            requestId: `req-${input.specialist}`,
            latencyMs: 20,
            estimatedCostUsd: 0.001,
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
            findings: { findings: [{
              path: "src/danger.ts", line: 2, endLine: 2, ruleId: "ai/sql-injection",
              title: "Potentially invalid ID normalization", message: `Finding from ${input.specialist} pass.`, severity: input.specialist === "correctness" ? "critical" : input.specialist === "security" ? "high" : "medium",
              confidence: input.specialist === "correctness" ? 0.98 : 0.9, category: "correctness", evidence: "return normalizeUserId(id);",
              recommendation: "Use parameterized queries."
            }] }
          };
        }
      }
    });
    assert.deepEqual(specialists, ["security", "correctness", "reliability"]);
    assert.equal(result.summary.aiFindings, 1);
    assert.equal(result.findings[0]?.severity, "critical");
    assert.equal(result.findings[0]?.confidence, 0.98);
    assert.equal(result.modelUsage?.providerCalls, 3);
    assert.equal(result.modelUsage?.inputTokens, 300);
    assert.equal(result.modelUsage?.outputTokens, 150);
    assert.equal(result.modelUsage?.totalTokens, 450);
    assert.equal(result.modelUsage?.estimatedCostUsd, 0.003);
    assert.ok(result.warnings.some((warning) => warning.includes("reconciled")));
  } finally { await cleanup(); }
});

test("does not estimate total model cost when pricing is absent", async () => {
  const source = "export const value = 1;\n";
  const { root, cleanup } = await fixture(source);
  try {
    const index = await scanRepository(root, { cache: false });
    const changes: GitChangeSet = { repositoryRoot: root, base: null, head: null, files: [{ path: "src/danger.ts", status: "modified", additions: 1, deletions: 0, changedRanges: [{ start: 1, end: 1 }] }] };
    const result = await reviewRepository(index, changes, {
      maxModelCalls: 1,
      provider: { name: "mock", review: async () => ({ provider: "mock", model: "m", findings: { findings: [] }, usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }) }
    });
    assert.equal(result.modelUsage?.totalTokens, 12);
    assert.equal(result.modelUsage?.estimatedCostUsd, null);
  } finally { await cleanup(); }
});


test("integrates the OpenAI-compatible adapter with evidence validation and review telemetry", async () => {
  const source = "export function getRole(input: string) { return input.trim(); }\n";
  const { root, cleanup } = await fixture(source);
  try {
    const index = await scanRepository(root, { cache: false });
    const changes: GitChangeSet = { repositoryRoot: root, base: "main", head: "feature", files: [{ path: "src/danger.ts", status: "modified", additions: 1, deletions: 0, changedRanges: [{ start: 1, end: 1 }] }] };
    const modelFinding = {
      findings: [{
        path: "src/danger.ts", line: 1, endLine: 1, ruleId: "ai/correctness-trim-contract",
        title: "Whitespace normalization may change identifiers",
        message: "Trimming this input changes its value; confirm callers expect normalization before comparing or persisting identifiers.",
        severity: "low", confidence: 0.82, category: "correctness",
        evidence: source.trim(), recommendation: "Document the normalization contract and add a regression test for leading and trailing whitespace."
      }]
    };
    const provider = new OpenAICompatibleReviewProvider({
      apiKey: "integration-test-key", model: "integration-test-model",
      pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, maxRetries: 0,
      fetchImpl: async (_url, init) => {
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer integration-test-key");
        const body = JSON.parse(String(init?.body)) as { model: string; response_format: { type: string } };
        assert.equal(body.model, "integration-test-model");
        assert.equal(body.response_format.type, "json_schema");
        return new Response(JSON.stringify({
          id: "req-integration",
          choices: [{ finish_reason: "stop", message: { content: JSON.stringify(modelFinding) } }],
          usage: { prompt_tokens: 200, completion_tokens: 80, total_tokens: 280 }
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
    });
    const result = await reviewRepository(index, changes, { provider, maxModelCalls: 1, specialists: ["correctness"] });
    assert.equal(result.summary.aiFindings, 1);
    assert.equal(result.findings[0]?.source, "ai");
    assert.equal(result.findings[0]?.evidence, source.trim());
    assert.equal(result.modelUsage?.providerCalls, 1);
    assert.equal(result.modelUsage?.totalTokens, 280);
    assert.equal(result.modelUsage?.calls[0]?.requestId, "req-integration");
    assert.ok((result.modelUsage?.estimatedCostUsd ?? 0) > 0);
  } finally { await cleanup(); }
});
