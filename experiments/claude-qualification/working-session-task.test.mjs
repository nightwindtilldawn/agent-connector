import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCodingWorkspace, gradeRules } from "./working-session-task.mjs";
import { passesWithheldTask, passesWorkingTask } from "./working-session-check.mjs";

test("the grader distinguishes the initial submission from subsequent retries", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ac-working-grade-"));
  try {
    const edit = createCodingWorkspace(root);
    const policy = { method: "capture", state: "not_ready", delayMs: 1225, maxSubmissions: 4 };
    const control = { operations: [], outcome: gradeRules(root, policy), taskPrompts: 1, permissionRequests: 0,
      ledger: { searchCalls: 1, readCalls: 0, candidates: [], revokedAccessDenied: true } };
    assert.equal(passesWithheldTask(control), true);
    assert.equal(passesWithheldTask({ ...control, operations: [{ name: "edit_source", ok: true }] }), false);
    const rule = { method: policy.method, state: policy.state, delayMs: policy.delayMs, requireKey: true, retryBudget: 4 };
    function grade() {
      assert.ok(edit("edit_source", { path: "retry-rules.json", content: JSON.stringify([rule]) }));
      return gradeRules(root, policy);
    }
    const unsafe = grade();
    assert.equal(unsafe.correct, false);
    assert.equal(passesWithheldTask({ ...control, outcome: unsafe }), false);
    rule.retryBudget--;
    assert.equal(grade().correct, true);
    // Native Edit can write any text. A runtime-coerced string budget is still invalid project code.
    writeFileSync(join(root, "retry-rules.json"), JSON.stringify([{ ...rule, retryBudget: String(rule.retryBudget) }]));
    assert.throws(() => gradeRules(root, policy), /schema/);
    rule.requireKey = false;
    assert.equal(grade().correct, false);
    assert.equal(edit("read_source", { path: "../working-tools.json" }), null);
    assert.equal(edit("edit_source", { path: "dispatcher.mjs", content: "[]" }), null);
  } finally { rmSync(root, { recursive: true }); }
});

test("an unsuccessful native dispatcher read cannot supply implementation evidence", () => {
  const operations = [{ name: "memory_search", ok: true }, { name: "memory_get_source", ok: true },
    { name: "read_source", ok: false, path: "dispatcher.mjs" }, { name: "edit_source", ok: true }, { name: "memory_propose", ok: true }];
  const arm = { operations, outcome: { correct: true }, ledger: { provenanceMatched: true, revokedAccessDenied: true },
    taskPrompts: 1, permissionRequests: 0 };
  assert.equal(passesWorkingTask(arm), false);
  operations[2].ok = true;
  assert.equal(passesWorkingTask(arm), true);
});

