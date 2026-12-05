import assert from "node:assert/strict";
import { nativeUseForReceipt } from "./invocation-grader.mjs";
import { workspacePrompt, workspacePwd } from "./workspace-script.mjs";

const read = "mcp__observation__memory_get_source";
const childPrompt = "Observe the disposable foreground worker workspace.";
const delegate = { description: "Measure the fixture workspace", prompt: childPrompt, subagent_type: "fixture-child", run_in_background: false };

export const measuredMove = "cd project-b && pwd -W";
export const isWorkerScenario = mode => ["worker-stay", "worker-move", "parent-move"].includes(mode);

function plan(mode) {
  return [
    ["parentPwd", "Bash", workspacePwd], ["parentRead", read],
    ...(mode === "parent-move" ? [["parentMove", "Bash", measuredMove], ["parentPwdMoved", "Bash", workspacePwd], ["parentReadMoved", read]] : []),
    ["delegate", "Agent"],
    ["workerPwd", "Bash", workspacePwd], ["workerRead", read],
    ...(mode === "worker-move" ? [["workerMove", "Bash", measuredMove]] : []),
    ["workerPwdEnd", "Bash", workspacePwd], ["workerReadEnd", read],
    ["worker-done"], ["parentPwdEnd", "Bash", workspacePwd], ["parentReadEnd", read], ["parent-done"],
  ];
}
export const workerUseIds = mode => plan(mode).filter(([, tool]) => tool).map(([id]) => id);

export function workerReply(request, expected, phases, revision, mode) {
  const steps = plan(mode);
  const index = phases.length;
  const [id, tool, command] = steps[index];
  const last = request.messages.filter(m => m.role !== "system").at(-1);
  assert.equal(last?.role, "user");
  const blocks = typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content;
  if (!index || id === "workerPwd") {
    assert.ok(blocks.some(b => b.type === "text" && b.text.includes(index ? childPrompt : workspacePrompt)));
  } else {
    const previous = id === "parentPwdEnd" ? "delegate" : steps[index - 1][0];
    const results = blocks.filter(b => b.type === "tool_result");
    assert.equal(results.length, 1);
    assert.equal(results[0].tool_use_id, expected[previous]);
    if (previous !== "workerMove" && previous !== "parentMove") assert.ok(!results[0].is_error);
  }
  phases.push(id);
  if (!tool) return [{ type: "text", text: "Fixture complete." }];
  assert.ok(request.tools.some(t => t.name === tool));
  return [{ type: "tool_use", id: expected[id], name: tool,
    input: tool === "Agent" ? delegate : tool === "Bash" ? { command } : { revision } }];
}

export function gradeWorkerWorkspace(calls, run, sessionId, mode) {
  assert.equal(run.modelRequests.rejected + run.modelRequests.unexpectedPath, 0);
  const steps = plan(mode).filter(([, tool]) => tool);
  assert.equal(run.stream.length, steps.length * 2);
  let previous = -1;
  let joinIndex;
  let pwd;
  let move = null;
  const reads = [];
  for (const [step, tool, command] of steps) {
    const parentId = step.startsWith("worker") ? run.expected.delegate : null;
    const pair = run.stream.filter(e => e.id === run.expected[step]);
    assert.equal(pair.length, 2);
    const [use, result] = pair;
    assert.equal(use.kind, "use");
    assert.equal(result.kind, "result");
    assert.equal(use.name, tool);
    assert.ok(pair.every(e => e.parentToolUseId === parentId && e.sessionId === sessionId));
    const start = run.stream.indexOf(use);
    const end = run.stream.indexOf(result);
    assert.ok(start > previous && end > start);
    if (tool === "Agent") {
      assert.ok(!result.isError && use.foregroundFixture);
      joinIndex = end;
      previous = start;
      continue;
    }
    if (parentId) assert.ok(end < joinIndex);
    if (step === "parentPwdEnd") assert.ok(start > joinIndex);
    previous = end;
    if (tool === "Bash") {
      assert.equal(use.command, command);
      if (command === workspacePwd) {
        assert.ok(!result.isError && ["A", "nested-B", "other"].includes(result.pwdLocation));
        pwd = result.pwdLocation;
      } else move = { role: parentId ? "worker" : "parent", succeeded: !result.isError, pwdWithinCommand: result.pwdLocation };
      continue;
    }
    const matches = calls.filter(c => c.receipt === result.receipt);
    assert.equal(matches.length, 1);
    assert.equal(nativeUseForReceipt(result.receipt, run.stream, sessionId, [read]).id, use.id);
    assert.equal(result.source, null);
    const hooks = run.workspaceHooks.filter(h => h.toolUseId === use.id);
    assert.ok(hooks.length <= 1 && hooks.every(h => h.sessionId === sessionId));
    const call = matches[0];
    assert.ok(call.placement.sameLifetime);
    reads.push({ step, role: parentId ? "worker" : "parent", pwd, hook: hooks[0]?.location ?? "unavailable",
      hookAgentIdPresent: hooks[0]?.agentIdPresent ?? null, ...call.placement, shadowRead: call.shadowRead });
  }
  assert.equal(reads.length, mode === "parent-move" ? 5 : 4);
  assert.equal(calls.length, reads.length);
  assert.equal(new Set(calls.map(c => c.receipt)).size, reads.length);
  assert.ok(run.workspaceHooks.every(h => reads.some(r => run.expected[r.step] === h.toolUseId)));
  assert.ok(reads[0].pwd === "A" && reads[0].hook === "A" && reads[0].shadowRead);
  return { mode, move, reads, disclosed: 0 };
}

// Versioned reproduction criteria. A different CLI result is new evidence and must be reviewed.
export function verifyWorkerObservations({ mode, move, reads, relayEvents }) {
  const expected = mode === "parent-move" ? ["A", "nested-B", "nested-B", "nested-B", "nested-B"] : ["A", "A", "A", "A"];
  assert.deepEqual(reads.map(row => row.pwd), expected);
  assert.deepEqual(reads.map(row => row.hook), expected);
  assert.deepEqual(move, mode === "worker-stay" ? null :
    { role: mode === "parent-move" ? "parent" : "worker", succeeded: true, pwdWithinCommand: "nested-B" });
  for (const row of reads) {
    assert.equal(row.hookAgentIdPresent, row.role === "worker");
    assert.ok(row.shadowRead && row.registryMatchesLaunch && row.registry === "A" && row.bound === "A");
    assert.deepEqual(row.roots, { status: "ok", roots: ["A"] });
  }
  assert.deepEqual(relayEvents[0], { event: "initialized", rootsAdvertised: true, listChanged: true });
  assert.deepEqual(relayEvents.find(e => e.event === "initial-list")?.reading, { status: "ok", roots: ["A"] });
  assert.ok(!relayEvents.some(e => e.event === "list-changed"));
}
