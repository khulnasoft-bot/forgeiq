import test from "node:test";
import assert from "node:assert/strict";
import { mergeRanges, parseUnifiedDiffStats } from "./diff-parser.js";

test("parses changed line ranges and addition/deletion counts", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -2,2 +2,3 @@",
    " old()",
    "+newOne()",
    "+newTwo()",
    "@@ -10 +11,2 @@",
    "-oldCall()",
    "+newCall()",
    "+newCall2()"
  ].join("\n");
  const parsed = parseUnifiedDiffStats(diff).get("src/a.ts");
  assert.ok(parsed);
  assert.equal(parsed.additions, 4);
  assert.equal(parsed.deletions, 1);
  assert.deepEqual(parsed.ranges, [{ start: 2, end: 4 }, { start: 11, end: 12 }]);
});

test("merges overlapping and adjacent ranges", () => {
  assert.deepEqual(mergeRanges([
    { start: 4, end: 5 },
    { start: 1, end: 2 },
    { start: 3, end: 4 },
    { start: 9, end: 9 }
  ]), [{ start: 1, end: 5 }, { start: 9, end: 9 }]);
});


test("retains deletion counts for removed files", () => {
  const diff = [
    "diff --git a/src/removed.ts b/src/removed.ts",
    "deleted file mode 100644",
    "--- a/src/removed.ts",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-export const oldValue = 1;",
    "-export const oldOther = 2;"
  ].join("\n");
  const parsed = parseUnifiedDiffStats(diff).get("src/removed.ts");
  assert.ok(parsed);
  assert.equal(parsed.additions, 0);
  assert.equal(parsed.deletions, 2);
  assert.deepEqual(parsed.ranges, []);
});
