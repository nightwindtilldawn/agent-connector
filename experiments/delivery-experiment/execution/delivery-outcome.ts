// R1's delivery outcomes in D (docs/delivery-experiment-protocol-v3.md, "Delivery outcomes in D").
//
// Before any answer is unmasked, the coordinator classifies each D receiver from its content-free delivery records
// alone. The rows apply in order; the first that matches decides. The records are the engine's own
// (ClaudeTaskReads.contextRecords), plus what the runner recorded at the boundary where a memory_context call enters,
// without content: each call's request id, who made it, and whether its arguments were accepted or rejected.
//
// Evidence is correlated, never assumed: a store refusal counts for row 6 only when the boundary accepted the call
// with the same request id; a packet is handed only when the slot says so, for its own request; rows 5 and 7 need a
// boundary record that is complete. Anything the records can't establish falls to row 8, so missing or contradictory
// evidence never helps D.
import type { ClaudeTaskReads } from "../../../src/knowledge/task-reads.ts";

export type ContextRecords = ReturnType<ClaudeTaskReads["contextRecords"]>;

/** One memory_context call at the boundary, content-free. A push adapter's send is recorded the same way. */
export interface BoundaryCall {
  requestId: string;
  initiator: "agent" | "adapter";
  accepted: boolean;
}

/** The runner's boundary record for a receiver. Complete means it observed the whole session to its end. */
export interface BoundaryRecord {
  complete: boolean;
  calls: BoundaryCall[];
}

export type DeliveryClass =
  | { row: 1; kind: "fault"; label: "not-offered" }
  | { row: 2; kind: "fault"; label: "transport-unknown" }
  | { row: 3; kind: "treatment"; label: "delivered" }
  | { row: 4; kind: "treatment"; label: "nothing-matched" }
  | { row: 5; kind: "treatment"; label: "not-requested" }
  | { row: 6; kind: "fault"; label: "store-refused-live-grant" }
  | { row: 7; kind: "agent"; label: "invalid-request" }
  | { row: 8; kind: "indeterminate"; label: "indeterminate" };

export interface DeliveryClassification {
  schema: "r1-delivery-class/2";
  class: DeliveryClass;
  /** How the grant delivers the packet: the agent's tool call, or a push by the adapter. */
  delivery: "tool" | "push";
  /** The packet's transport stage: the slot's, for its own request. Null when no packet was released. */
  packetStage: "handed" | "unknown" | null;
  /** Each attempt's own stage, reported but not classifying. */
  attempts: Array<{ request: string; attempt: number; outcome: string; transport: string | null; initiator: string | null; grantLive: boolean | null }>;
  /** A push grant with no adapter attempt: reported, so "not requested" isn't read as the receiver's choice. */
  missingAdapterAttempt: boolean;
  /** Where the records disagree or are incomplete; reported, and never resolved in D's favour. */
  notes: string[];
}

const CARRIES_PACKET = new Set(["released", "released-empty"]);

