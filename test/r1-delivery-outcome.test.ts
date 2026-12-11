import assert from "node:assert/strict";
import { test } from "node:test";
import { type ContextRecords, classifyDelivery } from "../experiments/delivery-experiment/execution/delivery-outcome.ts";

// Synthetic, content-free records in the shape ClaudeTaskReads.contextRecords returns.
const entry = { ref: "ctx-aaaaaaaaaaaaaaaaaaaaaaaaaa.1", source: "item-a", revision: "rev-a", digest: "d".repeat(64) };
const slot = (over: Partial<NonNullable<ContextRecords["slot"]>> = {}): NonNullable<ContextRecords["slot"]> => ({
  request: "r1",
  at: 1,
  position: 0,
  items: 1,
  bytes: 2048,
  transport: "handed",
  entries: [entry.ref],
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
const rec = (over: Partial<ContextRecords> = {}): ContextRecords => ({ offered: true, slot: undefined, attempts: [], ...over });
const row = (r: ContextRecords, boundary: Array<{ accepted: boolean }> = []) => classifyDelivery(r, boundary).class.row;

test("R1 delivery outcomes: each of the eight rows, in order, from records alone", () => {
  assert.equal(row(rec({ offered: false, slot: slot(), attempts: [attempt()] })), 1, "not offered decides first, whatever else is recorded");
  assert.equal(row(rec({ slot: slot({ transport: "unknown" }), attempts: [attempt({ transport: "unknown" })] }), [{ accepted: true }]), 2);
  assert.equal(
    row(rec({ slot: slot({ transport: "pending" }), attempts: [attempt({ transport: "pending" })] }), [{ accepted: true }]),
    2,
    "pending is not handed",
  );
  assert.equal(row(rec({ slot: slot(), attempts: [attempt()] }), [{ accepted: true }]), 3);
  assert.equal(row(rec({ slot: slot({ items: 0, entries: [], released: [] }), attempts: [attempt({ outcome: "released-empty" })] }), [{ accepted: true }]), 4);
  assert.equal(row(rec()), 5);
  assert.equal(
    row(rec({ attempts: [attempt({ outcome: "rejected-arguments", transport: null }), attempt({ attempt: 2, outcome: "refused", transport: null })] }), [
      { accepted: false },
      { accepted: true },
    ]),
    6,
    "a live-grant store refusal is a fault whatever the other calls were",
  );
  assert.equal(row(rec({ attempts: [attempt({ outcome: "rejected-arguments", transport: null })] }), [{ accepted: false }]), 7);
  assert.equal(
    row(rec({ attempts: [attempt({ outcome: "refused", transport: null, grantLive: false })] }), [{ accepted: true }]),
    8,
    "a refusal after the grant ended",
  );
});

test("R1 delivery outcomes: the packet's stage is handed if any attempt carrying it was handed", () => {
  // A lost first response, then a same-key retry the transport took: the slot records handed.
  const c = classifyDelivery(rec({ slot: slot(), attempts: [attempt({ transport: "unknown" }), attempt({ attempt: 2, transport: "handed" })] }), [
    { accepted: true },
    { accepted: true },
  ]);
  assert.equal(c.packetStage, "handed");
  assert.equal(c.class.row, 3);
  assert.deepEqual(
    c.attempts.map((a) => a.transport),
    ["unknown", "handed"],
    "each attempt's own stage is reported",
  );
});

test("R1 delivery outcomes: missing or disagreeing evidence never helps D", () => {
  // Push delivery records attempts from the adapter, with no tool boundary calls: handed is still row 3.
  assert.equal(row(rec({ slot: slot(), attempts: [attempt({ initiator: "adapter" })] })), 3);
  // Released entries that don't match the slot's count can't show what was delivered.
  assert.equal(row(rec({ slot: slot({ items: 2 }), attempts: [attempt()] }), [{ accepted: true }]), 8);
  // A grant state the records don't hold (null) can't establish a store refusal under a live grant.
  assert.equal(row(rec({ attempts: [attempt({ outcome: "refused", transport: null, grantLive: null })] }), [{ accepted: true }]), 8);
  // The boundary saw calls, but the engine recorded none: not "never called".
  const c = classifyDelivery(rec(), [{ accepted: true }]);
  assert.equal(c.class.row, 8);
  // Rejections the boundary and engine count differently aren't an invalid request.
  const d = classifyDelivery(rec({ attempts: [attempt({ outcome: "rejected-arguments", transport: null })] }), [{ accepted: false }, { accepted: false }]);
  assert.equal(d.class.row, 8);
  assert.ok(d.notes.length > 0);
});
