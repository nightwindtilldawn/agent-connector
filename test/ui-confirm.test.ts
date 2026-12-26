// The shared confirmation (web/src/ui/Confirm.tsx) is about one thing: what stood when the owner opened it. When that
// thing changes while the question is open, the question closes, says so, and nothing is done to what came instead.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type ConfirmState, confirmStep, RESTING } from "../web/src/ui/confirm-state.ts";

const run = (state: ConfirmState, ...steps: Array<Parameters<typeof confirmStep>[1]>) => steps.reduce(confirmStep, state);

test("a question opened on one revision never confirms another: it closes and says that it changed", () => {
  const opened = run(RESTING, { type: "ask", subject: "plan-1:1" });
  assert.deepEqual([opened.asking, opened.moved], [true, false]);
  // The same thing, read again: the question stands.
  assert.equal(confirmStep(opened, { type: "about", subject: "plan-1:1" }), opened);
  const later = confirmStep(opened, { type: "about", subject: "plan-2:2" });
  assert.deepEqual([later.asking, later.moved], [false, true]);
  // A press that was already on its way finds no open question.
  assert.equal(confirmStep(later, { type: "confirm" }).working, false);
  // Opened again it is about the new one, and what was said goes away.
  const again = confirmStep(later, { type: "ask", subject: "plan-2:2" });
  assert.deepEqual([again.asking, again.moved, again.subject], [true, false, "plan-2:2"]);
});

test("the confirmed action's own effect isn't a change behind the owner's back", () => {
  const working = run(RESTING, { type: "ask", subject: "run-1" }, { type: "confirm" });
  assert.equal(working.working, true);
  const changed = confirmStep(working, { type: "about", subject: "run-2" });
  assert.deepEqual([changed.working, changed.moved], [true, false]);
  assert.deepEqual(confirmStep(changed, { type: "done" }), RESTING);
});

test("without a subject a question behaves as it always did, and Cancel leaves nothing behind", () => {
  const opened = confirmStep(RESTING, { type: "ask", subject: undefined });
  assert.equal(confirmStep(opened, { type: "about", subject: undefined }), opened);
  assert.equal(confirmStep(RESTING, { type: "about", subject: "x" }), RESTING, "nothing is said while nothing is asked");
  assert.deepEqual(confirmStep(opened, { type: "cancel" }), RESTING);
});

test("an open question can't be confirmed while its action can't be done, and can always be cancelled", () => {
  const source = readFileSync(new URL("../web/src/ui/Confirm.tsx", import.meta.url), "utf8");
  const [cancel, confirm] = source.slice(source.indexOf("ui-confirm-text")).split("<Button").slice(1);
  assert.match(cancel, /disabled=\{working\}/);
  // Its own work is no reason: the button then says that it is working, and keeps the focus.
  assert.match(confirm, /disabled=\{disabled && !working\}/);
});

test("every confirmation on the Team page names what it is about", () => {
  for (const file of ["TeamPage.tsx", "TeamPlan.tsx", "TeamSetting.tsx"]) {
    const page = readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
    // Either written out, or made with what confirming sends from the one request (`confirmSends`), so the two can't come apart.
    for (const [use] of page.matchAll(/<Confirm\b[\s\S]*?\/>/g)) assert.match(use, /\bsubject=\{|\{\.\.\.confirmSends\(/, `${file}: ${use.slice(0, 80)}`);
  }
  const parts = readFileSync(new URL("../web/src/TeamParts.tsx", import.meta.url), "utf8");
  assert.match(
    parts,
    /export const confirmSends = [^\n]+ => \(\{\n\s+subject: pressOn\(data, action, shown\),\n\s+onConfirm: \(\) => send\(id, action\),\n\}\);/,
  );
});
