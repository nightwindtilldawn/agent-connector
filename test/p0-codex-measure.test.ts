import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { type CodexTrace, measureCodexAssignment } from "../experiments/shared-memory-p0/codex-measure.ts";
import { freezeTrial, trialDigest } from "../experiments/shared-memory-p0/trial.ts";
import { contextText } from "../src/tool-text.ts";

const kinds = ["easy", "buried", "missing", "failure", "dispute", "distractor"] as const;
const plan = freezeTrial(
  Array.from({ length: 12 }, (_, i) => ({
    id: String(i),
    kind: kinds[i % 6],
    risk: true,
    useful: true,
    rubricDigest: trialDigest("rubric"),
    handDigest: trialDigest(["nominated"]),
    receiverDigest: trialDigest(i),
  })),
  { seed: "generated", client: "codex", configDigest: trialDigest("runtime"), tokenLimit: 1000, toolLimit: 10, humanMsLimit: 100, feeMicrosLimit: 0 },
);
const route = {
  unit: "00000000-0000-4000-8000-000000000001",
  enrollment: "00000000-0000-4000-8000-000000000002",
  sessionDigest: trialDigest("session"),
  workspaceDigest: trialDigest("workspace"),
};
const render = (entries: unknown[]) => contextText({ schema: "synthetic-p0/1", authorizedEnrollment: route.enrollment, entries, unresolved: [] }, "push");
const frame = render([{ quote: "天氣確認 🌧️" }]);
type Event = CodexTrace["events"][number];
const launch = { type: "launch", atMs: 140, route } as const;
const received = { type: "received", atMs: 150, frame } as const;
const call = { type: "call", atMs: 170, callId: "call-secret", investigationDigest: trialDigest("source"), purpose: "new" } as const;
const finished = { type: "terminal", cause: "finished", atMs: 200, totalTokens: 40 } as const;
const miss = { type: "miss", status: "not-delivered", atMs: 150 } as const;
function fixture(arm: "A" | "D" | "H" = "D") {
  const index = plan.schedule.findIndex((x) => x.arm === arm);
  const { blindId, caseId } = plan.schedule[index];
  const trace: CodexTrace = {
    blindId,
    receiverDigest: plan.cases.find((c) => c.id === caseId)!.receiverDigest,
    configDigest: plan.options.configDigest,
    lookupDigest: trialDigest("lookup"),
    maskedDigest: trialDigest("masked"),
    events: [],
    humanMs: 2,
    backgroundMs: 3,
    selectionMs: arm === "H" ? 10 : 0,
    corrections: 0,
    covered: false,
    falseConflict: false,
  };
  function run(...events: Event[]) {
    trace.events = [{ type: "dispatch", atMs: 100 }, ...events];
    return measureCodexAssignment(plan, plan.digest, index, trace);
  }
  return { index, trace, run };
}

test("measurement preserves exact received bytes, scheduled identity and a commitment without frame text", () => {
  const { index, trace, run } = fixture();
  trace.covered = true;
  const usage = { type: "usage", atMs: 155, totalTokens: 30 } as const;
  const receipt = run(
    launch,
    received,
    usage,
    usage,
    call,
    { type: "retry", atMs: 171, callId: call.callId },
    { ...call, atMs: 172, callId: "second", purpose: "verify" },
    { ...call, atMs: 173, callId: "third", purpose: "repeat" },
    finished,
  );
  const o = receipt.observation;
  assert.equal(receipt.traceDigest, trialDigest({ retainedPlan: plan.digest, index, trace }));
  assert.equal(receipt.frameDigest, createHash("sha256").update(frame, "utf8").digest("hex"));
  assert.equal(o.blindId, plan.schedule[index].blindId);
  assert.equal(o.receiverDigest, trace.receiverDigest);
  assert.equal(o.packetBytes, Buffer.byteLength(frame));
  assert.ok(o.packetBytes > frame.length);
  assert.deepEqual([o.packet, o.covered, o.elapsedMs, o.tokens, o.tools, o.repeatedInvestigations], ["received", true, 100, 40, 3, 1]);
  assert.doesNotMatch(JSON.stringify(receipt), /天氣|call-secret/);
  const withoutRetry = run(
    launch,
    received,
    usage,
    usage,
    call,
    { ...call, atMs: 172, callId: "second", purpose: "verify" },
    { ...call, atMs: 173, callId: "third", purpose: "repeat" },
    finished,
  );
  assert.deepEqual(receipt.observation, withoutRetry.observation);
  assert.notEqual(receipt.traceDigest, withoutRetry.traceDigest);
});

