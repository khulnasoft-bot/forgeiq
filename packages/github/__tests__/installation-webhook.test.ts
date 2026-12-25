import { describe, it } from "node:test";
import assert from "node:assert";
import {
  parseGitHubInstallationWebhook,
} from "../dist/index.js";

describe("parseGitHubInstallationWebhook", () => {
  const baseInstallation = {
    id: 12345678,
    account: { id: 987654321, login: "octo-org", type: "Organization" },
    repository_selection: "selected",
    permissions: { contents: "read", pull_requests: "write" },
    events: ["pull_request", "pull_request_review"],
    created_at: "2026-01-01T00:00:00Z",
  };

  it("parses an installation.created event", () => {
    const payload = {
      action: "created",
      installation: baseInstallation,
      repositories: [
        { id: 1, name: "repo-a", full_name: "octo-org/repo-a", owner: { login: "octo-org" }, private: true, default_branch: "main" },
      ],
    };
    const event = parseGitHubInstallationWebhook("installation", payload, "delivery-1");
    assert.strictEqual(event.event, "installation");
    assert.strictEqual(event.action, "created");
    assert.strictEqual(event.installationId, 12345678);
    assert.strictEqual(event.repositorySelection, "selected");
    assert.strictEqual(event.repositories.length, 1);
    assert.strictEqual(event.repositories[0].fullName, "octo-org/repo-a");
  });

  it("parses an installation.deleted event", () => {
    const payload = { action: "deleted", installation: baseInstallation };
    const event = parseGitHubInstallationWebhook("installation", payload, "delivery-2");
    assert.strictEqual(event.action, "deleted");
  });

  it("parses installation_repositories.added", () => {
    const payload = {
      action: "added",
      installation: baseInstallation,
      repositories_added: [
        { id: 2, name: "repo-b", full_name: "octo-org/repo-b", owner: { login: "octo-org" }, private: false, default_branch: "main" },
      ],
      repositories_removed: [],
    };
    const event = parseGitHubInstallationWebhook("installation_repositories", payload, "delivery-3");
    assert.strictEqual(event.action, "added");
    assert.strictEqual(event.repositories.length, 1);
    assert.deepStrictEqual(event.repositoriesRemoved, []);
  });

  it("parses installation_repositories.removed", () => {
    const payload = {
      action: "removed",
      installation: baseInstallation,
      repositories_added: [],
      repositories_removed: [{ id: 3 }, { id: 4 }],
    };
    const event = parseGitHubInstallationWebhook("installation_repositories", payload, "delivery-4");
    assert.strictEqual(event.action, "removed");
    assert.deepStrictEqual(event.repositoriesRemoved, [3, 4]);
  });

  it("rejects unsupported events", () => {
    assert.throws(
      () => parseGitHubInstallationWebhook("push", { installation: baseInstallation }),
      /Unsupported GitHub installation webhook event/
    );
  });

  it("rejects missing installation.id", () => {
    assert.throws(() => parseGitHubInstallationWebhook("installation", { action: "created" }), /installation.id is required/);
  });

  it("normalizes unknown installation actions to 'unknown'", () => {
    const payload = { action: "weird_action", installation: baseInstallation };
    const event = parseGitHubInstallationWebhook("installation", payload, "delivery-5");
    assert.strictEqual(event.action, "unknown");
  });
});
