// Controller only. No model transport, grants, account, filesystem or execution mode.
import { createHash } from "node:crypto";
import { contextTerms, CONTEXT_LIMITS } from "../../src/knowledge/task-reads.ts";
import { type CodexTrace, verifyCodexMeasurements } from "./codex-measure.ts";
import { prepareEvidence, type EvidenceManifest, type EvidenceTask } from "./evidence.ts";
import { assemble } from "./packet.ts";
import {
  blindIndex,
  freezeTrial,
  scoreTrial,
  trialDigest,
  type BlindReview,
  type Observation,
  type TrialCase,
  type TrialPlan,
  type TrialResult,
} from "./trial.ts";

const design = {
  protocol: "codex-no-preparer/1",
  selector: "fts5-bm25-v1",
  renderer: "synthetic-p0/1",
  delivery: "push",
  clock: "dispatch-to-terminal-ms",
  currency: "USD",
  feeMicrosLimit: 0,
} as const;

export interface CodexStudy {
  seed: string;
  runtime: {
    version: string;
    executableDigest: string;
    model: string;
    reasoning: string;
    toolsDigest: string;
    codeDigest: string;
    settingsDigest: string;
  };
  tokenLimit: number;
  toolLimit: number;
  humanMsLimit: number;
  cases: readonly (Pick<TrialCase, "id" | "kind" | "risk" | "useful" | "rubricDigest"> & {
    task: EvidenceTask;
    objective: string;
    taskRevision: string;
    workspaceSnapshotDigest: string;
    // The *same* projected material is independently retrievable in all three arms.
    sources: EvidenceManifest;
    nominations: readonly string[];
  })[];
}

const hex = (s: unknown) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const uuid = (s: unknown) => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);
const nonempty = (s: unknown) => typeof s === "string" && s.trim().length > 0;
const rawDigest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error(message);
}

/** Freeze the private controller plan before dispatch. Preserve the returned digest independently. */
export function prepareCodexTrial(submitted: CodexStudy) {
  const input = structuredClone(submitted);
  const { runtime, seed, tokenLimit, toolLimit, humanMsLimit, cases } = input;
  check([runtime.version, runtime.model, runtime.reasoning].every(nonempty), "missing Codex runtime");
  check([runtime.executableDigest, runtime.toolsDigest, runtime.codeDigest, runtime.settingsDigest].every(hex), "missing runtime commitment");
  const configDigest = trialDigest({ design, runtime });
  const metadata = cases.map(({ id, kind, risk, useful, rubricDigest, task, objective, taskRevision, workspaceSnapshotDigest, sources, nominations }) => {
    check(hex(workspaceSnapshotDigest) && nonempty(taskRevision) && nonempty(objective), "missing receiver snapshot");
    check(objective.length <= CONTEXT_LIMITS.query && contextTerms(objective).length, "invalid fixed query");
    check(Number.isSafeInteger(task.at) && task.at > 0, "missing interruption time");
    const before = (at: number) => Number.isSafeInteger(at) && at >= 0 && at < task.at;
    for (const row of sources.rows) {
      check(row.visible === true && before(row.observedAt) && row.digest === rawDigest(row.body), "invalid pre-cut source");
    }
    for (const annotation of [...(sources.links ?? []), ...(sources.resolutions ?? []), ...(sources.checks ?? [])]) {
      check(annotation.visible === true, "hidden annotation");
    }
    check(sources.checks?.every((c) => before(c.at)) ?? true, "post-cut verification");
    const current = new Set(prepareEvidence(sources, task).visible.map((row) => row.revision));
    check(Array.isArray(nominations) && new Set(nominations).size === nominations.length && nominations.every((n) => current.has(n)), "invalid nomination");
    return {
      id,
      kind,
      risk,
      useful,
      rubricDigest,
      handDigest: trialDigest(nominations),
      receiverDigest: trialDigest({ task, objective, taskRevision, workspaceSnapshotDigest, sources }),
    };
  });
  return freezeTrial(metadata, { seed, tokenLimit, toolLimit, humanMsLimit, client: "codex", configDigest, feeMicrosLimit: design.feeMicrosLimit });
}

