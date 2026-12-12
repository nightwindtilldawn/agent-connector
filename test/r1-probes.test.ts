import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { EXPIRY_REQUIRED, type ExpiryEvidence, evaluateExpiry, evaluateT5, type ProbeResult } from "../experiments/delivery-experiment/evaluation/t5.ts";
import { type CommittedFile, preflight } from "../experiments/delivery-experiment/preparation/preflight.ts";
import { builderDigests, RECEIVER_INVENTORY, RECEIVER_PROMPT_BUILDER } from "../experiments/delivery-experiment/preparation/receiver-inventory.ts";
import { manifest, manifestDifferences, PROBES, type SnapshotDecision, snapshotNotApplicable } from "../experiments/delivery-experiment/probes.ts";
import { assignmentDifferences, type Harness } from "../experiments/delivery-experiment/protocol.ts";

const frozen = readFileSync(new URL("../docs/delivery-experiment-protocol-v3.md", import.meta.url), "utf8");
const h64 = "a".repeat(64);
const pin = { version: "1.0.0", sha256: "b".repeat(64) };
const FIRST_PREP = 10_000;

// The R1 receiver prompt builder isn't written yet; synthetic tests give it a stand-in digest, as if it existed.
const checkout = builderDigests();
const digests: Record<string, string> = { ...checkout, [RECEIVER_PROMPT_BUILDER]: "c".repeat(64) };
// Synthetic case packets: never the real ones.
const packets: Record<number, Buffer> = Object.fromEntries([1, 2, 3, 4, 5, 6].map((c) => [c, Buffer.from(`synthetic packet ${c}`)]));
const files: Record<string, string> = Object.fromEntries(
  Object.entries(packets).map(([c, b]) => [`case-packet-${c}`, createHash("sha256").update(b).digest("hex")]),
);
/** Synthetic evidence covering the runner's whole receiver inventory: every tool, and every surface by its builders. */
const absent = (harness: Harness, over: Partial<SnapshotDecision> = {}): SnapshotDecision => ({
  schema: "r1-snapshot-decision/2",
  harness,
  decision: "absent",
  evidence: {
    tools: [...RECEIVER_INVENTORY[harness].tools],
    receiverFiles: Object.entries(files).map(([path, sha256]) => ({ path, sha256 })),
    surfaces: RECEIVER_INVENTORY[harness].surfaces.flatMap((s) =>
      s.builders.map((path) => ({ kind: s.kind, name: s.name, sha256: null, builder: { path, sha256: digests[path] } })),
    ),
    build: { ...pin },
  },
  reason: "The receiver has no frozen per-session view of memory beyond the authorized task packet.",
  ...over,
});
const na = (d: SnapshotDecision, h: Harness, p = pin, f: Record<string, string> | null = files) =>
  snapshotNotApplicable(d, h, p, RECEIVER_INVENTORY[h], digests, f).notApplicable;
const committed = (d: SnapshotDecision): CommittedFile => ({ text: JSON.stringify(d), commit: "c".repeat(40), clean: true });

/** A sealed preflight. It can't succeed here: the approved case file is never read in tests, by design. */
const sealedPreflight = (decisions: Partial<Record<Harness, CommittedFile | null>>, at = 5_000) =>
  preflight({
    protocolText: frozen,
    caseFile: Buffer.from("synthetic, not the case file"),
    packets: { recorded: {}, built: packets },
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
    trustEpochCurrent: true,
    collectionUnchanged: true,
    enrollmentPermitted: true,
    sourceRevisionVisible: true,
  },
  timing: { expiresAt: 100, requestAt: 101, isolationAt: 102, replyAt: 103 },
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
  assert.equal(na(absent("claude"), "claude"), true);
  assert.equal(na(absent("codex"), "codex"), true);
  assert.equal(na(absent("claude"), "claude", { ...pin, version: "1.0.1" }), false, "another build");
  assert.equal(na(absent("claude"), "codex"), false, "another harness's decision");
  assert.equal(na(absent("claude", { decision: "undetermined" }), "claude"), false);
  assert.equal(na(absent("claude", { decision: "exposed" }), "claude"), false);
  assert.equal(na(absent("claude", { reason: " " }), "claude"), false);
  const unbound = absent("claude");
  unbound.evidence.surfaces[0] = { ...unbound.evidence.surfaces[0], sha256: null, builder: null };
  assert.equal(na(unbound, "claude"), false, "a surface with neither digest nor builder");
  const exact = absent("claude");
  exact.evidence.surfaces[0] = { ...exact.evidence.surfaces[0], sha256: h64, builder: null };
  assert.equal(na(exact, "claude"), false, "a digest the evidence asserts doesn't cover a surface");
});

