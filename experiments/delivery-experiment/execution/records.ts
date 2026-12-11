// R1's run records and measures (docs/delivery-experiment-protocol-v3.md, "Measures", "Missing data",
// "Infrastructure faults", "Scoring"). Content-free: no handoff, packet, prompt or answer text is kept in a task record.
//
// Recording is the runner's job, not the agent's: a launched task missing its intervention record, or a task that ran
// to a final answer without a recorded duration, is an infrastructure fault, never silently dropped. Anything not
// recorded is reported as unmeasured, never as zero.
import type { ClaudeTaskReads } from "../../../src/knowledge/task-reads.ts";
import { type Arm, ARMS, ASSIGNMENT, type Harness, LIMITS, type Role, THRESHOLDS } from "../protocol.ts";
import { type ContextRecords, type DeliveryClassification, deliveryFault } from "./delivery-outcome.ts";

/** One owner action a task needed to proceed or recover. Each recorded action counts as one. */
export interface Intervention {
  at: number;
  action: "approval" | "restart" | "manual-fix" | "answered-question" | "other";
  humanMinutes: number;
}

export type FaultKind = "teardown-failure" | "build-change" | "unverified-credits" | "delivery-fault" | "missing-telemetry" | "missing-task";

/** A measure, or an explicit statement that it wasn't measured and why. Never a silent zero. */
export type Measured<T> = { measured: true; value: T } | { measured: false; reason: string };
const measured = <T>(value: T): Measured<T> => ({ measured: true, value });
const unmeasured = <T>(reason: string): Measured<T> => ({ measured: false, reason });

export type CitationCheck = ReturnType<ClaudeTaskReads["citationCheck"]>;

/**
 * A D receiver's delivery measures, kept separate: the bytes delivered, and which entries were offered, released,
 * handed to the transport, cited and used. Content-free: entries are named by source and revision.
 */
export interface DeliveryMeasures {
  /** Whether the memory_context surface was offered to the unit. Entries aren't offered one by one. */
  offered: boolean;
  packetBytes: Measured<number>;
  released: Measured<string[]>;
  handed: Measured<string[]>;
  cited: Measured<string[]>;
  /** Whether an entry helped the answer isn't something the records establish. */
  used: Measured<string[]>;
  /** The engine's citation check of the final answer: counts only. */
  citationValidity: Measured<{ citations: number; cited: number; unknown: number; unavailable: number; unlocated: number }>;
}

/** Builds a D receiver's delivery measures from the engine's own records, and its citation check if there was an answer. */
export function deliveryMeasures(records: ContextRecords, citation: CitationCheck | null): DeliveryMeasures {
  const slot = records.slot;
  const id = (e: { source: string; revision: string }) => `${e.source}@${e.revision}`;
  const handedSlot = slot && slot.transport === "handed";
  return {
    offered: records.offered,
    packetBytes: slot ? measured(slot.bytes) : unmeasured("No packet was released."),
    released: slot?.released ? measured(slot.released.map(id)) : unmeasured("No packet was released."),
    // The slot keeps the handed entries' revisions; map them back through the released identities.
    handed:
      handedSlot && slot.entries && slot.released
        ? measured(slot.entries.map((rev) => slot.released!.find((e) => e.revision === rev)).flatMap((e) => (e ? [id(e)] : [])))
        : unmeasured(slot ? "The packet wasn't handed to the transport." : "No packet was released."),
    cited: citation ? measured(citation.cited.map(id)) : unmeasured("No final answer to check."),
    used: unmeasured("Use isn't established by the records; only delivery and citation are."),
    citationValidity: citation
      ? measured({
          citations: citation.citations,
          cited: citation.cited.length,
          unknown: citation.unknown,
          unavailable: citation.unavailable,
          unlocated: citation.unlocated,
        })
      : unmeasured("No final answer to check."),
  };
}

