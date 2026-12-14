import type { Board, SessionView } from "../src/api-types.ts";
import { workspace } from "../web/src/workspace.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, project } from "./initiative-fixture.ts";
import { GRANT_IDLE_MS } from "../src/messaging/grants.ts";

test("a proposal is not placement or messaging consent, exact replay issues no second notice and a stale click cannot decide", async () => {
  const { db, intake, caller, submit, rev, ws, notices, create } = setup();
  const c = caller("a"),
    op = await c.discover();
  const r = await submit(c, op);
  assert.equal(r.code, "RECEIVED");
  const before = notices();
  assert.deepEqual(await submit(c, op), r);
  assert.equal(notices(), before);
  assert.equal((await submit(c, { ...op, session: "other" })).code, "REFUSED_");
  assert.equal((await submit(c, await c.discover())).code, "CONFLICT");
  assert.equal(ws.snapshot().workstreams.length, 0);
  const preview = () => intake.preview(r.receipt, rev()).token;
  const old = preview();
  create("Unrelated");
  await assert.rejects(intake.decide(old, "approve"));
  const at = rev();
  assert.equal(await intake.decide(preview(), "approve"), "approved");
  assert.equal(rev(), at + 1);
  assert.equal(ws.snapshot().workstreams.length, 2);
  assert.equal(ws.snapshot().sessions.length, 0);
  assert.equal(db.prepare("SELECT session FROM initiative_associations").get()?.session, c.recipient.session);
  assert.equal(db.prepare("SELECT count(*) n FROM agent_pair_approvals").get()?.n, 0);
});
test("opaque outcomes never bind another grant to a pending proposal, even on exact replay after restart", async () => {
  const { caller, service, rev, submit, grants, intake, access } = setup();
  const c = caller("a"),
    op = await c.discover(),
    r = await submit(c, op);
  access(false);
  assert.equal((await submit(c, op)).code, "REFUSED_");
  access(true);
  grants.revoke(c.grant.token);
  const rebound = caller("a", "new");
  assert.deepEqual(await submit(rebound, op), r);
  const next = service();
  assert.deepEqual(JSON.parse(await next.submit(rebound, "propose", "k", op)), r);
  assert.equal(await next.decide(next.preview(r.receipt, rev()).token, "approve"), "expired");
  assert.equal(intake.pending(r.receipt), undefined);
});
test("decline suppresses all labels in that incarnation and another caller has its own receipt namespace", async () => {
  const { caller, intake, submit, rev, db } = setup();
  const a = caller("a"),
    b = caller("b");
  const r = await submit(a, await a.discover());
  assert.equal(await intake.decide(intake.preview(r.receipt, rev()).token, "decline"), "declined");
  const s = await submit(a, await a.discover("Something"), "next");
  assert.equal(s.code, "RECEIVED");
  assert.equal(intake.pending(s.receipt), undefined);
  const other = await submit(b, await b.discover("Another"));
  assert.equal(other.code, "RECEIVED");
  assert(intake.pending(other.receipt));
  assert.equal(db.prepare("SELECT count(*) n FROM initiative_suppression").get()?.n, 1);
});
test("join is restricted to a current unique owner publication and can never move or pin another subject", async () => {
  const { mode, caller, submit, create, publish, db, rev, ws } = setup();
  const a = caller("a"),
    b = caller("b");
  const id = create("Database");
  publish(id, "Database", a, b);
  const pending = await a.discover();
  assert.equal((await submit(a, pending, "deny", "join")).code, "REFUSED_");
  mode("auto-join");
  publish(id, "Database", a, b);
  const op = await a.discover();
  const c = await submit(b, op, "foreign", "join");
  assert.equal(c.code, "RECEIVED");
  assert.equal(db.prepare("SELECT session FROM initiative_associations").get(), undefined);
  const fresh = await a.discover();
  const r = await submit(a, fresh, "x", "join");
  assert.equal(r.code, "RECEIVED");
  assert.equal(db.prepare("SELECT session FROM initiative_associations WHERE ended IS NULL").get()?.session, a.recipient.session);
  assert.deepEqual(await submit(a, fresh, "x", "join"), r);
  const y = create("Another");
  publish(y, "Another", a);
  assert.equal((await submit(a, await a.discover("Another"), "move", "join")).code, "RECEIVED");
  assert.equal(db.prepare("SELECT stream FROM initiative_associations WHERE ended IS NULL").get()?.stream, id);
  assert.throws(() => ws.apply({ action: "archive", workstream: id, expectedRevision: rev() }), /detach/);
  ws.apply({ action: "place-sessions", sessions: [a.recipient.session], target: { kind: "unassigned" }, expectedRevision: rev() });
  assert.equal(db.prepare("SELECT ended FROM initiative_associations").get()?.ended, "displaced");
  assert.equal(db.prepare("SELECT suppressed FROM initiative_suppression").get()?.suppressed, 1);
});
test("active work and private collisions withhold auto-join without a new public outcome", async () => {
  const { mode, create, publish, caller, submit, db } = setup();
  mode("auto-join");
  const a = caller("a");
  const id = create("Database");
  create("DATABASE");
  publish(id, "Database", a);
  const op = await a.discover();
  assert(op.candidate);
  assert.equal((await submit(a, op, "collision", "join")).code, "RECEIVED");
  assert.equal(db.prepare("SELECT * FROM initiative_associations").get(), undefined);
});

