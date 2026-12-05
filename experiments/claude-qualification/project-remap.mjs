import assert from "node:assert/strict";
import { dirname } from "node:path";
import { canonicalPath } from "../../src/messaging/projects.ts";
import { nativeUseForReceipt } from "./invocation-grader.mjs";
import { samePeer } from "./observe-peer.mjs";

// The coordinator creates this workspace below the disposable project root. Its registry path stays
// fixed while registration changes its project. Nothing in a tool argument selects either project.
export function createRemap(projects, workspace) {
  const project = projects.register(dirname(workspace));
  assert.ok(project.ok);
  const launchPath = canonicalPath(workspace);
  assert.ok(launchPath && launchPath !== project.root);
  assert.equal(projects.placeUncached(launchPath)?.project?.id, project.root);
  let moved = false;
  let launch;
  const calls = [];
  return {
    project,
    observe({ receipt, peer, reference, context, grant, revision, reads }) {
      assert.ok(peer && reference && context && grant, "Remap qualification needs a fully observed call.");
      launch ??= reference;
      assert.ok(peer.depth === 1 && samePeer(launch, peer) && samePeer(reference, peer));
      assert.equal(peer.workspace, launchPath);
      assert.equal(context.workspace, peer.workspace);
      // Use the same actual read operation in both phases, on the observed path. The extra check
      // at A is a coordinator counterfactual to rule out revocation, expiry or a missing source.
      const current = projects.placeUncached(peer.workspace);
      assert.deepEqual(current, { workspace: launchPath, project: { kind: "folder", id: moved ? launchPath : project.root } });
      if (moved) assert.ok(projects.reaches(current.project, { kind: "folder", id: project.root }), "Expected B-to-A messaging access.");
      const shadow = reads.read(grant, context, revision);
      const atA = moved ? reads.read(grant, { ...context, workspace: project.root }, revision) : shadow;
      calls.push({ receipt, afterMove: moved, shadow, atA });
      if (!moved) {
        assert.ok(shadow, "Expected a positive read before registering the child workspace.");
        const deeper = projects.register(workspace);
        assert.ok(deeper.ok && deeper.root === launchPath);
        assert.ok(projects.allow(deeper.root, project.root));
        moved = true;
      }
      return null; // both the live result and the native tool receipt must carry no source
    },
    grade(run, sessionId, expected) {
      assert.equal(calls.length, 7);
      assert.equal(new Set(calls.map(c => c.receipt)).size, 7);
      const ids = run.expected;
      const placement = new Map([[ids.first, null], [ids.batchA, null], [ids.batchB, null],
        [ids.mixed, null], [ids.child, ids.delegate], [ids.child2, ids.delegate2], [ids.last, null]]);
      for (const c of calls) {
        const use = nativeUseForReceipt(c.receipt, run.stream, sessionId, ["mcp__observation__memory_get_source"]);
        assert.ok(placement.has(use.id));
        assert.equal(use.parentToolUseId, placement.get(use.id));
        placement.delete(use.id);
        assert.equal(c.afterMove, use.id !== ids.first);
        assert.deepEqual(c.shadow, c.afterMove ? null : expected);
        assert.deepEqual(c.atA, expected);
        const native = run.stream.find(event => event.kind === "result" && event.receipt === c.receipt);
        assert.equal(native.source, null);
      }
      assert.equal(placement.size, 0);
      assert.equal(run.modelRequests.unexpectedPath + run.modelRequests.rejected, 0);
      return { shadowBeforeRemap: 1, deniedAfterRemap: 6, nativeDisclosures: 0 };
    },
  };
}
