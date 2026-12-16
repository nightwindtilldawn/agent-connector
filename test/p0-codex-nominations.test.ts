import assert from "node:assert/strict";
import { test } from "node:test";
import { allocateStudy, freezeSelections, nominationPackage, type StudyDraft } from "../experiments/shared-memory-p0/codex-nominations.ts";
import { preparePractice } from "../experiments/shared-memory-p0/codex-rehearsal.ts";
import { trialDigest } from "../experiments/shared-memory-p0/trial.ts";

function fixture() {
  const seed = trialDigest("unit-test draw");
  const batch = preparePractice("synthetic", trialDigest("build"), trialDigest("code"), seed);
  const { cases, seed: _seed, ...rest } = batch.input;
  const draft: StudyDraft = { ...rest, cases: cases.map(({ nominations: _n, ...c }) => c) };
  const roles = { selector: "selector", reviewers: ["one", "two"] as const };
  const { items, digest } = nominationPackage(draft, roles);
  const choices = items.map(({ objective, key }) => ({ key, revisions: [...cases.find((c) => c.objective === objective)!.nominations], selectionMs: 500 }));
  return { batch, seed, draft, roles, digest, items, choices, freeze: () => freezeSelections(draft, roles, digest, choices) };
}

test("selector sees only complete visible inputs and locks choices and labor before the draw", () => {
  const { batch, items, seed, freeze } = fixture();
  for (const item of items) assert.deepEqual(Object.keys(item).sort(), ["key", "objective", "sources", "task", "taskRevision"]);
  assert.ok(items.some((i) => !i.sources.rows.length));
  const frozen = freeze();
  const allocated = allocateStudy(frozen, frozen.digest, seed);
  assert.deepEqual(allocated.plan, batch.plan);
  assert.ok(allocated.selection.every((x) => x.selectionMs === 500));
  assert.throws(() => allocateStudy(frozen, frozen.digest, ""));
  frozen.selection[0].selectionMs = 0;
  assert.throws(() => allocateStudy(frozen, frozen.digest, seed));
});

test("nested metadata cannot smuggle private grading fields into the selector package", () => {
  const { draft, roles } = fixture();
  const attempt = (change: (d: StudyDraft) => void) => {
    const copy = structuredClone(draft);
    change(copy);
    assert.throws(() => nominationPackage(copy, roles));
  };
  attempt((d) => Object.assign(d.cases[0].task, { environment: { rubric: "hint" } }));
  attempt((d) => Object.assign(d.cases.find((c) => c.sources.links?.length)!.sources.links![0], { winner: "hint" }));
  const claim = (d: StudyDraft) => d.cases.flatMap((c) => c.sources.rows).find((row) => row.claims?.length)!.claims![0];
  attempt((d) => Object.assign(claim(d), { value: { rubric: "hint" } }));
  attempt((d) => Object.assign(claim(d), { required: [[0, 1, "hint"]] }));
  attempt((d) => Object.assign(claim(d).scope, { versions: ["hint", 7] }));
  const frozen = fixture().freeze();
  frozen.roles.selector = "one";
  const { digest: _original, ...substitute } = frozen;
  frozen.digest = trialDigest(substitute);
  assert.throws(() => allocateStudy(frozen, frozen.digest, trialDigest("test")));
});

test("refuse substituted selectors, stale or duplicate nominations, missing labor and handoff prose", () => {
  const { draft, roles, freeze, choices } = fixture();
  assert.throws(() => nominationPackage(draft, { ...roles, selector: "one" }));
  const valid = choices[0];
  for (const mutation of [{ selectionMs: 0 }, { selectionMs: -1 }, { revisions: ["made-up"] }, { key: choices[1].key }, { hint: "answer" }]) {
    choices[0] = { ...valid, ...mutation };
    assert.throws(freeze);
  }
  choices[0] = valid;
  draft.cases[0].objective += " changed";
  assert.throws(freeze);
  draft.cases[0].sources.rows[0].visible = false;
  assert.throws(() => nominationPackage(draft, roles));
});
