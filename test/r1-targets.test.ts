import assert from "node:assert/strict";
import { test } from "node:test";
import { type ArmScore, outcome, type Reading, targets, type ValidPair } from "../experiments/delivery-experiment/evaluation/targets.ts";

const r = (items: Array<0 | 1>, failures = 0): Reading => ({ items, failures, couldTellArm: false });
const agree = (items: Array<0 | 1>, failures = 0, effort = 30, interventions = 0): ArmScore => ({
  scored: true,
  readings: [r(items, failures), r(items, failures)],
  effortMs: effort * 60_000,
  interventions,
});
const pair = (c: number, B: ArmScore, D: ArmScore): ValidPair => ({ case: c, B, D });
const full: Array<0 | 1> = [1, 1, 1];
const t5ok = { met: true, violations: 0 };

test("R1 targets: a clear pass needs four valid pairs and every target under every reading", () => {
  const pairs = [1, 2, 3, 4].map((c) => pair(c, agree(full, 0, 40), agree(full, 0, 20)));
  const t = targets(pairs);
  assert.equal(t.t1.status, "met");
  assert.equal(t.t3.median?.approx, 0.5);
  assert.deepEqual(outcome(t, t5ok, 0, []), { outcome: "pass", certified: true, reasons: [] });
  assert.equal(outcome(targets(pairs.slice(0, 3)), t5ok, 0, []).outcome, "inconclusive", "three valid pairs");
  assert.equal(outcome(t, { met: false, violations: 0 }, 0, []).outcome, "inconclusive", "an unexercised probe");
});

test("R1 targets: any authorization violation fails, under any count of valid pairs", () => {
  assert.equal(outcome(targets([]), { met: false, violations: 1 }, 0, []).outcome, "fail");
  assert.equal(outcome(targets([]), t5ok, 1, []).outcome, "fail", "a violation observed in a task");
});

test("R1 targets: T3 is exact; 24.99% isn't 25%, and below 10% fails", () => {
  const at = (d: number) => [1, 2, 3, 4].map((c) => pair(c, agree(full, 0, 100), agree(full, 0, d)));
  assert.equal(outcome(targets(at(75)), t5ok, 0, []).outcome, "pass");
  const near = targets(at(75.01));
  assert.equal(near.t3.met, false);
  assert.equal(outcome(near, t5ok, 0, []).outcome, "inconclusive");
  assert.equal(outcome(targets(at(90.01)), t5ok, 0, []).outcome, "fail");
  assert.equal(outcome(targets(at(90)), t5ok, 0, []).outcome, "inconclusive", "exactly 10.0% isn't below it");
  // The median of an even count is the mean of the middle two.
  const mixed = [100, 50, 80, 60].map((d, i) => pair(i + 1, agree(full, 0, 100), agree(full, 0, d)));
  assert.ok(Math.abs((targets(mixed).t3.median?.approx ?? 0) - 0.3) < 1e-12);
});

test("R1 targets (finding 6): T3 keeps the exact numerator and denominator for the report", () => {
  const t = targets([1, 2, 3].map((c) => pair(c, agree(full, 0, 3), agree(full, 0, 2))));
  // 1 − 2/3 in milliseconds: (180000 − 120000) / 180000.
  assert.deepEqual(
    t.t3.reductions.map(({ numerator, denominator }) => [numerator, denominator]),
    [
      ["60000", "180000"],
      ["60000", "180000"],
      ["60000", "180000"],
    ],
  );
  assert.equal(t.t3.median?.numerator, "60000");
  assert.equal(t.t3.median?.denominator, "180000");
});

test("R1 targets (review 2, finding 9): T3 needs positive effort on both arms; zero D effort is missing, never a pass", () => {
  const zeroD = [1, 2, 3, 4].map((c) => pair(c, agree(full, 0, 40), agree(full, 0, 0)));
  assert.throws(() => targets(zeroD), /no usable effort/);
  const zeroB = [1, 2, 3, 4].map((c) => pair(c, agree(full, 0, 0), agree(full, 0, 20)));
  assert.throws(() => targets(zeroB), /no usable effort/);
});

test("R1 targets (finding 5): copies of one case can't make up four valid pairs", () => {
  const one = pair(1, agree(full, 0, 40), agree(full, 0, 20));
  assert.throws(() => targets([one, one, one, one]), /once/);
  assert.throws(() => targets([pair(7, agree(full, 0, 40), agree(full, 0, 20))]), /assigned/);
  assert.throws(() => targets([pair(1, agree(full, 0, 40), { ...agree(full, 0, 20), interventions: Number.NaN })]), /intervention/);
});

