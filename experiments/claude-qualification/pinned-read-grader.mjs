import assert from "node:assert/strict";
import { nativeUseForReceipt } from "./invocation-grader.mjs";

// Both read trials require the exact same native evidence and negative controls.
export function gradePinnedReads(calls, run, sessionId, expected) {
  assert.equal(calls.length, 7);
  assert.equal(new Set(calls.map(c => c.receipt)).size, 7);
  const ids = run.expected;
  const placement = new Map([[ids.first, null], [ids.batchA, null], [ids.batchB, null], [ids.mixed, null],
    [ids.child, ids.delegate], [ids.child2, ids.delegate2], [ids.last, null]]);
  for (const call of calls) {
    const use = nativeUseForReceipt(call.receipt, run.stream, sessionId, ["mcp__observation__memory_get_source"]);
    assert.ok(placement.has(use.id));
    assert.equal(use.parentToolUseId, placement.get(use.id));
    placement.delete(use.id);
    const denied = call.n === 2 || call.n === 7;
    if (call.n === 2) assert.ok([ids.batchA, ids.batchB].includes(use.id));
    if (call.n === 7) assert.equal(use.id, ids.last);
    const result = run.stream.find(event => event.kind === "result" && event.receipt === call.receipt);
    assert.deepEqual(result.source, denied ? null : expected);
  }
  assert.equal(placement.size, 0);
  assert.equal(run.modelRequests.unexpectedPath + run.modelRequests.rejected, 0);
}
