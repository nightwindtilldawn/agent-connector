import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { type CodexAcquisition, verifyCodexAcquisition } from "../experiments/shared-memory-p0/codex-acquisition.ts";
import { dispatchSlot } from "../experiments/shared-memory-p0/codex-execution.ts";
import { type CodexTrace, measureCodexAssignment } from "../experiments/shared-memory-p0/codex-measure.ts";
import { preparePractice } from "../experiments/shared-memory-p0/codex-rehearsal.ts";
import { trialDigest } from "../experiments/shared-memory-p0/trial.ts";

const batch = preparePractice("fixture", trialDigest("binary"), trialDigest("code"), "acquisition");
const { plan } = batch;
const index = plan.schedule.findIndex((s) => s.arm === "D" && s.caseId === "harbor");
const { blindId, caseId } = plan.schedule[index];
const configDigest = plan.options.configDigest;
const receiverDigest = plan.cases.find((c) => c.id === caseId)!.receiverDigest;
const lookupDigest = batch.parity.find((c) => c.id === caseId)!.lookupDigest;
const route = {
  unit: "00000000-0000-4000-8000-000000000001",
  enrollment: "00000000-0000-4000-8000-000000000002",
  sessionDigest: trialDigest("session"),
  workspaceDigest: trialDigest("workspace"),
};
const frame = dispatchSlot(batch, index, route.unit, route.enrollment).request.frame!;
const first = { callId: "z", investigationDigest: trialDigest("z"), purpose: "new" } as const;
const second = { callId: "a", investigationDigest: trialDigest("a"), purpose: "new" } as const;
const trace: CodexTrace = {
  blindId,
  configDigest,
  receiverDigest,
  lookupDigest,
  maskedDigest: trialDigest("masked"),
  humanMs: 0,
  selectionMs: 0,
  backgroundMs: 0,
  corrections: 0,
  covered: true,
  falseConflict: false,
  feeMicros: 0,
  events: [
    { type: "dispatch", atMs: 100 },
    { type: "launch", atMs: 110, route },
    { type: "received", atMs: 115, frame },
    { type: "call", atMs: 120, ...first },
    { type: "action", atMs: 125, totalTokens: 15 },
    { type: "call", atMs: 130, ...second },
    { type: "retry", atMs: 131, callId: first.callId },
    { type: "usage", atMs: 145, totalTokens: 20 },
    { type: "action", atMs: 160, totalTokens: 42 },
    { type: "terminal", atMs: 175, cause: "finished", totalTokens: 52 },
  ],
};
const record: CodexAcquisition = {
  blindId,
  configDigest,
  receiverDigest,
  lookupDigest,
  planDigest: plan.digest,
  dispatchAtMs: 100,
  launch: { atMs: 110, route },
  delivery: { atMs: 115, packet: "received", frameDigest: createHash("sha256").update(frame).digest("hex"), packetBytes: Buffer.byteLength(frame) },
  // Completion order differs from issue order.
  calls: [
    { ...second, attempts: [{ atMs: 130, closedAtMs: 135, outcome: "denied", proofDigest: trialDigest("a1") }] },
    {
      ...first,
      attempts: [
        { atMs: 120, closedAtMs: 130, outcome: "retry", proofDigest: trialDigest("z1") },
        { atMs: 131, closedAtMs: 149, outcome: "answered", proofDigest: trialDigest("z2") },
      ],
    },
  ],
  actions: [
    { atMs: 125, totalTokens: 15, tools: 1 },
    { atMs: 160, totalTokens: 42, tools: 2 },
  ],
  terminal: { atMs: 175, totalTokens: 52, tools: 2, cause: "finished" },
  fee: { micros: 0, proofDigest: trialDigest("fee") },
};
const check = (e: CodexAcquisition, t = trace, anchor = trialDigest(e)) => verifyCodexAcquisition(plan, plan.digest, index, t, e, anchor);

test("independent multi-action replay binds exact drop, route, retry, cumulative meter and closure", () => {
  const exact = measureCodexAssignment(plan, plan.digest, index, trace);
  assert.deepEqual(check(JSON.parse(JSON.stringify(record))), exact);
  assert.deepEqual(check({ ...record, calls: record.calls.toReversed() }), exact);
  assert.deepEqual(exact.actionPoints, [
    { elapsedMs: 25, tokens: 15, tools: 1 },
    { elapsedMs: 60, tokens: 42, tools: 2 },
  ]);
  assert.equal(exact.observation.tokens, 52);
  assert.equal(exact.observation.tools, 2);
  assert.throws(() => check(record, trace, trialDigest("different")), /unretained/);
  assert.throws(() => verifyCodexAcquisition(plan, trialDigest("other"), index, trace, record, trialDigest(record)));
});

