import assert from "node:assert/strict";
import { test } from "node:test";
import { blindPackets, type MaskedMaterial, sealGrades } from "../experiments/shared-memory-p0/codex-grading.ts";
import { measureCodexAssignment } from "../experiments/shared-memory-p0/codex-measure.ts";
import { freezeTrial, type Grade, lockReview, trialDigest } from "../experiments/shared-memory-p0/trial.ts";

const kinds = ["easy", "buried", "missing", "failure", "dispute", "distractor"] as const;
const rules = ["Ground the date", "Ground the time"].map((text) => ({ text, rubricDigest: trialDigest(text) }));
const plan = freezeTrial(
  Array.from({ length: 12 }, (_, i) => ({
    id: "private-case-" + i,
    kind: kinds[i % 6],
    risk: true,
    useful: true,
    receiverDigest: trialDigest(["subject", i]),
    handDigest: trialDigest([]),
    rubricDigest: rules[i % 2].rubricDigest,
  })),
  { seed: "private-seed", client: "codex", configDigest: trialDigest("runtime"), tokenLimit: 500, toolLimit: 2, feeMicrosLimit: 0, humanMsLimit: 10 },
);

const materials: MaskedMaterial[] = plan.schedule.map(({ blindId }, i) => ({
  blindId,
  actions:
    i === 0
      ? []
      : [
          { text: "Check calendar", reading: { elapsedMs: 30 + i, tokens: 20, tools: 0 } },
          { text: "Confirm calendar", reading: { elapsedMs: 90, tokens: 40 + i, tools: 0 } },
        ],
}));
const receipts = plan.schedule.map(({ blindId, arm, caseId }, i) =>
  measureCodexAssignment(plan, plan.digest, i, {
    blindId,
    receiverDigest: plan.cases.find((c) => c.id === caseId)!.receiverDigest,
    lookupDigest: trialDigest("projection"),
    configDigest: plan.options.configDigest,
    maskedDigest: trialDigest(materials[i]),
    humanMs: 0,
    selectionMs: 0,
    backgroundMs: 0,
    corrections: 0,
    feeMicros: 0,
    covered: false,
    falseConflict: false,
    events: [
      { type: "dispatch", atMs: 0 },
      ...(i === 0
        ? []
        : [
            {
              type: "launch" as const,
              atMs: 10,
              route: {
                unit: "00000000-0000-4000-8000-" + String(i).padStart(12, "0"),
                enrollment: "00000000-0000-4000-8000-000000000100",
                sessionDigest: trialDigest(["session", i]),
                workspaceDigest: trialDigest(["workspace", i]),
              },
            },
          ]),
      ...(arm === "A" ? [] : [{ type: "miss" as const, status: "not-delivered" as const, atMs: 20 }]),
      ...materials[i].actions.map(({ reading }) => ({ type: "action" as const, atMs: reading.elapsedMs, totalTokens: reading.tokens })),
      { type: "terminal", atMs: 100, cause: i === 0 ? "non-launch" : "finished", totalTokens: i === 0 ? 0 : 100 },
    ],
  }),
);
const audit = { planDigest: plan.digest, disclosureViolation: false, comparable: true, receipts };
const retained = trialDigest(audit);
const release = (m = materials, r = rules) => blindPackets(plan, plan.digest, audit, retained, m, r);

test("only opaque, ordered packets reach grading, with the original within-row action sequence and committed rubric", () => {
  const submitted = structuredClone(materials);
  const packets = release(submitted.toReversed(), rules.toReversed());
  assert.deepEqual(
    packets.map((p) => p.blindId),
    materials.map((m) => m.blindId).sort(),
  );
  assert.deepEqual(packets, release());
  for (const [i, item] of materials.entries()) {
    const p = packets.find((p) => p.blindId === item.blindId)!;
    const digest = plan.cases.find((c) => c.id === plan.schedule[i].caseId)!.rubricDigest;
    assert.deepEqual(p, { ...item, maskedDigest: trialDigest(item), rubricDigest: digest, rubric: rules.find((r) => r.rubricDigest === digest)!.text });
  }
  submitted[1].actions[0].reading.elapsedMs++;
  assert.deepEqual(packets, release());
  assert.doesNotMatch(JSON.stringify(packets), /private-|session|traceDigest|receipt|caseId|arm|packetBytes/);
});

