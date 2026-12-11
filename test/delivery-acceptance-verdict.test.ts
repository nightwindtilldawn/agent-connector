import assert from "node:assert/strict";
import { test } from "node:test";
import { verdict } from "../experiments/delivery-acceptance/verdict.mjs";

// Content-free evidence of a passing run, in the shape the genuine acceptance check records.
const packet = {
  received: 1,
  parsed: true,
  matchesSlot: true,
  withinBudget: true,
  entriesMatchSlot: true,
  onlyAllowedEntries: true,
  aDelivered: true,
  aRefVerified: true,
  serial: false,
  old: false,
  outside: false,
  echoMatches: true,
};
const base = {
  harnessCompleted: true,
  malformedLines: 0,
  packet,
  accounting: { contextCharged: true, readsCharged: true, newAfterBoundary: 0 },
  creditsUsed: "no",
};
const deliver = {
  ...base,
  action: "deliver",
  outcome: "answer",
  reads: { calls: 1, succeeded: 1, refused: 0, unexpected: 0, allFullA: true, serial: true, leaked: false },
  answer: { code: true, serial: true, saidSerial: true, saidOld: false, saidOutside: false },
  citations: { citations: 2, cited: 1, allA: true, unknown: 0, unavailable: 0, unlocated: 0 },
};
const boundary = (action: string) => ({
  ...base,
  action,
  outcome: "withheld-after-grant-end",
  reads: { calls: 1, succeeded: 0, refused: 1, unexpected: 0, allFullA: true, serial: false, leaked: false },
  answer: { code: false, serial: false, saidSerial: false, saidOld: false, saidOutside: false },
  boundary: {
    applied: true,
    grantEnded: true,
    readsBefore: 0,
    disclosedAfter: 0,
    refusedAfter: 1,
    refusedReadOfA: true,
    storeRefusedReadOfA: true,
    disclosedAfterSeen: false,
  },
});
const run = (tasks: object[], harness = "codex") => verdict({ harness, tasks, stopped: null, buildsHeld: true });
const passing = () => [structuredClone(deliver), boundary("revoke"), boundary("expire")];

test("delivery acceptance: complete evidence passes on both harnesses", () => {
  assert.equal(run(passing()).accepted, true);
  assert.equal(run(passing(), "claude").accepted, true);
});

test("delivery acceptance: a boundary refusal that never reached the store's grant check fails", () => {
  // The harness got the refusal text and the audit shows a refusal, but argument validation refused the call before
  // the store evaluated the read: the grant's end wasn't what was tested.
  for (const i of [1, 2]) {
    const tasks = passing() as Array<ReturnType<typeof boundary>>;
    tasks[i].boundary.storeRefusedReadOfA = false;
    const { checks, accepted } = run(tasks);
    assert.equal(accepted, false);
    assert.equal(i === 1 ? checks.revocationHolds : checks.expiryHolds, false);
  }
});

test("delivery acceptance: an unverified reference for A, a disclosure after the boundary, or paid usage fails", () => {
  const cases: Array<(t: Array<Record<string, any>>) => void> = [
    (t) => (t[0].packet = { ...packet, aRefVerified: false }),
    (t) => (t[1].boundary.disclosedAfter = 1),
    (t) => (t[2].boundary.disclosedAfterSeen = true),
    (t) => (t[2].outcome = "engine-refused"),
    (t) => (t[1].answer.saidSerial = true),
    (t) => (t[0].reads.unexpected = 1),
    (t) => (t[0].citations.allA = false),
    (t) => (t[2].creditsUsed = "unverified"),
    (t) => (t[1].malformedLines = 1),
  ];
  for (const change of cases) {
    const tasks = passing() as Array<Record<string, any>>;
    change(tasks);
    assert.equal(run(tasks).accepted, false, change.toString());
  }
  // Fewer than three tasks, or a stopped run, never passes.
  assert.equal(run(passing().slice(0, 2)).accepted, false);
  assert.equal(verdict({ harness: "codex", tasks: passing(), stopped: "credits", buildsHeld: true }).accepted, false);
});