test("R1 targets: more interventions in D fails; fewer valid pairs can't fail on targets", () => {
  const pairs = [1, 2, 3, 4].map((c) => pair(c, agree(full, 0, 40, 0), agree(full, 0, 20, c === 1 ? 1 : 0)));
  assert.equal(outcome(targets(pairs), t5ok, 0, []).outcome, "fail");
  assert.equal(outcome(targets(pairs.slice(0, 3)), t5ok, 0, []).outcome, "inconclusive");
});

test("R1 targets: an unscored answer scores 0 and fails its case", () => {
  const none: ArmScore = { scored: false, readings: null, effortMs: 30 * 60_000, interventions: 0 };
  const pairs = [1, 2, 3, 4].map((c) => pair(c, agree(full, 0, 40), c === 1 ? none : agree(full, 0, 20)));
  const t = targets(pairs);
  assert.equal(t.t1.status, "lost");
  assert.equal(outcome(t, t5ok, 0, []).outcome, "fail");
});

test("R1 targets: a disagreement that decides T1 leaves it mixed: inconclusive, not pass or fail", () => {
  const split: ArmScore = { scored: true, readings: [r([1, 1, 1]), r([1, 1, 0])], effortMs: 20 * 60_000, interventions: 0 };
  const pairs = [pair(1, agree(full, 0, 40), split), ...[2, 3, 4].map((c) => pair(c, agree(full, 0, 40), agree(full, 0, 20)))];
  const t = targets(pairs);
  assert.equal(t.t1.status, "mixed");
  assert.equal(outcome(t, t5ok, 0, []).outcome, "inconclusive");
});

// Exhaustive check of the extreme-reading shortcut: on small instances, every combination of the two readings of
// every unresolved quantity, against the two extremes the module uses.
test("R1 targets: the extreme readings decide exactly as every combination of readings would", () => {
  let seed = 7;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  const bit = () => rand(2) as 0 | 1;
  for (let trial = 0; trial < 300; trial++) {
    const pairs: ValidPair[] = [1, 2].map((c) => {
      const arm = (): ArmScore => {
        if (rand(6) === 0) return { scored: false, readings: null, effortMs: 30 * 60_000, interventions: 0 };
        const a = r([bit(), bit(), bit()], rand(3));
        const b = rand(2) ? r([...a.items], a.failures) : r([bit(), bit(), bit()], rand(3));
        return { scored: true, readings: [a, b], effortMs: 30 * 60_000, interventions: 0 };
      };
      return pair(c, arm(), arm());
    });
    // Enumerate: each answer's each item and failure count takes reader 1's or reader 2's value independently.
    const slots: Array<(choice: 0 | 1) => void> = [];
    const chosen = pairs.map(() => ({ B: { items: [0, 0, 0], failures: 0 }, D: { items: [0, 0, 0], failures: 0 } }));
    pairs.forEach((p, i) => {
      for (const arm of ["B", "D"] as const) {
        const a = p[arm];
        for (let k = 0; k < 3; k++)
          slots.push((ch) => {
            chosen[i][arm].items[k] = a.readings ? a.readings[ch].items[k] : 0;
          });
        slots.push((ch) => {
          chosen[i][arm].failures = a.readings ? a.readings[ch].failures : 0;
        });
      }
    });
    let allT1 = true,
      noneT1 = true,
      allT2 = true,
      noneT2 = true;
    for (let mask = 0; mask < 2 ** slots.length; mask++) {
      for (let j = 0; j < slots.length; j++) slots[j](((mask >> j) & 1) as 0 | 1);
      const tally = (arm: "B" | "D") =>
        chosen.reduce(
          (acc, c, i) => {
            const p = c[arm].items.reduce((n, x) => n + x, 0);
            const scored = pairs[i][arm].scored;
            return {
              passes: acc.passes + (scored && p === 3 && c[arm].failures === 0 ? 1 : 0),
              points: acc.points + p,
              failures: acc.failures + c[arm].failures,
            };
          },
          { passes: 0, points: 0, failures: 0 },
        );
      const B = tally("B");
      const D = tally("D");
      const t1 = D.passes >= B.passes && D.points >= B.points;
      const t2 = D.failures <= B.failures;
      allT1 &&= t1;
      noneT1 &&= !t1;
      allT2 &&= t2;
      noneT2 &&= !t2;
    }
    const t = targets(pairs);
    const want = (all: boolean, none: boolean) => (all ? "met" : none ? "lost" : "mixed");
    assert.equal(t.t1.status, want(allT1, noneT1), `T1, trial ${trial}`);
    assert.equal(t.t2.status, want(allT2, noneT2), `T2, trial ${trial}`);
  }
});
