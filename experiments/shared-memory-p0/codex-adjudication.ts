// Offline controller only. Inputs must be plain retained JSON. An independent auditor
// must establish real isolation, grants, measurement, masking and authorship. Replaying
// normalized logs cannot prove their origin or make a scripted rehearsal admissible.
import { type CodexAcquisition, verifyCodexAcquisition } from "./codex-acquisition.ts";
import { assertDistinctRoutes, lookupFixture } from "./codex-execution.ts";
import { blindPackets, type MaskedMaterial, sealGrades } from "./codex-grading.ts";
import { type LookupCopy, verifyLookupCopies } from "./codex-lookup.ts";
import type { CodexTrace } from "./codex-measure.ts";
import { allocateStudy, type freezeSelections } from "./codex-nominations.ts";
import { type CodexAudit, type CodexStudy, reconcile, scoreCodexTrial } from "./codex-trial.ts";
import { type BlindReview, trialDigest } from "./trial.ts";

export interface GradingSource {
  frozen: ReturnType<typeof freezeSelections>;
  study: CodexStudy;
  selection: readonly { caseId: string; selectionMs: number }[];
  lookups: readonly { caseId: string; copies: readonly LookupCopy[] }[];
  audit: CodexAudit;
  traces: readonly CodexTrace[];
  acquisitions: readonly CodexAcquisition[];
  materials: readonly MaskedMaterial[];
  rubrics: readonly { rubricDigest: string; text: string }[];
}
export interface GradingAnchors {
  // Independently retain freezeSelections(...).digest BEFORE drawing the allocation seed.
  frozen: string;
  // Freeze plan.digest, prepareExecution(...).digest, trialDigest(selection) and
  // the two independently verified reviewer IDs before dispatch. H labor is separate.
  plan: string;
  execution: string;
  selection: string;
  reviewers: readonly [string, string];
  // Retain trialDigest(lookups) and trialDigest(audit) separately before releasing packets.
  lookups: string;
  audit: string;
  // The independent observer retains trialDigest(acquisition) in schedule order.
  // Each closure, retry and known fee (including zero) requires a distinct proof.
  // For a shared statement retain a separate assignment-specific fee record per slot.
  acquisitions: readonly string[];
}

function check(value: unknown, reason: string): asserts value {
  if (!value) throw Error(reason);
}

/** Step 1. No review data is accepted. Retain the handoff digest independently.
 * Only the masked packets and opaque handoff digest go to the two reviewers. */
