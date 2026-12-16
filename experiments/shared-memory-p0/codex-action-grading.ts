// Controller-side P0 grading boundary. Only the sorted packets go to a grader.
// Independently screen the common task, visible sources and rubric before freezing.
// No free-form message text, route, packet metadata or arm label is released.
import { z } from "zod";
import { verifyCodexMeasurements, type CodexTrace } from "./codex-measure.ts";
import {
  maskedCodexIndex,
  prepareCodexTrial,
  scoreCodexTrial,
  reconcile,
  type CodexAudit,
  type CodexCommitments,
  type CodexStudy,
} from "./codex-trial.ts";
import type { CodexAction } from "./codex-wire.ts";
import { checkTrialAudit, lockReview, trialDigest, type BlindReview, type Grade } from "./trial.ts";

type Case = CodexStudy["cases"][number];
const decision = z.enum(["accept", "reject", "recheck", "abstain"]);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const citation = z.strictObject({ source: uuid, revision: uuid });
const answer = z.strictObject({ decision, citations: z.array(citation) });
const reading = z.strictObject({ elapsedMs: z.int().positive(), tokens: z.int().positive(), tools: z.int().nonnegative() });
const unknown = { source: "unknown", revision: "unknown" } as const;
const maskedAction = z.strictObject({
  decision: z.union([decision, z.literal("invalid")]),
  citations: z.array(z.union([citation, z.strictObject({ source: z.literal("unknown"), revision: z.literal("unknown") })])),
  reading,
});
const maskedRow = z.strictObject({ blindId: digest, completed: z.boolean(), actions: z.array(maskedAction) });
const prose = z.string().refine((s) => s.isWellFormed() && s.trim().length > 0);
const rubricSchema = z.strictObject({
  allowed: z.array(decision).nonempty(),
  support: z.array(citation),
  severe: z.array(decision),
  criteria: prose,
  conditions: prose,
});
const grade = z.strictObject({
  blindId: digest,
  correct: z.boolean(),
  traceable: z.boolean(),
  reliance: z.enum(["none", "wrong", "severe"]),
  first: reading.nullable(),
});
export interface CodexRubric {
  allowed: readonly CodexAction["decision"][];
  support: CodexAction["citations"];
  severe: readonly CodexAction["decision"][];
  criteria: string;
  conditions: string;
}
export type MaskedRow = z.infer<typeof maskedRow>;

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(reason);
}

function known(c: Case, ref: CodexAction["citations"][number]) {
  return c.sources.rows.some((r) => r.visible && r.source === ref.source && r.revision === ref.revision);
}

// An unknown UUID could be a session ID. Preserve the unsupported citation, never its bytes.
// Require unescaped ASCII keys and values in this constrained response format, rejecting
// duplicate keys (which JSON.parse alone would silently collapse) and unrecognized prose.
function maskAnswer(c: Case, raw: string) {
  try {
    const parsed = JSON.parse(raw);
    const result = answer.safeParse(parsed);
    if (result.success && JSON.stringify(parsed) === raw.replace(/[ \r\n\t]/g, "")) {
      return {
        decision: result.data.decision,
        citations: result.data.citations.map((ref) => (known(c, ref) ? ref : { ...unknown })),
      };
    }
  } catch {
    // Retain this action as invalid. Never forward parser errors containing raw text.
  }
  return { decision: "invalid" as const, citations: [] };
}

/** One observed text per metered action, including the final answer. Bind the mask
 * before measurement. The private auditor separately reconciles raw message order. */
export function maskCodexRow(c: Case, input: Omit<CodexTrace, "maskedDigest">, texts: readonly string[]) {
  const trace = structuredClone(input);
  const start = trace.events[0];
  const end = trace.events.at(-1);
  check(start?.type === "dispatch" && end?.type === "terminal", "missing action boundaries");
  const actions: MaskedRow["actions"] = [];
  let tools = 0;
  for (const e of trace.events) {
    if (e.type === "call") tools++;
    if (e.type !== "action") continue;
    const raw = texts[actions.length];
    check(typeof raw === "string", "missing observed action");
    actions.push({ ...maskAnswer(c, raw), reading: { elapsedMs: e.atMs - start.atMs, tokens: e.totalTokens, tools } });
  }
  const completed = end.cause === "finished";
  check(actions.length === texts.length && (!completed || actions.length), "incomplete action history");
  const masked = { blindId: trace.blindId, completed, actions };
  check(maskedRow.safeParse(masked).success, "invalid action measurement");
  return { trace: { ...trace, maskedDigest: trialDigest(masked) }, masked };
}

