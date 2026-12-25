import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { requireAuthorized } from "../experiments/delivery-experiment/execution/seam.ts";
import {
  consumedSteps,
  consumePermit,
  type ExecutionAuthorization,
  insideCheckout,
  isPermit,
  isProductionPermit,
  MAX_AUTHORIZATION_MS,
  OWNER_BINDING,
  OWNER_BINDING_OPEN,
  type Permit,
  PRODUCTION_LOCATIONS,
  productionGate,
  readLog,
  reservedUses,
  type TestGateConfig,
  testGate,
  type Use,
  useKey,
} from "../experiments/delivery-experiment/preparation/authorization.ts";
import { isSealedPreflight, preflight, REQUIRED_CHECKS } from "../experiments/delivery-experiment/preparation/preflight.ts";
import { checkBuilds, checkCaseFile, checkCasePackets, checkProtocol } from "../experiments/delivery-experiment/preparation/prerun.ts";
import { measureHandoff, PROTOCOL } from "../experiments/delivery-experiment/protocol.ts";
import { tempDir } from "./temp-dir.ts";

const frozen = readFileSync(new URL("../docs/delivery-experiment-protocol-v3.md", import.meta.url), "utf8");
const REPO = fileURLToPath(new URL("..", import.meta.url));
const NOW = 1_800_000_000_000;
const pin = { version: "1.0.0", sha256: "b".repeat(64) };
const reg = [{ ...pin, profiles: ["read", "pilot"] }];

// A synthetic authorization for tests only. No real authorization exists in the repository.
const auth = (over: Partial<ExecutionAuthorization> = {}): ExecutionAuthorization => ({
  schema: "r1-execution-authorization/1",
  id: "00000000-0000-4000-8000-000000000001",
  protocol: { id: PROTOCOL.id, version: PROTOCOL.version, sha256: PROTOCOL.sha256 },
  issuedBy: "owner",
  issuedAt: NOW - 1_000,
  expiresAt: NOW + 60_000,
  scope: { cases: [1, 2], harnesses: ["claude", "codex"], probes: true, maxAttemptsPerCase: 2 },
  statement: "Synthetic test authorization.",
  ...over,
});

/** Every gate's folder is made in here. */
const folders = tempDir({ after }, "r1-auth-");

/** A fresh owner folder outside the checkout, with the record written to it, for a test gate. Its clock can be moved. */
function gate(record: ExecutionAuthorization | string | null, now = NOW): TestGateConfig & { dir: string; time: { now: number } } {
  const dir = mkdtempSync(join(folders, "gate-"));
  const recordPath = join(dir, "authorization.json");
  if (record !== null) writeFileSync(recordPath, typeof record === "string" ? record : JSON.stringify(record));
  const time = { now };
  return { dir, time, recordPath, stateDir: mkdtempSync(join(dir, "state-")), repositoryRoot: REPO, clock: () => time.now };
}
const authorize = (g: TestGateConfig, use: Use) => testGate(g).authorize(use);
const caseUse = (c: number, attempt: number): Use => ({ kind: "case-attempt", case: c, attempt });
const task = (arm: "B" | "D", role: "preparer" | "receiver") => ({ kind: "task" as const, arm, role });

test("R1 pre-run: the frozen protocol's status, digest and tables", () => {
  const checks = checkProtocol(frozen);
  assert.ok(
    checks.every((c) => c.ok),
    JSON.stringify(checks.filter((c) => !c.ok)),
  );
  assert.ok(
    checkProtocol(frozen.replace(/\r?\n/g, "\r\n")).every((c) => c.ok),
    "line endings don't change the digest",
  );
  assert.ok(
    checkProtocol(frozen.replace("Six cases.", "Seven cases.")).some((c) => !c.ok),
    "any edit changes the digest",
  );
  assert.ok(checkProtocol(frozen.replace(PROTOCOL.statusLine, "**Status: version 3, draft.**")).some((c) => !c.ok));
});

