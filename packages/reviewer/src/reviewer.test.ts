import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scanRepository } from "@repo-intel/repository-intel";
import type { GitChangeSet, ReviewFinding } from "@repo-intel/contracts";
import { reviewRepository } from "./reviewer.js";
import { validateModelFindings } from "./provider.js";
import type { ChangedSourceContext } from "./types.js";

async function fixture(source: string): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "repo-intel-review-"));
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
    assert.equal(result.schemaVersion, "0.2.0");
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
