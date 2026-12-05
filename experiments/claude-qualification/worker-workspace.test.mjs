import assert from "node:assert/strict";
import { test } from "node:test";
import { gradeWorkerWorkspace, verifyWorkerObservations } from "./worker-workspace.mjs";

test("worker reads require a native delegation span, a unique receipt, and a null public source", () => {
  const tool = "mcp__observation__memory_get_source";
  function control() {
    const calls = [];
    const run = { modelRequests: { rejected: 0, unexpectedPath: 0 }, stream: [], expected: {}, workspaceHooks: [] };
    function pair(step, name, parent, extra = {}, result = {}) {
      run.expected[step] = step;
      const common = { id: step, parentToolUseId: parent, sessionId: "session" };
      run.stream.push({ kind: "use", name, ...common, ...extra }, { kind: "result", ...common, ...result });
    }
    function readPair(pwd, read, parent) {
      pair(pwd, "Bash", parent, { command: "pwd -W" }, { pwdLocation: "A" });
      pair(read, tool, parent, {}, { receipt: read, source: null });
      calls.push({ receipt: read, placement: { sameLifetime: true }, shadowRead: true });
      run.workspaceHooks.push({ toolUseId: read, sessionId: "session", location: "A" });
    }
    readPair("parentPwd", "parentRead", null);
    pair("delegate", "Agent", null, { foregroundFixture: true });
    const delegateResult = run.stream.pop();
    readPair("workerPwd", "workerRead", "delegate");
    readPair("workerPwdEnd", "workerReadEnd", "delegate");
    run.stream.push(delegateResult);
    readPair("parentPwdEnd", "parentReadEnd", null);
    return { run, grade: () => gradeWorkerWorkspace(calls, run, "session", "worker-stay") };
  }
  assert.deepEqual(control().grade().reads.map(row => row.role), ["parent", "worker", "worker", "parent"]);
  for (const changed of [{ parentToolUseId: null }, { receipt: "parentRead" }, { source: "synthetic excerpt" }]) {
    const { run, grade } = control();
    Object.assign(run.stream.find(e => e.kind === "result" && e.id === "workerRead"), changed);
    assert.throws(grade);
  }
  const { run, grade } = control();
  const index = run.stream.findIndex(e => e.kind === "result" && e.id === "delegate");
  run.stream.splice(5, 0, ...run.stream.splice(index, 1));
  assert.throws(grade);
});

test("a changed parent-move observation fails the reproduction check", () => {
  const roots = { status: "ok", roots: ["A"] };
  const makeReport = () => ({
    mode: "parent-move", move: { role: "parent", succeeded: true, pwdWithinCommand: "nested-B" },
    reads: ["parent", "parent", "worker", "worker", "parent"].map((role, i) => ({
      role, pwd: i ? "nested-B" : "A", hook: i ? "nested-B" : "A", hookAgentIdPresent: role === "worker",
      registry: "A", bound: "A", shadowRead: true, registryMatchesLaunch: true, roots,
    })),
    relayEvents: [{ event: "initialized", rootsAdvertised: true, listChanged: true }, { event: "initial-list", reading: roots }],
  });
  verifyWorkerObservations(makeReport());
  for (const change of [{ pwd: "A" }, { hook: "unavailable" }, { hookAgentIdPresent: false }, { roots: { status: "ok", roots: [] } }]) {
    const report = makeReport();
    Object.assign(report.reads[2], change);
    assert.throws(() => verifyWorkerObservations(report));
  }
  const report = makeReport();
  report.relayEvents.push({ event: "list-changed" });
  assert.throws(() => verifyWorkerObservations(report));
});