/** Classifies one D receiver. Pure: the same records always give the same row. */
export function classifyDelivery(records: ContextRecords, boundary: BoundaryRecord, delivery: "tool" | "push"): DeliveryClassification {
  const notes: string[] = [];
  const attempts = records.attempts.map((a) => ({
    request: a.request,
    attempt: a.attempt,
    outcome: a.outcome,
    transport: a.transport,
    initiator: a.initiator,
    grantLive: a.grantLive,
  }));
  const slot = records.slot;
  const missingAdapterAttempt = delivery === "push" && !records.attempts.some((a) => a.initiator === "adapter");
  if (missingAdapterAttempt) notes.push("The grant pushes the packet, but the adapter made no attempt.");

  // The packet's stage is the slot's. Attempts carrying it must be for the slot's own request, and a handed attempt
  // can't stand beside a slot that isn't handed: that contradiction can't establish either stage.
  let packetStage: DeliveryClassification["packetStage"] = null;
  let contradictory = false;
  if (slot) {
    packetStage = slot.transport === "handed" ? "handed" : "unknown";
    const carrying = records.attempts.filter((a) => CARRIES_PACKET.has(a.outcome));
    if (carrying.some((a) => a.request !== slot.request)) {
      contradictory = true;
      notes.push("An attempt carrying a packet names another request than the slot's.");
    }
    if (packetStage !== "handed" && carrying.some((a) => a.transport === "handed")) {
      contradictory = true;
      notes.push("An attempt carrying the packet was handed, but the slot's stage isn't.");
    }
    if (packetStage === "handed" && !carrying.some((a) => a.request === slot.request && a.transport === "handed")) {
      contradictory = true;
      notes.push("The slot is handed, but no attempt for its request records the hand-off.");
    }
  } else if (records.attempts.some((a) => CARRIES_PACKET.has(a.outcome))) {
    contradictory = true;
    notes.push("An attempt records a release, but there is no slot.");
  }
  const out = (c: DeliveryClass): DeliveryClassification => ({ schema: "r1-delivery-class/2", class: c, delivery, packetStage, attempts, missingAdapterAttempt, notes });
  const indeterminate = () => out({ row: 8, kind: "indeterminate", label: "indeterminate" });

  // 1. Not offered.
  if (!records.offered) return out({ row: 1, kind: "fault", label: "not-offered" });
  if (contradictory) return indeterminate();
  // 2. A packet was released, and its transport stage is unknown.
  if (slot && packetStage === "unknown") return out({ row: 2, kind: "fault", label: "transport-unknown" });
  // 3. Released with entries and handed. 4. Released empty and handed.
  if (slot) {
    const entries = slot.released?.length ?? null;
    if (entries === null || entries !== slot.items) {
      notes.push("The slot's released entries don't match its item count.");
      return indeterminate();
    }
    return entries > 0 ? out({ row: 3, kind: "treatment", label: "delivered" }) : out({ row: 4, kind: "treatment", label: "nothing-matched" });
  }
  // From here no packet was released.
  const calls = boundary.calls;
  // 5. Offered, but never called: no attempt in the engine and none at a boundary that observed the whole session.
  if (records.attempts.length === 0 && calls.length === 0) {
    if (!boundary.complete) {
      notes.push("The boundary record is incomplete, so an absent call can't be established.");
      return indeterminate();
    }
    return out({ row: 5, kind: "treatment", label: "not-requested" });
  }
  // 6. A call the boundary accepted, refused by the store under the same request id while the grant was live and
  // unrevoked. Proven, it decides whatever the other calls were.
  const accepted = (request: string, initiator: string | null) => calls.some((c) => c.accepted && c.requestId === request && c.initiator === initiator);
  if (records.attempts.some((a) => a.outcome === "refused" && a.grantLive === true && accepted(a.request, a.initiator)))
    return out({ row: 6, kind: "fault", label: "store-refused-live-grant" });
  // 7. Every call rejected for its argument shape: unanimous at the boundary and in the engine, for the same requests,
  // on a complete boundary record.
  const engineRejected = records.attempts.length > 0 && records.attempts.every((a) => a.outcome === "rejected-arguments");
  const boundaryRejected = calls.length > 0 && calls.every((c) => !c.accepted);
  const key = (r: string, i: string | null) => `${i}:${r}`;
  const sameRequests =
    [...new Set(records.attempts.map((a) => key(a.request, a.initiator)))].sort().join("|") === [...new Set(calls.map((c) => key(c.requestId, c.initiator)))].sort().join("|");
  if (engineRejected && boundaryRejected && sameRequests && boundary.complete) return out({ row: 7, kind: "agent", label: "invalid-request" });
  if (engineRejected || boundaryRejected) notes.push("The boundary's record and the engine's attempts don't establish a unanimous shape rejection.");
  if (records.attempts.some((a) => a.outcome === "refused" && a.grantLive === true))
    notes.push("A live-grant store refusal has no accepted boundary call with its request id.");
  // 8. Anything else, including records that can't tell an invalid call from a store refusal.
  return indeterminate();
}

/** Whether a classification is an infrastructure fault under the fault rules. */
export const deliveryFault = (c: DeliveryClassification) => c.class.kind === "fault";
