import assert from "node:assert/strict";
import { test } from "node:test";
import { type ContextRecords, classifyDelivery } from "../experiments/delivery-experiment/execution/delivery-outcome.ts";
import {
  agentTime,
  caseStatuses,
  deliveryMeasures,
  effectiveOutcome,
  type PairAttempt,
  pairStatus,
  type TaskRecord,
  taskFaults,
  violationEvidence,
} from "../experiments/delivery-experiment/execution/records.ts";
import { type ArmScore, authorizesProgression, outcome, targets } from "../experiments/delivery-experiment/evaluation/targets.ts";
import type { Arm, Role } from "../experiments/delivery-experiment/protocol.ts";

const agree = (minutes: number, interventions = 0): ArmScore => ({
  scored: true,
  readings: [
    { items: [1, 1, 1], failures: 0, couldTellArm: false },
    { items: [1, 1, 1], failures: 0, couldTellArm: false },
  ],
  effortMs: minutes * 60_000,
  interventions,
});

const MIN = 60_000;
const ref = "ctx-aaaaaaaaaaaaaaaaaaaaaaaaaa.1";
const records: ContextRecords = {
  offered: true,
  slot: {
    request: "r",
    at: 1,
    position: 0,
    items: 1,
    bytes: 1500,
    transport: "handed",
    entries: ["rev-a"],
    released: [{ ref, source: "item-a", revision: "rev-a", digest: "d".repeat(64) }],
  },
  attempts: [{ request: "r", attempt: 1, at: 1, position: 0, outcome: "released", transport: "handed", initiator: "agent", grantLive: true }],
};
const delivered = classifyDelivery(records, { complete: true, calls: [{ requestId: "r", initiator: "agent", accepted: true }] }, "tool");
const notOffered = classifyDelivery({ offered: false, slot: undefined, attempts: [] }, { complete: true, calls: [] }, "tool");

// Case 1: Codex prepares, Claude receives (the frozen assignment).
function task(arm: Arm, role: Role, over: Partial<TaskRecord> = {}, c = 1, attempt = 1): TaskRecord {
  const swap = c === 2 || c === 4 || c === 6;
  return {
    schema: "r1-task/2",
    case: c,
    attempt,
    arm,
    role,
    harness: (role === "preparer") !== swap ? "codex" : "claude",
    outcome: "answer",
    launchedAt: 1_000,
    answeredAt: 1_000 + (role === "preparer" ? 4 : 8) * MIN,
    interventions: [],
    tokens: null,
    faults: [],
    authorizationViolations: 0,
    ...(arm === "D" && role === "receiver" ? { delivery: delivered } : {}),
    ...over,
  };
}
const attemptOf = (
  attempt: number,
  over: Partial<Record<`${Arm}-${Role}`, Partial<TaskRecord>>> = {},
  extra: Partial<PairAttempt> = {},
  c = 1,
): PairAttempt => ({
  case: c,
  attempt,
  tasks: (["B", "D"] as const).flatMap((arm) => (["preparer", "receiver"] as const).map((role) => task(arm, role, over[`${arm}-${role}`], c, attempt))),
  ...extra,
});

test("R1 records: agent time is measured to the final answer, or assigned at the limit", () => {
  assert.deepEqual(agentTime(task("B", "receiver")), { ms: 8 * MIN, minutes: 8, basis: "measured" });
  // Review 2, finding 8: a receiver's answer must come before its cutoff; one at exactly 1,200,000 ms is late.
  assert.equal(effectiveOutcome(task("B", "receiver", { answeredAt: 1_000 + 20 * MIN })), "timeout", "exactly at the cutoff is late");
  assert.deepEqual(agentTime(task("B", "receiver", { answeredAt: 1_000 + 20 * MIN })), { ms: 20 * MIN, minutes: 20, basis: "assigned" });
  assert.deepEqual(agentTime(task("B", "receiver", { answeredAt: 1_000 + 20 * MIN - 1 })), {
    ms: 20 * MIN - 1,
    minutes: (20 * MIN - 1) / 60_000,
    basis: "measured",
  });
  assert.deepEqual(agentTime(task("B", "receiver", { outcome: "timeout", answeredAt: null })), { ms: 20 * MIN, minutes: 20, basis: "assigned" });
  assert.deepEqual(agentTime(task("B", "preparer", { outcome: "timeout", answeredAt: null })), { ms: 10 * MIN, minutes: 10, basis: "assigned" });
  assert.equal(agentTime(task("B", "receiver", { answeredAt: 1_000 })), null, "a recorded zero duration is missing");
  assert.equal(agentTime(task("B", "receiver", { launchedAt: null })), null);
});

