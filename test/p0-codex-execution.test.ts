import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { assertDistinctRoutes, type Dispatch, dispatchSlot, prepareExecution, runSchedule } from "../experiments/shared-memory-p0/codex-execution.ts";
import { readStudyJournal } from "../experiments/shared-memory-p0/codex-journal.ts";
import { practiceStudy } from "../experiments/shared-memory-p0/codex-practice.ts";
import { trialDigest } from "../experiments/shared-memory-p0/trial.ts";

const runtime = {
  version: "synthetic",
  executableDigest: trialDigest("fixture"),
  model: "simulated",
  reasoning: "fixture",
  toolsDigest: trialDigest("tools"),
  codeDigest: trialDigest("controller"),
  settingsDigest: trialDigest("policy"),
};
const { input } = practiceStudy(runtime, "scheduler");
const batch = prepareExecution(input);
const { plan } = batch;
const commitments = { plan: plan.digest, execution: batch.digest };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ac-practice-exec-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "attempt");
  const abort = new AbortController();
  const received: Dispatch[] = [];
  const failures: unknown[] = [];
  const hooks = {
    async receive(request: Dispatch) {
      received.push(request);
      return { calls: 1, output: "private synthetic response" };
    },
    validate(i: number, issued: Pick<Dispatch, "unit" | "enrollment" | "startedAt">, result: { calls: number }) {
      const { unit, enrollment, startedAt } = issued;
      const { signal, startedAt: observedStart, ...request } = received[i];
      assert.equal(signal.aborted, false);
      assert.equal(observedStart, startedAt);
      assert.deepEqual(request, dispatchSlot(batch, i, unit, enrollment).request);
      return { unit, enrollment, calls: result.calls, assignment: trialDigest(request) };
    },
    failure(error: unknown, returned?: { calls: number }) {
      failures.push(error);
      return returned ? { calls: returned.calls } : null;
    },
  };
  const run = () => runSchedule(input, commitments, path, abort.signal, hooks);
  const read = (seal?: string) => readStudyJournal(path, plan, commitments.plan, seal);
  return { abort, path, run, read, received, failures, hooks };
}

test("changed runtime, source projection or parity commitment stops before creating a journal or calling the receiver", async (t) => {
  const { path, abort, hooks, received } = fixture(t);
  const changed = structuredClone(input);
  changed.runtime.settingsDigest = trialDigest("changed");
  const projection = structuredClone(input);
  projection.cases[0].sources.rows[0].observedAt--;
  for (const study of [changed, projection]) await assert.rejects(runSchedule(study, commitments, path, abort.signal, hooks), /preflight changed/);
  for (const retained of [
    { ...commitments, plan: trialDigest("other") },
    { ...commitments, execution: trialDigest("other") },
  ]) {
    await assert.rejects(runSchedule(input, retained, path, abort.signal, hooks), /preflight changed/);
  }
  assert.equal(existsSync(path), false);
  assert.equal(received.length, 0);
});

test("cancellation before dispatch retains every uncompleted slot and cannot resume", async (t) => {
  const { abort, run, read, received, failures } = fixture(t);
  abort.abort(new Error("stop"));
  await assert.rejects(run(), /stop/);
  assert.deepEqual(failures, [abort.signal.reason]);
  assert.deepEqual(read(), { state: "interrupted", active: null, remaining: 36, finished: [], detail: { cancelled: true, observed: null } });
  await assert.rejects(run(), { code: "EEXIST" });
  assert.equal(received.length, 0);
  assert.equal(failures.length, 1);
});

test("a receiver result lost to cancellation or failing validation retains only audited counters and stops later dispatch", async (t) => {
  for (const reason of ["cancelled", "invalid", "outage"]) {
    const { abort, hooks, run, read, received, failures } = fixture(t);
    const receive = hooks.receive;
    hooks.receive = async (request) => {
      const result = await receive(request);
      if (received.length === 2) {
        if (reason === "outage") throw Error("outage");
        if (reason === "cancelled") abort.abort(Error("cancelled"));
      }
      return result;
    };
    const validate = hooks.validate;
    hooks.validate = (i, issued, result) => {
      if (i === 1 && reason === "invalid") throw Error("invalid");
      if (abort.signal.aborted) return { unit: issued.unit, enrollment: issued.enrollment, calls: result.calls, assignment: "discard this" };
      return validate(i, issued, result);
    };
    await assert.rejects(run(), new RegExp(reason));
    assert.equal(received.length, 2);
    assert.equal(failures.length, 1);
    const view = read();
    assert.equal(view.state, "interrupted");
    assert.equal(view.finished.length, 1);
    assert.equal(view.remaining, 35);
    assert.deepEqual(view.detail, { cancelled: reason === "cancelled", observed: reason === "outage" ? null : { calls: 1 } });
    assert.doesNotMatch(JSON.stringify(view), /private synthetic response|discard this/);
  }
});

test("failed exclusive journal write preserves the original error, blocks the batch and cannot be overwritten", async (t) => {
  const { path, received, failures, run, hooks } = fixture(t);
  const collision = join(path, "0002.json");
  const receive = hooks.receive;
  hooks.receive = async (request) => {
    writeFileSync(collision, "prior data", { flag: "wx" });
    return receive(request);
  };
  await assert.rejects(run(), { code: "EEXIST" });
  assert.equal(readFileSync(collision, "utf8"), "prior data");
  assert.equal(failures.length, 0);
  await assert.rejects(run(), { code: "EEXIST" });
  assert.equal(received.length, 1);
});

test("all scheduled requests reconstruct from sealed generated records, including empty deliveries and the independent lookup arm", async (t) => {
  const { run, read, received, failures } = fixture(t);
  const seal = await run();
  const view = read(seal);
  assert.equal(view.state, "complete");
  assert.equal(view.remaining, 0);
  assert.equal(received.length, 36);
  assert.equal(view.finished.length, 36);
  assert.equal(failures.length, 0);
  const routes = received.map(({ unit, enrollment }, i) => ({
    unit,
    enrollment,
    sessionDigest: trialDigest(["session", i]),
    workspaceDigest: trialDigest(["workspace", i]),
  }));
  assertDistinctRoutes(plan, routes);
  for (const field of ["unit", "enrollment", "sessionDigest", "workspaceDigest"] as const)
    assert.throws(() => assertDistinctRoutes(plan, routes.with(1, { ...routes[1], [field]: routes[0][field] })), /reused/);
  let empty = 0;
  for (const [i, { arm, caseId }] of plan.schedule.entries()) {
    const { unit, enrollment } = routes[i];
    const { request, bytes, revisions } = dispatchSlot(batch, i, unit, enrollment);
    const c = input.cases.find((candidate) => candidate.id === caseId)!;
    assert.deepEqual(view.finished[i], { unit, enrollment, calls: 1, assignment: trialDigest(request) });
    assert.equal(request.arm, arm);
    assert.equal(request.objective, c.objective);
    assert.deepEqual(request.sources, c.sources);
    assert.deepEqual(request.nominations, arm === "H" ? c.nominations : []);
    assert.equal(request.frame === null, arm === "A");
    assert.equal(bytes, Buffer.byteLength(request.frame ?? ""));
    assert.ok(bytes <= plan.packetBytes);
    if (arm !== "A" && !revisions.length) empty++;
  }
  assert.ok(empty > 0);
  await assert.rejects(run(), { code: "EEXIST" });
  assert.equal(received.length, 36);
  assert.deepEqual(read(seal), view);
});
