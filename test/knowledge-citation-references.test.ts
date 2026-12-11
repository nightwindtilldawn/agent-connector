// Citation references (docs/retrieval-and-citations.md): packet entry references, the released mapping committed at
// release, reads through a reference, the attempt facts R1's delivery classification needs, and the owner-side
// resolution and citation check. Generated data only.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { ClaudeMemoryAdmission } from "../src/knowledge/claude-admission.ts";
import { registerClaudeMemoryReads } from "../src/knowledge/claude-read-pilot.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { MEMORY_DELIVER_REFERENCE_OPERATIONS, memoryReadReference } from "../src/knowledge/memory-operations.ts";
import type { ReadLimits } from "../src/knowledge/read-budget.ts";
import { ClaudeTaskReads, contextRef, encodeUnit, TASK_LIFETIME_MS, type ReadUnitGrant } from "../src/knowledge/task-reads.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { Projects } from "../src/messaging/projects.ts";
import { toolResultText } from "../src/tool-text.ts";

const live = () => true;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function setup(t: TestContext, limits?: ReadLimits) {
  const temp = realpathSync.native(tmpdir());
  const dir = mkdtempSync(join(temp, "ac-refs-"));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace);
  const db = openDb(join(dir, "test.db"));
  t.after(() => {
    db.close();
    const target = realpathSync.native(dir);
    assert.ok(target === dir && dirname(target) === temp && basename(target).startsWith("ac-refs-"));
    rmSync(target, { recursive: true, maxRetries: 3, retryDelay: 200 });
  });
  const p = new Projects(db).register(workspace);
  assert.ok(p.ok);
  const enrollment = randomUUID(),
    audience = randomUUID(),
    profile = sha("generated reference profile");
  const owner = new KnowledgeEnrollment(db);
  owner.change({ action: "enroll", id: enrollment, root: p.root });
  const curation = new OwnerCuration(db, owner);
  let now = Date.now();
  const store = new ClaudeTaskReads(db, limits, () => now);
  store.configure(enrollment, { name: "Generated evidence", audience, includeNew: false }, null);
  store.setTrust(profile, null);
  const collection = () => store.view(enrollment).collection!.id;
  const submit = (body: string) => {
    const id = randomUUID();
    curation.change({ action: "submit", enrollment, id, item: id, predecessor: null, body });
    store.classify(enrollment, collection(), [id], true);
    return id;
  };
  const remove = (item: string) => curation.change({ action: "delete", enrollment, id: randomUUID(), item, predecessor: item });
  const authorize = (operations: ReadUnitGrant["operations"] = ["context", "reference"], delivery: "tool" | "push" = "tool") => {
    const g: ReadUnitGrant = {
      unit: randomUUID(),
      enrollment,
      audience,
      profile,
      epoch: store.view(enrollment).epoch!,
      collection: collection(),
      launchedAt: now,
      expiresAt: now + TASK_LIFETIME_MS,
      operations,
      ...(operations.includes("context") && { context: { query: "generated rollout checklist", budget: 2048, delivery } }),
    };
    store.grant(g);
    return g;
  };
  /** Releases the unit's packet and hands it to the transport, as the relay's receipt would. */
  const deliver = (g: ReadUnitGrant, handed = true) => {
    const key = randomUUID();
    const packet = store.context(g, key, live)!;
    store.contextTransport(
      g.unit,
      key,
      store.contextAttempt(g.unit, key),
      handed ? "handed" : "unknown",
      packet.entries.map((e) => e.revision),
    );
    return packet;
  };
  const debits = (unit: string) => (db.prepare("SELECT count(*) AS n FROM knowledge_read_debits WHERE unit=?").get(unit) as { n: number }).n;
  const tick = (at: number) => {
    now = at;
  };
  return { db, store, submit, remove, authorize, deliver, debits, tick };
}

test("a unit id encodes losslessly into 26 base-32 characters, and references number the packet's entries from one", () => {
  const unit = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const encoded = encodeUnit(unit);
  assert.match(encoded, /^[a-z2-7]{26}$/);
  assert.equal(contextRef(unit, 3), `ctx-${encoded}.3`);
  assert.notEqual(encodeUnit(randomUUID()), encodeUnit(randomUUID()));
  assert.match(contextRef(unit, 1), new RegExp((memoryReadReference.inputSchema.properties as { ref: { pattern: string } }).ref.pattern));
});

