import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdtempSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { Projects } from "../src/messaging/projects.ts";

test("owner search matches all distinct literal terms in one current record only when requested", { skip: process.platform !== "win32" }, (t) => {
  const project = mkdtempSync(join(tmpdir(), "knowledge-search-"));
  const db = openDb(":memory:");
  t.after(() => {
    db.close();
    rmdirSync(project);
  });
  const root = new Projects(db).register(project);
  assert.ok(root.ok);
  const owner = new KnowledgeEnrollment(db);
  const store = new OwnerCuration(db, owner);
  const enrollment = randomUUID();
  owner.change({ action: "enroll", root: root.root, id: enrollment });
  function add(body: string) {
    const id = randomUUID();
    store.change({ action: "submit", id, item: id, predecessor: null, enrollment, body });
    return id;
  }
  const source = add("天气接口 50% 已开启 C++ foo_bar.js É");
  add("天气接口 50x 已开启 C++ fooXbar.js É");
  add("north");
  add("south");
  const search = (query: string, match?: unknown) => store.search({ enrollment, query, match }).rows.map((r) => r.source);
  const all = (query: string) => search(query, "all");
  assert.deepEqual(search("C++ 天气"), []);
  assert.deepEqual(search("C++ 天气", "phrase"), []);
  assert.deepEqual(search("  开启 C++ FOO_BAR  ", "phrase"), [source]);
  assert.deepEqual(search("开启  C++ FOO_BAR"), []); // phrase preserves interior spacing
  assert.deepEqual(all("  C++\t天\n开　FOO_BAR  "), [source]);
  assert.deepEqual(all("天气 %"), [source]);
  assert.deepEqual(all("天气 _"), [source]);
  assert.deepEqual(all("天气 foo_bar.js"), [source]);
  assert.deepEqual(all("天气 é"), []); // SQLite lower() folds ASCII only
  assert.deepEqual(all("north south"), []);
  const eight = "天气 开 c++ foo_bar % .js É 50";
  assert.deepEqual(all(eight + " C++ 天气 FOO_BAR"), [source]);
  assert.throws(() => all(eight + " é"), /at most 8 distinct terms/);
  const nine = "one two three four five six seven eight nine";
  const longPhrase = add(nine);
  assert.deepEqual(search(nine), [longPhrase]);
  assert.throws(() => all(nine), /at most 8 distinct terms/);
  for (const mode of [null, "any", "ALL", false, ["all"]]) assert.throws(() => search("天气", mode), /search mode/);
  for (const query of [" \t ", "x".repeat(201), "x\0y"]) assert.throws(() => all(query), /1 to 200/);
  assert.deepEqual(all("x".repeat(200)), []);
  assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_read_items").get()?.n, 0);
  owner.change({ action: "withdraw", id: enrollment });
  assert.throws(() => all("天气 %"), /unavailable/);
  const next = randomUUID();
  owner.change({ action: "enroll", root: root.root, id: next });
  assert.deepEqual(store.search({ enrollment: next, query: "天气 %", match: "all" }).rows, []);
  assert.throws(() => all("天气 %"), /unavailable/);
});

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
    const all = (query: string, before?: string) => store.search({ enrollment, query, before, match: "all" });
    assert.deepEqual(search("password rotation").rows, []); // superseded source text
    assert.deepEqual(all("rotation password").rows, []);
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
    assert.deepEqual(all("cases four").rows, []);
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
    const partial = randomUUID();
    store.change({ ...a, id: partial, item: partial, body: "Rotation only" }); // filter before limiting the page
    const terms = all("rotation secret");
    assert.deepEqual(terms, matches);
    assert.throws(() => all("rotation secret", partial), /page changed/);
    assert.deepEqual(all("rotation secret", terms.next!), search("rotation", matches.next!));
    assert.throws(() => search("rotation secret", terms.next!), /page changed/);
    assert.throws(() => all("rotation unrelated", terms.next!), /page changed/);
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
    assert.throws(() => all("rotation secret", terms.next!), /page changed/);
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
    assert.throws(() => all("rotation secret", terms.next!), /unavailable/);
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