test("R1 pre-run: case file, packets and builds, on synthetic data", () => {
  assert.equal(checkCaseFile(Buffer.from("not the case file")).ok, false);
  assert.ok(checkCasePackets({}, {}).every((c) => !c.ok));
  assert.equal(checkCasePackets({}, {}).length, 6, "all six packets are required");
  assert.ok(checkBuilds({ claude: pin, codex: pin }, { claude: pin, codex: pin }, { claude: reg, codex: reg }).every((c) => c.ok));
  assert.ok(checkBuilds({ claude: pin, codex: pin }, { claude: pin, codex: { ...pin, version: "1.0.1" } }, { claude: reg, codex: reg }).some((c) => !c.ok));
  assert.ok(checkBuilds({ claude: pin, codex: pin }, { claude: pin, codex: pin }, { claude: reg, codex: [{ ...pin, profiles: ["read"] }] }).some((c) => !c.ok));
});

test("R1 preflight (finding 2): one complete preflight, sealed; a partial one never reports success", () => {
  const p = preflight({
    protocolText: frozen,
    caseFile: Buffer.from("synthetic"),
    packets: { recorded: {}, built: {} },
    builds: { pinned: { claude: pin, codex: pin }, installed: { claude: pin, codex: pin }, registries: { claude: reg, codex: reg } },
    snapshotDecisions: {},
    at: NOW,
  });
  assert.equal(p.ok, false, "the protocol checks pass, but the case file, packets and snapshot decisions don't");
  assert.ok(isSealedPreflight(p));
  assert.ok(Object.isFrozen(p) && Object.isFrozen(p.checks));
  for (const name of REQUIRED_CHECKS)
    assert.ok(
      p.checks.some((c) => c.check === name),
      `${name} is checked`,
    );
  assert.equal(REQUIRED_CHECKS.length, 15);
  assert.equal(isSealedPreflight({ ...p, ok: true }), false, "a copy isn't sealed");
  // The seam refuses anything but a sealed, successful preflight with a permit for the exact use.
  assert.throws(() => requireAuthorized({ preflight: p, permit: undefined as never }, caseUse(1, 1), task("B", "preparer")), /preflight/);
  assert.throws(() => requireAuthorized({ preflight: { ...p, ok: true }, permit: undefined as never }, caseUse(1, 1), task("B", "preparer")), /preflight/);
});

test("R1 handoffs: an oversized handoff is refused, never truncated; D's packet gets the rest of 4 KiB", () => {
  assert.deepEqual(measureHandoff("D", "é".repeat(1024)), { accepted: true, bytes: 2048, packetBudget: 2048 });
  assert.deepEqual(measureHandoff("D", "x".repeat(2049)), { accepted: false, bytes: 2049, limit: 2048 });
  assert.deepEqual(measureHandoff("B", "x".repeat(4096)), { accepted: true, bytes: 4096, packetBudget: 0 });
  assert.equal(measureHandoff("B", "x".repeat(4097)).accepted, false);
});

test("R1 authorization (finding 1): the use key is canonical, whatever the property order", () => {
  assert.equal(useKey({ kind: "case-attempt", case: 1, attempt: 1 }), useKey({ attempt: 1, case: 1, kind: "case-attempt" }));
  assert.equal(useKey({ kind: "case-attempt", case: 1, attempt: 1, extra: true }), null);
  assert.equal(useKey({ kind: "case-attempt", case: 7, attempt: 1 }), null);
  assert.equal(useKey({ kind: "case-attempt", case: 1, attempt: 3 }), null);
  assert.equal(useKey({ kind: "probe", harness: "codex", probe: "no.such.probe" }), null);
  assert.equal(useKey({ kind: "probe", harness: "codex", probe: "reads.authority.expiry" }), "probe.codex.reads.authority.expiry");
});

