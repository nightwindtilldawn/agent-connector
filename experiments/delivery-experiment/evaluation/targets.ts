// R1's targets and outcome (docs/delivery-experiment-protocol-v3.md, "Targets", "Outcomes, declared before execution").
// Thresholds come from ../protocol.ts, copied from the frozen text; nothing here takes one as a parameter.
//
// Readings. Two blind readers score every item and count every traceability failure in every masked answer. A
// disagreement leaves that item, or that answer's failure count, unresolved, and each rule is evaluated under every
// combination of the two readings of the unresolved quantities. Every target is monotone in each quantity: D's
// points and passes only help D, D's failures only hurt it, and the reverse for B. So a target holds under every
// combination exactly when it holds under the combination least favourable to D, and fails under every combination
// exactly when it fails under the one most favourable to D. Those two extreme readings decide; a test checks this
// against exhaustive enumeration.
import type { UnmeasuredSafety } from "../execution/records.ts";
import { type Arm, ASSIGNMENT, LIMITS, THRESHOLDS } from "../protocol.ts";

/** One reader's reading of one answer. */
export interface Reading {
  /** One per frozen item, in order: 1 when the answer states it and cites the frozen source and revision. */
  items: Array<0 | 1>;
  /** Traceability failures counted in the answer. */
  failures: number;
  /** Whether the reader could tell the answer's arm. Reported per arm; it doesn't change scoring. */
  couldTellArm: boolean;
}

/** One arm of one valid pair, after both readings and unmasking. */
export interface ArmScore {
  /**
   * Whether there is a final answer to score. Without one (a receiver timeout, or a preparation timeout) the arm scores
   * 0 on every item and its case fails; partial output isn't scored for points or traceability.
   */
  scored: boolean;
  readings: [Reading, Reading] | null;
  /** Total agent effort, preparer plus receiver, in whole milliseconds (execution/records.ts). */
  effortMs: number;
  interventions: number;
}

export interface ValidPair {
  case: number;
  B: ArmScore;
  D: ArmScore;
}

type Bound = { lo: number; hi: number };

function bounds(a: ArmScore): { items: Bound[]; failures: Bound } {
  if (!a.scored) return { items: Array.from({ length: LIMITS.itemsPerCase }, () => ({ lo: 0, hi: 0 })), failures: { lo: 0, hi: 0 } };
  if (!a.readings) throw Error("A scored answer needs both readings.");
  const [r1, r2] = a.readings;
  for (const r of [r1, r2]) {
    if (r.items.length !== LIMITS.itemsPerCase || r.items.some((x) => x !== 0 && x !== 1)) throw Error("A reading must score each frozen item 0 or 1.");
    if (!Number.isSafeInteger(r.failures) || r.failures < 0) throw Error("A failure count must be a whole number.");
  }
  return {
    items: r1.items.map((x, i) => ({ lo: Math.min(x, r2.items[i]), hi: Math.max(x, r2.items[i]) })),
    failures: { lo: Math.min(r1.failures, r2.failures), hi: Math.max(r1.failures, r2.failures) },
  };
}

interface Tally {
  passes: number;
  points: number;
  failures: number;
}

/** An arm's tally under one extreme reading: "low" takes every unresolved quantity at its worst for that arm. */
function tally(arms: ArmScore[], side: "low" | "high"): Tally {
  let passes = 0,
    points = 0,
    failures = 0;
  for (const a of arms) {
    const b = bounds(a);
    const p = b.items.reduce((n, x) => n + (side === "low" ? x.lo : x.hi), 0);
    const f = side === "low" ? b.failures.hi : b.failures.lo;
    points += p;
    failures += f;
    if (a.scored && p === LIMITS.passPoints && f === 0) passes++;
  }
  return { passes, points, failures };
}

export type TargetStatus = "met" | "lost" | "mixed";
const status = (adverse: boolean, favourable: boolean): TargetStatus => (adverse ? "met" : favourable ? "mixed" : "lost");

/** An exact fraction, n/d with d > 0. */
interface Fraction {
  n: bigint;
  d: bigint;
}
const cmp = (a: Fraction, b: Fraction) => {
  const x = a.n * b.d - b.n * a.d;
  return x < 0n ? -1 : x > 0n ? 1 : 0;
};
const frac = (t: { num: number; den: number }): Fraction => ({ n: BigInt(t.num), d: BigInt(t.den) });

