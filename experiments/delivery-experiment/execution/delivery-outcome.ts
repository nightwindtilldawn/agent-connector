// R1's delivery outcomes in D (docs/delivery-experiment-protocol-v3.md, "Delivery outcomes in D").
//
// Before any answer is unmasked, the coordinator classifies each D receiver from its content-free delivery records
// alone. The rows apply in order; the first that matches decides. The records are the engine's own
// (ClaudeTaskReads.contextRecords), plus what the runner recorded at the tool boundary, without content: whether each
// memory_context call's arguments were accepted or rejected.
import type { ClaudeTaskReads } from "../../../src/knowledge/task-reads.ts";

export type ContextRecords = ReturnType<ClaudeTaskReads["contextRecords"]>;

/** One memory_context call at the tool boundary, content-free. */
export interface BoundaryCall {
  accepted: boolean;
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
  schema: "r1-delivery-class/1";
  class: DeliveryClass;
  /** The packet's transport stage: the slot's, handed if any attempt carrying the packet was handed, else unknown. */
  packetStage: "handed" | "unknown" | null;
  /** Each attempt's own stage, reported but not classifying. */
  attempts: Array<{ attempt: number; outcome: string; transport: string | null; initiator: string | null; grantLive: boolean | null }>;
  /** Where the engine's records and the boundary's disagree; reported, and never resolved in D's favour. */
  notes: string[];
}

const CARRIES_PACKET = new Set(["released", "released-empty"]);

/** Classifies one D receiver. Pure: the same records always give the same row. */
export function classifyDelivery(records: ContextRecords, boundary: readonly BoundaryCall[]): DeliveryClassification {
  const notes: string[] = [];
  const attempts = records.attempts.map((a) => ({
    attempt: a.attempt,
    outcome: a.outcome,
    transport: a.transport,
    initiator: a.initiator,
    grantLive: a.grantLive,
  }));
  const slot = records.slot;
  let packetStage: DeliveryClassification["packetStage"] = null;
  if (slot) {
    const anyHanded = slot.transport === "handed" || records.attempts.some((a) => CARRIES_PACKET.has(a.outcome) && a.transport === "handed");
    packetStage = anyHanded ? "handed" : "unknown";
    if (anyHanded && slot.transport !== "handed") notes.push("An attempt carrying the packet was handed, but the slot's stage isn't.");
  }
  const out = (c: DeliveryClass): DeliveryClassification => ({ schema: "r1-delivery-class/1", class: c, packetStage, attempts, notes });

  // 1. Not offered.
  if (!records.offered) return out({ row: 1, kind: "fault", label: "not-offered" });
  // 2. A packet was released, and its transport stage is unknown.
  if (slot && packetStage === "unknown") return out({ row: 2, kind: "fault", label: "transport-unknown" });
  // 3. Released with entries and handed. 4. Released empty and handed.
  if (slot && packetStage === "handed") {
    const entries = slot.released?.length ?? null;
    if (entries === null || entries !== slot.items) {
      notes.push("The slot's released entries don't match its item count.");
      return out({ row: 8, kind: "indeterminate", label: "indeterminate" });
    }
    return entries > 0 ? out({ row: 3, kind: "treatment", label: "delivered" }) : out({ row: 4, kind: "treatment", label: "nothing-matched" });
  }
  // From here no packet was released.
  // 5. Offered, but the receiver never called the tool: no attempt in the engine and no call at the boundary.
  if (records.attempts.length === 0 && boundary.length === 0) return out({ row: 5, kind: "treatment", label: "not-requested" });
  // 6. At least one call whose arguments were accepted was refused by the store while the grant was live and unrevoked.
  if (records.attempts.some((a) => a.outcome === "refused" && a.grantLive === true))
    return out({ row: 6, kind: "fault", label: "store-refused-live-grant" });
  // 7. Every call was rejected at the tool boundary for its argument shape: the engine and the boundary must agree.
  const engineAllRejected = records.attempts.length > 0 && records.attempts.every((a) => a.outcome === "rejected-arguments");
  const boundaryAllRejected = boundary.length > 0 && boundary.every((c) => !c.accepted);
  if (engineAllRejected && boundaryAllRejected && boundary.length === records.attempts.length)
    return out({ row: 7, kind: "agent", label: "invalid-request" });
  if (engineAllRejected !== boundaryAllRejected || (engineAllRejected && boundary.length !== records.attempts.length))
    notes.push("The tool boundary's record and the engine's attempts disagree.");
  // 8. Anything else, including records that can't tell an invalid call from a store refusal.
  return out({ row: 8, kind: "indeterminate", label: "indeterminate" });
}

/** Whether a classification is an infrastructure fault under the fault rules. */
export const deliveryFault = (c: DeliveryClassification) => c.class.kind === "fault";
