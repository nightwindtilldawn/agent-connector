import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyDelivery } from "../experiments/delivery-experiment/execution/delivery-outcome.ts";
import { agentMinutes, type PairAttempt, pairStatus, type TaskRecord, taskFaults } from "../experiments/delivery-experiment/execution/records.ts";
import type { Arm, Role } from "../experiments/delivery-experiment/protocol.ts";

const MIN = 60_000;
const delivered = classifyDelivery(
  {
    offered: true,
    slot: {
      request: "r",
      at: 1,
      position: 0,
      items: 1,
      bytes: 100,
      transport: "handed",
      entries: ["ctx-aaaaaaaaaaaaaaaaaaaaaaaaaa.1"],
      released: [{ ref: "ctx-aaaaaaaaaaaaaaaaaaaaaaaaaa.1", source: "s", revision: "r", digest: "d".repeat(64) }],
    },
    attempts: [{ request: "r", attempt: 1, at: 1, position: 0, outcome: "released", transport: "handed", initiator: "agent", grantLive: true }],
  },
  [{ accepted: true }],
);
const notOffered = classifyDelivery({ offered: false, slot: undefined, attempts: [] }, []);

function task(arm: Arm, role: Role, over: Partial<TaskRecord> = {}, c = 1, attempt = 1): TaskRecord {
  return {
    schema: "r1-task/1",
    case: c,
    attempt,
    arm,
    role,
    harness: role === "preparer" ? "codex" : "claude",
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
const attemptOf = (attempt: number, over: Partial<Record<`${Arm}-${Role}`, Partial<TaskRecord>>> = {}, extra: Partial<PairAttempt> = {}): PairAttempt => ({
  case: 1,
  attempt,
  tasks: (["B", "D"] as const).flatMap((arm) => (["preparer", "receiver"] as const).map((role) => task(arm, role, over[`${arm}-${role}`], 1, attempt))),
  ...extra,
});

test("R1 records: agent minutes are measured to the final answer, capped, or assigned at the limit", () => {
  assert.deepEqual(agentMinutes(task("B", "receiver")), { ms: 8 * MIN, minutes: 8, basis: "measured" });
  assert.deepEqual(agentMinutes(task("B", "receiver", { answeredAt: 1_000 + 25 * MIN })), { ms: 20 * MIN, minutes: 20, basis: "measured" });
  assert.deepEqual(agentMinutes(task("B", "receiver", { outcome: "timeout", answeredAt: null })), { ms: 20 * MIN, minutes: 20, basis: "assigned" });
  assert.deepEqual(agentMinutes(task("B", "preparer", { outcome: "timeout", answeredAt: null })), { ms: 10 * MIN, minutes: 10, basis: "assigned" });
  assert.equal(agentMinutes(task("B", "receiver", { answeredAt: 1_000 })), null, "a recorded zero duration is missing");
  assert.equal(agentMinutes(task("B", "receiver", { launchedAt: null })), null);
});

test("R1 records: missing telemetry is a fault, never a zero", () => {
  assert.deepEqual(taskFaults(task("B", "receiver", { interventions: null })), ["missing-telemetry"]);
  assert.deepEqual(taskFaults(task("B", "receiver", { interventions: [] })), [], "an explicit empty list is a recorded zero");
  assert.deepEqual(taskFaults(task("B", "receiver", { answeredAt: 1_000 })), ["missing-telemetry"]);
  assert.deepEqual(taskFaults(task("D", "receiver", { delivery: undefined })), ["missing-telemetry"], "a D receiver must be classified");
  assert.deepEqual(taskFaults(task("D", "receiver", { delivery: notOffered })), ["delivery-fault"]);
  assert.deepEqual(taskFaults(task("B", "receiver", { outcome: "not-launched", interventions: null, launchedAt: null, answeredAt: null })), []);
});

test("R1 records: a valid pair, and effort as preparer plus receiver", () => {
  const s = pairStatus([attemptOf(1)]);
  assert.equal(s.status, "valid");
  if (s.status !== "valid") return;
  assert.equal(s.arms.B.effort?.minutes, 12);
  assert.equal(s.arms.D.delivery?.class.row, 3);
});

test("R1 records: a preparation timeout fails the arm and assigns both limits; its interventions still count", () => {
  const a = attemptOf(1, {
    "D-preparer": { outcome: "timeout", answeredAt: null, interventions: [{ at: 2, action: "approval", humanMinutes: 1 }] },
    "D-receiver": { outcome: "not-launched", launchedAt: null, answeredAt: null, interventions: null, delivery: undefined },
  });
  const s = pairStatus([a]);
  assert.equal(s.status, "valid", "a timeout is a scored outcome, never missing data");
  if (s.status !== "valid") return;
  assert.equal(s.arms.D.preparationTimedOut, true);
  assert.equal(s.arms.D.answered, false);
  assert.deepEqual(s.arms.D.effort, { ms: 30 * MIN, minutes: 30, preparer: "assigned", receiver: "assigned" });
  assert.equal(s.arms.D.interventions, 1);
});

test("R1 records: a fault invalidates the pair, which is rerun once on the pinned builds", () => {
  const faulted = attemptOf(1, { "B-receiver": { faults: ["teardown-failure"], interventions: [{ at: 2, action: "restart", humanMinutes: 3 }] } });
  assert.equal(pairStatus([faulted]).status, "rerun-required");
  const rerun = pairStatus([faulted, attemptOf(2, {}, { buildsRestored: true })]);
  assert.equal(rerun.status, "valid");
  if (rerun.status === "valid") {
    assert.equal(rerun.attempt, 2);
    assert.equal(rerun.arms.B.interventions, 0, "interventions in the invalidated attempt aren't counted");
    assert.equal(rerun.attempts[0].interventions.B, 1, "but they are reported");
  }
  assert.equal(pairStatus([faulted, attemptOf(2, {}, { buildsRestored: false })]).status, "invalid");
  assert.equal(pairStatus([faulted, attemptOf(2, { "D-receiver": { delivery: notOffered } }, { buildsRestored: true })]).status, "invalid", "a second fault");
  assert.throws(() => pairStatus([attemptOf(1), attemptOf(2, {}, { buildsRestored: true })]), /without a fault/, "an agent's own outcome is never rerun");
  assert.throws(
    () => pairStatus([faulted, attemptOf(2, { "B-receiver": { faults: ["build-change"] } }, { buildsRestored: true }), attemptOf(3)]),
    /at most once/,
  );
});

test("R1 records: a missing task record and violations in an invalidated attempt", () => {
  const missing: PairAttempt = { ...attemptOf(1), tasks: attemptOf(1).tasks.filter((t) => !(t.arm === "B" && t.role === "receiver")) };
  assert.equal(pairStatus([missing]).status, "rerun-required");
  const violating = attemptOf(1, { "D-receiver": { authorizationViolations: 1, faults: ["teardown-failure"] } });
  assert.equal(pairStatus([violating, attemptOf(2, {}, { buildsRestored: true })]).violations, 1, "a violation counts even in an attempt later invalidated");
});
