import test from "node:test";
import assert from "node:assert/strict";
import { buildReviewProviderInput, validateModelFindings } from "./provider.js";
import { redactSecretsFromSource } from "./redaction.js";
import type { ChangedSourceContext } from "./types.js";

const sampleContext: ChangedSourceContext = {
  path: "src/config.ts",
  status: "modified",
  additions: 1,
  deletions: 0,
  changedRanges: [{ start: 2, end: 2 }],
  symbols: [],
  imports: [],
  resolvedImports: [],
  importedBy: [],
  relatedTests: [],
  excerpts: [],
  source: [
    "export const config = {",
    '  apiKey: "sk_live_1234567890abcdef",',
    "};"
  ].join("\n"),
  relatedContext: [{ path: "src/client.ts", role: "dependency", source: 'const bearer = "Bearer abcdefghijklmnopqrstuvwxyz012345";' }]
};

test("redacts common credential assignments, bearer tokens and private keys", () => {
  const source = [
    'const apiKey = "sk_live_1234567890abcdef";',
    'const token = "github_pat_1234567890abcdef";',
    'const header = "Bearer abcdefghijklmnopqrstuvwxyz012345";',
    "-----BEGIN PRIVATE KEY-----\\nsecret-key-material\\n-----END PRIVATE KEY-----"
  ].join("\n");
  const redacted = redactSecretsFromSource(source);
  assert.doesNotMatch(redacted, /sk_live_1234567890abcdef/);
  assert.doesNotMatch(redacted, /github_pat_1234567890abcdef/);
  assert.doesNotMatch(redacted, /abcdefghijklmnopqrstuvwxyz012345/);
  assert.doesNotMatch(redacted, /secret-key-material/);
  assert.match(redacted, /REDACTED/);
});

test("redacts changed source and related repository context before model submission", () => {
  const input = buildReviewProviderInput("sample", [sampleContext], "security");
  const serialized = JSON.stringify(input);
  assert.doesNotMatch(serialized, /sk_live_1234567890abcdef/);
  assert.doesNotMatch(serialized, /abcdefghijklmnopqrstuvwxyz012345/);
  assert.match(serialized, /\[REDACTED\]/);
  assert.equal(input.specialist, "security");
});

test("accepts evidence from redacted source while keeping the report evidence masked", () => {
  const safeEvidence = 'apiKey: "[REDACTED]",';
  const validated = validateModelFindings([{
    path: "src/config.ts",
    line: 2,
    title: "Credential committed to source",
    message: "The changed line contains a credential-like assignment.",
    severity: "high",
    confidence: 0.99,
    category: "security",
    evidence: safeEvidence,
    recommendation: "Load this value from a secret manager."
  }], [sampleContext], [], "info");
  assert.equal(validated.findings.length, 1);
  assert.equal(validated.findings[0]?.evidence, safeEvidence);
});