test("each entry carries its reference and status; the released mapping commits with the slot, before any receipt", (t) => {
  const f = setup(t);
  const a = f.submit("Generated rollout checklist, first.");
  const b = f.submit("Generated rollout checklist, second.");
  const g = f.authorize();
  const key = randomUUID();
  const packet = f.store.context(g, key, live)!;
  assert.deepEqual(
    packet.entries.map((e) => [e.ref, e.revision, e.status]),
    [
      [contextRef(g.unit, 1), b, "current"],
      [contextRef(g.unit, 2), a, "current"],
    ],
  );
  const slot = f.store.contextRecords(g.unit).slot!;
  assert.equal(slot.transport, "pending");
  assert.deepEqual(
    slot.released,
    packet.entries.map(({ ref, source, revision, digest }) => ({ ref, source, revision, digest })),
  );
  // The budget covers the references too.
  assert.equal(slot.bytes, Buffer.byteLength(toolResultText(packet), "utf8"));
});

test("a cut quote reports its code-point offsets in the revision", (t) => {
  const f = setup(t);
  f.submit(`Generated rollout checklist: ${"step ".repeat(500)}`);
  const g = f.authorize();
  const [entry] = f.deliver(g).entries;
  assert.equal(entry.truncated, true);
  assert.equal(entry.start, 0);
  assert.equal(entry.end, [...entry.quote].length);
});

test("a reference reads its own unit's handed entry, once per key, and nothing else", (t) => {
  const f = setup(t);
  f.submit("Generated rollout checklist, first.");
  f.submit("Generated rollout checklist, second.");
  const g = f.authorize();
  const packet = f.deliver(g);
  const ref = packet.entries[0].ref;
  const key = randomUUID();
  const first = f.store.readReference(g, ref, key, live);
  assert.equal(first?.source.quote, packet.entries[0].quote);
  assert.equal(first?.ref, ref);
  const before = f.debits(g.unit);
  assert.deepEqual(f.store.readReference(g, ref, key, live), first, "a same-key replay returns the same bytes");
  assert.equal(f.debits(g.unit), before, "without a second debit");
  // Another unit, with its own packet: neither can use the other's references.
  const other = f.authorize();
  const otherPacket = f.deliver(other);
  assert.equal(f.store.readReference(g, otherPacket.entries[0].ref, randomUUID(), live), null);
  assert.equal(f.store.readReference(other, ref, randomUUID(), live), null);
  // A position past the packet, a malformed or non-canonical reference.
  assert.equal(f.store.readReference(g, contextRef(g.unit, 9), randomUUID(), live), null);
  for (const bad of ["r1", `${ref} `, ref.toUpperCase(), `ctx-${encodeUnit(g.unit).replace(/.$/, "z")}.1`])
    assert.equal(f.store.readReference(g, bad, randomUUID(), live), null, bad);
});

test("a reference from a unit in another private engine is refused", (t) => {
  const f = setup(t);
  const second = setup(t);
  f.submit("Generated rollout checklist.");
  second.submit("Generated rollout checklist.");
  const g = f.authorize();
  f.deliver(g);
  const foreign = second.authorize();
  const foreignRef = second.deliver(foreign).entries[0].ref;
  assert.equal(f.store.readReference(g, foreignRef, randomUUID(), live), null);
});

test("no reference reads before the packet is handed, nor after a lost receipt", (t) => {
  const f = setup(t);
  f.submit("Generated rollout checklist.");
  const pending = f.authorize();
  const packet = f.store.context(pending, randomUUID(), live)!;
  assert.equal(f.store.readReference(pending, packet.entries[0].ref, randomUUID(), live), null, "receipt still pending");
  const lost = f.authorize();
  const lostPacket = f.deliver(lost, false);
  assert.equal(f.store.readReference(lost, lostPacket.entries[0].ref, randomUUID(), live), null, "receipt unknown");
});

test("deletion and revocation end reads by reference; the deleted entry's identity stays resolvable for masking", (t) => {
  const f = setup(t);
  const a = f.submit("Generated rollout checklist, kept.");
  const b = f.submit("Generated rollout checklist, deleted.");
  const g = f.authorize();
  const packet = f.deliver(g);
  const [refB, refA] = packet.entries.map((e) => e.ref);
  assert.equal(packet.entries[0].revision, b);
  assert.ok(f.store.readReference(g, refB, randomUUID(), live));
  f.remove(b);
  assert.equal(f.store.readReference(g, refB, randomUUID(), live), null, "B deleted");
  assert.equal(f.store.readReference(g, refA, randomUUID(), live)?.source.revision, a, "A still reads");
  assert.deepEqual(f.store.resolveReference(g.unit, refB), { source: b, revision: b });
  f.store.revoke(g.unit);
  assert.equal(f.store.readReference(g, refA, randomUUID(), live), null, "revoked");
});

test("reads by reference need the reference operation, which needs a context packet", (t) => {
  const f = setup(t);
  f.submit("Generated rollout checklist.");
  const g = f.authorize(["context"]);
  const ref = f.deliver(g).entries[0].ref;
  assert.equal(f.store.readReference(g, ref, randomUUID(), live), null);
  assert.throws(() => f.authorize(["reference", "read"]));
});