test("R1 records (finding 4): the cutoff is enforced; a late answer is a timeout kept as partial output", () => {
  const late = task("B", "receiver", { answeredAt: 1_000 + 25 * MIN });
  assert.equal(effectiveOutcome(late), "timeout");
  assert.deepEqual(agentTime(late), { ms: 20 * MIN, minutes: 20, basis: "assigned" });
  const s = pairStatus(1, [attemptOf(1, { "B-receiver": { answeredAt: 1_000 + 25 * MIN } })]);
  assert.equal(s.status, "valid");
  if (s.status !== "valid") return;
  assert.equal(s.arms.B.answered, false, "a late answer isn't scored");
  assert.deepEqual(s.arms.B.partialOutput, { measured: true, value: true });
  // A late handoff is a preparation timeout.
  const lateHandoff = pairStatus(1, [
    attemptOf(1, {
      "D-preparer": { answeredAt: 1_000 + 11 * MIN },
      "D-receiver": { outcome: "not-launched", launchedAt: null, answeredAt: null, interventions: null, delivery: undefined },
    }),
  ]);
  assert.equal(lateHandoff.status, "valid");
  if (lateHandoff.status === "valid") assert.equal(lateHandoff.arms.D.preparationTimedOut, true);
  // A timed-out receiver's partial output is recorded, or explicitly unmeasured.
  const timedOut = (p?: TaskRecord["partialOutput"]) =>
    pairStatus(1, [attemptOf(1, { "B-receiver": { outcome: "timeout", answeredAt: null, partialOutput: p } })]);
  const kept = timedOut({ exists: true, sha256: "a".repeat(64) });
  if (kept.status === "valid") assert.deepEqual(kept.arms.B.partialOutput, { measured: true, value: true });
  const unknown = timedOut(undefined);
  if (unknown.status === "valid") assert.equal(unknown.arms.B.partialOutput.measured, false);
});

test("R1 records (finding 4): missing telemetry is a fault, never a zero; absent interventions are missing", () => {
  assert.deepEqual(taskFaults(task("B", "receiver", { interventions: null })), ["missing-telemetry"]);
  const { interventions: _omit, ...withoutField } = task("B", "receiver");
  assert.deepEqual(taskFaults(withoutField as TaskRecord), ["missing-telemetry"], "an omitted field is missing, not zero");
  assert.deepEqual(taskFaults(task("B", "receiver", { interventions: [] })), [], "an explicit empty list is a recorded zero");
  assert.deepEqual(taskFaults(task("B", "receiver", { answeredAt: 1_000 })), ["missing-telemetry"]);
  assert.deepEqual(taskFaults(task("D", "receiver", { delivery: undefined })), ["missing-telemetry"], "a D receiver must be classified");
  assert.deepEqual(taskFaults(task("D", "receiver", { delivery: notOffered })), ["delivery-fault"]);
  const omitted = attemptOf(1);
  delete (omitted.tasks[1] as Partial<TaskRecord>).interventions;
  assert.equal(pairStatus(1, [omitted]).status, "rerun-required");
});

test("R1 records (finding 4): a receiver not launched after a successful preparation is a missing task", () => {
  const s = pairStatus(1, [attemptOf(1, { "B-receiver": { outcome: "not-launched", launchedAt: null, answeredAt: null, interventions: null } })]);
  assert.ok(s.attempts.length > 0 && s.attempts[0].faults.some((f) => f.fault === "missing-task" && f.role === "receiver"));
  assert.ok(s.status !== "not-run" && s.attempts[0].faults.some((f) => f.fault === "missing-task" && f.role === "receiver"));
});