test("independently retained drift in binding, frame or starting point fails reconciliation", () => {
  for (const key of ["blindId", "planDigest", "receiverDigest", "lookupDigest", "configDigest"] as const)
    assert.throws(() => check({ ...record, [key]: trialDigest("other") }));
  for (const launch of [null, { atMs: 111, route }, { atMs: 110, route: { ...route, sessionDigest: trialDigest("other") } }])
    assert.throws(() => check({ ...record, launch }));
  assert.throws(() => check({ ...record, dispatchAtMs: 99 }));
  for (const mismatch of [{ atMs: null }, { packet: "empty" as const }, { frameDigest: trialDigest("wrong") }, { packetBytes: frame.length }])
    assert.throws(() => check({ ...record, delivery: { ...record.delivery, ...mismatch } }));
});

test("every attempt needs a distinct closure at or after issuance and before any retry or terminal", () => {
  const [a, z] = record.calls;
  const [before, after] = z.attempts;
  for (const calls of [
    [a],
    [a, a],
    [a, { ...z, attempts: [before] }],
    [a, { ...z, investigationDigest: a.investigationDigest }],
    [a, { ...z, attempts: [after, before] }],
    [a, { ...z, attempts: [{ ...before, outcome: "answered" as const }, after] }],
    [a, { ...z, attempts: [{ ...before, closedAtMs: 132 }, after] }],
    [a, { ...z, attempts: [before, { ...after, outcome: "retry" as const }] }],
  ])
    assert.throws(() => check({ ...record, calls }));
  for (const delta of [
    { atMs: 132 },
    { closedAtMs: 130 },
    { closedAtMs: 176 },
    { proofDigest: "" },
    { proofDigest: before.proofDigest },
    { proofDigest: a.attempts[0].proofDigest },
    { proofDigest: trialDigest("fee") },
  ])
    assert.throws(() => check({ ...record, calls: [a, { ...z, attempts: [before, { ...after, ...delta }] }] }));
});

test("final and intermediate action meters cannot be replaced by partial usage samples", () => {
  const [a, b] = record.actions;
  for (const actions of [[a], [b, a], [a, { ...b, atMs: 145 }], [a, { ...b, totalTokens: 20 }], [{ ...a, tools: 2 }, b]])
    assert.throws(() => check({ ...record, actions }));
  for (const delta of [{ atMs: 160 }, { totalTokens: 42 }, { tools: 3 }, { cause: "cancelled" as const }])
    assert.throws(() => check({ ...record, terminal: { ...record.terminal, ...delta } }));
  const missing = structuredClone(record);
  Reflect.deleteProperty(missing, "terminal");
  assert.throws(() => check(missing));
});

test("a non-launch requires explicit missed delivery and final zero meter, unknown fees stay unknown", () => {
  const failed: CodexTrace = {
    ...trace,
    feeMicros: null,
    covered: false,
    events: [
      { type: "dispatch", atMs: 100 },
      { type: "miss", atMs: 112, status: "refused" },
      { type: "terminal", atMs: 120, totalTokens: 0, cause: "non-launch" },
    ],
  };
  const missing: CodexAcquisition = {
    ...record,
    launch: null,
    delivery: { atMs: 112, packet: "refused", packetBytes: 0, frameDigest: null },
    calls: [],
    actions: [],
    terminal: { atMs: 120, totalTokens: 0, tools: 0, cause: "non-launch" },
    fee: { micros: null, proofDigest: null },
  };
  assert.equal(check(missing, failed).observation.feeMicros, null);
  Reflect.deleteProperty(failed, "feeMicros");
  assert.equal(check(missing, failed).observation.feeMicros, null);
  assert.throws(() => check({ ...missing, fee: record.fee }, failed));
  assert.throws(() => check({ ...missing, delivery: { ...missing.delivery, packet: "not-delivered" } }, failed));
  assert.throws(() => check({ ...record, fee: missing.fee }));
  assert.throws(() => check({ ...record, fee: { micros: 0, proofDigest: "" } }));
  assert.equal(check({ ...record, fee: { micros: 12, proofDigest: trialDigest("nonzero") } }, { ...trace, feeMicros: 12 }).observation.feeMicros, 12);
});