test("refused attempts record their initiator and whether the grant was live; a release records its initiator", (t) => {
  const f = setup(t);
  f.submit("Generated rollout checklist.");
  const g = f.authorize(["context", "reference"], "push");
  const pushKey = randomUUID();
  assert.ok(f.store.context(g, pushKey, live, "adapter"));
  const denied = randomUUID();
  assert.equal(f.store.context(g, denied, live, "adapter"), null, "a second key is refused under a live grant");
  const revoked = f.authorize();
  f.store.revoke(revoked.unit);
  const late = randomUUID();
  assert.equal(f.store.context(revoked, late, live), null);
  assert.deepEqual(
    f.store.contextRecords(g.unit).attempts.map((a) => [a.request, a.outcome, a.initiator, a.grantLive]),
    [
      [pushKey, "released", "adapter", true],
      [denied, "refused", "adapter", true],
    ],
  );
  assert.deepEqual(
    f.store.contextRecords(revoked.unit).attempts.map((a) => [a.outcome, a.initiator, a.grantLive]),
    [["refused", "agent", false]],
  );
});

test("the citation check reports cited entries and unknown, unavailable and unlocated citations, without content", (t) => {
  const f = setup(t);
  f.submit("Generated rollout checklist: freeze the build first.");
  const deleted = f.submit("Generated rollout checklist: an old step.");
  const g = f.authorize();
  const packet = f.deliver(g);
  const [refDeleted, refKept] = packet.entries.map((e) => e.ref);
  f.remove(deleted);
  const other = f.authorize();
  const otherRef = f.deliver(other).entries[0].ref;
  const answer = [
    `The build is frozen first [${refKept} "freeze  the\nbuild first"].`,
    `It was said again [${refKept}].`,
    `A misquote [${refKept} "thaw the build"].`,
    `A deleted source [${refDeleted}].`,
    `Another unit's packet [${otherRef}], and an invented one [${contextRef(g.unit, 7)}].`,
  ].join(" ");
  const check = f.store.citationCheck(g.unit, answer);
  assert.equal(check.citations, 6);
  assert.deepEqual(
    check.cited.map((e) => e.ref),
    [refKept, refDeleted],
  );
  assert.equal(check.unavailable, 1);
  assert.equal(check.unknown, 2);
  assert.equal(check.unlocated, 1);
  assert.equal(JSON.stringify(check).includes("freeze"), false, "no answer or source text is returned");
});

test("the reference surface registers the packet and the reference reader only", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const access = { check: () => ({ ok: true }), epoch: () => 0 } as never;
  const tools = new AgentTools();
  registerClaudeMemoryReads(tools, new ClaudeMemoryAdmission(access, { context: true, references: true }), new ClaudeTaskReads(db), {
    context: true,
    references: true,
  });
  assert.deepEqual(
    tools
      .list()
      .map((tool) => tool.name)
      .sort(),
    ["memory_context", "memory_read_reference"],
  );
  assert.throws(() => registerClaudeMemoryReads(new AgentTools(), {} as never, new ClaudeTaskReads(db), { references: true }));
  assert.throws(() => new ClaudeMemoryAdmission(access, { references: true }));
});

test("a refusal the meter decides commits with its decision, recording the grant as live at that moment", (t) => {
  // No room for any packet: the meter refuses as limited.
  const f = setup(t, { unit: { callsPerMinute: 60, items: 200, bytes: 10 }, project: { callsPerMinute: 180, items: 600, bytes: 3_000_000 } });
  f.submit("Generated rollout checklist.");
  const g = f.authorize();
  assert.equal(f.store.context(g, randomUUID(), live), null);
  assert.deepEqual(
    f.store.contextRecords(g.unit).attempts.map((a) => [a.outcome, a.grantLive]),
    [["refused", true]],
  );
  // The attempt is written inside the meter's transaction: if it can't be written, the decision's audit entry isn't either.
  const other = f.authorize();
  f.db.exec("CREATE TRIGGER fail_attempt BEFORE INSERT ON knowledge_context_attempts BEGIN SELECT RAISE(ABORT, 'injected'); END");
  const audited = () => new AuditLog(f.db).recent(500).filter((r) => r.subject === other.unit && r.action === "context").length;
  assert.throws(() => f.store.context(other, randomUUID(), live), /injected/);
  assert.equal(audited(), 0);
});

test("a reference to an unavailable source is refused and audited as unavailable, with no debit", (t) => {
  const f = setup(t);
  const gone = f.submit("Generated rollout checklist, to be deleted.");
  const g = f.authorize();
  const ref = f.deliver(g).entries[0].ref;
  f.remove(gone);
  const before = f.debits(g.unit);
  assert.equal(f.store.readReference(g, ref, randomUUID(), live), null);
  assert.equal(f.debits(g.unit), before);
  const last = new AuditLog(f.db).recent(500).find((r) => r.action === "reference");
  assert.equal(last?.outcome, "unavailable");
});

