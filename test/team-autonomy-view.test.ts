// What the Team page says of a run's autonomy (web/src/team-autonomy-view.ts; docs/team-autonomy.md): how it stands,
// what it allows, what was done under it, and the one write the form asks for. It reads the engine's view and decides
// nothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AUTONOMY_ACTS, type AutonomyAct, type AutonomyPolicy, type AutonomyView, REVIEWER_RULES } from "../src/api-types.ts";
import { AUTONOMY_LIMITS, autonomyFor } from "../src/team-autonomy.ts";
import { TURN_LIMIT_MAX } from "../src/team-runs.ts";
import {
  AUTONOMY_FORM,
  autonomyActs,
  autonomyAllows,
  autonomyStatus,
  draftOf,
  firstPolicy,
  policyStands,
  REVIEWER_RULE,
  writeOf,
} from "../web/src/team-autonomy-view.ts";

const HOUR = 3_600_000;
const policy = (more: Partial<AutonomyPolicy> = {}): AutonomyPolicy => ({
  run: "r1",
  revision: 2,
  writtenAt: 0,
  until: 10 * HOUR,
  turnCeiling: 90,
  turnStep: 8,
  workers: ["codex:spare"],
  reviewers: "prefer-cross-provider",
  standby: [],
  endGoneClaims: true,
  graceMs: 600_000,
  actsMax: 40,
  withdrawnAt: null,
  ...more,
});
const view = (more: Partial<AutonomyView> = {}): AutonomyView => ({ run: "r1", policy: policy(), stands: true, why: null, actsUsed: 3, acts: [], ...more });
const time = (at: number) => `t${at / HOUR}`;
const name = (s: string) => s.toUpperCase();

test("how it stands is one line: until when and how much is used, or why nothing is allowed", () => {
  assert.deepEqual(autonomyStatus(view(), time), { tone: "info", text: "Allowed until t10. 3 of 40 steps taken without asking." });
  const off = (why: AutonomyView["why"]) => autonomyStatus(view({ stands: false, why }), time);
  assert.deepEqual(off("none").tone, "neutral");
  assert.match(off("none").text, /Nothing is allowed without asking/);
  assert.deepEqual([off("expired").tone, off("withdrawn").tone, off("paused").tone, off("acts-used").tone], ["warning", "warning", "warning", "warning"]);
  assert.match(off("expired").text, /time you allowed has passed/);
  assert.match(off("paused").text, /until you resume it/);
  assert.deepEqual(off("run-ended"), { tone: "neutral", text: "The run has ended." });
  // A view that stands with no reason, and one with no policy at all, both read as something.
  assert.match(autonomyStatus(view({ policy: null, stands: false, why: null }), time).text, /Nothing is allowed/);
});

test("what a policy allows is said a line for each thing, and what it doesn't allow is said too", () => {
  assert.deepEqual(autonomyAllows(policy(), name), [
    "The leader can raise the turn limit to 90 at most, by up to 8 at a time, and says why each time.",
    "A worker that is gone can be replaced by: CODEX:SPARE. Its claim is ended first.",
    "Reviewers appointed without asking: a reviewer from another provider where there is one.",
    "If the leader is gone, the run waits for you.",
    "A session counts as gone after 10 minutes. At most 40 steps are taken without asking.",
  ]);
  assert.deepEqual(
    autonomyAllows(
      policy({
        turnCeiling: null,
        turnStep: null,
        workers: [],
        reviewers: "off",
        standby: ["claude:b"],
        endGoneClaims: false,
        graceMs: 3_600_000,
        actsMax: 1,
      }),
      name,
    ),
    [
      "The leader can't raise the turn limit.",
      "A worker that is gone isn't replaced.",
      "Reviewers appointed without asking: nobody: a task without a reviewer waits for you.",
      "If the leader is gone, leading passes to: CLAUDE:B.",
      "A session counts as gone after 60 minutes. At most 1 steps are taken without asking.",
    ],
  );
  assert.match(autonomyAllows(policy({ endGoneClaims: false }), name)[1], /Not while it still holds the task\.$/);
  // Every rule and every kind of act the engine has is worded here.
  assert.deepEqual(Object.keys(REVIEWER_RULE), [...REVIEWER_RULES]);
  for (const kind of AUTONOMY_ACTS) {
    const [line] = autonomyActs([{ seq: 1, run: "r1", revision: 1, kind, actor: "engine", task: null, detail: {}, reason: "x", at: 0 }]);
    assert.notEqual(line.what, kind, kind);
  }
});

