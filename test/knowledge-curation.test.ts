import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { Projects } from "../src/messaging/projects.ts";

test("workbench curation pins owner sources, gates corrections, preserves withdrawals and suppresses stale retries", {
  skip: process.platform !== "win32",
}, () => {
  const project = mkdtempSync(join(tmpdir(), "knowledge-curation-"));
  const db = openDb(":memory:");
  try {
    const registry = new Projects(db);
    const root = registry.register(project);
    assert.ok(root.ok);
    const owner = new KnowledgeEnrollment(db);
    const store = new OwnerCuration(db, owner);
    const enrollment = randomUUID();
    const item = randomUUID();
    const a = {
      action: "submit",
      enrollment,
      item,
      id: item,
      predecessor: null,
      body: "See https://example.org/spec for the rule. The secret handshake happens later. Password rotation is monthly.",
    };
    assert.throws(() => store.change(a));
    owner.change({ action: "enroll", root: root.root, id: enrollment });
    for (const body of [
      "sk-syntheticOnly0123456789",
      "secret=syntheticExample123",
      "Authorization: Bearer syntheticValue0123456789",
      "D:\\elsewhere\\synthetic.txt",
      "a1BC".repeat(12),
    ])
      assert.throws(() => store.change({ ...a, body }), /Remove sensitive/);
    store.change(a);
    store.change(a);
    assert.equal(store.read(enrollment).rows[0].digest, createHash("sha256").update(a.body).digest("hex"));
    assert.throws(() => store.change({ ...a, body: "Different submission under same ID." }));
    const b = { ...a, action: "correct", id: randomUUID(), predecessor: item, grounds: "Source counted again", body: "The synthetic case has four cases." };
    store.change(b);
    store.change(b);
    const search = (query: string, before?: string) => store.search({ enrollment, query, before });
    assert.deepEqual(search("password rotation").rows, []); // superseded source text
    assert.deepEqual(search("FOUR CASES").rows, [
      {
        version: 1,
        kind: "project-evidence",
        provenance: "owner-submission",
        source: item,
        revision: b.id,
        digest: createHash("sha256").update(b.body).digest("hex"),
        observedAt: store.read(enrollment).rows[0].observedAt,
        quote: b.body,
      },
    ]);
    assert.deepEqual(search("%").rows, []); // query punctuation is literal
    assert.throws(() => store.search({ enrollment: randomUUID(), query: "four" }), /unavailable/);
    for (const query of [" ", "x".repeat(201), "\0", null]) assert.throws(() => store.search({ enrollment, query }));
    assert.deepEqual(
      store.read(enrollment, item, b.id).rows.map((r) => r.id),
      [item],
    );
    assert.throws(() => store.read(enrollment, item, randomUUID()), /page changed/);
    assert.deepEqual(
      store.read(enrollment).rows.map((r) => r.id),
      [b.id],
    );
    assert.deepEqual(
      store.read(enrollment, item).rows.map((r) => r.id),
      [b.id, item],
    );
    assert.throws(() => store.change({ ...b, id: randomUUID() }));
    assert.throws(() => store.change({ ...b, action: "delete", predecessor: item }));
    const deletion = { ...b, action: "delete", predecessor: b.id };
    store.change(deletion);
    store.change(deletion);
    assert.deepEqual(store.read(enrollment, item).rows, []);
    assert.deepEqual(search("four cases").rows, []);
    assert.throws(() => store.change(a));
    const next = randomUUID();
    const retained = { ...a, id: next, item: next };
    store.change(retained);
    // Exactly fifty results fit. The fifty-first is reachable through a scoped cursor.
    for (let n = 0; n < 49; n++) {
      const id = randomUUID();
      store.change({ ...a, id, item: id });
    }
    const fifty = store.read(enrollment);
    assert.equal(fifty.rows.length, 50);
    assert.equal(fifty.next, null);
    const last = randomUUID();
    store.change({ ...a, id: last, item: last });
    const first = store.read(enrollment);
    const matches = search("rotation");
    assert.equal(matches.rows.length, 50);
    assert.deepEqual(
      search("rotation", matches.next!).rows.map((row) => row.source),
      [next],
    );
    assert.throws(() => search("unrelated", matches.next!), /page changed/);
    assert.equal(first.next, first.rows[49].id);
    assert.deepEqual(
      store.read(enrollment, null, first.next).rows.map((r) => r.id),
      [next],
    );
    const cursor = first.rows[49];
    store.change({ ...b, id: randomUUID(), item: cursor.item, predecessor: cursor.id });
    assert.throws(() => store.read(enrollment, null, first.next), /page changed/);
    assert.ok(registry.unregister(project));
    const audits = db.prepare("SELECT actor,reason FROM audit_log WHERE action='knowledge-withdraw' AND subject=?").all(enrollment);
    assert.deepEqual(
      audits.map((x) => [JSON.parse(String(x.actor)), x.reason]),
      [[{ kind: "system", component: "project-registry" }, "registration removed"]],
    );
    assert.equal(owner.view().withdrawn[0]?.label, root.root);
    assert.throws(() => store.read(enrollment));
    assert.throws(() => search("rotation"));
    assert.throws(() => store.change(retained));
    assert.equal(owner.view().withdrawn[0]?.id, enrollment);
    assert.equal(db.prepare("SELECT body FROM knowledge_revisions WHERE id=?").get(next)?.body, a.body);
    owner.change({ action: "erase", id: enrollment });
    assert.equal(db.prepare("SELECT body FROM knowledge_revisions WHERE id=?").get(next)?.body, null);
    assert.deepEqual(owner.view().withdrawn, []);
    assert.ok(!JSON.stringify(db.prepare("SELECT * FROM audit_log").all()).includes("synthetic"));
  } finally {
    db.close();
    rmSync(project, { recursive: true, force: true });
  }
});