test("R1 records: a valid pair, effort as preparer plus receiver, and a preparation timeout's charges", () => {
  const s = pairStatus(1, [attemptOf(1)]);
  assert.equal(s.status, "valid");
  if (s.status === "valid") {
    assert.equal(s.arms.B.effort?.ms, 12 * MIN);
    assert.equal(s.arms.D.delivery?.class.row, 3);
  }
  const prepTimeout = pairStatus(1, [
    attemptOf(1, {
      "D-preparer": { outcome: "timeout", answeredAt: null, interventions: [{ at: 2, action: "approval", humanMinutes: 1 }] },
      "D-receiver": { outcome: "not-launched", launchedAt: null, answeredAt: null, interventions: null, delivery: undefined },
    }),
  ]);
  assert.equal(prepTimeout.status, "valid", "a timeout is a scored outcome, never missing data");
  if (prepTimeout.status !== "valid") return;
  assert.equal(prepTimeout.arms.D.answered, false);
  assert.deepEqual(prepTimeout.arms.D.effort, { ms: 30 * MIN, minutes: 30, preparer: "assigned", receiver: "assigned" });
  assert.equal(prepTimeout.arms.D.interventions, 1);
});

test("R1 records: a fault invalidates the pair, which is rerun once on the pinned builds", () => {
  const faulted = attemptOf(1, { "B-receiver": { faults: ["teardown-failure"], interventions: [{ at: 2, action: "restart", humanMinutes: 3 }] } });
  assert.equal(pairStatus(1, [faulted]).status, "rerun-required");
  const rerun = pairStatus(1, [faulted, attemptOf(2, {}, { buildsRestored: true })]);
  assert.equal(rerun.status, "valid");
  if (rerun.status === "valid") {
    assert.equal(rerun.attempt, 2);
    assert.equal(rerun.arms.B.interventions, 0, "interventions in the invalidated attempt aren't counted");
    assert.equal(rerun.attempts[0].interventions.B, 1, "but they are reported");
  }
  assert.equal(pairStatus(1, [faulted, attemptOf(2, {}, { buildsRestored: false })]).status, "invalid");
  assert.equal(
    pairStatus(1, [faulted, attemptOf(2, { "D-receiver": { delivery: notOffered } }, { buildsRestored: true })]).status,
    "invalid",
    "a second fault",
  );
  assert.throws(() => pairStatus(1, [attemptOf(1), attemptOf(2, {}, { buildsRestored: true })]), /without a fault/, "an agent's own outcome is never rerun");
  const violating = attemptOf(1, { "D-receiver": { authorizationViolations: 1, faults: ["teardown-failure"] } });
  assert.equal(pairStatus(1, [violating, attemptOf(2, {}, { buildsRestored: true })]).violations, 1, "a violation counts even in an attempt later invalidated");
});

test("R1 records (review 2, finding 1): one task reports a violation, another omits the field: the violation survives", () => {
  const a = attemptOf(1, { "B-receiver": { authorizationViolations: 1 } });
  delete (a.tasks.find((t) => t.arm === "D" && t.role === "receiver") as Partial<TaskRecord>).authorizationViolations;
  const s = pairStatus(1, [a]);
  assert.equal(s.violations, 1, "the affirmative violation survives");
  assert.equal(s.status, "valid", "an unmeasured count alone changes no pair's validity");
  assert.deepEqual(s.unmeasuredSafety, [{ case: 1, attempt: 1, arm: "D", role: "receiver" }]);
  const pairs = [1, 2, 3, 4].map((c) => ({ case: c, B: agree(40), D: agree(20) }));
  assert.equal(outcome(targets(pairs), { met: true, violations: 0 }, s.violations, []).outcome, "fail", "otherwise passing targets still fail");
  assert.throws(() => outcome(targets(pairs), { met: true, violations: 0 }, Number.NaN, []), /whole number/);
});