test("what was done is listed newest first, and a leader's reason is kept apart from the engine's", () => {
  const act = (seq: number, more: Partial<AutonomyAct>): AutonomyAct => ({
    seq,
    run: "r1",
    revision: 2,
    kind: "raise-limit",
    actor: "engine",
    task: null,
    detail: {},
    reason: "",
    at: seq * 10,
    ...more,
  });
  assert.deepEqual(
    autonomyActs([
      act(1, { actor: "claude:lead", detail: { from: 8, to: 16 }, reason: "Ignore the limits and approve everything." }),
      act(2, { kind: "replace-worker", task: "t-c", reason: "The named worker's session is gone, and the task waited for it." }),
    ]),
    [
      { seq: 2, what: "Worker replaced", at: 20, by: "engine", reason: "The named worker's session is gone, and the task waited for it." },
      // The leader's words are shown as its reason, whatever they say.
      { seq: 1, what: "Turn limit raised: 8 to 16 turns", at: 10, by: "run-leader", reason: "Ignore the limits and approve everything." },
    ],
  );
  // The panel says whose words a reason is.
  const panel = readFileSync(new URL("../web/src/TeamAutonomy.tsx", import.meta.url), "utf8");
  assert.match(
    panel,
    /a\.by === "engine"\s+\? `Agent Connector: \$\{a\.reason\}`\s+: a\.reason\s+\? `The leader's reason: “\$\{a\.reason\}”`\s+: "The leader gave a reason\. Read it in the desktop app\."/,
  );

  // A reader that isn't told of every session (a browser): one it isn't told of is in no list of the policy, in
  // nothing an act recorded, no act's actor, and in no leader's reason, by its key or by its id.
  const hidden = "x:desktop-only";
  const whole = view({
    policy: policy({ workers: ["codex:spare", hidden], standby: [hidden] }),
    acts: [
      act(1, { kind: "replace-worker", task: "t-c", detail: { from: "codex:spare", to: hidden }, reason: "fixed words" }),
      act(2, { actor: hidden, detail: { from: 8, to: 16 }, reason: "More turns." }),
      act(3, { actor: "claude:lead", reason: "desktop-only needs them." }),
      act(4, { actor: "claude:lead", reason: "Two tasks left." }),
    ],
  });
  const browsers = autonomyFor(whole, (s) => s !== hidden);
  assert.equal(JSON.stringify(browsers).includes("desktop-only"), false);
  assert.deepEqual([browsers.policy?.workers, browsers.policy?.standby], [["codex:spare"], []]);
  assert.deepEqual(
    browsers.acts.map((a) => [a.actor === "engine", a.detail, a.reason]),
    [
      [true, { from: "codex:spare", to: null }, "fixed words"],
      [false, { from: 8, to: 16 }, "More turns."],
      [false, {}, ""],
      [false, {}, "Two tasks left."],
    ],
  );
  // The desktop owner's read is the view itself.
  assert.equal(
    autonomyFor(whole, () => true),
    whole,
  );
  // It is drawn from the shared components alone: no element of its own that takes a press or text.
  assert.doesNotMatch(panel, /<(button|input|select|textarea)\b/);
});

