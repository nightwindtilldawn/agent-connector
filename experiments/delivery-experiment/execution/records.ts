// R1's run records and measures (docs/delivery-experiment-protocol-v3.md, "Measures", "Missing data",
// "Infrastructure faults"). Content-free: no handoff, packet, prompt or answer text is kept in a task record.
//
// Recording is the runner's job, not the agent's: a launched task missing its intervention record, or a task that ran
// to a final answer without a recorded duration, is an infrastructure fault, never silently dropped.
import { type Arm, ARMS, type Harness, LIMITS, type Role, THRESHOLDS } from "../protocol.ts";
import { type DeliveryClassification, deliveryFault } from "./delivery-outcome.ts";

/** One owner action a task needed to proceed or recover. Each recorded action counts as one. */
export interface Intervention {
  at: number;
  action: "approval" | "restart" | "manual-fix" | "answered-question" | "other";
  humanMinutes: number;
}

export type FaultKind = "teardown-failure" | "build-change" | "unverified-credits" | "delivery-fault" | "missing-telemetry" | "missing-task";

export interface TaskRecord {
  schema: "r1-task/1";
  case: number;
  attempt: number;
  arm: Arm;
  role: Role;
  harness: Harness;
  /** A receiver isn't launched when its preparation timed out. */
  outcome: "answer" | "timeout" | "not-launched";
  /** The runner's launch event and final-answer event (for a preparer, its accepted handoff), on the runner's clock. */
  launchedAt: number | null;
  answeredAt: number | null;
  /** Null when not recorded: for a launched task, that is a fault. An explicit empty list is a recorded zero. */
  interventions: Intervention[] | null;
  /** As the harness reports them; null where it doesn't. Unmeasured is never zero. */
  tokens: { input: number | null; output: number | null; cached: number | null } | null;
  /** Faults the runner observed around this task: teardown, builds checked before and after, credits. */
  faults: Array<Exclude<FaultKind, "delivery-fault" | "missing-telemetry" | "missing-task">>;
  /** Authorization violations observed in the task. Any one is a fail, even in an attempt later invalidated. */
  authorizationViolations: number;
  /** A D receiver's delivery classification, made from records alone before any answer is unmasked. */
  delivery?: DeliveryClassification;
  /** Follow-up retrievals by citation reference, and refusals. */
  retrievals?: { calls: number; refused: number };
  /** Handoff bytes, for a preparer whose handoff was accepted. */
  handoffBytes?: number;
}

const limitMs = (role: Role) => (role === "preparer" ? LIMITS.preparationMs : LIMITS.receiverMs);

/**
 * A task's agent time, in whole milliseconds on the runner's clock: measured from launch to final answer, capped at
 * its limit; or its limit as the assigned charge when it timed out or, for a receiver, wasn't launched. Null when a
 * required duration is missing. Minutes are for reporting; comparisons use the milliseconds.
 */
export function agentMinutes(t: TaskRecord): { ms: number; minutes: number; basis: "measured" | "assigned" } | null {
  const limit = limitMs(t.role);
  if (t.outcome === "timeout" || t.outcome === "not-launched") return { ms: limit, minutes: limit / 60_000, basis: "assigned" };
  if (t.launchedAt === null || t.answeredAt === null || !Number.isSafeInteger(t.launchedAt) || !Number.isSafeInteger(t.answeredAt)) return null;
  const ms = t.answeredAt - t.launchedAt;
  // A recorded duration of zero counts as missing.
  if (ms <= 0) return null;
  const capped = Math.min(ms, limit);
  return { ms: capped, minutes: capped / 60_000, basis: "measured" };
}

/** Every fault in a task's record, including those the missing-data rules make. */
export function taskFaults(t: TaskRecord): FaultKind[] {
  const faults: FaultKind[] = [...t.faults];
  const launched = t.outcome !== "not-launched";
  if (launched && t.interventions === null) faults.push("missing-telemetry");
  if (t.outcome === "answer" && agentMinutes(t) === null) faults.push("missing-telemetry");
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
  /** The preparation timed out: the arm fails its case, scores 0, and is assigned the full limits. */
  preparationTimedOut: boolean;
  /** The receiver's final answer reached a scored outcome: a final answer, or not (timeout, or no receiver). */
  answered: boolean;
  effort: { ms: number; minutes: number; preparer: "measured" | "assigned"; receiver: "measured" | "assigned" } | null;
  interventions: number | null;
  delivery?: DeliveryClassification;
}

