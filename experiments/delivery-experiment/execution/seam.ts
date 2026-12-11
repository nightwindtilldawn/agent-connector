// The seam for R1's live orchestration, which isn't built yet. Nothing implements R1Execution in this change, and
// nothing here launches a session. The seam fixes what any implementation must be handed before it may act: a sealed,
// successful preflight and a permit for that exact use, and each task or probe run is consumed under the permit, once,
// in its window (requireAuthorized), so the requirements aren't comments only.
//
// An implementation must also:
//   - request attempt 2 of a case only when execution/records.ts pairStatus says "rerun-required";
//   - launch every preparer and receiver as a fresh session in its own private engine and scratch workspace, through a
//     separately reviewed launcher entry point, keeping the subscription restriction and the purchased-credit refusal
//     unchanged;
//   - measure handoffs with protocol.ts measureHandoff, refusing and never truncating an oversized one;
//   - pass only the arm's own handoff to its receiver, and never name an arm in a prompt or tool;
//   - compose every receiver's task prompt in execution/receiver-prompt.ts, with protocol.ts
//     RECEIVER_CITATION_INSTRUCTION: that file is the prompt builder the snapshot evidence must verify
//     (preparation/receiver-inventory.ts);
//   - record, without content, each memory_context call at the boundary (request id, initiator, accepted or not), and
//     every task's r1-task/2 record, including interventions, partial output and builds checked before and after;
//   - classify every D receiver with execution/delivery-outcome.ts and write it to the run log before any scoring;
//   - keep answers, partial output and the coordinator's mapping apart from the readers' file (evaluation/mask.ts).
import type { Permit, Step } from "../preparation/authorization.ts";
import { consumePermit, isPermit, isProductionPermit, OWNER_BINDING_OPEN, OWNER_BINDING, type Use, useKey } from "../preparation/authorization.ts";
import { isSealedPreflight, type Preflight } from "../preparation/preflight.ts";
import type { Arm, Harness } from "../protocol.ts";
import type { BoundaryRecord, ContextRecords } from "./delivery-outcome.ts";
import type { TaskRecord } from "./records.ts";

/** What an implementation must be handed for one use. */
export interface Authority {
  preflight: Preflight;
  permit: Permit;
}

/**
 * Called immediately before each step runs: a case attempt's task (its arm and role) or a probe's one run. Throws
 * unless the preflight is sealed and successful, the permit was minted by the production gate for exactly this use,
 * both are for the same frozen protocol, the preflight ran before the permit was issued, and the gate consumes this
 * step now: within the authorization's window, and for the first time. Nothing is retried after a refusal.
 */
export function requireAuthorized(authority: Authority, use: Use, step: Step): void {
  const { preflight, permit } = authority ?? ({} as Authority);
  if (!isSealedPreflight(preflight) || !preflight.ok) throw Error("A complete, successful preflight is required.");
  if (!isPermit(permit)) throw Error("A permit from the authorization gate is required.");
  const key = useKey(use);
  if (key === null || permit.useKey !== key) throw Error("The permit is for another use.");
  if (permit.protocolSha256 !== preflight.protocolSha256) throw Error("The permit and the preflight name different protocols.");
  if (preflight.at > permit.at) throw Error("The preflight must run before the permit is issued.");
  if (OWNER_BINDING === null) throw Error(OWNER_BINDING_OPEN);
  if (!isProductionPermit(permit)) throw Error("Only the production gate's permit can authorize execution.");
  const consumed = consumePermit(permit, step);
  if (!consumed.consumed) throw Error(consumed.reason);
}

export interface PreparationRun {
  record: TaskRecord;
  /** The accepted handoff, kept by the coordinator only; null when the preparation timed out. */
  handoff: string | null;
}

export interface ReceiverRun {
  record: TaskRecord;
  /** The final answer, kept by the coordinator only until masking; null without one. */
  answer: string | null;
  /** A timed-out receiver's partial output, kept by the coordinator, never scored. */
  partialOutput: string | null;
  /** D only: the engine's content-free delivery records for the receiver's unit, and the boundary's. */
  delivery?: { records: ContextRecords; boundary: BoundaryRecord; mode: "tool" | "push" };
}

/**
 * Each call names its case attempt; the implementation calls requireAuthorized with the task's arm and role before it
 * launches anything, so each of an attempt's four tasks runs at most once under its permit.
 */
export interface R1Execution {
  prepare(authority: Authority, input: { case: number; attempt: number; arm: Arm; harness: Harness; handoffLimit: number }): Promise<PreparationRun>;
  receive(authority: Authority, input: { case: number; attempt: number; arm: Arm; harness: Harness; handoff: string; packetBudget: number }): Promise<ReceiverRun>;
}
