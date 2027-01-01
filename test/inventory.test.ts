import assert from "node:assert/strict";
import { test } from "node:test";
import { checkoutInventory, inventory, selection } from "./inventory.ts";

test("local and CI discovery agree and the reviewed offline evidence contract is included", () => {
  const result = checkoutInventory();
  assert.ok(result.imported.includes("experiments/claude-qualification/invocation-evidence.test.mjs"));
  assert.ok(result.shell.includes("experiments/grok-acp/cleanup-account.test.ps1"));
  assert.ok(result.manual.includes("experiments/claude-qualification/subscription-smoke.mjs"));
  assert.ok(result.manual.includes("experiments/claude-qualification/native-owner-task-check.mjs"));
});

const local = 'node test/run.ts --test "test/**/*.test.ts"';
const workflow = `part: [1, 2]\nrun: node test/run.ts --test --test-shard=\${{ matrix.part }}/2 "test/**/*.test.ts"`;
const selected = ["test/a.test.ts", "test/nested/b.test.ts"];
test("a missing test or a duplicated CI shard fails the comparison", () => {
  assert.deepEqual(selection(selected, local, workflow), selected);
  assert.throws(() => selection(selected, local, workflow.replace("**/", "")), /selections differ/);
  assert.throws(() => selection(selected, local, workflow.replace("1, 2", "1, 1")), /each test shard/);
});

test("an omitted test or embedded contract needs classification and type imports alone do not count", () => {
  const files = new Map([
    ["package.json", JSON.stringify({ scripts: { test: local } })],
    [".github/workflows/ci.yml", workflow],
    ["test/a.test.ts", 'import type { T } from "../tools/omitted.test.mjs";'],
    ["tools/omitted.test.mjs", 'throw Error("inventory must never execute a candidate");'],
    ["experiments/check.mjs", 'import { test } from "node:test";'],
    ["experiments/legacy.cjs", 'const test = require("node:test");'],
  ]);
  const expected = ["experiments/check.mjs", "experiments/legacy.cjs", "tools/omitted.test.mjs"];
  const inspect = (classified: string[]) => inventory([...files.keys()], (path) => files.get(path)!, classified);
  assert.throws(() => inspect([]), /Classify omitted tests/);
  assert.deepEqual(inspect(expected).standalone, expected);
  files.set("test/a.test.ts", 'import "../tools/omitted.test.mjs";');
  assert.throws(() => inspect(expected), /Classify omitted tests/);
});
