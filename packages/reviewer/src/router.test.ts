import test from "node:test";
import assert from "node:assert/strict";
import { ReviewModelRouter } from "./router.js";
import type { ReviewModelProvider } from "./types.js";

function provider(name: string, calls: string[]): ReviewModelProvider {
  return { name, review: async (input) => { calls.push(`${name}:${input.specialist}`); return []; } };
}

test("routes specialist passes to configured providers and falls back to default", async () => {
  const calls: string[] = [];
  const router = new ReviewModelRouter({
    default: provider("default", calls),
    specialists: { security: provider("security-model", calls) }
  });
  await router.review({ repositoryName: "test", specialist: "security", changedFiles: [], instructions: "" });
  await router.review({ repositoryName: "test", specialist: "testing", changedFiles: [], instructions: "" });
  assert.deepEqual(calls, ["security-model:security", "default:testing"]);
});
