// The paths of test/team-one-turn.ts, as they are and with the engine restarted between their steps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Between, follow, PATHS } from "./team-one-turn.ts";

const restart = (comes: Between["comes"]): Between => ({ what: "a restart", comes, does: (s) => s.restart() });

for (const path of PATHS) {
  test(`one turn at a time in a folder: ${path.what}`, () => follow(path, "folder"));
  test(`one turn at a time in a folder, with a restart after every other step: ${path.what}`, async () => {
    for (const odd of [0, 1])
      await follow(
        path,
        "folder",
        restart((after) => after % 2 === odd),
      );
  });
  for (const rule of ["working sessions", "the session itself"] as const) {
    if (rule === "the session itself" && path.unwoken) continue;
    test(`${rule}, by the same evidence: ${path.what}`, async () => {
      await follow(path, rule);
      await follow(
        path,
        rule,
        restart(() => true),
      );
    });
  }
}

test("the paths go through every state a wake-up can be in once it may have left", () => {
  const states = new Set(PATHS.flatMap((p) => [...p.held, p.over].map(([, wake]) => wake)));
  for (const state of ["sent", "uncertain", "answered", "unanswered", "refused"] as const) assert.ok(states.has(state), state);
});