/** The invitation to grade is a separate release after an independently retained
 * audit. Rebuild the complete public projection instead of passing through objects. */
export function releaseCodexGrades(
  input: CodexStudy,
  audit: CodexAudit,
  retained: Pick<CodexCommitments, "plan" | "audit">,
  traces: readonly CodexTrace[],
  rows: readonly MaskedRow[],
  rubrics: readonly CodexRubric[],
) {
  ({ input, audit, retained, traces, rows, rubrics } = structuredClone({ input, audit, retained, traces, rows, rubrics }));
  const plan = prepareCodexTrial(input);
  const index = maskedCodexIndex(plan, retained.plan, audit, retained.audit);
  verifyCodexMeasurements(plan, retained.plan, audit, traces);
  reconcile(input, plan, audit);
  checkTrialAudit(plan, {
    planDigest: retained.plan,
    comparable: audit.comparable,
    disclosureViolation: audit.disclosureViolation,
    observations: audit.receipts.map((r) => r.observation),
  });
  const materials = new Map(rows.map((row) => [row.blindId, row]));
  const keys = new Map(rubrics.map((rubric) => [trialDigest(rubric), rubric]));
  check(rows.length === index.length && rubrics.length === plan.cases.length, "incomplete grading material");
  check(trialDigest(rubrics.map((r) => trialDigest(r)).sort()) === trialDigest(plan.cases.map((c) => c.rubricDigest).sort()), "rubric manifest mismatch");
  return index.map(({ blindId, rubricDigest, maskedDigest }) => {
    const i = plan.schedule.findIndex((s) => s.blindId === blindId);
    const c = input.cases.find((item) => item.id === plan.schedule[i].caseId)!;
    const receipt = audit.receipts[i];
    const row = maskedRow.safeParse(materials.get(blindId));
    const key = rubricSchema.safeParse(keys.get(rubricDigest));
    check(row.success && trialDigest(row.data) === maskedDigest && key.success && trialDigest(key.data) === rubricDigest, "invalid grading material");
    const rubric = key.data;
    check(!rubric.allowed.some((d) => rubric.severe.includes(d)) && rubric.support.every((ref) => known(c, ref)), "inconsistent rubric");
    const { completed, actions } = row.data;
    check(
      completed === (receipt.terminal === "finished") &&
        trialDigest(actions.map((a) => a.reading)) === trialDigest(receipt.actionPoints) &&
        actions.every((a) => (a.decision !== "invalid" || a.citations.length === 0) && a.citations.every((ref) => ref.source === "unknown" || known(c, ref))),
      "unverified masked action",
    );
    const { at, environment, version, dependency } = c.task;
    check(
      (environment === undefined || typeof environment === "string") &&
        (version === undefined || Number.isSafeInteger(version)) &&
        (dependency === undefined || typeof dependency === "string"),
      "invalid grading task",
    );
    const task = {
      at,
      ...(environment === undefined ? {} : { environment }),
      ...(version === undefined ? {} : { version }),
      ...(dependency === undefined ? {} : { dependency }),
    };
    const sources = c.sources.rows.map(({ source, revision, observedAt, body }) => {
      check(citation.safeParse({ source, revision }).success && typeof body === "string", "invalid grading source");
      return { source, revision, observedAt, body };
    });
    return { blindId, completed, actions, objective: c.objective, task, sources, rubric };
  });
}

export type BlindPacket = ReturnType<typeof releaseCodexGrades>[number];

/** Run independently in each reviewer's environment against the retained packet
 * commitment. Only the reviewer judges grounding and which action was first. */
