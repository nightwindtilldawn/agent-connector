import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareExecution } from "../experiments/shared-memory-p0/codex-execution.ts";
import { assessCodexReadiness, type EvidenceReference, type StudyTarget } from "../experiments/shared-memory-p0/codex-readiness.ts";
import { preparePractice } from "../experiments/shared-memory-p0/codex-rehearsal.ts";
import { trialDigest } from "../experiments/shared-memory-p0/trial.ts";
import { CODEX_SUBSCRIPTION_MODEL, QUALIFIED_CODEX_BUILDS, QUALIFIED_CODEX_SUBSCRIPTION_BUILDS } from "../src/knowledge/codex-task-launcher.ts";

const target: StudyTarget = { recipient: "chatgpt-subscription", role: "full-lookup-and-push", surface: "message_user" };
const generated = QUALIFIED_CODEX_BUILDS.find((b) => b.toolSurface === target.surface)!;
const batch = preparePractice(generated.version, generated.sha256, trialDigest("code"), "public-rehearsal");
const retained = { plan: batch.plan.digest, execution: batch.digest };
const initial = assessCodexReadiness(batch.input, retained, target);
const codes = (assessment: typeof initial) => assessment.blockers.map((b) => b.code);

test("actual generated rehearsals qualify neither subscription registration nor this experiment", () => {
  const gaps = codes(initial);
  assert.ok(initial.scopeDigest);
  for (const code of [
    "public-practice",
    "subscription-build",
    "subscription-surface",
    "subscription-settings",
    "owner-subscription-registration",
    "held-out-cases",
    "equivalent-grants",
    "full-lookup-parity",
    "qualified-delivery",
    "qualified-metering",
    "independent-zero-spend-proof",
    "owner-run-approval",
  ] as const)
    assert.ok(gaps.includes(code), code);
  assert.deepEqual(Object.keys(initial).sort(), ["blockers", "scopeDigest"]);
  assert.ok(Object.isFrozen(initial) && Object.isFrozen(initial.blockers) && initial.blockers.every(Object.isFrozen));
  assert.doesNotMatch(JSON.stringify(initial), /public-rehearsal|Clover|Mosaic|Maple/);
});

test("an exact legacy subscription read or pilot profile still lacks the study role, meter and pre-execution spend guarantee", () => {
  const legacy = QUALIFIED_CODEX_SUBSCRIPTION_BUILDS.find((b) => b.profiles.includes("pilot"))!;
  const candidate = structuredClone(batch.input);
  Object.assign(candidate.runtime, {
    version: legacy.version,
    executableDigest: legacy.sha256,
    model: CODEX_SUBSCRIPTION_MODEL,
    reasoning: "low",
    settingsDigest: trialDigest("proposal"),
  });
  const legacyTarget = { ...target, surface: "legacy" } as const;
  const check = () => {
    const frozen = prepareExecution(candidate);
    return assessCodexReadiness(candidate, { plan: frozen.plan.digest, execution: frozen.digest }, legacyTarget);
  };
  const result = check();
  assert.equal(result.blockers.filter((b) => b.category === "recipient").length, 0);
  assert.deepEqual(
    result.blockers.filter((b) => b.category === "capability").map((b) => b.code),
    ["study-delivery-adapter", "study-meter", "pre-execution-zero-spend"],
  );
  assert.ok(codes(result).includes("owner-run-approval"));
  assert.ok(!codes(result).includes("owner-subscription-registration"));
  candidate.runtime.version = generated.version;
  assert.ok(codes(check()).includes("subscription-build"));
  candidate.runtime.version = legacy.version;
  candidate.runtime.executableDigest = generated.sha256;
  assert.ok(codes(check()).includes("subscription-build"));
});

test("even a full inventory of scoped evidence references cannot manufacture independent verification or owner consent", () => {
  const offered = initial.blockers.flatMap((b) =>
    b.category === "evidence" ? [{ kind: b.code, scopeDigest: initial.scopeDigest!, artifactDigest: trialDigest(b.code) }] : [],
  );
  const result = assessCodexReadiness(batch.input, retained, target, offered);
  assert.deepEqual(codes(result), codes(initial));
  assert.ok(result.blockers.every((b) => b.category !== "evidence" || b.status === "unverified"));
  const first = offered[0];
  for (const invalid of [
    [...offered, first],
    [true],
    [{ ...first, approved: true }],
    [{ ...first, kind: "owner" }],
    [{ ...first, artifactDigest: true }],
    [{ ...first, scopeDigest: trialDigest("another role") }],
    [{ ...first, artifactDigest: "" }],
    { ready: true },
  ]) {
    const rejected = assessCodexReadiness(batch.input, retained, target, invalid as readonly EvidenceReference[]);
    assert.ok(codes(rejected).includes("invalid-reference"));
    assert.ok(rejected.blockers.every((b) => b.category !== "evidence" || b.status === "missing"));
  }
});

test("references cannot cross recipient, role, surface, plan, projection or runtime boundaries", () => {
  const reference: EvidenceReference = { kind: "qualified-metering", scopeDigest: initial.scopeDigest!, artifactDigest: trialDigest("report") };
  for (const other of [
    { ...target, recipient: "generated-loopback" },
    { ...target, role: "reference" },
    { ...target, surface: "invented" },
    { ...target, ready: true },
  ]) {
    const invalid = assessCodexReadiness(batch.input, retained, other as StudyTarget, [reference]);
    assert.equal(invalid.scopeDigest, null);
    assert.ok(codes(invalid).includes("invalid-input"));
  }
  const switched = assessCodexReadiness(batch.input, retained, { ...target, surface: "legacy" }, [reference]);
  assert.notEqual(switched.scopeDigest, initial.scopeDigest);
  assert.ok(codes(switched).includes("invalid-reference"));
  for (const field of ["plan", "execution"] as const) {
    const result = assessCodexReadiness(batch.input, { ...retained, [field]: trialDigest("drift") }, target, [reference]);
    assert.equal(result.scopeDigest, null);
    assert.ok(codes(result).includes(field === "plan" ? "retained-plan" : "retained-execution"));
  }
  for (const field of Object.keys(batch.input.runtime) as (keyof typeof batch.input.runtime)[]) {
    const altered = structuredClone(batch.input);
    altered.runtime[field] = trialDigest("change");
    assert.equal(assessCodexReadiness(altered, retained, target).scopeDigest, null);
    const frozen = prepareExecution(altered);
    const result = assessCodexReadiness(altered, { plan: frozen.plan.digest, execution: frozen.digest }, target, [reference]);
    assert.notEqual(result.scopeDigest, initial.scopeDigest);
    assert.ok(codes(result).includes("invalid-reference"));
  }
  const bad = structuredClone(batch.input);
  bad.cases[0].sources.rows[0].visible = false;
  const malformed = assessCodexReadiness(bad, retained, target);
  assert.equal(malformed.scopeDigest, null);
  assert.ok(codes(malformed).includes("invalid-input"));
});

test("renaming public cases cannot turn their bodies into held-out evidence", () => {
  const study = structuredClone(batch.input);
  for (const c of study.cases) {
    c.id = "renamed-" + c.id;
    c.objective = "Altered objective for " + c.id;
    c.rubricDigest = trialDigest(c.id);
  }
  const next = prepareExecution(study);
  const result = assessCodexReadiness(study, { plan: next.plan.digest, execution: next.digest }, target);
  assert.ok(codes(result).includes("public-practice"));
  assert.ok(codes(result).includes("held-out-cases"));
});
