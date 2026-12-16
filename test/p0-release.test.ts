// Exercise the proposed decision proof with the existing SQLite transaction in an isolated
// store. Never installs a profile, launches an agent, or accepts an external grant/manifest.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { Projects } from "../src/messaging/projects.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { ClaudeTaskReads, type ReadUnitGrant } from "../src/knowledge/task-reads.ts";
import { createReadMeter, DEFAULT_READ_LIMITS, TASK_LIFETIME_MS } from "../src/knowledge/read-budget.ts";
import { assemble } from "../experiments/shared-memory-p0/packet.ts";
import type { EvidenceManifest, EvidenceRevision } from "../experiments/shared-memory-p0/evidence.ts";

const windows = { skip: process.platform !== "win32" };
interface Variant {
  selector: "substring-v1" | "fts5-bm25-v1";
  delivery: "tool" | "push";
  budget: 2048 | 4096;
}
function setup(t: TestContext, variant: Variant, allowance = 10000, items = DEFAULT_READ_LIMITS.project.items) {
  const folder = mkdtempSync(join(realpathSync.native(tmpdir()), "p0-release-"));
  const db = openDb(":memory:");
  t.after(() => {
    db.close();
    rmdirSync(folder);
  });
  const project = new Projects(db).register(folder);
  assert.ok(project.ok);
  const enrollment = randomUUID(),
    audience = randomUUID();
  const owner = new KnowledgeEnrollment(db);
  owner.change({ action: "enroll", id: enrollment, root: project.root });
  const curate = new OwnerCuration(db, owner);
  let now = Date.now();
  const clock = () => now;
  const limits = { unit: { ...DEFAULT_READ_LIMITS.unit, bytes: allowance }, project: { ...DEFAULT_READ_LIMITS.project, items } };
  const store = new ClaudeTaskReads(db, limits, clock);
  const accounting = db.prepare("SELECT accounting_key FROM knowledge_read_settings WHERE singleton=1").get()?.accounting_key;
  assert.ok(accounting instanceof Uint8Array);
  const collection = store.configure(enrollment, { name: "Synthetic", audience, includeNew: true }, null).collection!.id;
  const profile = createHash("sha256").update("p0-synthetic").digest("hex");
  const epoch = store.setTrust(profile, null).epoch!;
  const meter = createReadMeter(db, "knowledge_read_debits", accounting, limits, clock, TASK_LIFETIME_MS);
  const context = Object.freeze({ query: "polling", ...variant });
  function grant() {
    const unit = randomUUID();
    const input = {
      unit,
      collection,
      profile,
      enrollment,
      audience,
      epoch,
      launchedAt: now,
      expiresAt: now + TASK_LIFETIME_MS,
      operations: ["context", "reference"] as const,
      context,
    };
    store.grant(input);
    return input;
  }
  const scope = { ...grant(), project: project.root };
  const task = { at: now, environment: "LOCAL", version: 1 };
  const request = { unit: scope.unit, enrollment, taskRevision: "weather/1", ...context };
  const rows = new Map<string, EvidenceRevision>();
  const claimsScope = { environment: "LOCAL", versions: "*", time: "*" } as const;
  function add(body: string, value: string) {
    const id = randomUUID();
    curate.change({ action: "submit", id, item: id, enrollment, predecessor: null, body, intakeCollection: collection });
    rows.set(id, {
      visible: true,
      body,
      source: id,
      revision: id,
      observedAt: now,
      digest: createHash("sha256").update(body).digest("hex"),
      claims: [{ id: value, key: "weather.poll", value, scope: claimsScope, required: [[0, [...body].length]] }],
    });
    return id;
  }
  const id = add("Local polling is enabled.", "on");
  let method = "automated fixture";
  // Current membership is keyed by enrollment and item. intake_collection records
  // history, so a rotation with the same audience must not lose classified items.
  function projectRows(binding: Pick<ReadUnitGrant, "enrollment" | "collection" | "audience">) {
    return db
      .prepare(`SELECT r.id,r.digest FROM knowledge_revisions r JOIN knowledge_read_items i
 ON r.item=i.item AND r.enrollment=i.enrollment
 JOIN knowledge_read_collections c ON c.enrollment=i.enrollment
 WHERE r.enrollment=? AND c.id=? AND c.audience=? AND r.body IS NOT NULL AND r.digest IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM knowledge_revisions n WHERE n.enrollment=r.enrollment AND n.predecessor=r.id)
 ORDER BY r.rowid DESC`)
      .all(binding.enrollment, binding.collection, binding.audience);
  }
  function select() {
    const visible = projectRows(scope);
    const manifest: EvidenceManifest = {
      rows: visible.map((r) => {
        const row = rows.get(String(r.id));
        assert.ok(row && row.digest === r.digest);
        return row;
      }),
      checks: [
        {
          id: "check",
          target: { revision: id, claim: "on" },
          basis: [id],
          scope: claimsScope,
          visible: true,
          method,
          at: now - 1,
          reviewer: "synthetic",
          result: "supported",
        },
      ],
    };
    return assemble(manifest, task, request);
  }
  const live = () => store.unitLive(scope.unit);
  const key = randomUUID();
  const rechecks: ("grant-lost" | "proof-changed" | "confirmed")[] = [];
  function release(between?: () => void, requestId: string = key) {
    if (!live()) return null;
    const before = select();
    between?.();
    const ok = meter.admit(
      scope,
      "context",
      requestId,
      [before.proof],
      before.packet,
      () => {
        assert.ok(db.isTransaction);
        if (!live()) {
          rechecks.push("grant-lost");
          return false;
        }
        const same = select().proof === before.proof;
        rechecks.push(same ? "confirmed" : "proof-changed");
        return same;
      },
      { position: null, initiator: context.delivery === "tool" ? "agent" : "adapter", text: before.text, grantLive: live, refused: () => {} },
    );
    return ok ? before : null;
  }
  const records = () => store.contextRecords(scope.unit);
  const debits = () => db.prepare("SELECT count(*) AS n FROM knowledge_read_debits WHERE unit=?").get(scope.unit)?.n;
  const receipt = (status: "handed" | "unknown") =>
    store.contextTransport(scope.unit, key, store.contextAttempt(scope.unit, key), status, records().slot?.released?.map((e) => e.revision) ?? []);
  return {
    store,
    db,
    scope,
    projectRows,
    rechecks,
    grant,
    release,
    receipt,
    records,
    debits,
    select,
    read: (ref: string, caller = scope as ReturnType<typeof grant>) => store.readReference(caller, ref, randomUUID(), () => true),
    changeBasis: () => {
      method = "manual fixture";
    },
    addDispute: () => add("Local refresh is disabled.", "off"),
    revoke: () => store.revoke(scope.unit),
    erase: () => {
      const change = curate.change({ action: "delete", id: randomUUID(), item: id, enrollment, predecessor: id });
      assert.ok(change.sharedSourceChanged);
      assert.ok(live()); // The refusal must come from the deleted source, not an invalid grant.
    },
    withdraw: () => store.classify(enrollment, collection, [id], false),
    expire: () => {
      now += TASK_LIFETIME_MS;
    },
    correct: () =>
      curate.change({
        action: "correct",
        id: randomUUID(),
        item: id,
        enrollment,
        predecessor: id,
        expectedCollection: collection,
        grounds: "new test",
        body: "Local polling is disabled.",
      }),
  };
}
function exercise(variant: Variant) {
  const { selector, delivery, budget } = variant;
  const label = [selector, delivery, budget].join(" ");
  test("P0 A02 " + label + " projection and grant require the current collection and audience", windows, (t) => {
    const { store, scope, projectRows, release } = setup(t, variant);
    const visible = projectRows(scope);
    assert.equal(visible.length, 1);
    for (const field of ["enrollment", "collection", "audience"] as const) {
      const mismatch = { ...scope, unit: randomUUID(), [field]: randomUUID() };
      assert.deepEqual(projectRows(mismatch), [], field);
      assert.throws(() => store.grant(mismatch), /Task read access is unavailable/, field);
      assert.equal(store.unitLive(mismatch.unit), false);
    }
    const renamed = store.configure(scope.enrollment, { name: "Renamed", audience: scope.audience, includeNew: true }, scope.collection).collection!;
    assert.notEqual(renamed.id, scope.collection);
    assert.deepEqual(projectRows(scope), []);
    assert.equal(release(), null);
    const current = { ...scope, unit: randomUUID(), collection: renamed.id };
    assert.deepEqual(projectRows(current), visible);
    store.grant(current);
    const packet = store.context(current, randomUUID(), () => true, delivery === "tool" ? "agent" : "adapter");
    assert.deepEqual(
      packet?.entries.map((e) => e.revision),
      visible.map((r) => r.id),
    );
    const replaced = store.configure(scope.enrollment, { name: "Renamed", audience: randomUUID(), includeNew: true }, renamed.id).collection!;
    assert.equal(store.unitLive(current.unit), false);
    assert.deepEqual(projectRows({ ...current, collection: replaced.id, audience: replaced.audience }), []);
  });
  for (const change of ["changeBasis", "addDispute", "withdraw", "expire", "erase", "revoke"] as const)
    test("P0 A03-A04 " + label + " rollback after " + change, windows, (t) => {
      const f = setup(t, variant);
      const first = f.select();
      assert.equal(f.release(f[change]), null);
      const evidenceChanged = change === "changeBasis" || change === "addDispute" || change === "erase";
      assert.equal(f.store.unitLive(f.scope.unit), evidenceChanged);
      assert.deepEqual(f.rechecks, [evidenceChanged ? "proof-changed" : "grant-lost"]);
      assert.equal(f.debits(), 0);
      assert.equal(f.records().slot, undefined);
      if (change === "changeBasis") {
        const second = f.select();
        assert.equal(first.text, second.text);
        assert.notEqual(first.proof, second.proof);
      }
    });
  test("P0 A05-A07 " + label + " single slot and exact handed revision", windows, (t) => {
    const f = setup(t, variant);
    const first = f.release();
    assert.ok(first);
    assert.deepEqual(f.rechecks, ["confirmed"]);
    assert.ok(first.bytes <= budget);
    assert.equal(f.records().attempts[0].initiator, delivery === "tool" ? "agent" : "adapter");
    const ref = first.packet.entries[0].ref;
    assert.equal(f.records().slot?.transport, "pending");
    assert.equal(f.read(ref), null);
    f.receipt("unknown");
    assert.equal(f.read(ref), null);
    assert.equal(f.release()?.text, first.text);
    f.receipt("handed");
    assert.equal(f.read(ref)?.source.quote, "Local polling is enabled.");
    assert.equal(f.read(ref, f.grant()), null);
    assert.equal(f.release(undefined, randomUUID()), null);
    f.changeBasis();
    assert.equal(f.select().text, first.text);
    assert.equal(f.release(), null);
    assert.equal(f.debits(), 2); // context plus one successful reference read
    assert.equal(f.records().slot?.bytes, first.bytes);
    const audit = f.db.prepare("SELECT * FROM audit_log").all();
    assert.ok(audit.length > 0);
    for (const data of [audit, f.records()]) {
      assert.ok(!JSON.stringify(data).includes("polling"));
      assert.ok(!JSON.stringify(data).includes("p0-release-"));
    }
    f.correct();
    assert.equal(f.read(ref), null);
    assert.equal(f.debits(), 2);
  });
  for (const change of ["erase", "revoke", "withdraw", "expire"] as const)
    test("P0 A04/A06 " + label + " delivered reference denied after " + change, windows, (t) => {
      const f = setup(t, variant);
      const first = f.release();
      assert.ok(first);
      const { ref, source, revision } = first.packet.entries[0];
      assert.equal(f.read(ref), null);
      assert.equal(f.debits(), 1);
      f.receipt("handed");
      assert.equal(f.read(ref)?.source.quote, "Local polling is enabled.");
      f[change]();
      assert.equal(f.read(ref), null);
      assert.equal(f.release(), null);
      assert.equal(f.debits(), 2);
      // Historical owner-side identity for masking survives loss of access, without the quote.
      assert.deepEqual(f.store.resolveReference(f.scope.unit, ref), { source, revision });
    });
  test("P0 A04/A06 " + label + " late receipt cannot restore revoked access", windows, (t) => {
    const f = setup(t, variant);
    const first = f.release();
    assert.ok(first);
    const { ref } = first.packet.entries[0];
    assert.equal(f.records().slot?.transport, "pending");
    f.revoke();
    assert.equal(f.read(ref), null);
    f.receipt("handed"); // Simulated acknowledgment of a previously released packet.
    assert.equal(f.records().slot?.transport, "handed");
    assert.equal(f.store.unitLive(f.scope.unit), false);
    assert.equal(f.read(ref), null);
    assert.equal(f.debits(), 1);
  });
  test("P0 A05 " + label + " insufficient meter or competing request", windows, (t) => {
    const f = setup(t, variant, 1);
    assert.equal(f.release(), null);
    assert.equal(f.debits(), 0);
    const shared = setup(t, variant, 10000, 1);
    const packet = shared.release();
    assert.ok(packet);
    shared.receipt("handed");
    assert.equal(shared.read(packet.packet.entries[0].ref), null);
    assert.equal(shared.debits(), 1);
    const race = setup(t, variant);
    assert.equal(
      race.release(() => {
        assert.ok(race.release(undefined, randomUUID()));
      }),
      null,
    );
    assert.equal(race.debits(), 1);
  });
  test("P0 A02/A04 " + label + " contextual hints cannot confer or redirect this grant", windows, (t) => {
    const f = setup(t, variant);
    const current = { ...f.scope, role: "leader", workstream: "other-team", directory: "unrelated", project: "different-root" };
    const attempt = (caller: typeof current) => f.store.context(caller, randomUUID(), () => true, delivery === "push" ? "adapter" : "agent");
    assert.equal(attempt({ ...current, unit: randomUUID() }), null);
    assert.equal(attempt({ ...current, audience: randomUUID() }), null);
    assert.equal(attempt({ ...current, profile: "c".repeat(64) }), null);
    assert.equal(attempt(current)?.authorizedEnrollment, f.scope.enrollment);
    f.store.revoke(f.scope.unit);
    assert.equal(attempt(current), null);
  });
  test("P0 A02/A04 " + label + " profile change and restart invalidate grants", windows, (t) => {
    const f = setup(t, variant);
    f.store.setTrust("b".repeat(64), f.scope.epoch);
    assert.equal(f.release(), null);
    const restart = setup(t, variant);
    new ClaudeTaskReads(restart.db);
    assert.equal(restart.release(), null);
  });
}

for (const delivery of ["tool", "push"] as const)
  for (const selector of ["substring-v1", "fts5-bm25-v1"] as const) for (const budget of [2048, 4096] as const) exercise({ delivery, selector, budget });