test("retain actual costs for interruptions, prelaunch failures, and missing fees", () => {
  const { trace, run } = fixture();
  const stopped = { ...finished, cause: "cancelled", totalTokens: 0 } as const;
  const nonlaunch = run(miss, stopped);
  assert.equal(nonlaunch.route, null);
  assert.equal(nonlaunch.observation.feeMicros, null);
  assert.equal(nonlaunch.observation.outcome, "not-started");
  assert.equal(nonlaunch.observation.elapsedMs, 100);
  for (const fee of [null, 0, 17]) {
    trace.feeMicros = fee;
    const partial = run(launch, miss, stopped);
    assert.equal(partial.observation.feeMicros, fee);
    assert.equal(partial.terminal, "cancelled");
    assert.equal(partial.observation.outcome, "timeout");
    assert.equal(partial.observation.elapsedMs, 100);
    assert.equal(partial.frameDigest, null);
    assert.equal(partial.observation.packetBytes, 0);
  }
  const deadline = run(launch, miss, { ...stopped, cause: "deadline", atMs: 100 + plan.capMs });
  assert.equal(deadline.observation.elapsedMs, plan.capMs);
  assert.throws(() => run(launch, miss, { ...stopped, cause: "deadline" }));
  assert.throws(() => run(miss, finished));
  assert.throws(() => run(miss, { ...finished, cause: "non-launch" }));
  assert.throws(() => run(launch, miss, { ...stopped, cause: "non-launch" }));
  trace.feeMicros = -1;
  assert.throws(() => run(launch, miss, stopped));
});

test("delivery requires a single observed initial frame in the right arm", () => {
  const a = fixture("A");
  assert.equal(a.run(launch, finished).observation.packet, "baseline");
  assert.throws(() => a.run(launch, received, finished));
  const { run } = fixture("H");
  const empty = run(launch, { ...received, frame: render([]) }, finished);
  assert.equal(empty.observation.packet, "empty");
  assert.equal(empty.observation.selectionMs, 10);
  assert.ok(empty.observation.packetBytes > 0);
  assert.throws(() => run(launch, finished));
  assert.throws(() => run(launch, received, miss, finished));
  assert.throws(() => run(received, finished));
  assert.throws(() => run(launch, { ...received, frame: "private" }, finished), /invalid pushed frame/);
  assert.throws(() => run(launch, { ...received, frame: frame.replace(route.enrollment, route.unit) }, finished));
});

test("missing readings, drift, duplicate calls and non-persistent metadata cannot justify a receipt", () => {
  const { index, trace, run } = fixture();
  for (const invalid of [
    [launch, received, call, call, finished],
    [launch, received, { ...call, purpose: "repeat" }, finished],
    [launch, received, call, { ...call, callId: "next" }, finished],
    [launch, received, { type: "retry", atMs: 171, callId: "absent" }, finished],
    [launch, received, { type: "usage", totalTokens: 41, atMs: 151 }, finished],
    [launch, received, finished, finished],
    [launch, received, { ...finished, atMs: 110 }],
    [launch, received],
  ] satisfies Event[][])
    assert.throws(() => run(...invalid));
  run(launch, received, finished);
  assert.throws(() => measureCodexAssignment(plan, trialDigest("changed"), index, trace));
  assert.throws(() => measureCodexAssignment(plan, plan.digest, index + 1, trace));
  assert.throws(() => run({ ...launch, route: { ...route, extra: "private" } as typeof route }, received, finished));
  Object.defineProperty(trace, "feeMicros", { value: 0, enumerable: false });
  assert.equal(run(launch, received, finished).observation.feeMicros, null);
  const hidden = Object.defineProperty({ ...finished }, "totalTokens", { enumerable: false });
  assert.throws(() => run(launch, received, hidden));
  const named = Object.assign([...trace.events], { extra: 1 });
  assert.throws(() => measureCodexAssignment(plan, plan.digest, index, { ...trace, events: named }));
});