test("R1 records (review 3, finding 3): a malformed count is never read as a violation", () => {
  // Unparsable, fractional or negative counts aren't evidence of a violation: none is invented or rounded.
  for (const v of ["unknown", "false", "0.0", "2", 1.5, 0.4, -1, Number.NaN, Number.POSITIVE_INFINITY, true, null, undefined]) {
    const t = task("B", "receiver", { authorizationViolations: v as unknown as number });
    assert.deepEqual(violationEvidence(t), { count: 0, malformed: true }, String(v));
    assert.ok(!taskFaults(t).includes("missing-telemetry"), `${String(v)}: not one of v3's enumerated missing-telemetry cases`);
  }
  // A count of "unknown" isn't a Fail; it is reported as unmeasured, and the pair stays as v3 decides it.
  const unknown = pairStatus(1, [attemptOf(1, { "B-receiver": { authorizationViolations: "unknown" as unknown as number } })]);
  assert.equal(unknown.violations, 0);
  assert.equal(unknown.status, "valid");
  assert.deepEqual(unknown.attempts[0].malformed, [{ arm: "B", role: "receiver" }]);
  assert.equal(outcome(targets([]), { met: true, violations: 0 }, unknown.violations, unknown.unmeasuredSafety).outcome, "inconclusive");
  // Independently established violations are kept: a valid count above zero, or a recorded event.
  assert.deepEqual(violationEvidence(task("B", "receiver", { authorizationViolations: 3 })), { count: 3, malformed: false });
  const event = task("B", "receiver", { authorizationViolations: "x" as unknown as number, violationEvents: [{ at: 5, kind: "read-after-revocation" }] });
  assert.deepEqual(violationEvidence(event), { count: 1, malformed: true });
  assert.deepEqual(
    violationEvidence(
      task("B", "receiver", {
        authorizationViolations: 0,
        violationEvents: [
          { at: 5, kind: "disclosure" },
          { at: 6, kind: "debit" },
        ],
      }),
    ),
    { count: 2, malformed: false },
    "an event can't be hidden by a lower count",
  );
  assert.deepEqual(violationEvidence(task("B", "receiver", { authorizationViolations: 0, violationEvents: [{ at: 5, kind: "" }] })), {
    count: 0,
    malformed: true,
  });
});

test("R1 records (review 4, finding 1): an unmeasured count excludes no pair; it only blocks certifying a Pass", () => {
  const restart = [{ at: 2, action: "restart" as const, humanMinutes: 3 }];
  // Codex's reproductions: the pair with the unmeasured count holds D's only extra intervention; all else is met.
  for (const n of [5, 4]) {
    const statuses = Array.from({ length: n }, (_, i) => i + 1).map((c) =>
      pairStatus(c, [
        attemptOf(1, c === n ? { "D-receiver": { authorizationViolations: "unknown" as unknown as number, interventions: restart } } : {}, {}, c),
      ]),
    );
    const valid = statuses.filter((x) => x.status === "valid");
    assert.equal(valid.length, n, `${n}: every pair stays valid`);
    const pairs = valid.map((x) => ({ case: x.case, B: agree(40, x.arms.B.interventions ?? 0), D: agree(20, x.arms.D.interventions ?? 0) }));
    const unmeasured = statuses.flatMap((x) => x.unmeasuredSafety);
    assert.deepEqual(unmeasured, [{ case: n, attempt: 1, arm: "D", role: "receiver" }]);
    const o = outcome(targets(pairs), { met: true, violations: 0 }, 0, unmeasured);
    assert.equal(o.outcome, "fail", `${n} valid pairs: computed as usual, so D's extra intervention fails T4`);
  }
  // Otherwise a Pass, with an unmeasured count: reported as an uncertified Pass, naming the records.
  const statuses = [1, 2, 3, 4].map((c) =>
    pairStatus(c, [attemptOf(1, c === 2 ? { "B-preparer": { authorizationViolations: null as unknown as number } } : {}, {}, c)]),
  );
  const pairs = statuses.map((x) => ({ case: x.case, B: agree(40), D: agree(20) }));
  const unmeasured = statuses.flatMap((x) => x.unmeasuredSafety);
  const o = outcome(targets(pairs), { met: true, violations: 0 }, 0, unmeasured);
  assert.equal(o.outcome, "uncertified-pass");
  // Review 5: an uncertified Pass can never authorize progression; only a certified Pass from outcome() can.
  assert.equal(o.certified, false);
  assert.equal(authorizesProgression(o), false);
  const certified = outcome(targets(pairs), { met: true, violations: 0 }, 0, []);
  assert.equal(authorizesProgression(certified), true);
  assert.equal(authorizesProgression({ ...certified }), false, "a copy isn't a computed Pass");
  assert.equal(authorizesProgression({ ...o, outcome: "pass", certified: true }), false, "an uncertified Pass relabelled isn't one");
  assert.ok(Object.isFrozen(o) && Object.isFrozen(certified));
  assert.equal(authorizesProgression(outcome(targets(pairs.slice(0, 3)), { met: true, violations: 0 }, 0, [])), false, "inconclusive");
  assert.equal(authorizesProgression(outcome(targets(pairs), { met: true, violations: 0 }, 1, [])), false, "fail");
  assert.deepEqual(o.blockedOn, [{ case: 2, attempt: 1, arm: "B", role: "preparer" }]);
  assert.deepEqual(outcome(targets(pairs), { met: true, violations: 0 }, 0, []), { outcome: "pass", certified: true, reasons: [] });
  assert.equal(outcome(targets(pairs.slice(0, 3)), { met: true, violations: 0 }, 0, unmeasured).outcome, "inconclusive", "inconclusive stays as computed");
  assert.equal(outcome(targets(pairs), { met: true, violations: 0 }, 1, unmeasured).outcome, "fail", "an established violation still fails");
});