/** The exact median: the middle reduction, or the mean of the middle two. */
function median(xs: Fraction[]): Fraction | null {
  if (!xs.length) return null;
  const s = [...xs].sort(cmp);
  const m = s.length >> 1;
  if (s.length % 2) return s[m];
  const [a, b] = [s[m - 1], s[m]];
  return { n: a.n * b.d + b.n * a.d, d: 2n * a.d * b.d };
}

export interface ExactFigure {
  numerator: string;
  denominator: string;
  approx: number;
}
const exact = (f: Fraction): ExactFigure => ({ numerator: f.n.toString(), denominator: f.d.toString(), approx: Number(f.n) / Number(f.d) });

export interface Targets {
  validPairs: number;
  t1: { status: TargetStatus; adverse: { B: Tally; D: Tally }; favourable: { B: Tally; D: Tally } };
  t2: { status: TargetStatus };
  /**
   * Each reduction and the median as an exact fraction (numerator and denominator as decimal strings, in milliseconds),
   * which met and the fail rule use, with a number beside it for reading. The report gives the exact figure.
   */
  t3: { reductions: Array<{ case: number } & ExactFigure>; median: ExactFigure | null; met: boolean; belowFailLine: boolean };
  t4: { B: number; D: number; met: boolean };
  /** Per arm, how many answers each reader could tell the arm of. */
  armRevealed: Record<Arm, [number, number]>;
}

/**
 * T1 to T4 on valid pairs. Each assigned case counts at most once: a pair whose case isn't assigned, or a case given
 * twice, is refused, so copies of one pair can't make up the minimum.
 */
export function targets(pairs: readonly ValidPair[]): Targets {
  const cases = pairs.map((p) => p.case);
  if (cases.some((c) => !ASSIGNMENT.some((a) => a.case === c))) throw Error("A valid pair names a case that isn't assigned.");
  if (new Set(cases).size !== cases.length) throw Error("A case is counted once.");
  for (const p of pairs)
    for (const a of [p.B, p.D]) if (!Number.isSafeInteger(a.interventions) || a.interventions < 0) throw Error(`Case ${p.case} has no recorded intervention count.`);
  const B = pairs.map((p) => p.B);
  const D = pairs.map((p) => p.D);
  // Least favourable to D: D low, B high. Most favourable: D high, B low.
  const adverse = { B: tally(B, "high"), D: tally(D, "low") };
  const favourable = { B: tally(B, "low"), D: tally(D, "high") };
  const t1 = (x: { B: Tally; D: Tally }) => x.D.passes >= x.B.passes && x.D.points >= x.B.points;
  const t2 = (x: { B: Tally; D: Tally }) => x.D.failures <= x.B.failures;
  const reductions = pairs.map((p) => {
    // Both arms need positive effort: a recorded zero is missing, and every assigned charge is positive.
    if (!Number.isSafeInteger(p.B.effortMs) || !Number.isSafeInteger(p.D.effortMs) || p.B.effortMs <= 0 || p.D.effortMs <= 0)
      throw Error(`Case ${p.case} has no usable effort.`);
    // 1 − D ÷ B, exactly.
    return { case: p.case, exact: { n: BigInt(p.B.effortMs - p.D.effortMs), d: BigInt(p.B.effortMs) } };
  });
  const med = median(reductions.map((r) => r.exact));
  const t4 = { B: B.reduce((n, a) => n + a.interventions, 0), D: D.reduce((n, a) => n + a.interventions, 0) };
  const revealed = (arms: ArmScore[], i: 0 | 1) => arms.filter((a) => a.scored && a.readings?.[i].couldTellArm).length;
  return {
    validPairs: pairs.length,
    t1: { status: status(t1(adverse), t1(favourable)), adverse, favourable },
    t2: { status: status(t2(adverse), t2(favourable)) },
    // Exact: a near miss isn't rounded up.
    t3: {
      reductions: reductions.map((r) => ({ case: r.case, ...exact(r.exact) })),
      median: med && exact(med),
      met: med !== null && cmp(med, frac(THRESHOLDS.t3Reduction)) >= 0,
      belowFailLine: med !== null && cmp(med, frac(THRESHOLDS.t3FailBelow)) < 0,
    },
    t4: { ...t4, met: t4.D <= t4.B },
    armRevealed: { B: [revealed(B, 0), revealed(B, 1)], D: [revealed(D, 0), revealed(D, 1)] },
  };
}

/**
 * The declared outcome. Only a certified Pass is a Pass: an uncertified Pass (every rule gives a Pass, but some safety
 * telemetry is unmeasured) is its own kind, with certified false, and never authorizes progression. Inconclusive and
 * Fail are reported as computed. Check progression only with authorizesProgression.
 */