test("R1 snapshot decision (review 2, finding 4): evidence must cover the pinned runner's own receiver inventory", () => {
  // The inventory comes from the runner's registries, not from the evidence.
  assert.deepEqual(
    RECEIVER_INVENTORY.claude.tools.map((t) => t.replace(/^mcp__[^_]+(?:-[^_]+)*__/, "")),
    ["case_list", "case_read", "memory_context", "memory_read_reference"],
  );
  assert.deepEqual(RECEIVER_INVENTORY.codex.tools, ["case_list", "case_read", "memory_read_reference"]);
  for (const f of ["thread/start", "task.ready", "turn/start"])
    assert.ok(
      RECEIVER_INVENTORY.codex.surfaces.some((s) => s.kind === "frame" && s.name === f),
      `Codex's ${f} frame is inventoried`,
    );
  // Claude documenting only memory_read_reference, without memory_context: the probes stay required.
  const onlyRead = absent("claude");
  onlyRead.evidence.tools = onlyRead.evidence.tools.filter((t) => !t.endsWith("memory_context"));
  onlyRead.evidence.surfaces = onlyRead.evidence.surfaces.filter((s) => !s.name.endsWith("memory_context"));
  assert.equal(na(onlyRead, "claude"), false);
  const toolUnlisted = absent("claude");
  toolUnlisted.evidence.tools = toolUnlisted.evidence.tools.filter((t) => !t.endsWith("memory_context"));
  assert.equal(na(toolUnlisted, "claude"), false, "a tool missing from the evidence's tool list");
  // Codex documenting task.ready as its only frame, without the packet-bearing turn/start: the probes stay required.
  const noTurn = absent("codex");
  noTurn.evidence.surfaces = noTurn.evidence.surfaces.filter((s) => !(s.kind === "frame" && s.name !== "task.ready"));
  assert.equal(na(noTurn, "codex"), false);
  // turn/start bound to only one of its two builders (the launcher, without the packet text's builder).
  const half = absent("codex");
  half.evidence.surfaces = half.evidence.surfaces.filter((s) => !(s.name === "turn/start" && s.builder?.path === "src/tool-text.ts"));
  assert.equal(na(half, "codex"), false);
  // A builder named at a stale digest doesn't cover its surface.
  const stale = absent("codex");
  stale.evidence.surfaces = stale.evidence.surfaces.map((s) => (s.builder ? { ...s, builder: { ...s.builder, sha256: h64 } } : s));
  assert.equal(na(stale, "codex"), false);
});

test("R1 snapshot decision (review 3, finding 2): digests are computed here; asserted ones never establish absence", () => {
  // The verdict's reproduction: an all-zero digest for every surface, no builders, and no receiver files.
  for (const h of ["claude", "codex"] as const) {
    const zero = absent(h);
    zero.evidence.surfaces = RECEIVER_INVENTORY[h].surfaces.map((s) => ({ kind: s.kind, name: s.name, sha256: "0".repeat(64), builder: null }));
    zero.evidence.receiverFiles = [];
    assert.equal(na(zero, h), false, h);
  }
  // Runtime surfaces need builder evidence: Codex's turn/start frame and Claude's memory_context response.
  const turn = absent("codex");
  turn.evidence.surfaces = turn.evidence.surfaces.map((s) => (s.name === "turn/start" ? { ...s, sha256: h64, builder: null } : s));
  assert.equal(na(turn, "codex"), false);
  const context = absent("claude");
  context.evidence.surfaces = context.evidence.surfaces.map((s) => (s.name.endsWith("memory_context") ? { ...s, sha256: h64, builder: null } : s));
  assert.equal(na(context, "claude"), false);
  // Receiver-readable files: every case packet, at the digest computed here.
  const missingFile = absent("claude");
  missingFile.evidence.receiverFiles = missingFile.evidence.receiverFiles.slice(1);
  assert.equal(na(missingFile, "claude"), false);
  const wrongFile = absent("claude");
  wrongFile.evidence.receiverFiles = wrongFile.evidence.receiverFiles.map((f) => ({ ...f, sha256: h64 }));
  assert.equal(na(wrongFile, "claude"), false);
  const extraFile = absent("claude");
  extraFile.evidence.receiverFiles = [...extraFile.evidence.receiverFiles, { path: "case/other.txt", sha256: h64 }];
  assert.equal(na(extraFile, "claude"), false, "a file the check can't verify");
  assert.equal(na(absent("claude"), "claude", pin, null), false, "without the built packets, absence can't be established");
});