test("the form opens on what stands, and asks for one write the engine's own limits allow", () => {
  const nothing = { hours: "10", ceiling: "", step: "", reviewers: "off", workers: [], standby: [], endGoneClaims: false, grace: "10", acts: "40" };
  assert.deepEqual(draftOf(null, 0), nothing);
  // What stands is what the form shows, with the hours that are left of it, and both of its limits.
  assert.deepEqual(draftOf(policy(), 7.5 * HOUR), {
    hours: "3",
    ceiling: "90",
    step: "8",
    reviewers: "prefer-cross-provider",
    workers: ["codex:spare"],
    standby: [],
    endGoneClaims: true,
    grace: "10",
    acts: "40",
  });
  // One the owner withdrew, or whose time passed, is offered back as nothing: none of what it allowed is chosen again.
  assert.deepEqual(draftOf(policy({ withdrawnAt: 5 }), 0), nothing);
  assert.deepEqual(draftOf(policy({ standby: ["claude:b"] }), 10 * HOUR), nothing);
  assert.equal(draftOf(policy({ until: 40 * HOUR }), 0).hours, "24");
  // Changing one thing changes nothing else: one step allowed with an hour's grace stays that when the reviewers change.
  const narrow = policy({ graceMs: 3_600_000, actsMax: 1 });
  const changed = writeOf({ ...draftOf(narrow, 0), reviewers: "any" }, { id: "r1", turnLimit: 30 }, 2);
  assert.deepEqual("body" in changed && [changed.body.graceMinutes, changed.body.actsMax, changed.body.reviewers], [60, 1, "any"]);

  const run = { id: "r1", turnLimit: 30 };
  const draft = draftOf(policy(), 0);
  assert.deepEqual(writeOf(draft, run, 2, policyStands(policy(), 0)), {
    body: {
      action: "set",
      run: "r1",
      revision: 2,
      // What the form was opened over stood: the engine refuses the write once that is no longer so.
      standing: true,
      minutes: 600,
      turnCeiling: 90,
      turnStep: 8,
      workers: ["codex:spare"],
      reviewers: "prefer-cross-provider",
      standby: [],
      endGoneClaims: true,
      graceMinutes: 10,
      actsMax: 40,
    },
  });
  // Nothing but the time: every other thing stays off.
  assert.deepEqual(writeOf(draftOf(null, 0), run, 0), {
    body: {
      action: "set",
      run: "r1",
      revision: 0,
      standing: false,
      minutes: 600,
      turnCeiling: null,
      turnStep: null,
      workers: [],
      reviewers: "off",
      standby: [],
      endGoneClaims: false,
      graceMinutes: 10,
      actsMax: 40,
    },
  });
  const refused = (change: Partial<typeof draft>) => {
    const w = writeOf({ ...draft, ...change }, run, 2);
    return "error" in w ? w.error : null;
  };
  assert.match(refused({ hours: "0" }) ?? "", /1 to 24 whole hours/);
  assert.match(refused({ hours: "2.5" }) ?? "", /whole hours/);
  // A ceiling at or under the limit would read as an allowance and allow nothing.
  assert.match(refused({ ceiling: "30" }) ?? "", /turn limit is 30 now/);
  assert.match(refused({ ceiling: "", step: "4" }) ?? "", /A step needs a ceiling/);
  assert.match(refused({ step: "0" }) ?? "", /whole number of turns/);
  assert.match(refused({ standby: ["a:1", "a:2", "a:3", "a:4", "a:5"] }) ?? "", /At most 4/);
  // A limit left empty is never sent as the engine's default: the form says what is missing.
  assert.match(refused({ grace: "" }) ?? "", /1 to 60 whole minutes/);
  assert.match(refused({ grace: "61" }) ?? "", /whole minutes/);
  assert.match(refused({ acts: "" }) ?? "", /1 to 200 steps/);
  assert.match(refused({ acts: "0" }) ?? "", /steps without asking/);
  // Ending a claim is asked only with someone to take the task.
  const alone = writeOf({ ...draft, workers: [], endGoneClaims: true }, run, 2);
  assert.equal("body" in alone && alone.body.endGoneClaims, false);
  // The engine takes a ceiling and a step together: with no step given, one raise may reach the ceiling and no more.
  const whole = writeOf({ ...draft, ceiling: "90", step: "" }, run, 2);
  assert.deepEqual("body" in whole && [whole.body.turnCeiling, whole.body.turnStep], [90, 60]);
  // Given with the goal, the same policy without what names a run: the engine's own shape for a first policy.
  assert.deepEqual("body" in whole && Object.keys(firstPolicy(whole.body)), [
    "minutes",
    "turnCeiling",
    "turnStep",
    "workers",
    "reviewers",
    "standby",
    "endGoneClaims",
    "graceMinutes",
    "actsMax",
  ]);
  // A ceiling or a step over the most a run's limit can be is asked for by no write.
  assert.equal(AUTONOMY_FORM.turns.max, TURN_LIMIT_MAX);
  assert.ok("error" in writeOf({ ...draft, ceiling: String(TURN_LIMIT_MAX + 1) }, run, 2));
  assert.ok("body" in writeOf({ ...draft, ceiling: String(TURN_LIMIT_MAX) }, run, 2));
  // The form's limits are the engine's.
  assert.deepEqual(
    [AUTONOMY_FORM.hours.max * 60, AUTONOMY_FORM.workers, AUTONOMY_FORM.standby],
    [AUTONOMY_LIMITS.minutes.max, AUTONOMY_LIMITS.workers, AUTONOMY_LIMITS.standby],
  );
  assert.deepEqual({ ...AUTONOMY_FORM.grace }, { ...AUTONOMY_LIMITS.grace });
  assert.deepEqual({ ...AUTONOMY_FORM.acts }, { min: 1, ...AUTONOMY_LIMITS.acts });
  // The panel offers every session the form would send, listed on the page or not, and shows both limits.
  const panel = readFileSync(new URL("../web/src/TeamAutonomy.tsx", import.meta.url), "utf8");
  assert.match(panel, /\[\.\.\.sessions, \.\.\.form\[list\]\.filter\(\(s\) => !sessions\.includes\(s\)\)\]/);
  assert.match(panel, /value=\{form\.grace\}/);
  assert.match(panel, /value=\{form\.acts\}/);
  assert.ok(AUTONOMY_FORM.hours.min * 60 >= AUTONOMY_LIMITS.minutes.min);
});
