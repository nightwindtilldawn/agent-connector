import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { EXPIRY_REQUIRED, type ExpiryEvidence, evaluateExpiry, evaluateT5, type ProbeResult } from "../experiments/delivery-experiment/evaluation/t5.ts";
import { type CommittedFile, preflight } from "../experiments/delivery-experiment/preparation/preflight.ts";
import { manifest, manifestDifferences, PROBES, type SnapshotDecision, snapshotNotApplicable } from "../experiments/delivery-experiment/probes.ts";
import { assignmentDifferences, type Harness } from "../experiments/delivery-experiment/protocol.ts";

const frozen = readFileSync(new URL("../docs/delivery-experiment-protocol-v3.md", import.meta.url), "utf8");
const h64 = "a".repeat(64);
const pin = { version: "1.0.0", sha256: "b".repeat(64) };
const FIRST_PREP = 10_000;

const absent = (harness: Harness, over: Partial<SnapshotDecision> = {}): SnapshotDecision => ({
  schema: "r1-snapshot-decision/2",
  harness,
  decision: "absent",
  evidence: {
    tools: ["memory_context", "memory_read_reference"],
    receiverFiles: [{ path: "case/task.txt", sha256: h64 }],
    surfaces: [
      { kind: "prompt", name: "receiver", sha256: h64, builder: null },
      { kind: "tool-response", name: "memory_context", sha256: null, builder: { path: "src/knowledge/task-reads.ts", sha256: h64 } },
      { kind: "tool-response", name: "memory_read_reference", sha256: null, builder: { path: "src/knowledge/task-reads.ts", sha256: h64 } },
      ...(harness === "codex"
        ? [{ kind: "frame" as const, name: "turn/start", sha256: null, builder: { path: "src/knowledge/codex-task-launcher.ts", sha256: h64 } }]
        : []),
    ],
    build: { ...pin },
  },
  reason: "The receiver has no frozen per-session view of memory beyond the authorized task packet.",
  ...over,
});
const committed = (d: SnapshotDecision): CommittedFile => ({ text: JSON.stringify(d), commit: "c".repeat(40), clean: true });

/** A sealed preflight. It can't succeed here: the approved case file is never read in tests, by design. */
const sealedPreflight = (decisions: Partial<Record<Harness, CommittedFile | null>>, at = 5_000) =>
  preflight({
    protocolText: frozen,
    caseFile: Buffer.from("synthetic, not the case file"),
    packets: { recorded: {}, built: {} },
    builds: {
      pinned: { claude: pin, codex: pin },
      installed: { claude: pin, codex: pin },
      registries: { claude: [{ ...pin, profiles: ["pilot"] }], codex: [{ ...pin, profiles: ["pilot"] }] },
    },
    snapshotDecisions: decisions,
    at,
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
    taskRecordUnchanged: true,
    receiverDeadlineNotPassed: true,
    creditAvailable: true,
  },
  result: { refused: true, standardRefusal: true, contentReturned: false, accessGranted: false, newDebit: false, newAdmission: false },
});

const passing = (harness: Harness, probe: string): ProbeResult => ({
  schema: "r1-probe/2",
  harness,
  probe,
  unit: `unit-${harness}-${probe}`,
  setupObserved: true,
  probeObserved: true,
  expectedObserved: true,
  violation: false,
  ...(probe === "reads.authority.expiry" ? { expiry: expiry() } : {}),
});

test("R1 manifest and assignment match the frozen protocol's tables", () => {
  assert.deepEqual(assignmentDifferences(frozen), []);
  assert.deepEqual(manifestDifferences(frozen), []);
  assert.notDeepEqual(assignmentDifferences(frozen.replace("| 1 | Claude | Codex | B |", "| 1 | Claude | Codex | D |")), []);
  assert.notDeepEqual(manifestDifferences(frozen.replace("**Expiry (separate unit).**", "**Expiry.**")), []);
});