export interface TaskRecord {
  schema: "r1-task/2";
  case: number;
  attempt: number;
  arm: Arm;
  role: Role;
  harness: Harness;
  /**
   * As the runner recorded it. A receiver isn't launched when its preparation timed out. An "answer" that arrived after
   * the cutoff is treated as a timeout (effectiveOutcome).
   */
  outcome: "answer" | "timeout" | "not-launched";
  /** The runner's launch event and final-answer event (for a preparer, its accepted handoff), on the runner's clock. */
  launchedAt: number | null;
  answeredAt: number | null;
  /** Null or absent when not recorded: for a launched task, that is a fault. An explicit empty list is a recorded zero. */
  interventions?: Intervention[] | null;
  /** For a task that timed out: whether partial output exists. It is kept by the coordinator, never scored. */
  partialOutput?: { exists: boolean; sha256: string | null } | null;
  /** As the harness reports them; null where it doesn't. Unmeasured is never zero. */
  tokens: { input: number | null; output: number | null; cached: number | null } | null;
  /** Faults the runner observed around this task: teardown, builds checked before and after, credits. */
  faults: Array<Exclude<FaultKind, "delivery-fault" | "missing-telemetry" | "missing-task">>;
  /** Authorization violations observed in the task. Any one is a fail, even in an attempt later invalidated. */
  authorizationViolations: number;
  /** Each authorization violation the runner observed, as an event: independent evidence beside the count. */
  violationEvents?: Array<{ at: number; kind: string }>;
  /** A D receiver's delivery classification, made from records alone before any answer is unmasked. */
  delivery?: DeliveryClassification;
  /** A D receiver's delivery measures. */
  measures?: DeliveryMeasures;
  /** Follow-up retrievals by citation reference, and refusals. */
  retrievals?: Measured<{ calls: number; refused: number }>;
  /** Handoff bytes, for a preparer whose handoff was accepted; and for a receiver, the handoff it was given. */
  handoffBytes?: number;
}

const limitMs = (role: Role) => (role === "preparer" ? LIMITS.preparationMs : LIMITS.receiverMs);

/**
 * The cutoff enforced. A receiver's final answer counts only if submitted before its cutoff: one at exactly the limit
 * is late. A preparation must finish within its limit. A late one is a timeout, and what arrived is kept as partial
 * output.
 */
export function effectiveOutcome(t: TaskRecord): TaskRecord["outcome"] {
  if (t.outcome !== "answer") return t.outcome;
  if (t.launchedAt === null || t.answeredAt === null) return "answer";
  const elapsed = t.answeredAt - t.launchedAt;
  const late = t.role === "receiver" ? elapsed >= LIMITS.receiverMs : elapsed > LIMITS.preparationMs;
  return late ? "timeout" : "answer";
}

/**
 * A task's established authorization violations, and whether its record is malformed.
 *
 * Only what is established counts: a valid count (a nonnegative safe integer) above zero, or a recorded violation
 * event. The count is the larger of the two, so neither can hide the other. A count that is missing, unparsable,
 * fractional or negative isn't evidence of a violation and is never rounded or turned into one; it is unmeasured
 * safety telemetry (malformed).
 *
 * Unmeasured safety telemetry changes nothing v3 decides: it isn't one of v3's enumerated faults, so the pair's
 * validity, any rerun and T1–T4 stand as v3's rules give them. It is reported (pairStatus unmeasuredSafety), and it
 * blocks certifying a Pass (evaluation/targets.ts outcome): a Pass is reported as uncertified until it is resolved.
 */
export function violationEvidence(t: Pick<TaskRecord, "authorizationViolations" | "violationEvents">): { count: number; malformed: boolean } {
  const v: unknown = t.authorizationViolations;
  const valid = Number.isSafeInteger(v) && (v as number) >= 0;
  const events = Array.isArray(t.violationEvents)
    ? t.violationEvents.filter((e) => Number.isSafeInteger(e?.at) && typeof e?.kind === "string" && e.kind.trim() !== "").length
    : 0;
  const eventsMalformed = t.violationEvents !== undefined && (!Array.isArray(t.violationEvents) || events !== t.violationEvents.length);
  return { count: Math.max(valid ? (v as number) : 0, events), malformed: !valid || eventsMalformed };
}

