// Private controller. No model endpoint, account, billing permission or live grant.
// Dispatch only through a separately qualified receiver. Never retry a scheduled slot.
import { createHash, randomUUID } from "node:crypto";
import { preflightStudyLookup } from "../codex-qualification/study-access.ts";
import { createStudyJournal } from "./codex-journal.ts";
import { lookupChallenges, verifyLookupCopies } from "./codex-lookup.ts";
import { type CodexStudy, prepareCodexTrial } from "./codex-trial.ts";
import { assemble } from "./packet.ts";
import { trialDigest, type TrialPlan } from "./trial.ts";

type Case = CodexStudy["cases"][number];
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}

// Exercise three new projections with the same implementation the native receiver uses.
// No canary body, rubric, allocation sequence or nomination metadata goes into a request.
export function lookupFixture(c: Case) {
  const key = trialDigest(["excluded", c.id, c.sources]);
  const body = "Excluded rehearsal row " + key;
  const fixture = {
    task: c.task,
    sources: c.sources,
    excluded: {
      source: "excluded-" + key,
      revision: "outside-" + key,
      visible: false,
      observedAt: 0,
      body,
      digest: createHash("sha256").update(body).digest("hex"),
    },
  };
  return fixture;
}

export function preflightLookup(c: Case) {
  const fixture = lookupFixture(c);
  const { commitment, requests } = lookupChallenges(fixture);
  const copies = (["A", "H", "D"] as const).map((arm) => preflightStudyLookup(arm, c.sources, requests));
  return { commitment, ...verifyLookupCopies(fixture, commitment, copies), copiesDigest: trialDigest(copies) };
}

export function prepareExecution(study: CodexStudy) {
  const input = structuredClone(study);
  const plan = prepareCodexTrial(input);
  const parity = plan.cases.map(({ id }) => ({ id, ...preflightLookup(input.cases.find((c) => c.id === id)!) }));
  const digest = trialDigest({ plan: plan.digest, parity });
  return { input, plan, parity, digest };
}

export type Execution = ReturnType<typeof prepareExecution>;

export function dispatchSlot(batch: Execution, index: number, unit: string, enrollment: string) {
  const { input, plan } = batch;
  const slot = plan.schedule[index];
  check(Number.isSafeInteger(index) && slot, "invalid slot");
  const c = input.cases.find((row) => row.id === slot.caseId)!;
  const { objective, sources, task, taskRevision, nominations } = c;
  const packet =
    slot.arm === "A"
      ? null
      : assemble(sources, task, {
          unit,
          enrollment,
          taskRevision,
          query: objective,
          delivery: "push",
          selector: "fts5-bm25-v1",
          budget: plan.packetBytes,
          ...(slot.arm === "H" ? { nominations } : {}),
        });
  const request = structuredClone({
    unit,
    enrollment,
    arm: slot.arm,
    objective,
    sources,
    task,
    taskRevision,
    nominations: slot.arm === "H" ? nominations : [],
    frame: packet?.text ?? null,
    version: input.runtime.version,
    sha256: input.runtime.executableDigest,
    lookupDigest: trialDigest(sources),
    toolLimit: plan.options.toolLimit,
  });
  return { request, revisions: packet?.packet.entries.map((entry) => entry.revision) ?? [], bytes: packet?.bytes ?? 0 };
}
export type Dispatch = ReturnType<typeof dispatchSlot>["request"] & { startedAt: number; signal: AbortSignal };

interface Hooks<T> {
  receive(request: Dispatch): Promise<T>;
  // Reject on any discrepancy before the next dispatch. Return the private record to retain.
  validate(index: number, issued: { unit: string; enrollment: string; startedAt: number }, result: T): unknown;
  failure(error: unknown, returned: T | undefined): unknown;
}

// A durable start without an end identifies a possible launch after a crash.
// Unknown outcomes block the whole batch. They are never rewritten as non-launches.
export async function runSchedule<T>(study: CodexStudy, retained: { plan: string; execution: string }, path: string, signal: AbortSignal, hooks: Hooks<T>) {
  const batch = prepareExecution(study);
  const { plan } = batch;
  check(plan.digest === retained.plan && batch.digest === retained.execution, "preflight changed");
  const journal = createStudyJournal(path, plan, retained.plan);
  for (let i = 0; i < plan.schedule.length; i++) {
    journal.start(i);
    let returned: T | undefined;
    let record: unknown;
    try {
      signal.throwIfAborted();
      const issued = { unit: randomUUID(), enrollment: randomUUID(), startedAt: Math.floor(performance.now()) };
      const deadline = AbortSignal.timeout(plan.capMs);
      const stop = AbortSignal.any([signal, deadline]);
      const { request } = dispatchSlot(batch, i, issued.unit, issued.enrollment);
      stop.throwIfAborted();
      const result = await hooks.receive({ ...request, startedAt: issued.startedAt, signal: stop });
      returned = result;
      record = hooks.validate(i, issued, result);
      stop.throwIfAborted();
      check(performance.now() - issued.startedAt <= plan.capMs, "assignment exceeded deadline");
    } catch (error) {
      journal.interrupt(i, { cancelled: signal.aborted, observed: hooks.failure(error, returned) ?? null });
      throw error;
    }
    journal.finish(i, record);
  }
  return journal.seal();
}

export function assertDistinctRoutes(
  plan: TrialPlan,
  records: readonly { unit: string; enrollment: string; sessionDigest: string; workspaceDigest: string }[],
) {
  check(records.length <= plan.schedule.length, "excess routes");
  for (const field of ["unit", "enrollment", "sessionDigest", "workspaceDigest"] as const) {
    check(new Set(records.map((r) => r[field])).size === records.length, "reused assignment route");
  }
}
