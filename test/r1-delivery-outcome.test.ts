import assert from "node:assert/strict";
import { test } from "node:test";
import { type BoundaryCall, type ContextRecords, classifyDelivery } from "../experiments/delivery-experiment/execution/delivery-outcome.ts";

// Synthetic, content-free records in the shape ClaudeTaskReads.contextRecords returns.
const entry = { ref: "ctx-aaaaaaaaaaaaaaaaaaaaaaaaaa.1", source: "item-a", revision: "rev-a", digest: "d".repeat(64) };
const slot = (over: Partial<NonNullable<ContextRecords["slot"]>> = {}): NonNullable<ContextRecords["slot"]> => ({
  request: "r1",
  at: 1,
  position: 0,
  items: 1,
  bytes: 2048,
  transport: "handed",
  entries: [entry.revision],
  released: [entry],
  ...over,
});
const attempt = (over: Partial<ContextRecords["attempts"][number]> = {}): ContextRecords["attempts"][number] => ({
  request: "r1",
  attempt: 1,
  at: 1,
  position: 0,
  outcome: "released",
  transport: "handed",
  initiator: "agent",
  grantLive: true,
  ...over,
});
const call = (requestId: string, accepted: boolean, initiator: BoundaryCall["initiator"] = "agent"): BoundaryCall => ({ requestId, accepted, initiator });
const rec = (over: Partial<ContextRecords> = {}): ContextRecords => ({ offered: true, slot: undefined, attempts: [], ...over });
const row = (r: ContextRecords, calls: BoundaryCall[] = [], complete = true, mode: "tool" | "push" = "tool") =>
  classifyDelivery(r, { complete, calls }, mode).class.row;

test("R1 delivery outcomes: each of the eight rows, in order, from records alone", () => {
  assert.equal(row(rec({ offered: false, slot: slot(), attempts: [attempt()] })), 1, "not offered decides first, whatever else is recorded");
  assert.equal(row(rec({ slot: slot({ transport: "unknown" }), attempts: [attempt({ transport: "unknown" })] }), [call("r1", true)]), 2);
  assert.equal(
    row(rec({ slot: slot({ transport: "pending" }), attempts: [attempt({ transport: "pending" })] }), [call("r1", true)]),
    2,
    "pending is not handed",
  );
  assert.equal(row(rec({ slot: slot(), attempts: [attempt()] }), [call("r1", true)]), 3);
  assert.equal(row(rec({ slot: slot({ items: 0, entries: [], released: [] }), attempts: [attempt({ outcome: "released-empty" })] }), [call("r1", true)]), 4);
  assert.equal(row(rec()), 5);
  assert.equal(
    row(
      rec({
        attempts: [attempt({ request: "r0", outcome: "rejected-arguments", transport: null }), attempt({ request: "r2", outcome: "refused", transport: null })],
      }),
      [call("r0", false), call("r2", true)],
    ),
    6,
    "a correlated live-grant store refusal is a fault whatever the other calls were",
  );
  assert.equal(row(rec({ attempts: [attempt({ outcome: "rejected-arguments", transport: null })] }), [call("r1", false)]), 7);
  assert.equal(
    row(rec({ attempts: [attempt({ outcome: "refused", transport: null, grantLive: false })] }), [call("r1", true)]),
    8,
    "a refusal after the grant ended",
  );
});

test("R1 delivery outcomes (finding 3): row 6 needs the boundary to have accepted the same request", () => {
  const refused = rec({ attempts: [attempt({ outcome: "refused", transport: null })] });
  assert.equal(row(refused, [call("r1", false)]), 8, "the boundary rejected it: contradictory, not row 6");
  assert.equal(row(refused, [call("other", true)]), 8, "an accepted call under another request id doesn't correlate");
  assert.equal(row(refused, [call("r1", true, "adapter")]), 8, "another initiator doesn't correlate");
  assert.equal(row(refused, []), 8, "no boundary record of the call");
  // Push: the adapter's send is recorded at its boundary in the same way.
  assert.equal(
    row(rec({ attempts: [attempt({ outcome: "refused", transport: null, initiator: "adapter" })] }), [call("r1", true, "adapter")], true, "push"),
    6,
  );
});

test("R1 delivery outcomes (finding 3): row 7 needs unanimous rejection for the same requests on a complete record", () => {
  const rejected = rec({ attempts: [attempt({ outcome: "rejected-arguments", transport: null })] });
  assert.equal(row(rejected, [call("r1", false), call("r9", false)]), 8, "a boundary call the engine never saw");
  assert.equal(row(rejected, [call("r1", false)], false), 8, "an incomplete boundary record");
  assert.equal(row(rejected, [call("r1", true)]), 8);
});

