import test from "node:test";
import assert from "node:assert/strict";
import { parseCliArgs } from "./cli.js";

test("parses an analyze command with explicit refs", () => {
  const options = parseCliArgs(["analyze", "--repo", "./repo", "--base", "main", "--head", "HEAD", "--format", "json"]);
  assert.equal(options.command, "analyze");
  assert.equal(options.base, "main");
  assert.equal(options.head, "HEAD");
  assert.equal(options.format, "json");
});

test("rejects one-sided Git ranges", () => {
  assert.throws(() => parseCliArgs(["analyze", "--base", "main"]), /both --base and --head/i);
});


test("parses a GitHub pull-request ingestion command", () => {
  const options = parseCliArgs(["github-pr", "--owner", "acme", "--repository", "sample", "--pull", "42", "--token-env", "GH_APP_TOKEN"]);
  assert.equal(options.command, "github-pr");
  assert.equal(options.owner, "acme");
  assert.equal(options.repository, "sample");
  assert.equal(options.pullNumber, 42);
  assert.equal(options.tokenEnv, "GH_APP_TOKEN");
});

test("requires complete GitHub pull-request coordinates", () => {
  assert.throws(() => parseCliArgs(["github-pr", "--owner", "acme", "--pull", "42"]), /requires --owner/i);
});


test("parses cache controls", () => {
  const options = parseCliArgs(["scan", "--no-cache", "--cache-dir", "./.repo-cache"]);
  assert.equal(options.noCache, true);
  assert.ok(options.cacheDirectory?.endsWith(".repo-cache"));
});


test("parses a code review command and minimum severity", () => {
  const options = parseCliArgs(["review", "--repo", "./repo", "--min-severity", "high", "--format", "json"]);
  assert.equal(options.command, "review");
  assert.equal(options.minSeverity, "high");
  assert.equal(options.format, "json");
});

test("rejects invalid review severity", () => {
  assert.throws(() => parseCliArgs(["review", "--min-severity", "urgent"]), /min-severity/i);
});


test("parses explicit AI review configuration without accepting an API key value", () => {
  const options = parseCliArgs(["review", "--ai", "--model", "test-model", "--api-key-env", "FORGEIQ_TEST_KEY", "--base-url", "https://gateway.example/v1", "--max-model-calls", "3"]);
  assert.equal(options.ai, true);
  assert.equal(options.model, "test-model");
  assert.equal(options.apiKeyEnv, "FORGEIQ_TEST_KEY");
  assert.equal(options.baseUrl, "https://gateway.example/v1");
  assert.equal(options.maxModelCalls, 3);
});

test("requires model configuration when AI is enabled", () => {
  assert.throws(() => parseCliArgs(["review", "--ai"]), /requires --model/i);
});

test("rejects AI configuration for non-review commands", () => {
  assert.throws(() => parseCliArgs(["scan", "--ai", "--model", "test-model"]), /only supported with the review command/i);
});

test("parses optional input and output pricing together", () => {
  const options = parseCliArgs(["review", "--ai", "--model", "test-model", "--input-cost-per-1m", "1.5", "--output-cost-per-1m", "4"]);
  assert.equal(options.inputCostPerMillion, 1.5);
  assert.equal(options.outputCostPerMillion, 4);
  assert.throws(() => parseCliArgs(["review", "--ai", "--model", "test-model", "--input-cost-per-1m", "1"]), /provide both/i);
});


test("parses AI model timeout, retry and structured-output preferences", () => {
  const options = parseCliArgs(["review", "--ai", "--model", "test-model", "--timeout-ms", "15000", "--max-retries", "1", "--structured-output", "json_object"]);
  assert.equal(options.timeoutMs, 15000);
  assert.equal(options.maxRetries, 1);
  assert.equal(options.structuredOutput, "json_object");
});

test("rejects invalid AI request limits and structured output modes", () => {
  assert.throws(() => parseCliArgs(["review", "--ai", "--model", "x", "--timeout-ms", "100"]), /timeout-ms/i);
  assert.throws(() => parseCliArgs(["review", "--ai", "--model", "x", "--max-retries", "9"]), /max-retries/i);
  assert.throws(() => parseCliArgs(["review", "--ai", "--model", "x", "--structured-output", "xml"]), /structured-output/i);
});


test("parses model output-token budget and rejects out-of-range values", () => {
  const parsed = parseCliArgs(["review", "--ai", "--model", "test-model", "--max-output-tokens", "4096"]);
  assert.equal(parsed.maxOutputTokens, 4096);
  assert.throws(() => parseCliArgs(["review", "--max-output-tokens", "64"]), /max-output-tokens/);
});