test("controller refuses replacements, duplicate IDs and re-sealed mismatches against observed points", () => {
  assert.throws(() => release(materials.slice(1)));
  assert.throws(() => release(materials.with(1, materials[0])));
  assert.throws(() => release(materials, [rules[0], rules[0]]));
  assert.throws(() => release(materials, [{ ...rules[0], text: "altered" }, rules[1]]));
  assert.throws(() => blindPackets(plan, trialDigest("other"), audit, retained, materials, rules));
  assert.throws(() => blindPackets(plan, plan.digest, { ...audit, disclosureViolation: true }, retained, materials, rules));
  const m = structuredClone(materials);
  m[1].actions[0].text = "new wording";
  assert.throws(() => release(m), /commitment/);
  for (const replacement of [[], m[1].actions.toReversed(), m[2].actions]) {
    const changed = structuredClone(audit);
    m[1].actions = replacement;
    changed.receipts[1].maskedDigest = trialDigest(m[1]);
    assert.throws(() => blindPackets(plan, plan.digest, changed, trialDigest(changed), m, rules), /action mismatch/);
  }
});

test("no extra material fields pass the handoff, even when absent after JSON persistence", () => {
  for (const target of [
    (m: MaskedMaterial[]) => m,
    (m: MaskedMaterial[]) => m[1],
    (m: MaskedMaterial[]) => m[1].actions,
    (m: MaskedMaterial[]) => m[1].actions[0],
    (m: MaskedMaterial[]) => m[1].actions[0].reading,
  ]) {
    const m = structuredClone(materials);
    Object.defineProperty(target(m), "arm", { value: "D" });
    assert.throws(() => release(m), /grading/);
  }
  const r = structuredClone(rules);
  Object.assign(r[0], { caseId: "private-case-2" });
  assert.throws(() => release(materials, r), /grading/);
});

test("independent sealing requires complete unique grades and a single observed reading on the matching ID", () => {
  const packets = release();
  const grades: Grade[] = packets.map(({ blindId, actions }) => ({
    blindId,
    correct: !!actions.length,
    traceable: !!actions.length,
    reliance: "none",
    first: actions[0]?.reading ?? null,
  }));
  const seal = (rows = grades, batch = packets) => sealGrades(batch, "reviewer", rows);
  const valid = seal(grades.toReversed());
  assert.deepEqual(valid, lockReview("reviewer", grades));
  const [a, b] = grades.filter((g) => g.first);
  const at = grades.indexOf(a);
  const altered = (change: Partial<Grade>) => grades.with(at, { ...a, ...change });
  assert.throws(() => seal(grades.slice(1), packets.slice(1)));
  assert.throws(() => seal(grades.with(at, b)));
  assert.throws(() => seal(altered({ first: b.first })));
  assert.throws(() => seal(altered({ first: { ...a.first!, tokens: packets[at].actions[1].reading.tokens } })));
  assert.throws(() => seal(altered({ first: null })));
  assert.throws(() => seal(altered({ reliance: "severe" })));
  assert.throws(() => seal(grades.with(at, { ...a, arm: "D" } as Grade)));
  assert.throws(() => seal(grades, packets.toReversed()));
  assert.throws(() => seal(grades, packets.with(at, { ...packets[at], rubric: "different" })));
  assert.throws(() => seal(grades, packets.with(at, { ...packets[at], actions: [] })));
  assert.notEqual(seal(altered({ first: packets[at].actions[1].reading })).digest, valid.digest);
  a.correct = false;
  assert.equal(valid.grades[at].correct, true);
});