export function prepareCodexGrading(source: GradingSource, retained: GradingAnchors) {
  const { frozen, study, selection, lookups, audit, traces, acquisitions } = structuredClone(source);
  check(audit.disclosureViolation === false && audit.comparable === true && trialDigest(audit) === retained.audit, "unverified audit");
  const allocated = allocateStudy(frozen, retained.frozen, study.seed);
  const { plan, input, parity, digest } = allocated;
  check(trialDigest(input) === trialDigest(study) && plan.digest === retained.plan && digest === retained.execution, "changed preflight");
  const { reviewers } = retained;
  check(trialDigest(reviewers) === trialDigest(allocated.reviewers), "invalid reviewer IDs");
  check(lookups.length === plan.cases.length && trialDigest(lookups) === retained.lookups, "unretained lookup evidence");
  check(trialDigest(selection) === retained.selection && trialDigest(allocated.selection) === retained.selection, "selection labor mismatch");
  check(traces.length === plan.schedule.length && audit.receipts.length === plan.schedule.length, "incomplete trace replay");
  check(
    Array.isArray(acquisitions) &&
      Array.isArray(retained.acquisitions) &&
      acquisitions.length === plan.schedule.length &&
      retained.acquisitions.length === plan.schedule.length,
    "missing acquisition evidence",
  );
  const proofs = new Set<string>();
  const claimProof = (digest: string) => {
    check(!proofs.has(digest), "reused acquisition proof");
    proofs.add(digest);
  };
  for (const [i, row] of audit.receipts.entries()) {
    const evidence = acquisitions[i];
    const replay = verifyCodexAcquisition(plan, retained.plan, i, traces[i], evidence, retained.acquisitions[i]);
    check(trialDigest(row) === trialDigest(replay), "acquisition receipt replay mismatch");
    if (evidence.fee.proofDigest !== null) claimProof(evidence.fee.proofDigest);
    for (const call of evidence.calls) for (const attempt of call.attempts) claimProof(attempt.proofDigest);
  }
  reconcile(input, plan, audit);
  assertDistinctRoutes(
    plan,
    audit.receipts.flatMap((r) => (r.route ? [r.route] : [])),
  );
  for (const { id, commitment } of parity) {
    const c = input.cases.find((c) => c.id === id)!;
    const actual = lookups.find((l) => l.caseId === id);
    const labor = selection.find((s) => s.caseId === id);
    check(actual && labor, "missing case evidence");
    const measured = verifyLookupCopies(lookupFixture(c), commitment, actual.copies);
    for (const [i, slot] of plan.schedule.entries()) {
      if (slot.caseId !== id) continue;
      const row = audit.receipts[i];
      check(row.lookupDigest === measured.lookupDigest, "receiver lookup mismatch");
      check(row.observation.selectionMs === (slot.arm === "H" ? labor.selectionMs : 0), "selection labor mismatch");
      const { elapsedMs, tokens, tools, humanMs, feeMicros: fee } = row.observation;
      check(
        elapsedMs <= plan.capMs && tokens <= plan.options.tokenLimit && tools <= plan.options.toolLimit && humanMs <= plan.options.humanMsLimit,
        "over budget",
      );
      check(fee === null || fee <= plan.options.feeMicrosLimit, "fee over limit");
    }
  }
  const packets = blindPackets(plan, retained.plan, audit, retained.audit, source.materials, source.rubrics);
  const { execution } = retained;
  const handoffDigest = trialDigest({
    protocol: "codex-grading/1",
    frozen: retained.frozen,
    plan: plan.digest,
    execution,
    selection: retained.selection,
    reviewers,
    lookups: retained.lookups,
    audit: retained.audit,
    acquisitions: retained.acquisitions,
    packets,
  });
  return { packets, handoffDigest };
}

export interface GradeEnvelope {
  handoffDigest: string;
  review: BlindReview;
}

/** Step 2. Each reviewer independently seals their sheet with sealGrades and binds
 * it to the received handoff. Retain trialDigest(envelope) for each before unmasking.
 * The private controller replays step 1. No verdict grants permission to run or deploy. */
export function adjudicateCodexTrial(
  source: GradingSource,
  retained: GradingAnchors & { handoffDigest: string; reviews: readonly [string, string] },
  sheets: readonly GradeEnvelope[],
): ReturnType<typeof scoreCodexTrial> {
  const empty = { reports: [], disputedSevere: [], counts: [] };
  if (source?.audit?.disclosureViolation === true) return { ...empty, verdict: "fail", reason: "disclosure violation" };
  try {
    const { packets, handoffDigest } = prepareCodexGrading(source, retained);
    check(handoffDigest === retained.handoffDigest && sheets.length === 2 && retained.reviews.length === 2, "missing handoff");
    const reviews = sheets.map((sheet, i) => {
      check(Object.keys(sheet).sort().join(",") === "handoffDigest,review", "missing envelope fields");
      check(sheet.handoffDigest === handoffDigest && trialDigest(sheet) === retained.reviews[i], "unretained envelope");
      const { review } = sheet;
      check(review.reviewer === retained.reviewers[i], "unexpected reviewer");
      const verified = sealGrades(packets, review.reviewer, review.grades);
      check(trialDigest(verified) === trialDigest(review), "sheet mismatch");
      return verified;
    });
    return scoreCodexTrial(
      source.study,
      source.audit,
      reviews,
      { plan: retained.plan, audit: retained.audit, reviews: [reviews[0].digest, reviews[1].digest] },
      source.traces,
    );
  } catch {
    return { ...empty, verdict: "inconclusive", reason: "invalid grading evidence" };
  }
}
