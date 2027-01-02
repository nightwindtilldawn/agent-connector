import "./team/homes.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { openDb } from "../src/db.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { SessionRecords } from "../src/knowledge/session-records.ts";
import { SessionMemory } from "../src/knowledge/session-memory.ts";
import { Projects } from "../src/messaging/projects.ts";
import { memorySnapshot, projectMemoryGraph } from "../src/knowledge/viewer.ts";
import { graphLayout } from "../web/src/memory-layout.ts";
import { networkOf, related } from "../web/src/memory-network.ts";
import { connections, memoryRows, revisionRow } from "../web/src/memory-model.ts";
import { serveWorkbench, wb } from "./workbench-client.ts";
import { tempDir } from "./temp-dir.ts";

const windows = { skip: process.platform !== "win32" };
function fixture(t: TestContext) {
  const dataDir = tempDir(t, "ac-view-"),
    db = openDb(":memory:");
  t.after(() => db.close());
  const enrollment = randomUUID(),
    project = new Projects(db).register(dataDir);
  assert.ok(project.ok);
  const registry = new KnowledgeEnrollment(db);
  registry.change({ action: "enroll", id: enrollment, root: project.root });
  const owner = new OwnerCuration(db, registry),
    shared = new SessionRecords(db, registry);
  const submit = (body: string) => {
    const item = randomUUID();
    owner.change({ action: "submit", item, id: item, predecessor: null, body, enrollment });
    return item;
  };
  const item = submit("Shared original"),
    first = owner.read(enrollment).rows[0];
  shared.share(enrollment, item, first.digest, randomUUID());
  const latest = randomUUID();
  owner.change({ action: "correct", enrollment, item, id: latest, predecessor: item, body: "Private correction", grounds: "Owner grounds" });
  const read = (scope: string, p: Record<string, string> = {}) => memorySnapshot(new URLSearchParams({ scope, enrollment, ...p }), owner, shared);
  return { dataDir, db, enrollment, registry, owner, shared, submit, item, first, latest, read };
}
test("viewer is desktop-only and rejects mutations, anonymous and paired access", windows, async (t) => {
  const { dataDir, db, enrollment } = fixture(t);
  const sessionMemory = new SessionMemory(
    db,
    () => assert.fail("viewer must not write"),
    () => [],
  );
  const { base, server } = await serveWorkbench({ db, dataDir, sessionMemory });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = base + "/api/v1/knowledge/viewer?scope=records&enrollment=" + enrollment;
  assert.equal((await fetch(url)).status, 401);
  const bind = randomBytes(32).toString("hex");
  const { code } = await (await fetch(base + "/api/v1/workbench/pair-codes", wb({ method: "POST", headers: { origin: base } }))).json();
  const pair = await fetch(base + "/api/v1/workbench/pair", { method: "POST", headers: { origin: base }, body: JSON.stringify({ bind, code }) });
  assert.equal(pair.status, 200);
  const headers = { origin: base, cookie: pair.headers.get("set-cookie")!.split(";")[0], "x-workbench-bind": bind };
  assert.equal((await fetch(base + "/api/v1/workbench/session", { headers })).status, 200);
  assert.equal((await fetch(url, { headers })).status, 403);
  const graphUrl = url.replace("records", "graph");
  assert.equal((await fetch(graphUrl)).status, 401);
  assert.equal((await fetch(graphUrl, { headers })).status, 403);
  assert.equal((await fetch(graphUrl, wb({ method: "POST", body: "{}" }))).status, 405);
  assert.equal((await fetch(graphUrl.replace(enrollment, randomUUID()), wb())).status, 409);
  const graph = await (await fetch(graphUrl, wb())).json();
  assert.equal(graph.scope, "graph");
  assert.equal(graph.records.rows[0].body, "Private correction");
  assert.doesNotMatch(JSON.stringify(graph.shared), /Private correction|Owner grounds|shareId/);
  assert.equal((await fetch(url, wb({ method: "POST", body: "{}" }))).status, 405);
  const res = await fetch(url, wb());
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Private correction/);
  assert.equal((await fetch(url.replace("records", "unknown"), wb())).status, 409);
  assert.equal((await fetch(url.replace(enrollment, randomUUID()), wb())).status, 409);

  // A mutation fences off outstanding desktop reads. The paired stream
  // receives only the same generic notification it did before.
  const signal = AbortSignal.timeout(15000);
  const stream = base + "/api/stream";
  const desktop = await fetch(stream, wb({ signal }));
  const paired = await fetch(stream + "?bind=" + bind, { headers, signal });
  const readChange = async (response: Response) => {
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let events = "";
    try {
      while (!events.includes("event: change\n")) {
        const { done, value } = await reader.read();
        assert.equal(done, false);
        events += decoder.decode(value, { stream: true });
      }
      return events;
    } finally {
      await reader.cancel();
    }
  };
  const item = randomUUID();
  const saved = await fetch(
    base + "/api/v1/knowledge/records",
    wb({
      method: "POST",
      headers: { origin: base },
      body: JSON.stringify({ action: "submit", id: item, item, enrollment, body: "Synthetic notification", predecessor: null }),
    }),
  );
  assert.equal(saved.status, 200);
  const [appEvents, pairedEvents] = await Promise.all([readChange(desktop), readChange(paired)]);
  assert.match(appEvents, /event: memory\ndata: changed\n\nevent: change/);
  assert.doesNotMatch(pairedEvents, /event: memory/);
  assert.ok(!appEvents.includes(item) && !appEvents.includes("Synthetic notification"));
});
test("the shared preview never reads successor bodies, review material, action IDs or hidden rows", windows, (t) => {
  const { db, read, enrollment, first, shared, item } = fixture(t);
  const contribution = shared.contribute(enrollment, "author", "req", "Agent report", "Agent grounds");
  const before = db.prepare("SELECT total_changes() n").get();
  const result = read("shared");
  assert.equal(result.scope, "shared");
  const rows = memoryRows(result);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, contribution.revision);
  assert.equal(rows[0].reason, "Agent grounds");
  assert.equal(rows[1].text, "Shared original");
  assert.doesNotMatch(JSON.stringify(result), /successor|Private|Owner grounds|predecessor|shareId|history|citations/);
  assert.deepEqual(db.prepare("SELECT total_changes() n").get(), before);
  const pin = shared.page(enrollment).rows.find((r) => r.revision === item)!;
  shared.hide(enrollment, item, first.digest, pin.shareId);
  assert.deepEqual(
    memoryRows(read("shared")).map((r) => r.id),
    [contribution.revision],
  );
});
test("current record, older pin, exact observation and deletion follow existing revision identity", windows, (t) => {
  const { db, enrollment, owner, read, first, item, latest, registry } = fixture(t);
  const cid = randomUUID();
  db.prepare(
    "INSERT INTO knowledge_candidates (id,enrollment,collection,audience,item,revision,digest,span_start,span_end,kind,author_unit,proposed_at) VALUES(?,?,?,?,?,?,?,0,6,'observation','Synthetic unit',1)",
  ).run(cid, enrollment, randomUUID(), randomUUID(), item, item, first.digest);
  const page = read("records");
  assert.equal(page.scope, "records");
  const versions = page.history.rows.map((r) => revisionRow(r, true));
  assert.deepEqual(
    versions.map((r) => r.id),
    [latest, item],
  );
  assert.equal(versions[1].shared, true);
  const links = connections(page, memoryRows(page)[0], versions);
  assert.ok(links.some((l) => l.name === "Correction reason" && l.text === "Owner grounds"));
  assert.ok(!links.some((l) => l.name.includes("observation")));
  assert.ok(connections(page, versions[1], versions).some((l) => l.name.includes("observation") && l.text === "Shared"));
  const candidates = read("observations");
  assert.equal(candidates.scope, "observations");
  assert.equal(candidates.rows[0].current, false);
  assert.equal(candidates.hasEarlierShare, true);
  assert.ok(connections(candidates, memoryRows(candidates)[0], versions).some((l) => l.row?.id === item));
  db.prepare("UPDATE knowledge_candidates SET digest=NULL WHERE id=?").run(cid);
  const invalid = read("observations");
  assert.ok(!connections(invalid, memoryRows(invalid)[0], versions).some((l) => l.row));
  owner.change({ action: "delete", enrollment, item, predecessor: latest, id: randomUUID() });
  assert.deepEqual(read("records").rows, []);
  assert.deepEqual(read("shared").rows, []);
  assert.doesNotMatch(JSON.stringify(read("observations")), /Shared original|Private correction|Owner grounds/);
  registry.change({ action: "withdraw", id: enrollment });
  for (const scope of ["records", "shared", "observations"]) assert.throws(() => read(scope));
});
test("universal graph keeps pins distinct from later private corrections, follows exact citations and revokes access", windows, (t) => {
  const { db, owner, shared, enrollment, item, first, latest, submit, registry, read } = fixture(t);
  const final = randomUUID();
  owner.change({ action: "correct", enrollment, item, id: final, predecessor: latest, body: "Current decision", grounds: "Another reason" });
  const id = randomUUID();
  db.prepare(
    "INSERT INTO knowledge_candidates (id,enrollment,collection,audience,item,revision,digest,span_start,span_end,kind,author_unit,proposed_at) VALUES(?,?,?,?,?,?,?,0,6,'observation','Test task',1)",
  ).run(id, enrollment, randomUUID(), randomUUID(), item, item, first.digest);
  const also = submit("Also shared");
  const current = owner.read(enrollment, also).rows[0];
  shared.share(enrollment, also, current.digest, randomUUID());
  shared.contribute(enrollment, "Same session", "1", "Contribution A", "First");
  shared.contribute(enrollment, "Same session", "2", "Contribution B", "Second");
  const preview = read("shared");
  const before = db.prepare("SELECT total_changes() n").get();
  const graph = () => networkOf(projectMemoryGraph(enrollment, owner, shared));
  const { nodes, edges } = graph();
  assert.equal(nodes.length, 6);
  assert.equal(nodes.filter((n) => n.id === also).length, 1);
  assert.equal(nodes.find((n) => n.id === also)?.visibility, "Shared");
  assert.equal(nodes.find((n) => n.id === final)?.visibility, "Owner only");
  assert.equal(nodes.find((n) => n.id === id)?.visibility, "Owner only");
  assert.equal(edges.find((e) => e.relation === "Cites")?.to.id, item);
  assert.equal(edges.find((e) => e.relation === "Earlier version of")?.to.id, final);
  assert.equal(edges.filter((e) => e.from.author === "Same session").length, 0);
  assert.equal(related(edges, nodes.find((n) => n.id === item)!).length, 2);
  assert.deepEqual(read("shared"), preview);
  assert.deepEqual(db.prepare("SELECT total_changes() n").get(), before);
  const pin = shared.page(enrollment).rows.find((r) => r.revision === item)!;
  shared.hide(enrollment, item, first.digest, pin.shareId);
  assert.ok(!graph().nodes.some((n) => n.id === item));
  assert.ok(!graph().edges.some((e) => e.relation === "Cites"));
  owner.change({ action: "delete", enrollment, item, predecessor: final, id: randomUUID() });
  assert.doesNotMatch(JSON.stringify(graph()), /Shared original|Current decision|Another reason/);
  registry.change({ action: "withdraw", id: enrollment });
  assert.throws(graph);
});

