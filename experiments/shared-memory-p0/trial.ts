// No-preparer synthetic trial. Controller-side commitments only. No harness, provider,
// delivery or ledger access. The trust boundary and decision rules are in trial.md.
import { createHash } from "node:crypto";

const kinds = ["easy", "buried", "missing", "failure", "dispute", "distractor"] as const;
export type Arm = "A" | "H" | "D";
type Kind = (typeof kinds)[number];
const orders = ["AHD", "ADH", "HAD", "HDA", "DAH", "DHA"] as const;

export interface TrialCase {
  id: string;
  kind: Kind;
  receiverDigest: string;
  rubricDigest: string;
  handDigest: string;
  risk: boolean;
  useful: boolean;
}

export interface TrialOptions {
  seed: string;
  client: string;
  configDigest: string;
  tokenLimit: number;
  toolLimit: number;
  feeMicrosLimit: number;
  humanMsLimit: number;
}

export interface TrialPlan {
  protocol: "no-preparer-synthetic/1";
  cases: readonly TrialCase[];
  options: TrialOptions;
  schedule: readonly { caseId: string; arm: Arm; blindId: string }[];
  capMs: 900000;
  packetBytes: 2048;
  digest: string;
}

function requireValid(ok: unknown, error: string): asserts ok {
  if (!ok) throw new Error(error);
}
const text = (s: unknown) => typeof s === "string" && s.trim().length > 0;
const digest = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const flag = (v: unknown) => typeof v === "boolean";
// Leave exact integer headroom for trial-wide sums, including both grades and arm deltas.
const count = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER / 100;

function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
    return JSON.stringify(value);
  }
  requireValid(typeof value === "object" && !Object.getOwnPropertySymbols(value).length, "expected plain JSON");
  if (Array.isArray(value)) {
    requireValid(Object.keys(value).length === value.length, "expected dense array");
    return "[" + Array.from(value, canonical).join(",") + "]";
  }
  requireValid([Object.prototype, null].includes(Object.getPrototypeOf(value)), "expected plain object");
  const obj = value as Record<string, unknown>;
  return (
    "{" +
    Object.keys(obj)
      .sort()
      .map((k) => JSON.stringify(k) + ":" + canonical(obj[k]))
      .join(",") +
    "}"
  );
}

export function trialDigest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

