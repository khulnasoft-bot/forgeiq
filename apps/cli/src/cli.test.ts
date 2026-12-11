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
