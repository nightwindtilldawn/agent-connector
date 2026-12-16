import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { studyDeadlineMs, studyExpectedAnswer } from "../experiments/codex-qualification/study-tools.ts";
import { studyWire } from "../experiments/codex-qualification/study-wire.ts";
import { dispatchSlot } from "../experiments/shared-memory-p0/codex-execution.ts";
import { practiceReader, preparePractice, replayPractice, type NativeResult } from "../experiments/shared-memory-p0/codex-rehearsal.ts";
import type { CodexObservation } from "../experiments/shared-memory-p0/codex-collector.ts";
import { trialDigest } from "../experiments/shared-memory-p0/trial.ts";

const batch = preparePractice("practice", trialDigest("fake build"), trialDigest("code"), "public seed");
function record(i: number) {
  const issued = { unit: randomUUID(), enrollment: randomUUID(), startedAt: 0 };
  const { unit, enrollment } = issued;
  const { request } = dispatchSlot(batch, i, unit, enrollment);
  const { calls, lookupDigest } = studyWire(request);
  const threadId = randomUUID(),
    turnId = randomUUID();
  const route = { unit, enrollment, sessionDigest: trialDigest(threadId), workspaceDigest: trialDigest(randomUUID()) };
  const observations: CodexObservation[] = [
    { type: "dispatch", atMs: 0 },
    { type: "launch", atMs: 100, threadId, turnId, route },
  ];
  if (request.frame) observations.push({ type: "received", atMs: 150, frame: request.frame });
  const answer = studyExpectedAnswer(request.sources);
  const item = { id: "m", type: "agentMessage", text: answer };
  const notify = (atMs: number, method: string, extra: object) =>
    observations.push({ type: "notification", method, atMs, params: { threadId, turnId, ...extra } });
  for (let j = 0; j <= calls.length; j++) {
    const time = 200 + j * 100;
    observations.push({ type: "response", atMs: time, totalTokens: 15 });
    if (j < calls.length) observations.push({ type: "call", atMs: time + 10, purpose: "new", ...calls[j] });
    else notify(time + 10, "item/completed", { item });
    notify(time + 20, "thread/tokenUsage/updated", { tokenUsage: { total: { totalTokens: 15 * (j + 1) }, last: { totalTokens: 15 } } });
  }
  notify(600, "turn/completed", { turn: { status: "completed", id: turnId, items: [item] } });
  const { version, executableDigest, toolsDigest, settingsDigest } = batch.input.runtime;
  const result: NativeResult = {
    observations,
    version,
    sha256: executableDigest,
    answer,
    lookupDigest,
    toolsDigest,
    settingsDigest,
    modelRequests: calls.length + 1,
  };
  return { issued, result };
}

test("complete public rehearsal binds every observed action, including an irrelevant automatic packet", () => {
  const rows = batch.plan.schedule.map((_, i) => record(i));
  const report = replayPractice(batch, JSON.parse(JSON.stringify(rows)));
  assert.equal(report.assignments, 36);
  assert.equal(report.distinctSessions, 36);
  assert.equal(report.tools, 105);
  assert.equal(report.fixtureTokens, 2115);
  assert.deepEqual(report.coverage, [0, 10, 10]);
  assert.equal(report.counts[2].packets.received, 11);
  assert.equal(report.formal, false);
  assert.ok(!("verdict" in report));
  assert.throws(() => replayPractice(batch, rows.slice(1)), /incomplete/);
  const first = rows[0].result.observations.find((e) => e.type === "launch")!;
  const second = rows[1].result.observations.find((e) => e.type === "launch")!;
  second.route.workspaceDigest = first.route.workspaceDigest;
  assert.throws(() => replayPractice(batch, rows), /reused assignment/);
});

test("the native deadline excludes its boundary at acquisition and throughout full replay", () => {
  assert.equal(studyDeadlineMs, 60_000);
  const { issued, result } = record(0);
  const terminal = result.observations.at(-1)!;
  terminal.atMs = 59_999;
  assert.equal(practiceReader(batch)(0, issued, result).receipt.observation.elapsedMs, 59_999);
  for (const elapsed of [60_000, 60_001, 900_000]) {
    terminal.atMs = elapsed;
    assert.throws(() => practiceReader(batch)(0, issued, result), /resource mismatch/);
  }

  const rows = batch.plan.schedule.map((_, i) => record(i));
  const shifted = rows.at(-1)!;
  // The clock origin is independent of the measured duration. Delay launch and
  // every subsequent event without changing the receiver's own work interval.
  const start = 1_000_000;
  shifted.issued.startedAt = start;
  const events = shifted.result.observations;
  const delay = 59_999 - events.at(-1)!.atMs;
  for (const e of events) e.atMs += start + (e.type === "dispatch" ? 0 : delay);
  assert.equal(replayPractice(batch, rows).assignments, 36);
  for (const e of events) if (e.type !== "dispatch") e.atMs++;
  assert.throws(() => replayPractice(batch, rows), /resource mismatch/);
});

test("generated acquisition rejects script, clock, answer, identity and projection drift before advancing", () => {
  const { issued, result } = record(0);
  const reject = (alter: (r: NativeResult) => void) => {
    const copy = structuredClone(result);
    alter(copy);
    assert.throws(() => practiceReader(batch)(0, issued, copy));
  };
  for (const field of ["version", "sha256", "answer", "lookupDigest", "settingsDigest", "toolsDigest"] as const)
    reject((r) => {
      r[field] += "x";
    });
  reject((r) => {
    r.modelRequests++;
  });
  reject((r) => {
    r.observations[0].atMs++;
  });
  reject((r) => {
    r.observations.find((e) => e.type === "call")!.investigationDigest = trialDigest("other");
  });
  reject((r) => {
    r.observations.find((e) => e.type === "launch")!.route.unit = randomUUID();
  });
  reject((r) => {
    r.observations.find((e) => e.type === "response")!.totalTokens++;
  });
  const read = practiceReader(batch);
  assert.throws(() => read(1, issued, result), /unexpected assignment/);
  read(0, issued, result);
  assert.throws(() => read(0, issued, result), /unexpected assignment/);
});