test("owner preview warns on ambiguous published and redirected IDs without treating them as creation conflicts", async () => {
  const { caller, submit, create, publish, intake, rev, db } = setup();
  try {
    const a = caller("a");
    const selected = create("Database");
    const other = create("DATABASE");
    const unique = create("Unique");
    publish(selected, "Database", a);
    const r = await submit(a, await a.discover());
    assert.equal(r.code, "RECEIVED");
    assert.deepEqual(Object.keys(r), ["code", "receipt"]);
    const preview = async (redirect?: string) => {
      const p = await intake.ownerRequest({ action: "preview", expected: rev(), receipt: r.receipt, redirect });
      assert("token" in p);
      return p;
    };
    const original = await preview();
    assert.equal(original.stream, selected);
    assert.match(original.destinationWarning!, /workstream ID/);
    assert.deepEqual(original.conflicts, []);
    assert.equal((await preview(unique)).destinationWarning, undefined);
    const redirected = await preview(other);
    assert.equal(redirected.stream, other);
    assert.match(redirected.destinationWarning!, /workstream ID/);
    assert.deepEqual(redirected.conflicts, []);
    assert.equal(await intake.decide(redirected.token, "approve"), "approved");
    assert.equal(db.prepare("SELECT stream FROM initiative_associations WHERE receipt=?").get(r.receipt)?.stream, other);
    await assert.rejects(intake.decide(original.token, "approve"));
  } finally {
    db.close();
  }
});

test("a reserved proposal name still blocks creation and an explicit unique redirect clears the conflict", async () => {
  const { caller, submit, create, intake, rev, db } = setup();
  try {
    const c = caller("a");
    create("Database");
    const unique = create("Unique");
    const r = await submit(c, await c.discover());
    const p = intake.preview(r.receipt, rev());
    assert.equal(p.destinationWarning, undefined);
    assert.match(p.conflicts[0], /reserved/);
    await assert.rejects(intake.decide(p.token, "approve"));
    const redirected = intake.preview(r.receipt, rev(), unique);
    assert.deepEqual(redirected.conflicts, []);
    assert.equal(redirected.destinationWarning, undefined);
    assert.equal(await intake.decide(redirected.token, "approve"), "approved");
  } finally {
    db.close();
  }
});