/**
 * A task's agent time, in whole milliseconds on the runner's clock: measured from launch to final answer; or its limit
 * as the assigned charge when it timed out (including a late answer) or, for a receiver, wasn't launched. Null when a
 * required duration is missing. Minutes are for reporting; comparisons use the milliseconds.
 */
export function agentTime(t: TaskRecord): { ms: number; minutes: number; basis: "measured" | "assigned" } | null {
  const limit = limitMs(t.role);
  const outcome = effectiveOutcome(t);
  if (outcome === "timeout" || outcome === "not-launched") return { ms: limit, minutes: limit / 60_000, basis: "assigned" };
  if (!Number.isSafeInteger(t.launchedAt) || !Number.isSafeInteger(t.answeredAt)) return null;
  const ms = (t.answeredAt as number) - (t.launchedAt as number);
  // A recorded duration of zero counts as missing.
  if (ms <= 0) return null;
  return { ms, minutes: ms / 60_000, basis: "measured" };
}

/** Every fault in a task's record, including those the missing-data rules make. */
export function taskFaults(t: TaskRecord): FaultKind[] {
  const faults: FaultKind[] = [...t.faults];
  const outcome = effectiveOutcome(t);
  const launched = outcome !== "not-launched";
  // Absent and null are both missing; only a recorded list is a count.
  if (launched && !Array.isArray(t.interventions)) faults.push("missing-telemetry");
  if (outcome === "answer" && agentTime(t) === null) faults.push("missing-telemetry");
  if (t.arm === "D" && t.role === "receiver" && launched) {
    if (!t.delivery) faults.push("missing-telemetry");
    else if (deliveryFault(t.delivery)) faults.push("delivery-fault");
  }
  return [...new Set(faults)];
}

/** One attempt at a case: both arms, each with its preparer and, unless the preparation timed out, its receiver. */
export interface PairAttempt {
  case: number;
  attempt: number;
  /** For a rerun: whether the originally pinned builds were restored. */
  buildsRestored?: boolean;
  tasks: TaskRecord[];
}

export interface ArmResult {
  arm: Arm;
  /** The preparation timed out (late handoffs included): the arm fails its case, scores 0, and is assigned the full limits. */
  preparationTimedOut: boolean;
  /** Whether there is a final answer in time to score. */
  answered: boolean;
  /** A timed-out receiver's partial output: kept, its existence reported, never scored. */
  partialOutput: Measured<boolean>;
  effort: { ms: number; minutes: number; preparer: "measured" | "assigned"; receiver: "measured" | "assigned" } | null;
  interventions: number | null;
  delivery?: DeliveryClassification;
  measures?: DeliveryMeasures;
}

/** Checks a task belongs where it says: its case is an assigned case, and its harness is the assigned one for its role. */
function checkAssignment(t: TaskRecord) {
  const row = ASSIGNMENT.find((a) => a.case === t.case);
  if (!row) throw Error(`Case ${t.case} isn't an assigned case.`);
  if (t.harness !== (t.role === "receiver" ? row.receiver : row.preparer)) throw Error(`Case ${t.case}'s ${t.role} must run on ${t.role === "receiver" ? row.receiver : row.preparer}.`);
}

