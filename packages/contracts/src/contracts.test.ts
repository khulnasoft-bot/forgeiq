import test from "node:test";
import assert from "node:assert/strict";
import { CONTRACTS_VERSION } from "./index.js";

test("exposes the v0.2.1 contract version", () => {
  assert.equal(CONTRACTS_VERSION, "0.2.1");
});
