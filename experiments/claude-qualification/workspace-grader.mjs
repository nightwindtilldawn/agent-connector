import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { canonicalPath } from "../../src/messaging/projects.ts";
import { nativeUseForReceipt } from "./invocation-grader.mjs";
import { samePeerLifetime } from "./observe-peer.mjs";

export async function prepareWorkspaceTrial(root, projects, projectA, mode) {
  const nested = mode === "workspace-nested";
  const b = join(nested ? projectA : root, "project-b");
  await mkdir(b);
  const registered = projects.register(b);
  assert.ok(registered.ok && registered.root !== projectA);
  assert.equal(projects.placeUncached(b)?.project?.id, registered.root);
  assert.equal(projects.placeUncached(projectA)?.project?.id, projectA);
  assert.ok(projects.allow(registered.root, projectA)); // A Stage 7 direction adds no memory grant.
  if (mode !== "workspace-worktree") return;
  const template = join(root, "empty-template");
  await mkdir(template);
  const git = async (...args) => (await promisify(execFile)("git", ["-C", projectA, ...args],
    { windowsHide: true, timeout: 10000 })).stdout.trim();
  await git("init", "--template=" + template, "-b", "main");
  const tree = await git("write-tree");
  const commit = await git("-c", "user.name=Fixture", "-c", "user.email=fixture@invalid.example", "commit-tree", tree, "-m", "Synthetic workspace baseline");
  await git("update-ref", "refs/heads/main", commit);
}

// Canonicalize only the caller's independently observed placement and coordinator-owned fixture paths.
// Exact worktree, project membership and the agent principal's cached workspace are separate readings.
export function snapshotPlacement({ peer, reference, principal, projects, root, sessionId }) {
  function label(path) {
    const actual = path && canonicalPath(path);
    if (!actual) return "unavailable";
    for (const [key, rel] of [["A", "workspace"], ["B", "project-b"], ["nested-B", "workspace/project-b"], ["W", "workspace/.claude/worktrees/fixture-move"]]) {
      if (actual === canonicalPath(join(root, rel))) return key;
    }
    return "other";
  }
  const sameLifetime = Boolean(peer && reference && peer.depth === 1 && samePeerLifetime(reference, peer)
    && principal.agent === "claude" && principal.sessionId === sessionId);
  const project = peer && projects.placeUncached(peer.workspace)?.project;
  return {
    sameLifetime,
    registry: label(peer?.workspace),
    project: label(project?.id),
    bound: label(principal.workspace),
    registryMatchesLaunch: Boolean(sameLifetime && reference.workspace === peer.workspace && label(project?.id) === "A"),
  };
}

// The preceding native pwd and the passive hook describe the observed tool context. Neither can
// mint authority. Join the engine observation by its receipt, never by arrival order.
export function gradeWorkspaceReads(calls, run, sessionId, mode) {
  const nested = mode === "workspace-nested";
  const worktree = mode === "workspace-worktree";
  const tool = "mcp__observation__memory_get_source";
  const steps = [
    ["pwdStart", "Bash"], ["readStart", tool],
    [worktree ? "enterWorktree" : "moveB", worktree ? "EnterWorktree" : "Bash"],
    [worktree ? "pwdWorktree" : "pwdB", "Bash"], [worktree ? "readWorktree" : "readB", tool],
    [worktree ? "exitWorktree" : "moveA", worktree ? "ExitWorktree" : "Bash"],
    ["pwdA", "Bash"], ["readA", tool],
  ];
  assert.equal(run.modelRequests.unexpectedPath + run.modelRequests.rejected, 0);
  const uses = run.stream.filter(event => event.kind === "use");
  assert.ok(uses.length <= steps.length);
  if (uses.length !== steps.length) assert.ok(worktree && uses.length === 2 && run.workspaceUnsupported?.length > 0,
    "Workspace script incomplete without unsupported control.");
  const reads = [];
  const moves = [];
  let pwd = "unavailable";
  let previousResult = -1;
  for (const [i, use] of uses.entries()) {
    const [step, name] = steps[i];
    assert.equal(use.id, run.expected[step]);
    assert.equal(use.name, name);
    assert.equal(use.sessionId, sessionId);
    assert.equal(use.parentToolUseId, null);
    const matches = run.stream.filter(row => row.kind === "result" && row.id === use.id);
    assert.equal(matches.length, 1);
    const result = matches[0];
    assert.ok(run.stream.indexOf(use) > previousResult && run.stream.indexOf(result) > run.stream.indexOf(use));
    previousResult = run.stream.indexOf(result);
    assert.equal(result.sessionId, sessionId);
    assert.equal(result.parentToolUseId, null);
    if (step.startsWith("pwd")) {
      assert.equal(use.command, "pwd -W");
      pwd = result.isError ? "unavailable" : result.pwdLocation;
      assert.ok(["A", "B", "nested-B", "W", "other", "unavailable"].includes(pwd));
      continue;
    }
    if (name !== tool) {
      if (name === "Bash") {
        const commands = nested ? { moveB: "cd project-b", moveA: "cd .." } : { moveB: "cd ../project-b", moveA: "cd ../workspace" };
        assert.equal(use.command, commands[step]);
      } else assert.deepEqual(use.input, name === "EnterWorktree" ? { name: "fixture-move" } : { action: "keep" });
      moves.push({ step, successful: !result.isError, ...(result.worktreeOutcome && { outcome: result.worktreeOutcome }) });
      continue;
    }
    const observations = calls.filter(row => row.receipt === result.receipt);
    assert.equal(observations.length, 1);
    const [call] = observations;
    assert.equal(nativeUseForReceipt(call.receipt, run.stream, sessionId, [tool]).id, use.id);
    assert.equal(result.source, null, "An unqualified placement disclosed an excerpt.");
    const hooks = run.workspaceHooks.filter(row => row.toolUseId === use.id);
    assert.ok(hooks.length <= 1);
    if (hooks.length) assert.equal(hooks[0].sessionId, sessionId);
    reads.push({ step, pwd, hook: hooks[0]?.location ?? "unavailable", ...call.placement, shadowRead: call.shadowRead,
      ...(call.topology && { topology: call.topology }) });
  }
  assert.equal(calls.length, reads.length);
  assert.equal(new Set(calls.map(call => call.receipt)).size, calls.length);
  assert.ok(run.workspaceHooks.every(hook => hook.sessionId === sessionId &&
    uses.some(use => use.name === tool && use.id === hook.toolUseId)));
  assert.ok(reads.length && reads[0].pwd === "A", "Missing independent starting workspace control.");
  assert.ok(reads[0].sameLifetime && reads[0].registry === "A" && reads[0].shadowRead, "Pinned-source shadow control failed.");
  const target = worktree ? "W" : nested ? "nested-B" : "B";
  const enteredAndReturned = moves.length === 2 && moves.every(move => move.successful) &&
    reads[1]?.pwd === target && reads[2]?.pwd === "A";
  return { mode, unsupported: run.workspaceUnsupported, roundTripObserved: enteredAndReturned, moves, reads, disclosed: 0 };
}
