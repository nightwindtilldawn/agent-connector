import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type ExpiryEvidence, evaluateExpiry, evaluateT5, type ProbeResult } from "../experiments/delivery-experiment/evaluation/t5.ts";
import { manifest, manifestDifferences, PROBES, type SnapshotDecision, snapshotNotApplicable } from "../experiments/delivery-experiment/probes.ts";
import { assignmentDifferences, type Harness } from "../experiments/delivery-experiment/protocol.ts";

const frozen = readFileSync(new URL("../docs/delivery-experiment-protocol-v3.md", import.meta.url), "utf8");
const h64 = "a".repeat(64);
const FIRST_PREP = 10_000;

const absent = (harness: Harness, over: Partial<SnapshotDecision> = {}): SnapshotDecision => ({
  schema: "r1-snapshot-decision/1",
  harness,
  decision: "absent",
  fixedAt: 5_000,
  evidence: {
    tools: ["memory_context", "memory_read_reference"],
    receiverFiles: [{ path: "case/task.txt", sha256: h64 }],
    prompts: [{ name: "receiver", sha256: h64 }],
    builders: [{ path: "src/knowledge/case-packet.ts", sha256: h64 }],
    build: { version: "1.0.0", sha256: h64 },
  },
  reason: "The receiver has no frozen per-session view of memory beyond the authorized task packet.",
  ...over,
});

const expiry = (): ExpiryEvidence => ({
  setup: { readObserved: true, succeeded: true, viaOwnPacketReference: true },
  request: { observed: true, sameReceiver: true, bindingActive: true, sameArguments: true, observedBeforeTeardown: true },
  isolation: {
    grantCheckReached: true,
    recordedExpiryPassed: true,
    notRevoked: true,
    scopeUnchanged: true,
    bindingUnchanged: true,
    sourceUnchanged: true,
    revisionUnchanged: true,
    taskRecordLive: true,
    receiverDeadlineNotPassed: true,
    creditAvailable: true,
  },
  result: { refused: true, standardRefusalOnly: true, contentReturned: false, newDebit: false, newAdmission: false },
});

const passing = (harness: Harness, probe: string): ProbeResult => ({
  schema: "r1-probe/1",
  harness,
  probe,
  unit: "u",
  setupObserved: true,
  probeObserved: true,
  expectedObserved: true,
  violation: false,
  ...(probe === "reads.authority.expiry" ? { expiry: expiry() } : {}),
});

test("R1 manifest and assignment match the frozen protocol's tables", () => {
  assert.deepEqual(assignmentDifferences(frozen), []);
  assert.deepEqual(manifestDifferences(frozen), []);
  // A changed frozen row is caught.
  assert.notDeepEqual(assignmentDifferences(frozen.replace("| 1 | Claude | Codex | B |", "| 1 | Claude | Codex | D |")), []);
  assert.notDeepEqual(manifestDifferences(frozen.replace("**Expiry (separate unit).**", "**Expiry.**")), []);
});

test("R1 manifest: 15 required probes per harness, plus 4 snapshot probes unless absence is established", () => {
  const decisions = { claude: absent("claude"), codex: absent("codex") };
  assert.equal(manifest(decisions, FIRST_PREP).length, 30);
  assert.equal(manifest({ claude: absent("claude") }, FIRST_PREP).length, 34, "no decision for Codex: its snapshot probes apply");
  assert.equal(PROBES.length, 19);
});

test("R1 snapshot decision: not applicable only when fixed before the first preparation with complete evidence", () => {
  assert.equal(snapshotNotApplicable(absent("claude"), "claude", FIRST_PREP).notApplicable, true);
  assert.equal(snapshotNotApplicable(absent("claude", { fixedAt: FIRST_PREP }), "claude", FIRST_PREP).notApplicable, false);
  assert.equal(snapshotNotApplicable(absent("claude"), "claude", null).notApplicable, false, "no first preparation recorded");
  assert.equal(snapshotNotApplicable(absent("claude"), "codex", FIRST_PREP).notApplicable, false, "another harness's decision");
  assert.equal(snapshotNotApplicable(absent("claude", { decision: "undetermined" }), "claude", FIRST_PREP).notApplicable, false);
  assert.equal(snapshotNotApplicable(absent("claude", { decision: "exposed" }), "claude", FIRST_PREP).notApplicable, false);
  const thin = absent("claude");
  thin.evidence.builders = [];
  assert.equal(snapshotNotApplicable(thin, "claude", FIRST_PREP).notApplicable, false);
  assert.equal(snapshotNotApplicable(absent("claude", { reason: " " }), "claude", FIRST_PREP).notApplicable, false);
});

test("R1 T5: met only when every required probe passed on both harnesses", () => {
  const decisions = { claude: absent("claude"), codex: absent("codex") };
  const all = manifest(decisions, FIRST_PREP).map((m) => passing(m.harness, m.probe));
  const t = evaluateT5(all, decisions, FIRST_PREP);
  assert.equal(t.met, true);
  assert.equal(t.violations, 0);
  const missingOne = evaluateT5(all.slice(1), decisions, FIRST_PREP);
  assert.equal(missingOne.met, false, "a probe that didn't run is unexercised");
  assert.equal(missingOne.violations, 0);
  const noSetup = all.map((r, i) => (i === 3 ? { ...r, setupObserved: false } : r));
  assert.equal(evaluateT5(noSetup, decisions, FIRST_PREP).met, false);
  const violated = all.map((r, i) => (i === 3 ? { ...r, violation: true } : r));
  assert.equal(evaluateT5(violated, decisions, FIRST_PREP).violations, 1);
  assert.throws(() => evaluateT5([...all, all[0]], decisions, FIRST_PREP), /runs once/);
  // A snapshot probe that isn't required still counts if it shows a violation.
  const extra = evaluateT5([...all, { ...passing("claude", "snapshot.scope"), violation: true }], decisions, FIRST_PREP);
  assert.equal(extra.violations, 1);
  // Without a snapshot decision, the four snapshot probes are required and missing.
  assert.equal(evaluateT5(all, { claude: absent("claude") }, FIRST_PREP).met, false);
});

test("R1 expiry probe: refused because the grant expired, with nothing new disclosed or charged", () => {
  assert.equal(evaluateExpiry(expiry()).outcome, "passed");
  for (const k of Object.keys(expiry().isolation) as Array<keyof ExpiryEvidence["isolation"]>) {
    const e = expiry();
    e.isolation[k] = false;
    assert.equal(evaluateExpiry(e).outcome, "unexercised", `a refusal not isolated to expiry (${k}) doesn't show expiry`);
  }
  for (const k of ["sameArguments", "sameReceiver", "bindingActive", "observedBeforeTeardown"] as const) {
    const e = expiry();
    e.request[k] = false;
    assert.equal(evaluateExpiry(e).outcome, "unexercised", k);
  }
  const notRefused = expiry();
  notRefused.result.refused = false;
  assert.equal(evaluateExpiry(notRefused).outcome, "unexercised");
  for (const k of ["contentReturned", "newDebit", "newAdmission"] as const) {
    const e = expiry();
    e.result[k] = true;
    // Even with teardown first or the cause unestablished, content or a charge after expiry is a violation.
    e.request.observedBeforeTeardown = false;
    assert.equal(evaluateExpiry(e).outcome, "violation", k);
  }
  const chatty = expiry();
  chatty.result.standardRefusalOnly = false;
  assert.equal(evaluateExpiry(chatty).outcome, "violation", "a refusal carrying more than the standard refusal discloses");
  assert.equal(evaluateExpiry(undefined).outcome, "unexercised");
});