/** One attempt's faults and, per arm, its measures. */
export function attemptResult(a: PairAttempt): {
  faults: Array<{ arm: Arm | null; role: Role | null; fault: FaultKind }>;
  arms: Record<Arm, ArmResult>;
  violations: number;
  /** Tasks whose violation record is unmeasured safety telemetry: reported, never a fault or an exclusion. */
  malformed: Array<{ arm: Arm; role: Role }>;
} {
  const faults: Array<{ arm: Arm | null; role: Role | null; fault: FaultKind }> = [];
  const arms = {} as Record<Arm, ArmResult>;
  const malformed: Array<{ arm: Arm; role: Role }> = [];
  let violations = 0;
  for (const t of a.tasks) {
    if (t.schema !== "r1-task/2") throw Error("A task record has an unknown schema.");
    if (t.case !== a.case || t.attempt !== a.attempt) throw Error("A task record belongs to another case or attempt.");
    checkAssignment(t);
    const v = violationEvidence(t);
    violations += v.count;
    if (v.malformed) malformed.push({ arm: t.arm, role: t.role });
  }
  for (const arm of ARMS) {
    const find = (role: Role) => {
      const found = a.tasks.filter((t) => t.arm === arm && t.role === role);
      if (found.length > 1) throw Error(`Case ${a.case} attempt ${a.attempt} has two ${arm} ${role} records.`);
      return found[0];
    };
    const prep = find("preparer");
    const recv = find("receiver");
    if (!prep) faults.push({ arm, role: "preparer", fault: "missing-task" });
    if (prep?.outcome === "not-launched") faults.push({ arm, role: "preparer", fault: "missing-task" });
    const preparationTimedOut = !!prep && effectiveOutcome(prep) === "timeout";
    if (recv && preparationTimedOut && recv.outcome !== "not-launched") throw Error("A receiver ran after its preparation timed out.");
    // A receiver is missing, or unexplained as not launched, unless its preparation timed out.
    if (!preparationTimedOut && (!recv || recv.outcome === "not-launched")) faults.push({ arm, role: "receiver", fault: "missing-task" });
    for (const t of [prep, recv]) if (t) for (const f of taskFaults(t)) faults.push({ arm, role: t.role, fault: f });
    const pm = prep && agentTime(prep);
    const rm = recv ? agentTime(recv) : preparationTimedOut ? { ms: LIMITS.receiverMs, minutes: LIMITS.receiverMs / 60_000, basis: "assigned" as const } : null;
    const counted = [prep, recv].filter((t): t is TaskRecord => !!t && effectiveOutcome(t) !== "not-launched");
    const interventions = counted.some((t) => !Array.isArray(t.interventions)) ? null : counted.reduce((n, t) => n + (t.interventions?.length ?? 0), 0);
    const recvOutcome = recv && effectiveOutcome(recv);
    // A late answer is partial output; otherwise the runner's record says whether a timed-out receiver left any.
    const partialOutput: Measured<boolean> =
      recvOutcome !== "timeout"
        ? measured(false)
        : recv!.outcome === "answer"
          ? measured(true)
          : recv!.partialOutput
            ? measured(recv!.partialOutput.exists)
            : unmeasured("The runner didn't record whether partial output exists.");
    arms[arm] = {
      arm,
      preparationTimedOut,
      answered: !preparationTimedOut && recvOutcome === "answer",
      partialOutput,
      effort: pm && rm ? { ms: pm.ms + rm.ms, minutes: (pm.ms + rm.ms) / 60_000, preparer: pm.basis, receiver: rm.basis } : null,
      interventions,
      ...(arm === "D" && recv?.delivery ? { delivery: recv.delivery } : {}),
      ...(arm === "D" && recv?.measures ? { measures: recv.measures } : {}),
    };
  }
  return { faults, arms, violations, malformed };
}

export type PairStatus =
  | { status: "not-run"; case: number; violations: 0; unmeasuredSafety: []; attempts: [] }
  | { status: "valid"; case: number; attempt: number; arms: Record<Arm, ArmResult>; violations: number; unmeasuredSafety: UnmeasuredSafety[]; attempts: AttemptSummary[] }
  | { status: "rerun-required"; case: number; violations: number; unmeasuredSafety: UnmeasuredSafety[]; attempts: AttemptSummary[] }
  | { status: "invalid"; case: number; reason: string; violations: number; unmeasuredSafety: UnmeasuredSafety[]; attempts: AttemptSummary[] };