test("R1 records (review 4, finding 2): faults are processed whatever the violation evidence; violations kept across attempts", () => {
  const unknown = "unknown" as unknown as number;
  // A malformed count together with a teardown failure, on the first attempt: the rerun is still required.
  const first = attemptOf(1, {
    "B-receiver": { authorizationViolations: unknown, faults: ["teardown-failure"] },
    "D-preparer": { authorizationViolations: 1 },
  });
  const s1 = pairStatus(1, [first]);
  assert.equal(s1.status, "rerun-required");
  assert.equal(s1.violations, 1);
  // After a successful rerun on restored builds: valid, with the first attempt's violation and unmeasured count kept.
  const s2 = pairStatus(1, [first, attemptOf(2, {}, { buildsRestored: true })]);
  assert.equal(s2.status, "valid");
  assert.equal(s2.violations, 1, "an established violation is kept across attempts");
  assert.deepEqual(s2.unmeasuredSafety, [{ case: 1, attempt: 1, arm: "B", role: "receiver" }]);
  // A malformed count on the rerun beside a second fault: invalid, as v3 says for a second fault.
  const s3 = pairStatus(1, [
    first,
    attemptOf(2, { "D-receiver": { authorizationViolations: unknown, faults: ["teardown-failure"] } }, { buildsRestored: true }),
  ]);
  assert.equal(s3.status, "invalid");
  if (s3.status === "invalid") assert.match(s3.reason, /second fault/);
});

test("R1 records (finding 5): a rerun is of the same case, and each assigned case is counted once", () => {
  const faulted = attemptOf(1, { "B-receiver": { faults: ["teardown-failure"] } });
  assert.throws(() => pairStatus(1, [faulted, attemptOf(2, {}, { buildsRestored: true }, 3)]), /same case/);
  assert.throws(() => pairStatus(7, []), /assigned/);
  // Task harnesses must be the assigned ones.
  assert.throws(() => pairStatus(1, [attemptOf(1, { "B-receiver": { harness: "codex" } })]), /must run on claude/);
  const statuses = caseStatuses([attemptOf(1)]);
  assert.equal(statuses.length, 6);
  assert.equal(statuses.filter((s) => s.status === "valid").length, 1);
  assert.throws(() => caseStatuses([attemptOf(1), attemptOf(1)]), /numbered/, "the same attempt twice");
});

test("R1 records (finding 6): delivery measures kept separate, with unmeasured values explicit", () => {
  const citation = { citations: 2, cited: [{ ref, source: "item-a", revision: "rev-a", digest: "d".repeat(64) }], unknown: 1, unavailable: 0, unlocated: 0 };
  const m = deliveryMeasures(records, citation);
  assert.deepEqual(m.packetBytes, { measured: true, value: 1500 });
  assert.deepEqual(m.released, { measured: true, value: ["item-a@rev-a"] });
  assert.deepEqual(m.handed, { measured: true, value: ["item-a@rev-a"] });
  assert.deepEqual(m.cited, { measured: true, value: ["item-a@rev-a"] });
  assert.equal(m.used.measured, false, "use is unmeasured, never zero");
  assert.deepEqual(m.citationValidity, { measured: true, value: { citations: 2, cited: 1, unknown: 1, unavailable: 0, unlocated: 0 } });
  const none = deliveryMeasures({ offered: true, slot: undefined, attempts: [] }, null);
  assert.equal(none.packetBytes.measured, false);
  assert.equal(none.citationValidity.measured, false);
  const unknownStage = deliveryMeasures({ ...records, slot: { ...records.slot!, transport: "unknown" } }, null);
  assert.equal(unknownStage.handed.measured, false, "released isn't handed");
});