test("temporary eligibility outage keeps proposals pending and rejection of stale standing occurs before effect", async () => {
  const { caller, submit, intake, rev, availability, bump } = setup();
  const a = caller("a"),
    r = await submit(a, await a.discover());
  const before = rev();
  const token = () => intake.preview(r.receipt, rev()).token;
  availability(false);
  await intake.sweep();
  await assert.rejects(intake.decide(token(), "approve"));
  assert.equal(rev(), before);
  assert(intake.pending(r.receipt));
  availability(true);
  const old = token();
  bump();
  await assert.rejects(intake.decide(old, "approve"));
  assert.equal(rev(), before);
});
test("a transient work conflict with continuously verified identity clears without a new grant", async () => {
  const { intake, conflict } = await joined();
  conflict(true);
  assert.deepEqual((await intake.observe()).associations, []);
  conflict(false);
  assert.equal((await intake.observe()).associations.length, 1);
});
test("different labels can await owner review together, resolving one closes the others", async () => {
  const { caller, submit, intake, rev } = setup();
  const a = caller("a"),
    r = await submit(a, await a.discover());
  const other = await submit(a, await a.discover("Other"), "second");
  assert(intake.pending(other.receipt));
  assert.equal(intake.pending((await submit(a, await a.discover(" OTHER "), "third")).receipt), undefined);
  await intake.decide(intake.preview(r.receipt, rev()).token, "approve");
  assert.equal(intake.pending(other.receipt), undefined);
});
test("a confirmed loss cannot be revalidated before maintenance even if evidence returns", async () => {
  const { intake, receipt, loss, rev, db, availability } = await joined();
  availability(false);
  await intake.observe();
  availability(true);
  const token = intake.previewChange(receipt, rev(), "revalidate").token;
  const at = rev();
  loss(true);
  await intake.observe();
  loss(false);
  assert.equal(rev(), at);
  assert.equal(db.prepare("SELECT ended FROM initiative_associations").get()?.ended, null);
  assert.throws(() => intake.previewChange(receipt, rev(), "revalidate"));
  await assert.rejects(intake.change(token));
  assert.deepEqual((await intake.observe()).associations, []);
  await intake.maintain();
  assert.equal(db.prepare("SELECT ended FROM initiative_associations").get()?.ended, "lost");
  assert.equal(db.prepare("SELECT suppressed FROM initiative_suppression").get()?.suppressed, 1);
});
test("100 independent exact matches remain distinct through mode downgrade and off", async () => {
  const { mode, caller, publish, create, submit, intake, db } = setup();
  mode("auto-join");
  const id = create("Database");
  const callers = Array.from({ length: 100 }, (_, i) => caller("test" + i));
  publish(id, "Database", ...callers);
  for (const c of callers) await submit(c, await c.discover(), "k", "join");
  mode("suggest");
  assert.equal((await intake.observe()).associations.length, 100);
  mode("off");
  assert.equal((await intake.observe()).associations.length, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM initiative_suppression WHERE suppressed=1").get()?.n, 100);
});
test("a concurrent W1 write invalidates the complete inbox including its owner-only placement", async () => {
  const { intake, create } = await joined();
  const old = intake.inbox();
  create("Concurrent");
  await assert.rejects(old);
  const view = await intake.inbox();
  assert.equal(view.associations.length, 1);
  assert.equal(view.items.length, 1);
});
async function joined() {
  const fx = setup();
  const a = fx.caller("a");
  fx.mode("auto-join");
  const id = fx.create("Database");
  fx.publish(id, "Database", a);
  const { receipt } = await fx.submit(a, await a.discover(), "first", "join");
  return { ...fx, a, id, receipt };
}
test("self-placement needs continuous evidence, stays separate from W1 pins and disappears under Off", async () => {
  const { ws, a, intake, mode, id, access, receipt, rev, db } = await joined();
  const key = a.recipient.session;
  const visible = async (work = false, hidden = false) => {
    const evidence = await intake.observe();
    const subject = { key, agent: "synthetic", sessionId: "a", state: "running", project, cwd: project, updatedAt: 100 } as SessionView;
    const tasks = work ? [{ project, id: "work", claim: { holder: key }, notes: [], endedClaims: [], earlierReviews: [], requests: [], offers: [] }] : [];
    return workspace({ tasks, projects: [], designations: [] } as unknown as Board, [subject], [], ws.snapshot(), { [key]: { hidden } }, [], 100, [], evidence);
  };
  const shown = { source: "initiative", stream: id, origin: "join" };
  assert.deepEqual((await visible()).placementOf(key), shown);
  assert.equal((await visible(true)).placementOf(key).source, "work");
  assert.equal((await visible(false, true)).archived.length, 1);
  mode("suggest");
  assert.deepEqual((await visible()).placementOf(key), shown);
  access(false);
  assert.equal((await visible()).placementOf(key).source, "folder");
  access(true);
  assert.equal((await visible()).placementOf(key).source, "folder");
  await intake.change(intake.previewChange(receipt, rev(), "revalidate").token);
  assert.deepEqual((await visible()).placementOf(key), shown);
  mode("off");
  assert.equal((await visible()).placementOf(key).source, "folder");
  assert.equal(db.prepare("SELECT ended FROM initiative_associations").get()?.ended, "policy");
  mode("auto-join");
  assert.equal((await visible()).placementOf(key).source, "folder");
});
test("self-join reversal is atomic and resetting suppression never revives a discovery, a receipt or a retired association", async () => {
  const { intake, db, ws, submit, rev, a, id, receipt, create } = await joined();
  const detach = () => intake.previewChange(receipt, rev(), "detach").token;
  const stale = detach();
  create("Other");
  await assert.rejects(intake.change(stale));
  const at = rev(),
    token = detach();
  await intake.change(token);
  await assert.rejects(intake.change(token));
  assert.equal(rev(), at + 1);
  assert.equal(db.prepare("SELECT ended FROM initiative_associations").get()?.ended, "detached");
  const op = await a.discover();
  const old = await submit(a, op, "blocked", "join");
  await intake.change(intake.previewChange(receipt, rev(), "reset").token);
  assert.deepEqual(await submit(a, op, "blocked", "join"), old);
  await submit(a, op, "stale", "join");
  assert.equal((await intake.observe()).associations.length, 0);
  await submit(a, await a.discover(), "fresh", "join");
  assert.equal((await intake.observe()).associations[0]?.stream, id);
  assert.equal(ws.snapshot().sessions.length, 0);
});
test("notification, redirect and concurrent decisions have one winner and never open a grant", async () => {
  const { caller, submit, intake, create, rev, notices, db } = setup();
  const id = create("Destination");
  const a = caller("a");
  const r = await submit(a, await a.discover("Request"));
  const one = intake.preview(r.receipt, rev(), id),
    two = intake.preview(r.receipt, rev());
  const before = notices();
  const result = await Promise.allSettled([intake.decide(one.token, "approve"), intake.decide(two.token, "approve")]);
  assert.equal(result.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(notices(), before + 1);
  assert.equal((await intake.observe()).associations[0].stream, id);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM workstreams").get()?.n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM agent_pair_approvals").get()?.n, 0);
});
test("termination and restart permanently retire without adopting a new connection", async () => {
  for (const restart of [false, true]) {
    const { grants, intake, a, db, service, caller } = await joined();
    if (!restart) grants.revoke(a.grant.token);
    caller("a", "new");
    const next = restart ? service() : intake;
    const before = db.prepare("SELECT total_changes() n").get()?.n;
    assert.deepEqual((await next.observe()).associations, []);
    assert.equal(db.prepare("SELECT total_changes() n").get()?.n, before);
    await next.maintain();
    assert.equal(db.prepare("SELECT suppressed FROM initiative_suppression").get()?.suppressed, 1);
  }
});
test("expiry, private abstention and lost acknowledgements never duplicate or approve an initiative", async () => {
  const { intake, db, rev, caller, submit } = setup();
  const a = caller("a");
  const op = await a.discover();
  const r = await submit(a, op);
  const token = intake.preview(r.receipt, rev()).token;
  await intake.sweep(Date.now() + 86400001);
  assert.deepEqual(await submit(a, op), r);
  await assert.rejects(intake.decide(token, "approve"));
  assert.equal(db.prepare("SELECT state FROM initiative_proposals").get()?.state, "expired");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM workstreams").get()?.n, 0);
});

