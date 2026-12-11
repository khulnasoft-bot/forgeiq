import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { parseGitHubPullRequestWebhook, verifyGitHubWebhookSignature } from "./webhook.js";

const payload = {
  action: "synchronize",
  installation: { id: 123 },
  repository: {
    name: "sample",
    full_name: "acme/sample",
    html_url: "https://github.com/acme/sample",
    owner: { login: "acme" }
  },
  pull_request: {
    number: 7,
    title: "Improve login flow",
    html_url: "https://github.com/acme/sample/pull/7",
    draft: false,
    user: { login: "developer" },
    base: { ref: "main", sha: "base-sha" },
    head: { ref: "feature/login", sha: "head-sha" }
  }
};

test("verifies GitHub webhook HMAC signatures", () => {
  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac("sha256", "test-secret").update(body).digest("hex")}`;
  assert.equal(verifyGitHubWebhookSignature(body, signature, "test-secret"), true);
  assert.equal(verifyGitHubWebhookSignature(body, signature, "wrong-secret"), false);
  assert.equal(verifyGitHubWebhookSignature(body, "sha1=bad", "test-secret"), false);
});

test("normalizes pull_request webhook events", () => {
  const event = parseGitHubPullRequestWebhook("pull_request", payload, "delivery-123");
  assert.equal(event.action, "synchronize");
  assert.equal(event.deliveryId, "delivery-123");
  assert.equal(event.installationId, 123);
  assert.equal(event.repository.fullName, "acme/sample");
  assert.equal(event.pullRequest.headSha, "head-sha");
});

test("rejects unsupported or malformed webhook payloads", () => {
  assert.throws(() => parseGitHubPullRequestWebhook("push", payload), /unsupported/i);
  assert.throws(() => parseGitHubPullRequestWebhook("pull_request", {}), /repository and pull_request/i);
});