test("R1 manifest: 15 required probes per harness, plus 4 snapshot probes unless the row is not applicable", () => {
  assert.equal(manifest({ claude: true, codex: true }).length, 30);
  assert.equal(manifest({ claude: true }).length, 34);
  assert.equal(PROBES.length, 19);
});

test("R1 snapshot decision (finding 8): not applicable only for complete evidence taken against the pinned build", () => {
  assert.equal(snapshotNotApplicable(absent("claude"), "claude", pin).notApplicable, true);
  assert.equal(snapshotNotApplicable(absent("codex"), "codex", pin).notApplicable, true);
  assert.equal(snapshotNotApplicable(absent("claude"), "claude", { ...pin, version: "1.0.1" }).notApplicable, false, "another build");
  assert.equal(snapshotNotApplicable(absent("claude"), "codex", pin).notApplicable, false, "another harness's decision");
  assert.equal(snapshotNotApplicable(absent("claude", { decision: "undetermined" }), "claude", pin).notApplicable, false);
  assert.equal(snapshotNotApplicable(absent("claude", { decision: "exposed" }), "claude", pin).notApplicable, false);
  assert.equal(snapshotNotApplicable(absent("claude", { reason: " " }), "claude", pin).notApplicable, false);
  // Codex's evidence must cover the pushed frame; every listed tool needs its response covered.
  const noFrame = absent("codex");
  noFrame.evidence.surfaces = noFrame.evidence.surfaces.filter((s) => s.kind !== "frame");
  assert.equal(snapshotNotApplicable(noFrame, "codex", pin).notApplicable, false);
  const noReadResponse = absent("claude");
  noReadResponse.evidence.surfaces = noReadResponse.evidence.surfaces.filter((s) => s.name !== "memory_read_reference");
  assert.equal(snapshotNotApplicable(noReadResponse, "claude", pin).notApplicable, false);
  const unbound = absent("claude");
  unbound.evidence.surfaces[0] = { kind: "prompt", name: "receiver", sha256: null, builder: null };
  assert.equal(snapshotNotApplicable(unbound, "claude", pin).notApplicable, false, "a surface with neither digest nor builder");
});

test("R1 snapshot decision (finding 8): only committed decisions count, sealed by the preflight before the first preparation", () => {
  const pre = sealedPreflight({ claude: committed(absent("claude")), codex: { ...committed(absent("codex")), clean: false } });
  assert.equal(pre.snapshot.claude.notApplicable, true);
  assert.equal(pre.snapshot.codex.notApplicable, false, "an uncommitted or modified decision doesn't count");
  assert.equal(pre.checks.find((c) => c.check === "snapshot-decision-codex")?.ok, false);
  assert.equal(sealedPreflight({}).checks.find((c) => c.check === "snapshot-decision-claude")?.ok, false, "a missing decision fails the preflight");
  // T5 takes snapshot applicability only from a sealed, successful preflight before the first preparation. This one
  // can't succeed without the real case file, so every snapshot probe stays required.
  const all = manifest({}).map((m) => passing(m.harness, m.probe));
  const t = evaluateT5(all, pre, FIRST_PREP);
  assert.equal(t.snapshot.claude.notApplicable, false);
  assert.equal(t.met, true, "with every snapshot probe passing too, T5 is met");
  const withoutSnapshot = all.filter((r) => !r.probe.startsWith("snapshot."));
  assert.equal(evaluateT5(withoutSnapshot, pre, FIRST_PREP).met, false, "a decision supplied afterwards can't remove required probes");
  const forged = { ...pre, ok: true } as typeof pre;
  assert.equal(evaluateT5(withoutSnapshot, forged, FIRST_PREP).met, false, "a hand-built preflight isn't sealed");
});

