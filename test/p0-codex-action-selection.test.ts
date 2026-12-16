import assert from "node:assert/strict";
import { test } from "node:test";
import { actionExamples } from "../experiments/shared-memory-p0/codex-action-cases.ts";
import { acceptSelection, selectorView } from "../experiments/shared-memory-p0/codex-action-selection.ts";
import { trialDigest } from "../experiments/shared-memory-p0/trial.ts";

function fixture() {
  const original = actionExamples();
  const cases = original.map(({ entry: { nominations: _, ...entry }, rubric, excluded }) => ({ entry, rubric, excluded }));
  const view = selectorView(cases);
  const sheet = {
    selector: "S",
    choices: view.map(({ key, objective }, i) => ({
      key,
      nominations: [...original.find((x) => x.entry.objective === objective)!.entry.nominations],
      selectionMs: i * 111,
    })),
  };
  const retained = { cases: trialDigest(cases), view: trialDigest(view), sheet: trialDigest(sheet), selector: "S" };
  return { original, cases, view, sheet, retained };
}
test("only pre-cut receiver material reaches H, and selection time follows the case independently of sheet order", () => {
  const { original, cases, view, sheet, retained } = fixture();
  for (const row of view) assert.deepEqual(Object.keys(row).sort(), ["key", "objective", "sources", "task", "taskRevision", "workspaceSnapshotDigest"]);
  for (const { entry, rubric, excluded } of original) {
    const visible = JSON.stringify(view);
    for (const hidden of [entry.rubricDigest, rubric.criteria, excluded.body, excluded.revision, entry.id]) assert.ok(!visible.includes(hidden));
  }
  const selected = acceptSelection(cases, sheet, retained);
  for (const [i, { entry, selectionMs }] of selected.entries()) {
    assert.deepEqual(entry, original[i].entry);
    assert.equal(selectionMs, 111 * view.findIndex((r) => r.objective === entry.objective));
  }
});
test("selection rejects substitutions, notes, duplicate keys and stale or excluded sources, including on a newly committed sheet", () => {
  const { cases, view, sheet, retained } = fixture();
  const index = view.findIndex((r) => r.sources.rows.some((v) => v.predecessor));
  const previous = view[index].sources.rows[0].predecessor!;
  for (const patch of [
    { notes: "handoff" },
    { selectionMs: -1 },
    { nominations: [previous] },
    { nominations: [cases[0].excluded.revision] },
    { key: sheet.choices[(index + 1) % 12].key },
  ]) {
    const candidate = structuredClone(sheet);
    Object.assign(candidate.choices[index], patch);
    assert.throws(() => acceptSelection(cases, candidate, { ...retained, sheet: trialDigest(candidate) }));
  }
  const copy = structuredClone(sheet);
  copy.choices[0].selectionMs++;
  assert.throws(() => acceptSelection(cases, copy, retained));
  assert.throws(() => acceptSelection(cases, sheet, { ...retained, selector: "someone else" }));
  cases[0].entry.risk = !cases[0].entry.risk;
  assert.throws(() => acceptSelection(cases, sheet, retained));
});