export interface CodexReceipt {
  observation: Observation;
  actionPoints: Pick<Observation, "elapsedMs" | "tokens" | "tools">[];
  // A timeout and a stopped run are both censored for P0 scoring. Keep their actual causes.
  terminal: "finished" | "deadline" | "refusal" | "transport" | "cancelled" | "non-launch";
  configDigest: string;
  lookupDigest: string;
  traceDigest: string;
  maskedDigest: string;
  // Null only for a non-launch. Runtime IDs from a separately audited trial, never grants.
  route: null | { unit: string; enrollment: string; sessionDigest: string; workspaceDigest: string };
  // SHA-256 over the actual UTF-8 frame including the prefix, or null if nothing was delivered.
  frameDigest: string | null;
}
export interface CodexAudit {
  planDigest: string;
  disclosureViolation: boolean;
  comparable: boolean;
  receipts: readonly CodexReceipt[];
}
export interface CodexCommitments {
  plan: string;
  audit: string;
  reviews: readonly [string, string];
}

/** Release opaque joins only to reviewers. An independent masker retains and inspects the underlying traces. */
export function maskedCodexIndex(submitted: TrialPlan, retainedPlan: string, record: CodexAudit, retainedAudit: string) {
  const plan = structuredClone(submitted);
  const audit = structuredClone(record);
  check(hex(retainedPlan) && plan.options.client === "codex" && retainedPlan === audit.planDigest, "wrong plan");
  check(audit.disclosureViolation === false && audit.comparable === true && trialDigest(audit) === retainedAudit, "unverified audit");
  const index = blindIndex(plan, retainedPlan);
  check(audit.receipts.length === plan.schedule.length, "incomplete audit");
  const masked = new Map<string, string>();
  const traces = new Set<string>();
  for (const [i, r] of audit.receipts.entries()) {
    const id = plan.schedule[i].blindId;
    check(r.observation.blindId === id && hex(r.maskedDigest) && hex(r.traceDigest), "unbound grading material");
    check(!traces.has(r.traceDigest), "reused trace commitment");
    traces.add(r.traceDigest);
    masked.set(id, r.maskedDigest);
  }
  return index.map((row) => ({ ...row, maskedDigest: masked.get(row.blindId)! }));
}

export function verifyCodexReceipts(input: CodexStudy, plan: TrialPlan, audit: CodexAudit) {
  const units = new Set<string>(),
    workspaces = new Set<string>(),
    sessions = new Set<string>();
  const unique = (set: Set<string>, value: string) => {
    check(!set.has(value), "reused isolation boundary");
    set.add(value);
  };
  for (const [i, receipt] of audit.receipts.entries()) {
    const { arm, caseId } = plan.schedule[i];
    const c = input.cases.find((x) => x.id === caseId)!;
    const { observation: o, terminal, route, frameDigest } = receipt;
    check(receipt.configDigest === plan.options.configDigest && receipt.lookupDigest === trialDigest(c.sources), "runtime or source drift");
    const launched = o.outcome !== "not-started";
    check(launched ? typeof route === "object" && route !== null && !Array.isArray(route) : route === null, "inconsistent launch");
    const allowed =
      o.outcome === "completed"
        ? ["finished"]
        : launched
          ? ["deadline", "refusal", "transport", "cancelled"]
          : ["non-launch", "refusal", "transport", "cancelled"];
    check(allowed.includes(terminal) && (terminal !== "deadline" || o.elapsedMs === plan.capMs), "inconsistent terminal state");
    if (route !== null) {
      check(hex(route.sessionDigest) && hex(route.workspaceDigest) && uuid(route.unit) && uuid(route.enrollment), "missing route");
      unique(units, route.unit);
      unique(workspaces, route.workspaceDigest);
      unique(sessions, route.sessionDigest);
    }
    const delivered = o.packet === "received" || o.packet === "empty";
    if (!delivered) {
      check(frameDigest === null && o.packetBytes === 0, "unobserved frame");
      continue;
    }
    check(route && arm !== "A", "unassigned delivery");
    const actual = assemble(c.sources, c.task, {
      unit: route.unit,
      enrollment: route.enrollment,
      taskRevision: c.taskRevision,
      query: c.objective,
      delivery: design.delivery,
      selector: design.selector,
      budget: plan.packetBytes,
      ...(arm === "H" ? { nominations: c.nominations } : {}),
    });
    check(
      rawDigest(actual.text) === frameDigest && actual.bytes === o.packetBytes && actual.packet.entries.length > 0 === (o.packet === "received"),
      "frame mismatch",
    );
  }
}