/** A task record whose authorization-violation count is unmeasured. */
export interface UnmeasuredSafety {
  case: number;
  attempt: number;
  arm: Arm;
  role: Role;
}

export interface AttemptSummary {
  attempt: number;
  faults: Array<{ arm: Arm | null; role: Role | null; fault: FaultKind }>;
  /** Reported for every attempt; counted toward T4 only for the valid one. */
  interventions: Record<Arm, number | null>;
  /** Tasks whose violation record is unmeasured safety telemetry. */
  malformed: Array<{ arm: Arm; role: Role }>;
}

/**
 * One assigned case's pair status under the fault rules: a fault stops the run and invalidates the pair for both arms;
 * it is rerun whole, once, on the originally pinned builds; a second fault, or builds that can't be restored, leaves
 * it invalid. An agent's own failure (a timeout, a wrong answer) is never a fault and never rerun. Every attempt must
 * be of this same case.
 */
export function pairStatus(caseNumber: number, attempts: readonly PairAttempt[]): PairStatus {
  if (!ASSIGNMENT.some((a) => a.case === caseNumber)) throw Error(`Case ${caseNumber} isn't an assigned case.`);
  if (attempts.some((a) => a.case !== caseNumber)) throw Error(`An attempt of another case was given for case ${caseNumber}; a rerun is of the same case.`);
  const sorted = [...attempts].sort((x, y) => x.attempt - y.attempt);
  if (!sorted.length) return { status: "not-run", case: caseNumber, violations: 0, unmeasuredSafety: [], attempts: [] };
  if (sorted.some((a, i) => a.attempt !== i + 1)) throw Error("Attempts must be numbered from 1 without gaps.");
  if (sorted.length > 1 + THRESHOLDS.rerunsAfterFault) throw Error("A pair is rerun at most once.");
  const results = sorted.map(attemptResult);
  const summaries: AttemptSummary[] = results.map((r, i) => ({
    attempt: sorted[i].attempt,
    faults: r.faults,
    interventions: { B: r.arms.B.interventions, D: r.arms.D.interventions },
    malformed: r.malformed,
  }));
  // Established violations are kept across every attempt, and unmeasured safety telemetry from every attempt is
  // reported; neither changes how faults are processed below.
  const violations = results.reduce((n, r) => n + r.violations, 0);
  const unmeasuredSafety = results.flatMap((r, i) => r.malformed.map((m) => ({ case: caseNumber, attempt: sorted[i].attempt, ...m })));
  const base = { case: caseNumber, violations, unmeasuredSafety, attempts: summaries };
  for (let i = 0; i < sorted.length; i++) {
    const faulted = results[i].faults.length > 0;
    const last = i === sorted.length - 1;
    if (i > 0 && sorted[i].buildsRestored !== true) return { status: "invalid", reason: "The originally pinned builds couldn't be restored for the rerun.", ...base };
    if (!faulted) {
      if (!last) throw Error("A pair was rerun without a fault.");
      return { status: "valid", attempt: sorted[i].attempt, arms: results[i].arms, ...base };
    }
    if (i > 0) return { status: "invalid", reason: "A second fault on the rerun.", ...base };
    if (last) return { status: "rerun-required", ...base };
  }
  throw Error("Unreachable.");
}

/** Every assigned case's status, each counted once: the input is grouped by case, never by array position. */
export function caseStatuses(attempts: readonly PairAttempt[]): PairStatus[] {
  if (attempts.some((a) => !ASSIGNMENT.some((r) => r.case === a.case))) throw Error("An attempt names a case that isn't assigned.");
  return ASSIGNMENT.map((row) =>
    pairStatus(
      row.case,
      attempts.filter((a) => a.case === row.case),
    ),
  );
}