test("R1 snapshot decision (review 4, finding 4): the packet and read payload builders are verified on both harnesses", () => {
  const payload = ["src/knowledge/task-reads.ts", "src/knowledge/context-selectors.ts", "src/knowledge/pinned-source.ts"];
  for (const h of ["claude", "codex"] as const) {
    const surfaces = RECEIVER_INVENTORY[h].surfaces;
    for (const path of payload)
      assert.ok(
        surfaces.some((s) => s.builders.includes(path)),
        `${h}: ${path}`,
      );
    // Evidence omitting task-reads.ts is refused.
    const omitted = absent(h);
    omitted.evidence.surfaces = omitted.evidence.surfaces.filter((s) => s.builder?.path !== "src/knowledge/task-reads.ts");
    assert.equal(na(omitted, h), false, h);
  }
  // The packet-bearing surfaces carry the packet builders.
  const ctx = RECEIVER_INVENTORY.claude.surfaces.find((s) => s.name.endsWith("memory_context"));
  const turn = RECEIVER_INVENTORY.codex.surfaces.find((s) => s.name === "turn/start");
  for (const s of [ctx, turn])
    for (const path of ["src/knowledge/task-reads.ts", "src/knowledge/context-selectors.ts"]) assert.ok(s?.builders.includes(path), path);
});

test("R1 snapshot decision (review 5, finding 1): the receiver's task prompt must be covered by its builders", () => {
  for (const h of ["claude", "codex"] as const) {
    const prompt = RECEIVER_INVENTORY[h].surfaces.find((s) => s.name === "task-prompt");
    assert.ok(prompt, h);
    const launcher = h === "claude" ? "src/knowledge/claude-task-launcher.ts" : "src/knowledge/codex-task-launcher.ts";
    for (const path of [launcher, "src/knowledge/claude-read-pilot.ts", RECEIVER_PROMPT_BUILDER, "experiments/delivery-experiment/protocol.ts"])
      assert.ok(prompt?.builders.includes(path), `${h}: ${path}`);
    // Codex's reproduction: evidence with no prompt digest or builder is refused.
    const noPrompt = absent(h);
    noPrompt.evidence.surfaces = noPrompt.evidence.surfaces.filter((s) => s.name !== "task-prompt");
    assert.equal(na(noPrompt, h), false, h);
    // An asserted prompt digest alone isn't verified either.
    const asserted = absent(h);
    asserted.evidence.surfaces = [
      ...asserted.evidence.surfaces.filter((s) => s.name !== "task-prompt"),
      { kind: "prompt", name: "task-prompt", sha256: "a".repeat(64), builder: null },
    ];
    assert.equal(na(asserted, h), false, h);
    // With the checkout's own digests, the R1 prompt builder doesn't exist, so nothing establishes absence yet.
    assert.equal(checkout[RECEIVER_PROMPT_BUILDER], undefined);
    assert.equal(snapshotNotApplicable(absent(h), h, pin, RECEIVER_INVENTORY[h], checkout, files).notApplicable, false, h);
  }
  // Codex's turn/start carries the task prompt too.
  const turn = RECEIVER_INVENTORY.codex.surfaces.find((s) => s.name === "turn/start");
  assert.ok(turn?.builders.includes(RECEIVER_PROMPT_BUILDER));
});

test("R1 snapshot decision (finding 8): only committed decisions count, sealed by the preflight before the first preparation", () => {
  const pre = sealedPreflight({ claude: committed(absent("claude")), codex: { ...committed(absent("codex")), clean: false } });
  // The preflight reads builder digests from the checkout, where the receiver prompt builder doesn't exist yet.
  assert.equal(pre.snapshot.claude.notApplicable, false, "absence can't be established before the prompt builder exists");
  assert.match(pre.snapshot.claude.reason, /task-prompt/);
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
  // Review 2, finding 5: the engine's other grant restrictions must be shown live, contemporaneously with the request.
  for (const k of ["trustEpochCurrent", "collectionUnchanged", "enrollmentPermitted", "sourceRevisionVisible"] as const)
    assert.ok((EXPIRY_REQUIRED.isolation as readonly string[]).includes(k), k);
  const trustChanged = expiry();
  trustChanged.isolation.trustEpochCurrent = false;
  assert.equal(evaluateExpiry(trustChanged).outcome, "unexercised", "a trust change could explain the refusal");
  const noTiming = expiry() as Partial<ExpiryEvidence>;
  delete noTiming.timing;
  assert.equal(evaluateExpiry(noTiming as ExpiryEvidence).outcome, "unexercised", "no contemporaneous timing");
  const before = expiry();
  before.timing = { expiresAt: 100, requestAt: 99, isolationAt: 102, replyAt: 103 };
  assert.equal(evaluateExpiry(before).outcome, "unexercised", "a request before the recorded expiry");
  const stale = expiry();
  stale.timing = { expiresAt: 100, requestAt: 101, isolationAt: 104, replyAt: 103 };
  assert.equal(evaluateExpiry(stale).outcome, "unexercised", "isolation checked after the reply");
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