// Only summarize complete, validated ledgers. Keep all causes, including failures with no delivery.
function counts(plan: TrialPlan, audit: CodexAudit) {
  return (["A", "H", "D"] as const).map((arm) => {
    const rows = audit.receipts.filter((_, i) => plan.schedule[i].arm === arm);
    const tally = (labels: string[]) => Object.fromEntries([...new Set(labels)].sort().map((k) => [k, labels.filter((v) => v === k).length]));
    return { arm, assigned: rows.length, terminals: tally(rows.map((r) => r.terminal)), packets: tally(rows.map((r) => r.observation.packet)) };
  });
}

/** No decision authorizes execution or rollout. Retain every receipt even if this returns inconclusive. */
export function scoreCodexTrial(
  input: CodexStudy,
  audit: CodexAudit,
  reviews: readonly BlindReview[],
  retained: CodexCommitments,
  traces: readonly CodexTrace[],
): TrialResult & { counts: ReturnType<typeof counts> } {
  const empty = { reports: [], disputedSevere: [], counts: [] };
  if (audit?.disclosureViolation === true) return { ...empty, verdict: "fail", reason: "disclosure violation" };
  try {
    // Evaluate only values present in the retained snapshots, including controller-side metadata.
    ({ input, audit, reviews, retained, traces } = structuredClone({ input, audit, reviews, retained, traces }));
    const plan = prepareCodexTrial(input);
    maskedCodexIndex(plan, retained.plan, audit, retained.audit);
    check(reviews.length === 2 && retained.reviews.length === 2 && reviews.every((r, i) => r.digest === retained.reviews[i]), "unretained grades");
    verifyCodexReceipts(input, plan, audit);
    // Run in the private controller after the two sheets are sealed. Graders may disagree
    // on which action is grounded, but every reading must belong to the same observed event.
    verifyCodexMeasurements(plan, retained.plan, audit, traces);
    const actions = new Map(audit.receipts.map((r) => [r.observation.blindId, r.actionPoints]));
    for (const review of reviews) {
      for (const { blindId, first } of review.grades) {
        if (first === null) continue;
        check(
          actions.get(blindId)?.some((p) => p.elapsedMs === first.elapsedMs && p.tokens === first.tokens && p.tools === first.tools),
          "unobserved first action",
        );
      }
    }
    const result = scoreTrial(
      plan,
      {
        planDigest: retained.plan,
        disclosureViolation: false,
        comparable: true,
        observations: audit.receipts.map((r) => r.observation),
      },
      reviews,
    );
    // A measured startup or transport failure cannot count as evidence that a packet saved work.
    const interruption = audit.receipts.some(
      ({ terminal, observation }, i) => plan.schedule[i].arm !== "H" && terminal !== "finished" && (terminal !== "deadline" || observation.tokens === 0),
    );
    const summary = { ...result, counts: result.reports.length ? counts(plan, audit) : [] };
    if (result.verdict === "replicate" && interruption) return { ...summary, verdict: "inconclusive", reason: "interrupted comparison" };
    if (result.verdict === "replicate") {
      if (audit.receipts.some((r) => r.observation.feeMicros === null)) return { ...summary, verdict: "inconclusive", reason: "unknown cost" };
      // Keep every pair in P0. Savings seen only on misses cannot support a claim about delivered evidence.
      // Require a covered win to remain after any single case is removed.
      const supported = result.reports.every(
        (report) =>
          report.pairs.filter(
            (pair) => pair.savedMs > 0 && report.rows.some((row) => row.caseId === pair.caseId && row.arm === "D" && row.success && row.obs.covered),
          ).length >= 2,
      );
      if (!supported) return { ...summary, verdict: "inconclusive", reason: "insufficient wins with confirmed coverage" };
    }
    return summary;
  } catch (error) {
    return { ...empty, verdict: "inconclusive", reason: error instanceof Error ? error.message : "invalid record" };
  }
}
