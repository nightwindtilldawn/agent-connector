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
import { ClaudeTaskReads } from "../src/knowledge/task-reads.ts";
import { createReadMeter, DEFAULT_READ_LIMITS, TASK_LIFETIME_MS } from "../src/knowledge/read-budget.ts";
import { assemble } from "../experiments/shared-memory-p0/packet.ts";
import type { EvidenceManifest, EvidenceRevision } from "../experiments/shared-memory-p0/evidence.ts";

const windows = { skip: process.platform !== "win32" };
function setup(t: TestContext, delivery: "tool" | "push", allowance = 10000, items = DEFAULT_READ_LIMITS.project.items) {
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
  const context = { query: "polling", selector: "fts5-bm25-v1", budget: 2048, delivery };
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
  function select() {
    const visible = db
      .prepare(`SELECT r.id,r.digest FROM knowledge_revisions r JOIN knowledge_read_items i
 ON r.item=i.item AND r.enrollment=i.enrollment WHERE r.enrollment=? AND r.body IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM knowledge_revisions n WHERE n.enrollment=r.enrollment AND n.predecessor=r.id)
 ORDER BY r.rowid DESC`)
      .all(enrollment);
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
        return live() && select().proof === before.proof;
      },
      { position: null, initiator: delivery === "tool" ? "agent" : "adapter", text: before.text, grantLive: live, refused: () => {} },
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
for (const delivery of ["tool", "push"] as const) {
  for (const change of ["changeBasis", "addDispute", "withdraw", "expire"] as const)
    test("P0 A03-A04 " + delivery + " rollback after " + change, windows, (t) => {
      const f = setup(t, delivery);
      const first = f.select();
      assert.equal(f.release(f[change]), null);
      assert.equal(f.debits(), 0);
      assert.equal(f.records().slot, undefined);
      if (change === "changeBasis") {
        const second = f.select();
        assert.equal(first.text, second.text);
        assert.notEqual(first.proof, second.proof);
      }
    });
  test("P0 A05-A07 " + delivery + " single slot and exact handed revision", windows, (t) => {
    const f = setup(t, delivery);
    const first = f.release();
    assert.ok(first);
    const ref = first.packet.entries[0].ref;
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
  });
  test("P0 A05 " + delivery + " insufficient meter or competing request", windows, (t) => {
    const f = setup(t, delivery, 1);
    assert.equal(f.release(), null);
    assert.equal(f.debits(), 0);
    const shared = setup(t, delivery, 10000, 1);
    const packet = shared.release();
    assert.ok(packet);
    shared.receipt("handed");
    assert.equal(shared.read(packet.packet.entries[0].ref), null);
    assert.equal(shared.debits(), 1);
    const race = setup(t, delivery);
    assert.equal(
      race.release(() => {
        assert.ok(race.release(undefined, randomUUID()));
      }),
      null,
    );
    assert.equal(race.debits(), 1);
  });
  test("P0 A02/A04 " + delivery + " contextual hints cannot confer or redirect this grant", windows, (t) => {
    const f = setup(t, delivery);
    const current = { ...f.scope, role: "leader", workstream: "other-team", directory: "unrelated", project: "different-root" };
    const attempt = (caller: typeof current) => f.store.context(caller, randomUUID(), () => true, delivery === "push" ? "adapter" : "agent");
    assert.equal(attempt({ ...current, unit: randomUUID() }), null);
    assert.equal(attempt({ ...current, audience: randomUUID() }), null);
    assert.equal(attempt({ ...current, profile: "c".repeat(64) }), null);
    assert.equal(attempt(current)?.authorizedEnrollment, f.scope.enrollment);
    f.store.revoke(f.scope.unit);
    assert.equal(attempt(current), null);
  });
  test("P0 A02/A04 " + delivery + " profile change and restart invalidate grants", windows, (t) => {
    const f = setup(t, delivery);
    f.store.setTrust("b".repeat(64), f.scope.epoch);
    assert.equal(f.release(), null);
    const restart = setup(t, delivery);
    new ClaudeTaskReads(restart.db);
    assert.equal(restart.release(), null);
  });
}
