// The owner's edit of a waiting plan (web/src/team-plan-edit.ts): what the form holds becomes exactly the proposal it
// shows, a plan opened and saved unchanged is the same plan, and nothing is lost when tasks are renamed or removed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PLAN_SCHEMA, type PlanProposal, TEAM_LIMITS } from "../src/api-types.ts";
import { planProposal } from "../src/team-plans.ts";
import { addTask, canAddTask, changeTask, draftChanged, draftGaps, draftOf, proposalOf, removeTask } from "../web/src/team-plan-edit.ts";

const plan: PlanProposal = {
  schema: PLAN_SCHEMA,
  workstream: { create: { name: "Importer", purpose: "Bring the old records in." } },
  tasks: [
    {
      key: "parse",
      title: "Parse",
      objective: "Read the file.\n\nKeep its order.",
      acceptance: ["Reads all rows", "Names a bad row"],
      dependencies: [],
      agent: "codex:a",
      reviewer: null,
    },
    {
      key: "store",
      title: "Store",
      objective: "Store them.",
      acceptance: ["Stored once"],
      dependencies: ["parse"],
      agent: null,
      reviewer: "claude:b",
      ownerOnly: true,
    },
  ],
};

test("a plan opened in the form and saved unchanged is the same plan, for a new workstream and an existing one", () => {
  for (const p of [plan, { ...plan, workstream: { existing: "ws-1" } }]) {
    assert.deepEqual(proposalOf(draftOf(p)), p);
    assert.deepEqual(planProposal(proposalOf(draftOf(p))), p, "and the engine reads it as the same plan");
    assert.equal(draftChanged(draftOf(p), p), false);
    assert.deepEqual(draftGaps(draftOf(p)), []);
  }
  // The owner's mark is left out when it isn't set, as the engine writes it.
  assert.equal("ownerOnly" in proposalOf(draftOf(plan)).tasks[0], false);
});

test("renaming a task keeps what comes after it, and removing one takes it out of the others", () => {
  const renamed = changeTask(draftOf(plan), "t0", { key: "read" });
  assert.deepEqual(
    proposalOf(renamed).tasks.map((t) => [t.key, t.dependencies]),
    [
      ["read", []],
      ["store", ["read"]],
    ],
  );
  assert.equal(draftChanged(renamed, plan), true);
  const removed = removeTask(draftOf(plan), "t0");
  assert.deepEqual(
    proposalOf(removed).tasks.map((t) => [t.key, t.dependencies]),
    [["store", []]],
  );
  // An added task gets a name and an id of its own, also after one was removed.
  const added = addTask(addTask(removed));
  assert.deepEqual(
    added.tasks.map((t) => [t.id, t.key]),
    [
      ["t1", "store"],
      ["t2", "task-2"],
      ["t3", "task-3"],
    ],
  );
});

test("the form says what is still needed, and criteria are the lines that have words", () => {
  const empty = addTask(draftOf(plan));
  assert.deepEqual(draftGaps(empty), ["Task 3 needs a title.", "Task 3 needs an objective.", "Task 3 needs at least one criterion."]);
  assert.deepEqual(draftGaps(changeTask(draftOf(plan), "t1", { key: "parse" })), ["Two tasks have the short name parse."]);
  assert.deepEqual(draftGaps({ ...draftOf(plan), name: " " }), ["Name the new workstream."]);
  assert.deepEqual(draftGaps({ ...draftOf(plan), workstream: "ws-1", name: "" }), []);
  assert.deepEqual(draftGaps({ ...draftOf(plan), tasks: [] }), ["A plan needs at least one task."]);
  const criteria = changeTask(draftOf(plan), "t0", { criteria: "  One \r\n\n\n Two  \n" });
  assert.deepEqual(proposalOf(criteria).tasks[0].acceptance, ["One", "Two"]);
  let full = draftOf(plan);
  while (canAddTask(full)) full = addTask(full);
  assert.equal(full.tasks.length, TEAM_LIMITS.planTasks);
});