test("the owner graph spans multiple source pages, discloses its bound and reserves one position per record", windows, (t) => {
  const { submit, enrollment, owner, shared } = fixture(t);
  for (let i = 0; i < 156; i++) submit("Same wording");
  const snapshot = () => projectMemoryGraph(enrollment, owner, shared);
  const first = networkOf(snapshot());
  assert.equal(first.nodes.length, 158);
  assert.equal(first.limited, false);
  const { points } = graphLayout(first.nodes);
  assert.equal(new Set([...points.values()].map((p) => JSON.stringify(p))).size, 158);
  assert.equal(first.edges.length, 1);
  for (let i = 0; i < 344; i++) submit("Sample");
  const more = snapshot();
  assert.equal(more.records.rows.length, 500);
  assert.ok(networkOf(more).limited);
  assert.equal(more.shared.rows.length, 1);
});

test("one read transaction covers every projection and ends on error", windows, (t) => {
  const { db, owner, read } = fixture(t);
  const steps: string[] = [];
  for (const method of ["read", "candidates", "hasEarlierShare"] as const) {
    const original = owner[method];
    Object.defineProperty(owner, method, {
      value: (...args: unknown[]) => {
        assert.equal(db.isTransaction, true);
        steps.push(method);
        return Reflect.apply(original, owner, args);
      },
    });
  }
  read("records");
  assert.deepEqual(steps, ["read", "read", "hasEarlierShare", "candidates"]);
  assert.equal(db.isTransaction, false);
  assert.throws(() => read("records", { before: randomUUID() }));
  assert.equal(db.isTransaction, false);
});
test("insertion order and exact record links survive pagination across mixed timestamps and enrollments", windows, (t) => {
  const { db, enrollment, first, item, read, submit, owner } = fixture(t);
  const other = submit("Separate item");
  const otherRevision = owner.read(enrollment, other).rows[0];
  const insert = db.prepare(
    "INSERT INTO knowledge_candidates (id,enrollment,collection,audience,item,revision,digest,span_start,span_end,kind,author_unit,proposed_at) VALUES(?,?,?,?,?,?,?,0,6,'observation','Unit',?)",
  );
  const ids: string[] = [];
  const matches: string[] = [];
  const elsewhere = randomUUID();
  for (let i = 0; i < 127; i++) {
    const id = randomUUID(),
      r = i % 2 ? first : otherRevision;
    insert.run(id, enrollment, randomUUID(), randomUUID(), r.item, r.id, r.digest, 200 - i);
    insert.run(randomUUID(), elsewhere, randomUUID(), randomUUID(), r.item, r.id, r.digest, 200 - i);
    ids.unshift(id);
    if (r.item === item) matches.unshift(id);
  }
  const records = read("records", { selected: item });
  assert.equal(records.scope, "records");
  assert.deepEqual(
    records.citations.rows.map((r) => r.id),
    matches.slice(0, 50),
  );
  assert.ok(records.citations.next);
  const pageIds: string[] = [];
  let before: string | null = null;
  do {
    const page = read("observations", before ? { before } : {});
    assert.equal(page.scope, "observations");
    pageIds.push(...page.rows.map((r) => r.id));
    before = page.next;
  } while (before && pageIds.length <= ids.length);
  assert.equal(before, null);
  assert.deepEqual(pageIds, ids);
});
test("a single surviving head and the last observation page use enrollment-bounded rowid ranges", windows, (t) => {
  const { db, enrollment, owner, registry, read, dataDir } = fixture(t);
  registry.change({ action: "withdraw", id: enrollment });
  const active = randomUUID();
  registry.change({ action: "enroll", id: active, root: dataDir });
  const item = randomUUID();
  owner.change({ action: "submit", enrollment: active, item, id: item, predecessor: null, body: "Single record" });
  const cite = db.prepare(
    "INSERT INTO knowledge_candidates (id,enrollment,collection,audience,item,revision,digest,span_start,span_end,kind,author_unit,proposed_at) VALUES(?,?,?,?,?,?,?,0,1,'observation','Unit',?)",
  );
  const original = owner.read(active, item).rows[0];
  let predecessor = item;
  for (let i = 0; i < 53; i++) {
    const id = randomUUID();
    owner.change({ action: "correct", enrollment: active, item, id, predecessor, body: "Version " + i, grounds: "Revision" });
    cite.run(randomUUID(), active, randomUUID(), randomUUID(), item, item, original.digest, i);
    predecessor = id;
  }
  const prepare = db.prepare.bind(db);
  const plans: string[] = [];
  Object.defineProperty(db, "prepare", {
    value: (sql: string) => {
      if (sql.includes("NOT INDEXED")) {
        const plan = prepare("EXPLAIN QUERY PLAN " + sql).all();
        plans.push(plan.map((step) => String(step.detail)).join(" "));
      }
      return prepare(sql);
    },
  });
  const records = read("records", { enrollment: active });
  assert.equal(records.rows.length, 1);
  const observations = read("observations", { enrollment: active });
  assert.ok(observations.next);
  const last = read("observations", { enrollment: active, before: observations.next });
  assert.equal(last.rows.length, 3);
  assert.equal(last.next, null);
  assert.equal(plans.length, 3);
  for (const plan of plans) assert.match(plan, /SEARCH [rc] USING INTEGER PRIMARY KEY \(rowid>\? AND rowid<\?\)/);
});
test("page and revision cursors are bounded, scoped and never follow a different selection", windows, (t) => {
  const { submit, read, item, owner, enrollment, latest } = fixture(t);
  let predecessor = latest;
  for (let i = 0; i < 51; i++) {
    const id = randomUUID();
    owner.change({ action: "correct", enrollment, id, item, predecessor, body: "revision " + i, grounds: "rehearsal" });
    predecessor = id;
  }
  const recent = read("records");
  assert.equal(recent.scope, "records");
  assert.equal(recent.history.rows.length, 50);
  assert.equal(recent.hasEarlierShare, true);
  assert.equal(
    recent.history.rows.some((r) => r.sharedWithSessions),
    false,
  );
  const older = recent.history.next!;
  assert.throws(() => read("records", { older }));
  const prior = read("records", { selected: item, older });
  assert.equal(prior.scope, "records");
  assert.equal(prior.history.rows.length, 3);
  assert.equal(prior.hasEarlierShare, true);
  const other = submit("Unrelated record");
  assert.throws(() => read("records", { selected: other, older }));
  for (let i = 0; i < 50; i++) submit("Fresh record " + i);
  const page = read("records", { selected: item });
  assert.equal(page.scope, "records");
  assert.equal(page.selected, undefined);
  assert.equal(page.hasEarlierShare, false);
  assert.equal(page.history.rows.length, 0);
  assert.equal(page.rows.length, 50);
  const back = read("records", { before: page.next!, selected: item });
  assert.equal(back.scope, "records");
  assert.equal(back.selected, item);
  assert.throws(() => read("records", { before: randomUUID() }));
});
