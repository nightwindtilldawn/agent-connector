// The seam for R1's live orchestration, which isn't built yet. Nothing implements this interface in this change, and
// nothing here launches a session. The interface records what the orchestration must provide, so the pure components
// (preparation checks, records, classification, masking, targets) can be reviewed against it now.
//
// An implementation must:
//   - run preparation checks (preparation/prerun.ts) immediately before execution, and stop unless all pass;
//   - obtain a permit from preparation/authorization.ts for every case attempt and every probe, before launching it;
//     request attempt 2 of a case only when execution/records.ts pairStatus says "rerun-required";
//   - launch every preparer and receiver as a fresh session in its own private engine and scratch workspace, through
//     the existing launchers and their safeguards (entry-point allowlists, no purchased credits, pinned builds), which
//     need their own reviewed change before they accept an R1 runner;
//   - measure handoffs with protocol.ts measureHandoff, refusing and never truncating an oversized one;
//   - pass only the arm's own handoff to its receiver, and never name an arm in a prompt or tool;
//   - record, without content, each memory_context call's acceptance at the tool boundary, and every task's
//     r1-task/1 record, including interventions and builds checked before and after the task;
//   - classify every D receiver with execution/delivery-outcome.ts and write it to the run log before any scoring;
//   - keep answers and the coordinator's mapping apart from the readers' file (evaluation/mask.ts scorerFile).
import type { Arm, Harness } from "../protocol.ts";
import type { BoundaryCall, ContextRecords } from "./delivery-outcome.ts";
import type { TaskRecord } from "./records.ts";

export interface PreparationRun {
  record: TaskRecord;
  /** The accepted handoff, kept by the coordinator only; null when the preparation timed out. */
  handoff: string | null;
}

export interface ReceiverRun {
  record: TaskRecord;
  /** The final answer, kept by the coordinator only until masking; null without one. */
  answer: string | null;
  /** D only: the engine's content-free delivery records for the receiver's unit, and the tool boundary's. */
  delivery?: { records: ContextRecords; boundary: BoundaryCall[] };
}

export interface R1Execution {
  prepare(input: { case: number; attempt: number; arm: Arm; harness: Harness; handoffLimit: number }): Promise<PreparationRun>;
  receive(input: { case: number; attempt: number; arm: Arm; harness: Harness; handoff: string; packetBudget: number }): Promise<ReceiverRun>;
}