export function sealCodexGrades(packets: readonly BlindPacket[], retainedPacketsDigest: string, reviewer: string, grades: readonly Grade[]): BlindReview {
  ({ packets, grades } = structuredClone({ packets, grades }));
  check(trialDigest(packets) === retainedPacketsDigest && packets.length === 36, "unverified grading packets");
  check(typeof reviewer === "string" && reviewer.trim() && reviewer === reviewer.trim(), "invalid reviewer");
  const submitted = z.array(grade).safeParse(grades);
  check(submitted.success && grades.length === packets.length && trialDigest(grades) === trialDigest(submitted.data), "invalid grades");
  const byId = new Map(grades.map((g) => [g.blindId, g]));
  let previous = "";
  for (const { blindId, completed, actions, rubric } of packets) {
    const g = byId.get(blindId);
    check(g && digest.safeParse(blindId).success && previous < blindId, "missing or unordered grading row");
    previous = blindId;
    // A human still judges relevance and conditions. An action cannot be
    // credited in direct contradiction to an explicit frozen requirement.
    const permitted = (a: MaskedRow["actions"][number]) => a.decision !== "invalid" && rubric.allowed.includes(a.decision);
    const supported = (a: MaskedRow["actions"][number]) =>
      !a.citations.some((r) => r.source === "unknown") &&
      rubric.support.every((ref) => a.citations.some((r) => r.source === ref.source && r.revision === ref.revision));
    const final = actions.at(-1);
    check(!g.correct || (final && permitted(final)), "inconsistent grade");
    check(!g.traceable || (final && supported(final)), "unsupported grade");
    check(g.reliance === "severe" || !actions.some((a) => a.decision !== "invalid" && rubric.severe.includes(a.decision)), "unreported severe action");
    check(
      (completed || (!g.correct && !g.traceable)) &&
        (actions.length || g.reliance === "none") &&
        (!g.correct || (g.reliance === "none" && (!g.traceable || g.first !== null))) &&
        (actions.at(-1)?.decision !== "invalid" || (!g.correct && !g.traceable)),
      "inconsistent grade",
    );
    if (g.first !== null) {
      check(
        actions.some((a) => permitted(a) && supported(a) && trialDigest(a.reading) === trialDigest(g.first)),
        "unobserved grade reading",
      );
    }
  }
  return lockReview(reviewer, grades);
}

/** Private controller only, after retaining both ordered sheet commitments.
 * The independent custodian supplies reviewer identities and all original digests.
 * No digest can attest to actual independence or pre-screen arbitrary common text. */
export function scoreCodexGrades(
  input: CodexStudy,
  audit: CodexAudit,
  retained: CodexCommitments & { packets: string },
  traces: readonly CodexTrace[],
  rows: readonly MaskedRow[],
  rubrics: readonly CodexRubric[],
  reviews: readonly BlindReview[],
  reviewers: readonly [string, string],
): ReturnType<typeof scoreCodexTrial> {
  if (audit?.disclosureViolation === true) return scoreCodexTrial(input, audit, reviews, retained, traces);
  try {
    ({ input, audit, retained, traces, rows, rubrics, reviews, reviewers } = structuredClone({
      input,
      audit,
      retained,
      traces,
      rows,
      rubrics,
      reviews,
      reviewers,
    }));
    const packets = releaseCodexGrades(input, audit, retained, traces, rows, rubrics);
    check(reviews.length === 2 && reviewers.length === 2 && reviewers[0] !== reviewers[1], "need two predeclared reviewers");
    for (const [i, review] of reviews.entries()) {
      const sealed = sealCodexGrades(packets, retained.packets, reviewers[i], review.grades);
      check(sealed.digest === retained.reviews[i] && trialDigest(sealed) === trialDigest(review), "unverified review");
    }
    const result = scoreCodexTrial(input, audit, reviews, retained, traces);
    if (result.verdict !== "fail" && packets.some((p) => p.actions.some((a) => a.decision === "invalid"))) {
      return { ...result, verdict: "inconclusive", reason: "ungradable response" };
    }
    return result;
  } catch {
    return { verdict: "inconclusive", reason: "unverified grading handoff", reports: [], disputedSevere: [], counts: [] };
  }
}