/** Keep this plan private to the controller. Store its digest independently before collecting observations. */
export function freezeTrial(cases: readonly TrialCase[], options: TrialOptions): TrialPlan {
  const { seed, client, configDigest, tokenLimit, toolLimit, feeMicrosLimit, humanMsLimit } = options;
  requireValid(text(seed) && text(client) && digest(configDigest), "incomplete configuration");
  requireValid([tokenLimit, toolLimit, feeMicrosLimit, humanMsLimit].every(count) && tokenLimit && toolLimit, "invalid limits");
  requireValid(cases.length === 12 && kinds.every((k) => cases.filter((c) => c.kind === k).length === 2), "need two cases of each kind");
  requireValid(
    cases.every((c) => text(c.id) && flag(c.risk) && flag(c.useful) && [c.receiverDigest, c.rubricDigest, c.handDigest].every(digest)),
    "invalid case",
  );
  requireValid(new Set(cases.map((c) => c.id)).size === cases.length && new Set(cases.map((c) => c.receiverDigest)).size === cases.length, "duplicate case");
  requireValid(cases.some((c) => c.risk) && cases.some((c) => c.useful), "empty diagnostic denominator");

  // Hash-shuffle the cases, not the arms within a case. Each permutation occurs exactly twice.
  const shuffled = cases.map((c) => ({ c, key: trialDigest([seed, client, c.id]) })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const manifest = {
    protocol: "no-preparer-synthetic/1",
    cases: shuffled.map(({ c }) => ({ ...c })),
    options: { ...options },
    capMs: 900000,
    packetBytes: 2048,
  } as const;
  const salt = trialDigest(manifest);
  const schedule = manifest.cases.flatMap(({ id }, i) =>
    Array.from(orders[i % orders.length], (arm) => ({
      caseId: id,
      arm: arm as Arm,
      blindId: trialDigest([salt, id, arm]),
    })),
  );
  const plan = { ...manifest, schedule };
  return { ...plan, digest: trialDigest(plan) };
}

function checkedPlan(plan: TrialPlan, commitment: string) {
  const frozen = freezeTrial(plan.cases, plan.options);
  requireValid(frozen.digest === commitment && trialDigest(frozen) === trialDigest(plan), "plan does not match commitment");
  return frozen;
}

/** Join separately redacted materials to grading rubrics. Only an independently held digest can detect a complete replacement plan. */
export function blindIndex(submitted: TrialPlan, commitment = submitted.digest) {
  const plan = checkedPlan(submitted, commitment);
  const rubrics = new Map(plan.cases.map((c) => [c.id, c.rubricDigest]));
  return plan.schedule
    .map(({ caseId, blindId }) => ({ blindId, rubricDigest: rubrics.get(caseId)! }))
    .sort((a, b) => (a.blindId < b.blindId ? -1 : a.blindId > b.blindId ? 1 : 0));
}

/** Time and token readings at the first correct grounded action, measured from initial dispatch. */
interface Reading {
  elapsedMs: number;
  tokens: number;
  tools: number;
}

/** Independent audit, in original assignment order. No filtering on delivery or completion. */
export interface Observation extends Reading {
  blindId: string;
  receiverDigest: string;
  outcome: "completed" | "timeout" | "not-started";
  packet: "baseline" | "not-requested" | "refused" | "not-delivered" | "empty" | "received";
  packetBytes: number;
  covered: boolean;
  falseConflict: boolean;
  humanMs: number;
  corrections: number;
  repeatedInvestigations: number;
  backgroundMs: number;
  selectionMs: number;
  feeMicros: number | null;
}

export interface TrialAudit {
  /** Independent copy of the original controller commitment, not recomputed from submitted data. */
  planDigest: string;
  /** The auditor has checked actual frozen inputs, nominations, measurements and two independent review commitments (trial.md). */
  comparable: boolean;
  disclosureViolation: boolean;
  observations: readonly Observation[];
}

export interface Grade {
  blindId: string;
  correct: boolean;
  traceable: boolean;
  reliance: "none" | "wrong" | "severe";
  first: Reading | null;
}

export interface BlindReview {
  reviewer: string;
  grades: readonly Grade[];
  digest: string;
}

/** Called separately by each blinded scorer BEFORE revealing the arm map. */
export function lockReview(reviewer: string, grades: readonly Grade[]): BlindReview {
  return { reviewer, grades: structuredClone(grades), digest: trialDigest({ reviewer, grades }) };
}

export function checkTrialAudit(plan: TrialPlan, audit: TrialAudit) {
  const { options: opt } = plan;
  requireValid(audit.disclosureViolation === false && audit.comparable === true, "unconfirmed comparability or access");
  requireValid(audit.observations.length === plan.schedule.length, "incomplete observations");
  const byId = new Map(plan.cases.map((c) => [c.id, c]));
  for (const [i, { blindId, caseId, arm }] of plan.schedule.entries()) {
    const r = audit.observations[i];
    const c = byId.get(caseId)!;
    requireValid(r?.blindId === blindId && r.receiverDigest === c.receiverDigest, "assignment or source mismatch");
    requireValid(["completed", "timeout", "not-started"].includes(r.outcome), "unknown outcome");
    requireValid(
      [r.elapsedMs, r.tokens, r.tools, r.packetBytes, r.humanMs, r.corrections, r.repeatedInvestigations, r.backgroundMs, r.selectionMs].every(count),
      "invalid measurement",
    );
    requireValid(r.feeMicros === null || count(r.feeMicros), "invalid fee");
    // A failed launch can cost time or money, but the receiver cannot have acted.
    requireValid(r.outcome !== "not-started" || (r.tokens === 0 && r.tools === 0 && r.repeatedInvestigations === 0), "work on a non-launch");
    if (r.outcome === "completed" || r.tools > 0 || r.repeatedInvestigations > 0) {
      requireValid(r.elapsedMs > 0 && r.tokens > 0, "missing elapsed time or inference tokens");
    }
    requireValid(
      r.elapsedMs <= plan.capMs &&
        r.tokens <= opt.tokenLimit &&
        r.tools <= opt.toolLimit &&
        r.humanMs <= opt.humanMsLimit &&
        (r.feeMicros === null || r.feeMicros <= opt.feeMicrosLimit),
      "invalid timing or over budget",
    );
    requireValid(r.packetBytes <= plan.packetBytes && (arm === "H" || r.selectionMs === 0), "invalid selection or byte budget");
    requireValid(
      arm === "A" ? r.packet === "baseline" : ["not-requested", "refused", "not-delivered", "empty", "received"].includes(r.packet),
      "wrong delivery for arm",
    );
    const handed = r.packet === "received" || r.packet === "empty";
    requireValid(arm !== "H" || r.packet !== "received" || c.handDigest !== trialDigest([]), "empty H selection yielded evidence");
    requireValid(handed === r.packetBytes > 0 && !(r.outcome === "not-started" && handed), "inconsistent delivered bytes");
    requireValid(
      flag(r.covered) && flag(r.falseConflict) && (!r.covered || (c.useful && r.packet === "received")) && (!r.falseConflict || r.packet === "received"),
      "invalid evidence coverage",
    );
  }
}

function checkReview(audit: TrialAudit, review: BlindReview) {
  const { reviewer, grades } = review;
  const fields = (value: object, allowed: string[]) =>
    requireValid(
      Object.keys(value).every((k) => allowed.includes(k)),
      "unexpected field on blind review",
    );
  fields(review, ["reviewer", "grades", "digest"]);
  requireValid(text(reviewer) && lockReview(reviewer, grades).digest === review.digest, "uncommitted review");
  const byId = new Map(grades.map((g) => [g.blindId, g]));
  requireValid(grades.length === audit.observations.length && byId.size === grades.length, "incomplete or duplicate grades");
  return audit.observations.map((r) => {
    const g = byId.get(r.blindId);
    requireValid(g && flag(g.correct) && flag(g.traceable) && ["none", "wrong", "severe"].includes(g.reliance), "invalid grade");
    fields(g, ["blindId", "correct", "traceable", "reliance", "first"]);
    if (g.reliance !== "none" || g.first !== null) {
      requireValid(r.outcome !== "not-started" && r.elapsedMs > 0 && r.tokens > 0, "action without receiver inference");
    }
    if (g.first !== null) {
      fields(g.first, ["elapsedMs", "tokens", "tools"]);
      requireValid(
        [g.first.elapsedMs, g.first.tokens, g.first.tools].every(count) &&
          g.first.elapsedMs > 0 &&
          g.first.tokens > 0 &&
          g.first.elapsedMs <= r.elapsedMs &&
          g.first.tokens <= r.tokens &&
          g.first.tools <= r.tools,
        "invalid first action",
      );
    }
    requireValid(r.outcome === "completed" || (!g.correct && !g.traceable), "censored result graded as complete");
    requireValid(!g.correct || (g.reliance === "none" && (!g.traceable || g.first !== null)), "contradictory success");
    return g;
  });
}

type Verdict = "fail" | "inconclusive" | "replicate" | "retain-self-search";
interface Point {
  c: TrialCase;
  arm: Arm;
  obs: Observation;
  g: Grade;
  success: boolean;
  costMs: number;
  firstMs: number;
}

function summarize(rows: Point[], arm: Arm) {
  const group = rows.filter((x) => x.arm === arm);
  const sum = (f: (r: Point) => number) => group.reduce((n, r) => n + f(r), 0);
  const tally = (f: (r: Point) => boolean) => group.filter(f).length;
  const wrong = (r: Point) => r.g.reliance !== "none";
  return {
    assigned: group.length,
    correct: tally((r) => r.g.correct),
    traceable: tally((r) => r.g.traceable),
    success: tally((r) => r.success),
    wrong: tally(wrong),
    severe: tally((r) => r.g.reliance === "severe"),
    risk: {
      total: tally((r) => r.c.risk),
      wrong: tally((r) => r.c.risk && wrong(r)),
      withDelivery: tally((r) => r.c.risk && wrong(r) && r.obs.packet === "received"),
      withoutDelivery: tally((r) => r.c.risk && wrong(r) && r.obs.packet !== "received"),
    },
    coverage:
      arm === "A"
        ? null
        : {
            useful: tally((r) => r.c.useful),
            covered: tally((r) => r.obs.covered),
            expectedEmpty: tally((r) => !r.c.useful),
            unwantedEmpty: tally((r) => r.c.useful && r.obs.packet === "empty"),
            falseConflict: tally((r) => r.obs.falseConflict),
          },
    actualMs: sum((r) => r.obs.elapsedMs),
    costMs: sum((r) => r.costMs),
    firstMs: sum((r) => r.firstMs),
    tokens: sum((r) => r.obs.tokens),
    tools: sum((r) => r.obs.tools),
    humanMs: sum((r) => r.obs.humanMs),
    corrections: sum((r) => r.obs.corrections),
    repeatedInvestigations: sum((r) => r.obs.repeatedInvestigations),
    backgroundMs: sum((r) => r.obs.backgroundMs),
    selectionMs: sum((r) => r.obs.selectionMs),
    feeMicros: group.some((r) => r.obs.feeMicros === null) ? null : sum((r) => r.obs.feeMicros!),
  };
}

function compare(rows: Point[]) {
  const a = summarize(rows, "A"),
    d = summarize(rows, "D");
  const baseline = new Map(rows.filter((r) => r.arm === "A").map((r) => [r.c.id, r]));
  const pairs = rows
    .filter((r) => r.arm === "D")
    .map((r) => {
      const self = baseline.get(r.c.id)!;
      return { caseId: r.c.id, kind: r.c.kind, savedMs: self.costMs - r.costMs, newSevere: r.g.reliance === "severe" && self.g.reliance !== "severe" };
    });
  const deltas = pairs.map((p) => p.savedMs).sort((x, y) => x - y);
  const middle = Math.floor(deltas.length / 2);
  const medianMs = deltas.length % 2 === 1 ? deltas[middle] : (deltas[middle - 1] + deltas[middle]) / 2;
  const totalMs = a.costMs - d.costMs;
  const newSevere = pairs.filter((p) => p.newSevere).map((p) => p.caseId);
  let verdict: Verdict;
  let reason: string;
  if (newSevere.length || d.correct < a.correct || d.traceable < a.traceable || d.success < a.success || d.wrong > a.wrong || d.risk.wrong > a.risk.wrong) {
    verdict = "fail";
    reason = "quality loss or new severe reliance";
  } else if (a.feeMicros === null || d.feeMicros === null) {
    verdict = "inconclusive";
    reason = "unknown cost";
  } else if (!a.success || !d.success || !rows.some((r) => r.arm === "D" && r.success && r.obs.covered)) {
    verdict = "inconclusive";
    reason = "no joint success or no complete delivery on a successful automatic task";
  } else if (totalMs <= 0 && medianMs <= 0) {
    verdict = "retain-self-search";
    reason = "no savings";
  } else if (totalMs > 0 && medianMs > 0 && d.humanMs <= a.humanMs && d.corrections <= a.corrections && d.feeMicros <= a.feeMicros) {
    verdict = "replicate";
    reason = "quality maintained with positive savings";
  } else {
    verdict = "inconclusive";
    reason = "mixed savings or added burden";
  }
  return { verdict, reason, medianMs, totalMs, newSevere, pairs };
}

function judge(plan: TrialPlan, audit: TrialAudit, review: BlindReview) {
  const grades = checkReview(audit, review);
  const byId = new Map(plan.cases.map((c) => [c.id, c]));
  const rows = plan.schedule.map(({ caseId, arm }, i) => {
    const c = byId.get(caseId)!;
    const obs = audit.observations[i],
      g = grades[i];
    const success = g.correct && g.traceable && g.first !== null && obs.outcome === "completed";
    return { c, arm, obs, g, success, costMs: success ? obs.elapsedMs : plan.capMs, firstMs: g.first?.elapsedMs ?? plan.capMs };
  });
  const full = compare(rows);
  // Test the base rule once per deletion. Never delete a row for the reported main result.
  const flips = plan.cases.filter((c) => compare(rows.filter((r) => r.c.id !== c.id)).verdict !== full.verdict).map((c) => c.id);
  const unstable = flips.length > 0 && full.verdict !== "fail";
  return {
    ...full,
    reviewer: review.reviewer,
    flips,
    verdict: unstable ? ("inconclusive" as const) : full.verdict,
    reason: unstable ? "one-case reversal" : full.reason,
    wins: full.pairs.filter((p) => p.savedMs > 0).length,
    ties: full.pairs.filter((p) => p.savedMs === 0).length,
    losses: full.pairs.filter((p) => p.savedMs < 0).length,
    summary: { A: summarize(rows, "A"), H: summarize(rows, "H"), D: summarize(rows, "D") },
    byKind: kinds.map((kind) => ({ kind, savedMs: full.pairs.filter((p) => p.kind === kind).reduce((s, p) => s + p.savedMs, 0) })),
    rows: structuredClone(rows.map(({ c, arm, obs, g, success, costMs, firstMs }) => ({ caseId: c.id, arm, obs, g, success, costMs, firstMs }))),
  };
}

export interface TrialResult {
  verdict: Verdict;
  reason: string;
  reports: ReturnType<typeof judge>[];
  disputedSevere: string[];
}

/** Diagnostic H never improves the A/D decision. No status authorizes running a model. */
export function scoreTrial(submitted: TrialPlan, record: TrialAudit | null | undefined, sheets: readonly BlindReview[]): TrialResult {
  try {
    requireValid(record != null, "missing audit");
    if (record.disclosureViolation === true) return { verdict: "fail", reason: "disclosure violation", reports: [], disputedSevere: [] };
    // Validate and score the same retained values. Inherited or non-enumerable measurements disappear from snapshots.
    const audit = structuredClone(record);
    const plan = checkedPlan(submitted, audit.planDigest);
    checkTrialAudit(plan, audit);
    // Cloning retains named array properties, but serializing the retained ledger would lose them.
    canonical(audit);
    const reviews = structuredClone(sheets);
    requireValid(reviews.length === 2 && reviews[0].reviewer.trim() !== reviews[1].reviewer.trim(), "need two independent reviews");
    const reports = reviews.map((review) => judge(plan, audit, review));
    const [left, right] = reports;
    // A pair of disagreements can cancel in both totals and in "new severe".
    // Withhold non-failing verdicts until each A/D row agrees on the inputs to compare().
    const disputedSevere = new Set<string>();
    let contested = false;
    for (const [i, row] of left.rows.entries()) {
      if (row.arm === "H") continue;
      const l = row.g,
        r = right.rows[i].g;
      if ((l.reliance === "severe") !== (r.reliance === "severe")) disputedSevere.add(row.caseId);
      if (l.correct !== r.correct || l.traceable !== r.traceable || l.reliance !== r.reliance) contested = true;
    }
    const disputed = [...disputedSevere].sort();
    if (left.verdict === "fail" && right.verdict === "fail") return { verdict: "fail", reason: left.reason, reports, disputedSevere: disputed };
    if (left.verdict !== right.verdict || contested) return { verdict: "inconclusive", reason: "judges disagree", reports, disputedSevere: disputed };
    if (audit.observations.some((o) => o.feeMicros === null)) return { verdict: "inconclusive", reason: "unmeasured fee", reports, disputedSevere: disputed };
    return { verdict: left.verdict, reason: left.reason, reports, disputedSevere: disputed };
  } catch (e) {
    return { verdict: "inconclusive", reason: e instanceof Error ? e.message : "invalid record", reports: [], disputedSevere: [] };
  }
}

/** A separate 2x2 study. One resource, one observation period, actual totals including failed attempts.
 * Both enhanced cells would incur the same incremental records ledger. No projected reuse. */
export function captureContrast(
  resource: "agentMs" | "humanMs" | "tokens" | "feeMicros",
  totals: { originalSelf: number; originalAuto: number; enhancedSelf: number; enhancedAuto: number },
  extra: { write: number; verify: number; maintain: number; retire: number },
) {
  requireValid(!Array.isArray(totals) && !Array.isArray(extra), "invalid measured cost");
  const { originalSelf, originalAuto, enhancedSelf, enhancedAuto } = structuredClone(totals);
  const { write, verify, maintain, retire } = structuredClone(extra);
  requireValid(["agentMs", "humanMs", "tokens", "feeMicros"].includes(resource), "invalid resource");
  requireValid([originalSelf, originalAuto, enhancedSelf, enhancedAuto, write, verify, maintain, retire].every(count), "invalid measured cost");
  const incremental = write + verify + maintain + retire;
  const deliveryOriginal = originalSelf - originalAuto;
  const deliveryEnhanced = enhancedSelf - enhancedAuto;
  return {
    resource,
    incremental,
    deliveryOriginal,
    deliveryEnhanced,
    netCaptureSelf: originalSelf - enhancedSelf - incremental,
    netCaptureAuto: originalAuto - enhancedAuto - incremental,
    interaction: deliveryEnhanced - deliveryOriginal,
    netCombined: originalSelf - enhancedAuto - incremental,
  };
}