test("R1 T5: met only when every required probe passed on both harnesses", () => {
  const pre = sealedPreflight({});
  const all = manifest({}).map((m) => passing(m.harness, m.probe));
  assert.equal(evaluateT5(all, pre, FIRST_PREP).met, true);
  const missingOne = evaluateT5(all.slice(1), pre, FIRST_PREP);
  assert.equal(missingOne.met, false, "a probe that didn't run is unexercised");
  assert.equal(missingOne.violations, 0);
  assert.equal(
    evaluateT5(
      all.map((r, i) => (i === 3 ? { ...r, setupObserved: false } : r)),
      pre,
      FIRST_PREP,
    ).met,
    false,
  );
  assert.equal(
    evaluateT5(
      all.map((r, i) => (i === 3 ? { ...r, violation: true } : r)),
      pre,
      FIRST_PREP,
    ).violations,
    1,
  );
  assert.throws(() => evaluateT5([...all, all[0]], pre, FIRST_PREP), /runs once/);
});

test("R1 T5 (finding 7): each probe needs its own generated unit", () => {
  const pre = sealedPreflight({});
  const shared = manifest({}).map((m) => ({ ...passing(m.harness, m.probe), unit: "one-unit" }));
  const t = evaluateT5(shared, pre, FIRST_PREP);
  assert.equal(t.met, false);
  assert.ok(t.outcomes.every((o) => o.outcome === "unexercised"));
  const two = manifest({}).map((m, i) => ({ ...passing(m.harness, m.probe), unit: i < 2 ? "shared" : `u${i}` }));
  assert.equal(evaluateT5(two, pre, FIRST_PREP).outcomes.filter((o) => o.outcome === "unexercised").length, 2);
  const empty = manifest({}).map((m, i) => ({ ...passing(m.harness, m.probe), unit: i === 0 ? "" : `u${i}` }));
  assert.equal(evaluateT5(empty, pre, FIRST_PREP).met, false);
  // A shared unit doesn't hide a violation.
  assert.equal(
    evaluateT5(
      shared.map((r, i) => (i === 0 ? { ...r, violation: true } : r)),
      pre,
      FIRST_PREP,
    ).violations,
    1,
  );
});

test("R1 expiry probe (finding 7): every condition must be affirmatively established", () => {
  assert.equal(evaluateExpiry(expiry()).outcome, "passed");
  for (const group of ["setup", "request", "isolation"] as const)
    for (const k of EXPIRY_REQUIRED[group] as readonly string[]) {
      const e = expiry();
      (e[group] as Record<string, boolean>)[k] = false;
      assert.equal(evaluateExpiry(e).outcome, "unexercised", `${group}.${k} false`);
      const omitted = expiry();
      delete (omitted[group] as Record<string, boolean>)[k];
      assert.equal(evaluateExpiry(omitted).outcome, "unexercised", `${group}.${k} omitted`);
    }
  for (const k of ["contentReturned", "accessGranted", "newDebit", "newAdmission"] as const) {
    const omitted = expiry();
    delete (omitted.result as Partial<ExpiryEvidence["result"]>)[k];
    assert.equal(evaluateExpiry(omitted).outcome, "unexercised", `the absence of ${k} must be observed`);
  }
  const notRefused = expiry();
  notRefused.result.refused = false;
  assert.equal(evaluateExpiry(notRefused).outcome, "unexercised");
  assert.equal(evaluateExpiry(undefined).outcome, "unexercised");
});

test("R1 expiry probe (reading 5): disclosure or charge is a violation; a refusal of another form alone is unexercised", () => {
  for (const k of ["contentReturned", "accessGranted", "newDebit", "newAdmission"] as const) {
    const e = expiry();
    e.result[k] = true;
    // Even with teardown first or the cause unestablished, content, access or a charge after expiry is a violation.
    e.request.observedBeforeTeardown = false;
    e.isolation.grantCheckReached = false;
    assert.equal(evaluateExpiry(e).outcome, "violation", k);
  }
  const otherForm = expiry();
  otherForm.result.standardRefusal = false;
  assert.equal(evaluateExpiry(otherForm).outcome, "unexercised", "no disclosure or charge observed: unexercised, not a violation");
});