test("R1 authorization (finding 1): fails closed when absent, malformed, mismatched, unbounded or out of window", () => {
  const refused = (g: TestGateConfig, use: Use = caseUse(1, 1)) => {
    const r = authorize(g, use);
    assert.equal(r.permitted, false);
    return r.permitted ? "" : r.reason;
  };
  refused(gate(null));
  refused(gate("{not json"));
  refused(gate(JSON.stringify({ ...auth(), schema: "other" })));
  refused(gate(auth({ id: "not-a-uuid" })));
  refused(gate(auth({ issuedBy: "agent" as "owner" })));
  refused(gate(auth({ statement: "" })));
  refused(gate(auth({ protocol: { id: "R1", version: 2, sha256: PROTOCOL.sha256 } })));
  refused(gate(auth({ protocol: { id: "R1", version: 3, sha256: "0".repeat(64) } })));
  refused(gate(auth({ expiresAt: NOW - 1_000 + MAX_AUTHORIZATION_MS + 1 })));
  assert.match(refused(gate(auth(), NOW + 60_000)), /expired/);
  assert.match(refused(gate(auth(), NOW - 2_000)), /future/, "issued in the future relative to the clock");
  refused(gate(auth({ scope: { cases: [1], harnesses: ["claude", "codex"], probes: true, maxAttemptsPerCase: 3 } })));
  refused(gate(auth({ scope: { cases: [3], harnesses: ["claude", "codex"], probes: true, maxAttemptsPerCase: 1 } })));
  refused(gate(auth({ scope: { cases: [1], harnesses: ["claude"], probes: true, maxAttemptsPerCase: 1 } })));
  refused(gate(auth()), { kind: "case-attempt", case: 1, attempt: 1, extra: 1 } as unknown as Use);
  // The record and the state must be outside the repository checkout.
  const inRepo = gate(auth());
  assert.match(refused({ ...inRepo, stateDir: join(REPO, "state") }), /outside the repository/);
  assert.match(refused({ ...inRepo, recordPath: join(REPO, "authorization.json") }), /outside the repository/);
  // Refusals are logged.
  const g = gate(auth(), NOW + 60_000);
  refused(g);
  assert.equal(readLog(g.stateDir).at(-1)?.outcome, "refused");
});

test("R1 authorization (finding 1): reserved atomically, logged with the full record, never reused", () => {
  const g = gate(auth());
  const a1 = authorize(g, caseUse(1, 1));
  assert.equal(a1.permitted, true);
  if (a1.permitted) assert.ok(isPermit(a1.permit));
  assert.equal(isPermit({ ...(a1 as { permit: object }).permit }), false, "a copy isn't a permit");
  const entry = readLog(g.stateDir)[0];
  assert.equal(entry.record, JSON.stringify(auth()), "the full record is retained with the use");
  assert.deepEqual(entry.scope, auth().scope);
  assert.equal(entry.useKey, "case-attempt.case-1.attempt-1");
  assert.deepEqual(reservedUses(g.stateDir), ["case-attempt.case-1.attempt-1"]);
  // Same use, other property order: still the same use.
  assert.match((authorize(g, { attempt: 1, case: 1, kind: "case-attempt" } as Use) as { reason: string }).reason, /Already used/);
  assert.equal(authorize(g, caseUse(2, 2)).permitted, false, "no rerun without the first attempt");
  assert.equal(authorize(g, caseUse(1, 2)).permitted, true);
  assert.equal(authorize(g, { kind: "probe", harness: "codex", probe: "reads.authority.expiry" }).permitted, true);
  assert.equal(authorize(g, { kind: "probe", harness: "codex", probe: "reads.authority.expiry" }).permitted, false);
  // Another authorization can't repeat a use: reservations are per use, under any authorization.
  writeFileSync(g.recordPath, JSON.stringify(auth({ id: "00000000-0000-4000-8000-000000000002" })));
  assert.equal(authorize(g, caseUse(1, 1)).permitted, false);
});

test("R1 authorization (finding 1): a changed record is refused, and so is its id from then on", () => {
  const g = gate(auth());
  assert.equal(authorize(g, caseUse(1, 1)).permitted, true);
  writeFileSync(g.recordPath, JSON.stringify(auth({ statement: "Changed." })));
  assert.match((authorize(g, caseUse(2, 1)) as { reason: string }).reason, /changed/);
  writeFileSync(g.recordPath, JSON.stringify(auth()));
  assert.match((authorize(g, caseUse(2, 1)) as { reason: string }).reason, /changed/, "the original, presented again, is refused too");
});