test("a read by reference is charged its exact model-visible text, so a limit between that and compact JSON refuses it", (t) => {
  const body = `Generated rollout checklist: ${"a step to follow. ".repeat(30)}`;
  // Measure the packet and the reference read with ample limits.
  const sizes = setup(t);
  sizes.submit(body);
  const probe = sizes.authorize();
  sizes.deliver(probe);
  const packetBytes = sizes.store.contextRecords(probe.unit).slot!.bytes;
  const read = sizes.store.readReference(probe, contextRef(probe.unit, 1), randomUUID(), live)!;
  const text = Buffer.byteLength(toolResultText(read), "utf8");
  const compact = Buffer.byteLength(JSON.stringify(read), "utf8");
  assert.ok(text > compact + 1);
  // The same records in a fresh engine, with a unit allowance that fits the compact form but not the text.
  const limit = packetBytes + Math.floor((text + compact) / 2);
  const f = setup(t, { unit: { callsPerMinute: 60, items: 200, bytes: limit }, project: { callsPerMinute: 180, items: 600, bytes: 3_000_000 } });
  f.submit(body);
  const g = f.authorize();
  assert.equal(Buffer.byteLength(toolResultText(f.deliver(g)), "utf8"), packetBytes);
  assert.equal(f.store.readReference(g, contextRef(g.unit, 1), randomUUID(), live), null);
});

test("a quoted citation may contain brackets", (t) => {
  const f = setup(t);
  f.submit("Generated rollout checklist: choose item [A] next.");
  const g = f.authorize();
  const ref = f.deliver(g).entries[0].ref;
  const check = f.store.citationCheck(g.unit, `Pick it [${ref} "item [A] next"], not [${ref} "item [B] next"].`);
  assert.equal(check.citations, 2);
  assert.deepEqual(
    check.cited.map((e) => e.ref),
    [ref],
  );
  assert.equal(check.unlocated, 1);
});

test("the reference surface's integration declares only its own tools, and its packet points to the reference reader", () => {
  const access = { check: () => ({ ok: true }), epoch: () => 0 } as never;
  const admission = new ClaudeMemoryAdmission(access, { cases: true, context: true, references: true });
  assert.deepEqual([...(admission.integration().tools ?? [])].sort(), ["case_list", "case_read", "memory_context", "memory_read_reference"]);
  const description = MEMORY_DELIVER_REFERENCE_OPERATIONS.find((o) => o.name === "memory_context")?.description ?? "";
  assert.match(description, /memory_read_reference/);
  assert.doesNotMatch(description, /memory_get_source/);
});

test("a refusal before the meter samples the grant after the binding check", (t) => {
  const f = setup(t);
  f.submit("Generated rollout checklist.");
  const g = f.authorize();
  // The grant expires while the binding is being checked.
  const expiring = () => {
    f.tick(g.expiresAt);
    return true;
  };
  assert.equal(f.store.context(g, randomUUID(), expiring), null);
  assert.deepEqual(
    f.store.contextRecords(g.unit).attempts.map((a) => [a.outcome, a.grantLive]),
    [["refused", false]],
  );
});

test("a release that fails its final recheck keeps only its refusal, committed with its audit entry", (t) => {
  const f = setup(t);
  f.submit("Generated rollout checklist.");
  // Current at the start, no longer current at the in-transaction recheck; the grant itself stays live.
  const once = () => {
    let calls = 0;
    return () => ++calls === 1;
  };
  const g = f.authorize();
  assert.equal(f.store.context(g, randomUUID(), once()), null);
  const records = f.store.contextRecords(g.unit);
  assert.equal(records.slot, undefined);
  assert.equal(f.debits(g.unit), 0);
  assert.deepEqual(
    records.attempts.map((a) => [a.outcome, a.grantLive]),
    [["refused", true]],
  );
  // If the refusal can't be written, its audit entry isn't either.
  const other = f.authorize();
  f.db.exec("CREATE TRIGGER fail_refusal BEFORE INSERT ON knowledge_context_attempts WHEN NEW.outcome='refused' BEGIN SELECT RAISE(ABORT, 'injected'); END");
  const unavailable = () => new AuditLog(f.db).recent(500).filter((r) => r.subject === other.unit && r.outcome === "unavailable").length;
  assert.throws(() => f.store.context(other, randomUUID(), once()), /injected/);
  assert.equal(unavailable(), 0);
  assert.equal(f.store.contextRecords(other.unit).slot, undefined);
});