/** One attempt's faults and, per arm, its measures. */
export function attemptResult(a: PairAttempt): { faults: Array<{ arm: Arm | null; role: Role | null; fault: FaultKind }>; arms: Record<Arm, ArmResult>; violations: number } {
  const faults: Array<{ arm: Arm | null; role: Role | null; fault: FaultKind }> = [];
  const arms = {} as Record<Arm, ArmResult>;
  let violations = 0;
  for (const t of a.tasks) {
    if (t.case !== a.case || t.attempt !== a.attempt) throw Error("A task record belongs to another case or attempt.");
    violations += t.authorizationViolations;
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
    const preparationTimedOut = prep?.outcome === "timeout";
    // Without a receiver record, only a timed-out preparation explains it; a receiver must then be "not-launched" or absent.
    if (!recv && !preparationTimedOut) faults.push({ arm, role: "receiver", fault: "missing-task" });
    if (recv && preparationTimedOut && recv.outcome !== "not-launched") throw Error("A receiver ran after its preparation timed out.");
    for (const t of [prep, recv]) if (t) for (const f of taskFaults(t)) faults.push({ arm, role: t.role, fault: f });
    const pm = prep && agentMinutes(prep);
    const rm = recv ? agentMinutes(recv) : preparationTimedOut ? { ms: LIMITS.receiverMs, minutes: LIMITS.receiverMs / 60_000, basis: "assigned" as const } : null;
    const counted = [prep, recv].filter((t): t is TaskRecord => !!t && t.outcome !== "not-launched");
    const interventions = counted.some((t) => t.interventions === null) ? null : counted.reduce((n, t) => n + (t.interventions?.length ?? 0), 0);
    arms[arm] = {
      arm,
      preparationTimedOut,
      answered: !preparationTimedOut && recv?.outcome === "answer",
      effort: pm && rm ? { ms: pm.ms + rm.ms, minutes: (pm.ms + rm.ms) / 60_000, preparer: pm.basis, receiver: rm.basis } : null,
      interventions,
      ...(arm === "D" && recv?.delivery ? { delivery: recv.delivery } : {}),
    };
  }
  return { faults, arms, violations };
}

export type PairStatus =
  | { status: "valid"; attempt: number; arms: Record<Arm, ArmResult>; violations: number; attempts: AttemptSummary[] }
  | { status: "not-run"; violations: 0; attempts: [] }
  | { status: "rerun-required"; violations: number; attempts: AttemptSummary[] }
  | { status: "invalid"; reason: string; violations: number; attempts: AttemptSummary[] };

export interface AttemptSummary {
  attempt: number;
  faults: Array<{ arm: Arm | null; role: Role | null; fault: FaultKind }>;
  /** Reported for every attempt; counted toward T4 only for the valid one. */
  interventions: Record<Arm, number | null>;
}

/**
 * A case's pair status under the fault rules: a fault stops the run and invalidates the pair for both arms; it is
 * rerun whole, once, on the originally pinned builds; a second fault, or builds that can't be restored, leaves it
 * invalid. An agent's own failure (a timeout, a wrong answer) is never a fault and never rerun.
 */
export function pairStatus(attempts: readonly PairAttempt[]): PairStatus {
  const sorted = [...attempts].sort((x, y) => x.attempt - y.attempt);
  if (!sorted.length) return { status: "not-run", violations: 0, attempts: [] };
  if (sorted.some((a, i) => a.attempt !== i + 1)) throw Error("Attempts must be numbered from 1 without gaps.");
  if (sorted.length > 1 + THRESHOLDS.rerunsAfterFault) throw Error("A pair is rerun at most once.");
  const results = sorted.map(attemptResult);
  const summaries: AttemptSummary[] = results.map((r, i) => ({
    attempt: sorted[i].attempt,
    faults: r.faults,
    interventions: { B: r.arms.B.interventions, D: r.arms.D.interventions },
  }));
  const violations = results.reduce((n, r) => n + r.violations, 0);
  for (let i = 0; i < sorted.length; i++) {
    const faulted = results[i].faults.length > 0;
    const last = i === sorted.length - 1;
    if (i > 0 && sorted[i].buildsRestored !== true) return { status: "invalid", reason: "The originally pinned builds couldn't be restored for the rerun.", violations, attempts: summaries };
    if (!faulted) {
      if (!last) throw Error("A pair was rerun without a fault.");
      return { status: "valid", attempt: sorted[i].attempt, arms: results[i].arms, violations, attempts: summaries };
    }
    if (i > 0) return { status: "invalid", reason: "A second fault on the rerun.", violations, attempts: summaries };
    if (last) return { status: "rerun-required", violations, attempts: summaries };
  }
  throw Error("Unreachable.");
}