test("R1 authorization (finding 1): the clock can't run behind a logged use; an unreadable log refuses", () => {
  const g = gate(auth());
  assert.equal(authorize(g, caseUse(1, 1)).permitted, true);
  assert.match((authorize({ ...g, clock: () => NOW - 500 }, caseUse(2, 1)) as { reason: string }).reason, /behind/);
  const h = gate(auth());
  writeFileSync(join(h.stateDir, "log.jsonl"), "garbage\n");
  assert.equal(authorize(h, caseUse(1, 1)).permitted, false);
});

test("R1 seam (finding 2): execution needs a sealed, successful preflight and a permit for that use", () => {
  const g = gate(auth());
  const r = authorize(g, caseUse(1, 1));
  assert.equal(r.permitted, true);
  if (!r.permitted) return;
  const failed = preflight({
    protocolText: frozen,
    caseFile: Buffer.from("synthetic"),
    packets: { recorded: {}, built: {} },
    builds: { pinned: { claude: pin, codex: pin }, installed: { claude: pin, codex: pin }, registries: { claude: reg, codex: reg } },
    snapshotDecisions: {},
    at: NOW - 10,
  });
  assert.throws(() => requireAuthorized({ preflight: failed, permit: r.permit }, caseUse(1, 1), task("B", "preparer")), /successful preflight/);
  assert.throws(() => requireAuthorized({ preflight: failed, permit: { ...r.permit } }, caseUse(1, 1), task("B", "preparer")), /preflight|permit/);
});

test("R1 authorization (review 2, finding 2): a permit is consumed per task or probe run, once, and only in its window", () => {
  const g = gate(auth());
  const gt = testGate(g);
  const r = gt.authorize(caseUse(1, 1));
  assert.ok(r.permitted);
  if (!r.permitted) return;
  assert.equal(r.permit.origin, "test");
  assert.equal(r.permit.expiresAt, auth().expiresAt, "bound to the authorization's window");
  // A case permit covers its four tasks, each exactly once, recorded per task.
  for (const arm of ["B", "D"] as const)
    for (const role of ["preparer", "receiver"] as const) assert.deepEqual(consumePermit(r.permit, task(arm, role)), { consumed: true });
  assert.match((consumePermit(r.permit, task("B", "receiver")) as { reason: string }).reason, /Already consumed/);
  assert.equal(consumePermit(r.permit, { kind: "probe-run" }).consumed, false, "a case permit doesn't cover a probe run");
  assert.equal(consumePermit(r.permit, { kind: "task", arm: "C", role: "receiver" } as never).consumed, false);
  assert.deepEqual(consumedSteps(g.stateDir).sort(), [
    "case-attempt.case-1.attempt-1.task.B.preparer",
    "case-attempt.case-1.attempt-1.task.B.receiver",
    "case-attempt.case-1.attempt-1.task.D.preparer",
    "case-attempt.case-1.attempt-1.task.D.receiver",
  ]);
  const log = readLog(g.stateDir);
  assert.equal(log.filter((e) => e.outcome === "consumed").length, 4);
  assert.equal(log.at(-1)?.outcome, "refused", "a reuse is audited");
  // A probe permit covers exactly one probe run.
  const p = gt.authorize({ kind: "probe", harness: "claude", probe: "context.scope" });
  assert.ok(p.permitted);
  if (!p.permitted) return;
  assert.equal(consumePermit(p.permit, { kind: "probe-run" }).consumed, true);
  assert.equal(consumePermit(p.permit, { kind: "probe-run" }).consumed, false);
  assert.equal(consumePermit(p.permit, task("B", "receiver")).consumed, false);
  // Late use: a permit issued just before expiry can't be used at or after it, and the refusal is logged.
  const late = gt.authorize({ kind: "probe", harness: "codex", probe: "context.scope" });
  assert.ok(late.permitted);
  if (!late.permitted) return;
  g.time.now = auth().expiresAt;
  assert.match((consumePermit(late.permit, { kind: "probe-run" }) as { reason: string }).reason, /expired/);
  assert.match(readLog(g.stateDir).at(-1)?.reason ?? "", /expired/);
  // Only the gate that minted a permit consumes it; a copy is no permit.
  const other = testGate(gate(auth()));
  assert.match((other.consume(late.permit, { kind: "probe-run" }) as { reason: string }).reason, /minted by this gate/);
  assert.equal(consumePermit({ ...late.permit } as Permit, { kind: "probe-run" }).consumed, false);
});