test("an idle grant expires at the actual idle limit and cannot be approved", async () => {
  const { caller, submit, rev, intake, db } = setup();
  const a = caller("one");
  const r = await submit(a, await a.discover());
  a.grant.usedAt = Date.now() - GRANT_IDLE_MS - 10;
  const preview = intake.preview(r.receipt, rev());
  assert.equal(await intake.decide(preview.token, "approve"), "expired");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM workstreams").get()?.n, 0);
});
test("the owner inbox reads once per receipt and requires an exact preview action", async () => {
  const { caller, submit, rev, intake, db } = setup();
  const a = caller("one");
  const { receipt } = await submit(a, await a.discover());
  const before = db.prepare("SELECT total_changes() n").get()?.n;
  const view = await intake.inbox();
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].state, "pending");
  const req = { receipt, action: "preview", expected: rev() };
  await assert.rejects(intake.ownerRequest({ ...req, session: "other" }));
  const p = await intake.ownerRequest(req);
  assert("token" in p);
  assert.equal(db.prepare("SELECT total_changes() n").get()?.n, before);
  await assert.rejects(intake.ownerRequest({ token: p.token, action: "approve", redirect: "other" }));
  assert.equal(((await intake.ownerRequest({ token: p.token, action: "approve" })) as { state: string }).state, "approved");
  const after = await intake.inbox();
  assert.equal(after.items.length, 1);
  assert.equal(after.items[0].state, "associated");
  assert.equal(after.associations[0].origin, "owner");
});