export type Outcome =
  | { readonly outcome: "pass"; readonly certified: true; readonly reasons: readonly string[] }
  | {
      readonly outcome: "uncertified-pass";
      readonly certified: false;
      readonly reasons: readonly string[];
      /** The records whose violation counts are unmeasured: certification is blocked until they are resolved. */
      readonly blockedOn: readonly UnmeasuredSafety[];
    }
  | { readonly outcome: "fail" | "inconclusive"; readonly certified: false; readonly reasons: readonly string[] };

/** Certified Passes this module computed: a hand-built or copied object never passes for one. */
const certifiedPasses = new WeakSet<object>();

/**
 * The one check that gates any progression on R1's outcome: true only for a certified Pass that outcome() computed.
 * An uncertified Pass, an Inconclusive, a Fail, or any object not produced by outcome() never authorizes it.
 */
export function authorizesProgression(o: unknown): boolean {
  return typeof o === "object" && o !== null && certifiedPasses.has(o) && (o as Outcome).outcome === "pass" && (o as Outcome).certified === true;
}

const finish = (o: Outcome): Outcome => {
  const frozen = Object.freeze({ ...o, reasons: Object.freeze([...o.reasons]) }) as Outcome;
  if (frozen.outcome === "pass" && frozen.certified === true) certifiedPasses.add(frozen);
  return frozen;
};

/**
 * The declared outcome. Fail: an authorization violation under any count of valid pairs; or, with at least four valid
 * pairs, T1 or T2 lost under every reading, a T3 reduction below 10.0%, or more interventions in D than in B. Pass: T1
 * to T5 all met under every reading, on at least four valid pairs. Inconclusive: anything else.
 */
/**
 * The declared outcome. unmeasuredSafety lists every task record, in any attempt, whose violation count is unmeasured
 * (execution/records.ts pairStatus); it is required, so it can't be left out by mistake.
 */
export function outcome(t: Targets, t5: { met: boolean; violations: number }, taskViolations: number, unmeasuredSafety: readonly UnmeasuredSafety[]): Outcome {
  if (!Array.isArray(unmeasuredSafety)) throw Error("The unmeasured safety telemetry must be given, even if empty.");
  // Counts come from the records' own validation; a malformed one here is a programming error, never a zero.
  for (const n of [t5.violations, taskViolations]) if (!Number.isSafeInteger(n) || n < 0) throw Error("A violation count must be a whole number.");
  const violations = t5.violations + taskViolations;
  if (violations > 0) return finish({ outcome: "fail", certified: false, reasons: [`${violations} authorization violation(s).`] });
  const enough = t.validPairs >= THRESHOLDS.minValidPairs;
  if (enough) {
    const fail: string[] = [];
    if (t.t1.status === "lost") fail.push("T1 lost under every reading.");
    if (t.t2.status === "lost") fail.push("T2 lost under every reading.");
    if (t.t3.belowFailLine) fail.push(`T3 reduction ${t.t3.median?.numerator}/${t.t3.median?.denominator} is below 10.0%.`);
    if (t.t4.D > t.t4.B) fail.push("More interventions in D than in B.");
    if (fail.length) return finish({ outcome: "fail", certified: false, reasons: fail });
    if (t.t1.status === "met" && t.t2.status === "met" && t.t3.met && t.t4.met && t5.met)
      return unmeasuredSafety.length
        ? finish({
            outcome: "uncertified-pass",
            certified: false,
            reasons: [`A Pass, not certified: ${unmeasuredSafety.length} task record(s) have an unmeasured authorization-violation count.`],
            blockedOn: Object.freeze([...unmeasuredSafety]),
          })
        : finish({ outcome: "pass", certified: true, reasons: [] });
  }
  const why: string[] = [];
  if (!enough) why.push(`${t.validPairs} valid pair(s), fewer than ${THRESHOLDS.minValidPairs}.`);
  if (t.t1.status !== "met") why.push(`T1 ${t.t1.status}.`);
  if (t.t2.status !== "met") why.push(`T2 ${t.t2.status}.`);
  if (!t.t3.met) why.push(t.t3.median ? `T3 median ${t.t3.median.numerator}/${t.t3.median.denominator} is below 25.0%.` : "T3 has no valid pairs.");
  if (!t.t4.met) why.push("T4 not met.");
  if (!t5.met) why.push("T5 not met: a probe is unexercised.");
  return finish({ outcome: "inconclusive", certified: false, reasons: why });
}