test("R1 authorization (review 2, finding 3): the production gate takes no caller input but the use, and fails closed", () => {
  assert.equal(productionGate.length, 0, "no record path, state folder, repository root or clock is accepted");
  assert.equal(OWNER_BINDING, null, "the owner binding is an open decision");
  const r = productionGate().authorize(caseUse(1, 1));
  assert.deepEqual(r, { permitted: false, reason: OWNER_BINDING_OPEN });
  // Its locations are fixed, and outside the checkout.
  for (const p of [PRODUCTION_LOCATIONS.recordPath, PRODUCTION_LOCATIONS.stateDir]) assert.equal(insideCheckout(REPO, p), false, p);
  assert.equal(relative(REPO, PRODUCTION_LOCATIONS.repositoryRoot), "");
  // Test injection is a separate constructor that no production module refers to.
  const dir = new URL("../experiments/delivery-experiment/", import.meta.url);
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  const users = files.filter((f) => /\btestGate\b/.test(readFileSync(new URL(f.replaceAll("\\", "/"), dir), "utf8")));
  assert.deepEqual(
    users.map((f) => f.replaceAll("\\", "/")),
    ["preparation/authorization.ts"],
  );
});

test("R1 authorization (review 3, finding 4): a gate built through an instance's constructor is never a production gate", () => {
  const g = gate(auth());
  for (const source of [testGate(g), productionGate()]) {
    const Ctor = (source as object).constructor as new (locations: TestGateConfig, clock: () => number, ...rest: unknown[]) => ReturnType<typeof testGate>;
    // Whatever extra arguments a caller passes, production provenance isn't selectable.
    const forged = new Ctor({ ...g, stateDir: mkdtempSync(join(g.dir, "forged-")) }, g.clock, "production", true);
    const r = forged.authorize(caseUse(1, 1));
    assert.ok(r.permitted, "a constructed gate is a test gate");
    if (!r.permitted) continue;
    assert.equal(r.permit.origin, "test");
    assert.equal(isProductionPermit(r.permit), false);
    const failed = preflight({
      protocolText: frozen,
      caseFile: Buffer.from("synthetic"),
      packets: { recorded: {}, built: {} },
      builds: { pinned: { claude: pin, codex: pin }, installed: { claude: pin, codex: pin }, registries: { claude: reg, codex: reg } },
      snapshotDecisions: {},
      at: NOW - 10,
    });
    assert.throws(() => requireAuthorized({ preflight: failed, permit: r.permit }, caseUse(1, 1), task("B", "preparer")));
  }
  // The ordinary production factory still refuses while the owner binding is open.
  assert.equal(productionGate().authorize(caseUse(2, 1)).permitted, false);
});

test("R1 authorization (review 3, finding 6): the checkout boundary matches parent components exactly", () => {
  assert.equal(insideCheckout(REPO, REPO), true);
  assert.equal(insideCheckout(REPO, join(REPO, "state")), true);
  assert.equal(insideCheckout(REPO, join(REPO, "..cache")), true, "a name starting with '..' is inside");
  assert.equal(insideCheckout(REPO, join(REPO, "..")), false);
  assert.equal(insideCheckout(REPO, join(REPO, "..", "elsewhere")), false);
  if (process.platform === "win32") {
    // Another drive: path.relative gives an absolute path, which is outside.
    const other = REPO.slice(0, 1).toUpperCase() === "Z" ? "Y:\\owner" : "Z:\\owner";
    assert.equal(insideCheckout(REPO, other), false);
  }
});