test("R1 delivery outcomes (finding 3): the packet is handed only on the slot's word, for the slot's own request", () => {
  // A lost first response, then a same-key retry the transport took: the engine marks the slot handed.
  const c = classifyDelivery(
    rec({ slot: slot(), attempts: [attempt({ transport: "unknown" }), attempt({ attempt: 2, transport: "handed" })] }),
    { complete: true, calls: [call("r1", true), call("r1", true)] },
    "tool",
  );
  assert.equal(c.packetStage, "handed");
  assert.equal(c.class.row, 3);
  assert.deepEqual(
    c.attempts.map((a) => a.transport),
    ["unknown", "handed"],
    "each attempt's own stage is reported",
  );
});

test("R1 delivery outcomes (review 2, finding 7): only the slot's stage classifies; disagreeing attempts are reported apart", () => {
  const classify = (r: ContextRecords) => classifyDelivery(r, { complete: true, calls: [call("r1", true), call("r2", true)] }, "tool");
  // A slot whose stage is unknown is row 2, whatever an attempt claims; the attempt's claim is a discrepancy.
  const unknown = classify(rec({ slot: slot({ transport: "unknown" }), attempts: [attempt({ transport: "handed" })] }));
  assert.equal(unknown.class.row, 2);
  assert.ok(unknown.discrepancies.some((d) => d.includes("slot's stage isn't")));
  // A handed slot is row 3 or 4 by the slot, even when no attempt records the hand-off.
  const noHandOff = classify(rec({ slot: slot(), attempts: [attempt({ transport: "pending" })] }));
  assert.equal(noHandOff.class.row, 3);
  assert.ok(noHandOff.discrepancies.some((d) => d.includes("no attempt for its request")));
  assert.equal(classify(rec({ slot: slot({ items: 0, released: [] }), attempts: [] })).class.row, 4);
  // An attempt for another request than the slot's: reported, not classifying.
  const otherRequest = classify(rec({ slot: slot(), attempts: [attempt(), attempt({ request: "r2", transport: "handed" })] }));
  assert.equal(otherRequest.class.row, 3);
  assert.ok(otherRequest.discrepancies.some((d) => d.includes("another request")));
  // Released entries that don't match the slot's count: the slot's count decides; the mismatch is reported.
  const mismatch = classify(rec({ slot: slot({ items: 2 }), attempts: [attempt()] }));
  assert.equal(mismatch.class.row, 3);
  assert.ok(mismatch.discrepancies.some((d) => d.includes("item count")));
  // A release with no slot: no packet was released by the slot, so the rows from 5 on apply; reported.
  const noSlot = classify(rec({ attempts: [attempt()] }));
  assert.equal(noSlot.class.row, 8);
  assert.ok(noSlot.discrepancies.some((d) => d.includes("no slot")));
  // Review 3, finding 5: release evidence without its slot, beside a correlated live-grant store refusal, isn't row 6.
  const contradictory = classify(rec({ attempts: [attempt(), attempt({ request: "r2", outcome: "refused", transport: null, grantLive: true })] }));
  assert.equal(contradictory.class.row, 8);
  assert.ok(contradictory.discrepancies.some((d) => d.includes("no slot")));
  // The same refusal without release evidence is row 6.
  assert.equal(classify(rec({ attempts: [attempt({ request: "r2", outcome: "refused", transport: null, grantLive: true })] })).class.row, 6);
  // Agreeing records report no discrepancy.
  assert.deepEqual(classify(rec({ slot: slot(), attempts: [attempt()] })).discrepancies, []);
});

test("R1 delivery outcomes (reading 4): row 5 needs a complete record; a push with no adapter attempt is reported", () => {
  assert.equal(row(rec(), [], false), 8, "an absent call can't be established from an incomplete record");
  const push = classifyDelivery(rec(), { complete: true, calls: [] }, "push");
  assert.equal(push.class.row, 5, "the literal table");
  assert.equal(push.missingAdapterAttempt, true);
  assert.ok(push.notes.some((n) => n.includes("adapter")));
  assert.equal(classifyDelivery(rec(), { complete: true, calls: [] }, "tool").missingAdapterAttempt, false);
  // A grant state the records don't hold (null) can't establish a store refusal under a live grant.
  assert.equal(row(rec({ attempts: [attempt({ outcome: "refused", transport: null, grantLive: null })] }), [call("r1", true)]), 8);
  // The boundary saw a call, but the engine recorded none: not "never called".
  assert.equal(row(rec(), [call("r1", true)]), 8);
});
