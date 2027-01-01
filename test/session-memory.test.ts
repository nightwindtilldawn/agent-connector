import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { EnrollmentError, KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { SessionMemory } from "../src/knowledge/session-memory.ts";
import { SessionRecords } from "../src/knowledge/session-records.ts";
import { Grants } from "../src/messaging/grants.ts";
import type { ToolCall } from "../src/messaging/agent-tools.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { Projects } from "../src/messaging/projects.ts";

const windows = { skip: process.platform !== "win32" };
function setup(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "ac-ordinary-"));
  const nested = mkdtempSync(join(folder, "nested-"));
  const db = openDb(":memory:");
  t.after(() => {
    db.close();
    rmdirSync(nested);
    rmdirSync(folder);
  });
  const projects = new Projects(db);
  const reg = projects.register(folder);
  assert.ok(reg.ok);
  const enrollment = new KnowledgeEnrollment(db);
  const id = randomUUID();
  const root = reg.root;
  enrollment.change({ action: "enroll", id, root });
  const providers = [{ agent: "synthetic", name: "Local", profile: "local-v1", recipient: "Local client and its model" }];
  const memory = new SessionMemory(db, undefined, () => providers);
  const owner = (action: string, fields = {}) => memory.owner({ enrollment: id, action, ...fields });
  const expires = Date.now() + 600_000;
  function session(workspace = root): ToolCall {
    return {
      principal: {
        kind: "agent-session",
        agent: "synthetic",
        sessionId: randomUUID(),
        trust: "routing",
        evidence: [],
        workspace,
        project: { kind: "folder", id: root },
      },
      sessionWorkspace: workspace,
      integration: "synthetic",
      sessionBinding: {},
      sessionChannel: "d".repeat(64),
      transportCurrent: () => true,
      sessionExpiresAt: () => expires,
      grantExpiresAt: expires,
      meta: undefined,
      args: {},
      idempotencyKey: randomUUID(),
    };
  }
  const run = async (call: ToolCall, op: string, args: Record<string, unknown> = {}, host = memory) => {
    const tool = host.tools().find((t) => t.name === "project_memory_" + op)!;
    return (await tool.run({ ...call, args })) as Record<string, unknown>;
  };
  async function pending(call: ToolCall) {
    const { code } = await run(call, "request");
    assert.equal(typeof code, "string");
    const inspect = owner("inspect", { code });
    assert.ok(inspect.pending);
    return { code, id: inspect.pending.id };
  }
  async function approve(call: ToolCall, read = true, contribute = true) {
    const { id } = await pending(call);
    owner("allow", { id, read, contribute, trustedSession: true });
    return id;
  }
  return { db, providers, memory, owner, run, session, approve, pending, enrollment, projects, root, nested, id };
}
const finding = { body: "Synthetic bluebird fact", grounds: "observed in an isolated test" };
const lesson = {
  checkpoint: "incident",
  body: "The retry timer must stop when the synthetic stream closes.",
  grounds: "Disconnect rehearsal: no second request after closing the stream.",
};

test("checkpoint checks both permissions on every call, including a replay, without affecting explicit submissions", windows, async (t) => {
  const { session, approve, run, owner, db } = setup(t);
  const writer = session(),
    reader = session(),
    both = session();
  await approve(writer, false, true);
  await approve(reader, true, false);
  assert.ok((await run(writer, "contribute", lesson)).error);
  assert.ok((await run(reader, "contribute", lesson)).error);
  assert.ok((await run(both, "contribute", lesson)).error);
  assert.ok((await run(writer, "contribute", finding)).revision);
  const id = await approve(both);
  const a = await run(both, "contribute", lesson);
  assert.ok(a.revision);
  assert.deepEqual(await run(both, "contribute", lesson), a);
  assert.ok((await run(both, "contribute", { ...lesson, grounds: "Other test: changed result" })).error);
  owner("revoke", { id });
  assert.ok((await run(both, "contribute", lesson)).error);
  assert.equal(owner("list").rows.length, 2);
  const audit = new AuditLog(db).recent();
  assert.ok(!JSON.stringify(audit).includes(lesson.body));
  assert.ok(audit.some((e) => e.action === "project_memory_contribute" && e.reason === "incident"));
});

test("competing eligible sessions save one checkpoint, without exposing another author's handle or granting a retry after exclusion", windows, async (t) => {
  const { fresh, save, rule, owner, run } = configured(t);
  save([{ ...rule, contribute: true }]);
  const sessions = [fresh(), fresh()];
  const replies = await Promise.all(sessions.map((s) => run(s, "contribute", lesson)));
  const i = replies.findIndex((r) => r.revision);
  assert.ok(i >= 0);
  assert.deepEqual(replies[1 - i], { skipped: true });
  const winner = sessions[i];
  owner("exclude", { agent: winner.principal.agent, sessionId: winner.principal.sessionId });
  assert.ok((await run(winner, "contribute", lesson)).error);
  assert.ok((await run({ ...winner, sessionBinding: {} }, "contribute", lesson)).error);
  assert.equal(owner("list").rows.length, 1);
});

test("checkpoint limits survive reconnect and restart, suppress duplicates across sessions and stay out of explicit contributions", windows, async (t) => {
  const { db, providers, rule, save, fresh: connect, run, owner } = configured(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const fresh = () => {
    const expiry = now + 600000;
    return { ...connect(), sessionExpiresAt: () => expiry, grantExpiresAt: expiry };
  };
  save([{ ...rule, contribute: true }]);
  const a = fresh(),
    b = fresh();
  const submit = (who: ToolCall, body: string, host?: SessionMemory) => run({ ...who, idempotencyKey: randomUUID() }, "contribute", { ...lesson, body }, host);
  const different = (n: number) => `Cache version ${n} waits for a complete snapshot before reading the index.`;
  const skip = { skipped: true };
  assert.ok((await submit(a, lesson.body)).revision);
  const restarted = new SessionMemory(
    db,
    () => {},
    () => providers,
  );
  assert.deepEqual(await submit({ ...a, sessionBinding: {} }, different(1), restarted), skip);
  assert.deepEqual(await submit(b, "  " + lesson.body.toUpperCase().replace(" ", "  "), restarted), skip);
  assert.deepEqual(await submit(b, lesson.body.slice(0, -1) + " safely.", restarted), skip);
  assert.ok((await submit(b, different(1))).revision);
  now += 3600001;
  const again = { ...fresh(), principal: a.principal };
  assert.ok((await submit(again, different(2))).revision);
  now += 3600001;
  assert.deepEqual(await submit({ ...fresh(), principal: a.principal }, different(3)), skip);
  for (const n of [3, 4, 5]) assert.ok((await submit(fresh(), different(n))).revision);
  assert.deepEqual(await submit(fresh(), different(6)), skip);
  assert.equal(owner("list").rows.length, 6);
  assert.ok((await run(fresh(), "contribute", finding)).revision);
  now += 86400000;
  assert.ok((await submit(fresh(), different(6))).revision);
  assert.equal(owner("list").rows.length, 8);
});

test("checkpoints reject private and low-signal material and roll back on a late loss of access", windows, async (t) => {
  const { session, approve, owner, run } = setup(t);
  const a = session();
  await approve(a);
  for (const change of [
    { body: "Done." },
    { body: "All tests passed for the synthetic bluebird project." },
    { grounds: "I checked this and it worked." },
    { grounds: "Reproduction: " + lesson.body },
    { grounds: "test: see https://example.invalid/sample" },
    { body: "The maintainer is someone@example.invalid for this release." },
  ]) {
    assert.deepEqual(await run(a, "contribute", { ...lesson, ...change }), { skipped: true });
  }
  for (const change of [{ checkpoint: "other" }, { grounds: "A check: C:\\private\\notes shows the output." }]) {
    assert.ok((await run(a, "contribute", { ...lesson, ...change })).error);
  }
  let checks = 0;
  assert.ok((await run({ ...a, transportCurrent: () => ++checks < 3 }, "contribute", lesson)).error);
  assert.equal(owner("list").rows.length, 0);
});

test("offline enrollment leaves per-session revoke available without showing records or reviving a grant", windows, async (t) => {
  const { session, approve, owner, run } = setup(t);
  const a = session(),
    b = session();
  const id = await approve(a);
  const other = await approve(b);
  assert.ok((await run(a, "contribute", finding)).revision);
  const directory = t.mock.method(KnowledgeEnrollment.prototype, "permits", () => false);
  const view = owner("list");
  assert.equal(view.recordsUnavailable, true);
  assert.deepEqual(view.rows, []);
  assert.equal(view.grants.length, 2);
  const after = owner("revoke", { id });
  assert.deepEqual(
    after.grants.map((p) => p.id),
    [other],
  );
  assert.deepEqual(after.rows, []);
  directory.mock.restore();
  assert.ok((await run(a, "search", { query: "bluebird" })).error);
  assert.equal((await run(b, "status")).read, true);
});

test("a failed optional records page cannot turn a committed owner decision into a reported refusal", windows, async (t) => {
  const { session, owner, pending, run } = setup(t);
  const a = session();
  const { id } = await pending(a);
  const fail = t.mock.method(SessionRecords.prototype, "page", () => {
    throw new EnrollmentError("stale page");
  });
  const allowed = owner("allow", { id, read: true, contribute: false, trustedSession: true });
  assert.equal(allowed.recordsUnavailable, true);
  assert.equal(allowed.grants[0].id, id);
  assert.equal((await run(a, "status")).read, true);
  const revoked = owner("revoke", { id });
  assert.equal(revoked.recordsUnavailable, true);
  assert.deepEqual(revoked.grants, []);
  fail.mock.restore();
  assert.equal((await run(a, "status")).read, false);
});

test("ordinary transport activity renews only the idle limit, never the code or absolute grant lifetime", windows, async (t) => {
  const { session, owner, pending, run } = setup(t);
  const a = session(),
    grants = new Grants();
  const start = Date.now(),
    minute = 60000;
  let now = start;
  t.mock.method(Date, "now", () => now);
  const issued = grants.issue("synthetic", "relay", "unit", a.principal);
  assert.ok(issued.ok);
  const g = issued.grant;
  a.transportCurrent = () => grants.active(g);
  a.sessionExpiresAt = () => grants.expiresAt(g);
  const request = await pending(a);
  const view = owner("allow", { id: request.id, read: true, contribute: false, trustedSession: true });
  assert.equal(view.grants[0].expiresAt, start + 10 * minute);
  for (let i = 9; i < 480; i += 9) {
    now = start + i * minute;
    assert.ok(grants.use(g.token));
    assert.equal(owner("list").grants[0].expiresAt, Math.min(start + 480 * minute, now + 10 * minute));
    assert.throws(() => owner("inspect", { code: request.code }), EnrollmentError);
  }
  now = start + 480 * minute;
  assert.deepEqual(owner("list").grants, []);
  assert.ok((await run(a, "search", { query: "bluebird" })).error);
});

test("new readers can discover recent findings without guessing keywords or exposing owner controls", windows, async (t) => {
  const { session, approve, run, owner } = setup(t);
  const a = session(),
    b = session();
  await approve(a, false, true);
  const item = await run(a, "contribute", finding);
  assert.ok((await run(a, "search")).error);
  await approve(b, true, false);
  const recent = await run(b, "search");
  assert.deepEqual(recent, await run(b, "search", { query: "bluebird" }));
  assert.ok(Array.isArray(recent.rows));
  assert.equal(recent.rows[0].revision, item.revision);
  assert.ok(!("shareId" in recent.rows[0]) && !("grounds" in recent.rows[0]));
  owner("hide", { ...item, shareId: item.revision });
  assert.deepEqual((await run(b, "search")).rows, []);
});
test("the owner inspects one live request and explicitly trusts a scoped audience, never a session label", windows, async (t) => {
  const { db, session, owner, pending, run } = setup(t);
  const a = session();
  const { code, id } = await pending(a);
  const rights = { id, read: true, contribute: false };
  assert.throws(() => owner("allow", rights), EnrollmentError);
  assert.throws(() => owner("allow", { ...rights, read: false, trustedSession: true }), EnrollmentError);
  assert.throws(() => owner("allow", { ...rights, trustedSession: true, project: "another" }), EnrollmentError);
  assert.deepEqual(owner("list").grants, []);
  const view = owner("allow", { ...rights, trustedSession: true });
  assert.equal(view.grants[0].contribute, false);
  assert.equal(view.grants[0].sessionId, a.principal.sessionId);
  assert.ok(!JSON.stringify(view).includes(String(code)));
  assert.throws(() => owner("inspect", { code }), EnrollmentError);
  assert.throws(() => owner("allow", { ...rights, trustedSession: true }), EnrollmentError);
  assert.ok((await run(a, "contribute", finding)).error);
  assert.equal((await run(a, "status")).read, true);
  for (const other of [
    { ...a, sessionBinding: {} },
    { ...a, sessionBinding: undefined },
    { ...a, sessionChannel: undefined },
    { ...a, integration: "other" },
  ]) {
    assert.ok((await run(other, "search", { query: "bluebird" })).error);
  }
  assert.equal((await run(a, "status")).read, false);
  const audit = JSON.stringify(new AuditLog(db).recent());
  for (const privateField of [String(code), a.sessionChannel!, finding.body, "bluebird", a.principal.workspace!.split("\\").at(-1)!])
    assert.ok(!audit.includes(privateField));
});

test("inactive transport, expired challenges, and a second grant never gain standing from the first", windows, async (t) => {
  const { session, run, pending, owner, approve } = setup(t);
  const a = session();
  let active = true;
  a.transportCurrent = () => active;
  const { id } = await pending(a);
  active = false;
  assert.throws(() => owner("allow", { id, read: true, contribute: false, trustedSession: true }), EnrollmentError);
  active = true;
  assert.equal((await run(a, "status")).read, false);
  const first = await approve(a);
  const b = { ...a, sessionBinding: {} };
  assert.equal((await run(b, "status")).read, false);
  const proposal = await pending(b);
  assert.throws(() => owner("allow", { id: proposal.id, read: true, contribute: true, trustedSession: true }), EnrollmentError);
  owner("revoke", { id: first });
  assert.equal((await run(a, "status")).read, false);
  assert.ok((await run(a, "get", { revision: randomUUID(), digest: "0".repeat(64) })).error);
  const old = Date.now();
  t.mock.method(Date, "now", () => old + 300_001);
  assert.throws(() => owner("inspect", { code: proposal.code }), EnrollmentError);
  assert.throws(() => owner("allow", { id: proposal.id, read: true, contribute: true, trustedSession: true }), EnrollmentError);
});

test("the same conversation cannot retarget to a fresh enrollment even after withdrawal, erasure and engine restart", windows, async (t) => {
  const { db, session, approve, enrollment, id, root, run } = setup(t);
  const a = session();
  await approve(a);
  assert.ok((await run(a, "contribute", finding)).revision);
  enrollment.change({ action: "withdraw", id });
  assert.ok((await run(a, "contribute", finding)).error);
  enrollment.change({ action: "erase", id });
  const next = randomUUID();
  enrollment.change({ action: "enroll", id: next, root });
  const restarted = new SessionMemory(db);
  assert.ok((await run({ ...a, sessionBinding: {} }, "request", {}, restarted)).error);
  assert.ok((await run(session(), "request", {}, restarted)).code);
});

test("a newly nested project blocks a previously paired subfolder, even with cached placement", windows, async (t) => {
  const { session, approve, run, projects, nested } = setup(t);
  const workspace = projects.place(nested)!.workspace;
  const a = session(workspace);
  await approve(a);
  assert.equal((await run(a, "status")).read, true);
  assert.ok(projects.register(nested).ok);
  assert.ok((await run(a, "search", { query: "bluebird" })).error);
  assert.ok((await run(a, "contribute", finding)).error);
});
test("a late loss of transport rolls back the contribution and its acknowledgement", windows, async (t) => {
  const { session, approve, run, owner } = setup(t);
  const a = session();
  await approve(a);
  let checks = 0;
  const result = await run({ ...a, transportCurrent: () => ++checks < 3 }, "contribute", finding);
  assert.ok(result.error);
  assert.ok(checks >= 3);
  assert.deepEqual(owner("list").rows, []);
});
test("writes are bounded and a caller cannot supply its own source, trust label or destination", windows, async (t) => {
  const { session, approve, run, owner } = setup(t);
  const a = session();
  await approve(a, false, true);
  for (const field of ["author", "verified", "enrollment"]) assert.ok((await run(a, "contribute", { ...finding, [field]: "x" })).error);
  for (let i = 0; i < 7; i++) assert.ok((await run({ ...a, idempotencyKey: randomUUID() }, "contribute", finding)).revision);
  assert.ok((await run({ ...a, idempotencyKey: randomUUID() }, "contribute", finding)).error);
  assert.equal(owner("list").rows.length, 7);
});

function configured(t: TestContext) {
  const h = setup(t);
  const rule = { agent: "synthetic", profile: "local-v1", read: true, contribute: false };
  const save = (rules = [rule], trustedRecipients = true, revision = h.owner("list").trust.revision) =>
    h.owner("policy", { mode: "project", rules, trustedRecipients, revision });
  const fresh = () => ({ ...h.session(), projectProfile: rule.profile });
  return { ...h, save, rule, fresh };
}

test("automatic trust is unconfigured until owner consent and never takes proof from arguments", windows, async (t) => {
  const { owner, save, fresh, run, rule, pending, providers } = configured(t);
  const a = fresh();
  const view = owner("list");
  assert.equal(view.trust.mode, "project");
  assert.equal(view.trust.configured, false);
  assert.equal((await run(a, "status")).read, false);
  const request = await pending(a);
  assert.throws(() => save([rule], false), EnrollmentError);
  assert.throws(() => save([{ ...rule, agent: "unsupported" }]), EnrollmentError);
  assert.throws(() => save([{ ...rule, profile: "v0" }]), EnrollmentError);
  assert.throws(() => save([rule, rule]), EnrollmentError);
  save();
  assert.throws(() => save([], true, view.trust.revision), EnrollmentError);
  assert.throws(() => owner("allow", { id: request.id, trustedSession: true, read: true, contribute: true }), EnrollmentError);
  assert.ok((await run(a, "request")).error);
  assert.equal((await run(a, "status")).read, true);
  assert.equal(owner("list").grants[0].source, "project");
  assert.equal(owner("list").trust.history.filter((e) => e.action === "inherit").length, 1);
  assert.ok((await run({ ...a, projectProfile: undefined }, "search", { projectProfile: "local-v1" })).error);
  assert.equal((await run({ ...a, projectProfile: undefined }, "status")).read, false);
  assert.deepEqual(owner("list").grants, []);
  assert.equal((await run(a, "status")).read, true);
  providers[0].profile = "local-v2";
  assert.equal((await run(a, "status")).read, false);
  assert.equal((await run({ ...a, projectProfile: "local-v2" }, "status")).read, false);
  providers.pop();
  assert.ok((await run(a, "search")).error);
});

test("runtime loss and a clean engine restart preserve only the policy, including exclusions", windows, async (t) => {
  const { owner, save, fresh, run, db, id, providers } = configured(t);
  const a = fresh(),
    b = fresh();
  save();
  assert.ok(Array.isArray((await run(a, "search")).rows));
  const first = owner("list").grants[0];
  const second = { ...a, sessionBinding: {}, sessionChannel: "b".repeat(64) };
  assert.equal((await run(second, "status")).read, true);
  owner("revoke", { id: first.id });
  assert.equal((await run(second, "status")).read, false);
  const other = new SessionMemory(db, undefined, () => providers);
  const reconnect = { ...a, sessionBinding: {} };
  assert.equal((await run(reconnect, "status", {}, other)).read, false);
  assert.equal((await run(b, "status", {}, other)).read, true);
  const revoked = owner("list").trust;
  const unit = revoked.exclusions[0];
  save([]);
  assert.equal((await run(b, "status", {}, other)).read, false);
  save();
  assert.throws(() => owner("restore", { ...unit, revision: revoked.revision }), EnrollmentError);
  assert.equal((await run(reconnect, "status", {}, other)).read, false);
  owner("restore", { ...unit, revision: owner("list").trust.revision });
  assert.equal((await run(reconnect, "status", {}, other)).read, true);
  assert.equal(other.owner({ enrollment: id, action: "list" }).trust.exclusions.length, 0);
});

test("revocation during directory outage and regrant never override a named exclusion", windows, async (t) => {
  const { owner, save, run, fresh, rule, root } = configured(t);
  const a = fresh(),
    b = fresh();
  save();
  assert.equal((await run(a, "status")).read, true);
  const unit = { agent: a.integration, sessionId: a.principal.sessionId };
  const pause = t.mock.method(KnowledgeEnrollment.prototype, "permits", () => false);
  assert.equal(owner("list").recordsUnavailable, true);
  owner("exclude", { ...unit, sessionId: unit.sessionId.toUpperCase() });
  assert.throws(() => owner("exclude", { ...unit, sessionId: "12ab34cd56ef" }), EnrollmentError);
  const revision = owner("list").trust.revision;
  assert.throws(() => owner("restore", { ...unit, revision }), EnrollmentError);
  assert.throws(() => save(), EnrollmentError);
  owner("policy", { mode: "manual", rules: [], trustedRecipients: false, revision });
  pause.mock.restore();
  assert.equal((await run(b, "status")).read, false);
  save([{ ...rule, read: false, contribute: true }]);
  assert.ok((await run(a, "contribute", finding)).error);
  assert.ok((await run(b, "contribute", finding)).revision);
  assert.ok((await run(b, "search")).error);
  const expiry = b.sessionExpiresAt;
  b.sessionExpiresAt = () => Date.now() - 1;
  assert.ok((await run(b, "contribute", finding)).error);
  assert.ok((await run({ ...b, sessionBinding: {}, sessionExpiresAt: expiry }, "contribute", finding)).revision);
  assert.ok((await run({ ...b, sessionBinding: {}, sessionExpiresAt: expiry, sessionWorkspace: root + "-other" }, "contribute", finding)).error);
});

test("a manual grant never survives a mode change and a revoked unit cannot silently inherit", windows, async (t) => {
  const { owner, save, fresh, run, approve, rule } = configured(t);
  const a = fresh();
  const id = await approve(a, true, true);
  owner("revoke", { id });
  await approve(a, true, true);
  save([{ ...rule, contribute: true }]);
  assert.equal((await run(a, "status")).read, false);
  const b = fresh();
  assert.equal((await run(b, "status")).contribute, true);
  const revision = owner("list").trust.revision;
  owner("policy", { revision, mode: "manual", rules: [], trustedRecipients: false });
  assert.equal((await run(b, "status")).read, false);
  assert.ok((await run(b, "request")).code);
});

test("revoking a manual reapproval invalidates a restore from the first revocation", windows, async (t) => {
  const { owner, save, fresh, run, approve } = configured(t);
  const a = fresh();
  owner("policy", { revision: 0, mode: "manual", rules: [], trustedRecipients: false });
  const first = owner("revoke", { id: await approve(a) }).trust;
  const unit = first.exclusions[0];
  const id = await approve(a);
  assert.equal((await run(a, "status")).read, true);
  const second = owner("revoke", { id }).trust;
  assert.throws(() => owner("restore", { ...unit, revision: first.revision }), EnrollmentError);
  assert.deepEqual(second.exclusions, [unit]);
  assert.equal(second.history.filter((e) => e.action === "revoke").length, 2);
  const current = save().trust;
  assert.equal((await run(a, "status")).read, false);
  owner("restore", { ...unit, revision: current.revision });
  assert.equal((await run(a, "status")).read, true);
});

test("project access cannot follow a thread to a new enrollment, even after erasure", windows, async (t) => {
  const { save, run, fresh, root, enrollment, id, memory } = configured(t);
  const a = fresh();
  save();
  assert.equal((await run(a, "status")).read, true);
  enrollment.change({ action: "withdraw", id });
  enrollment.change({ action: "erase", id });
  const next = randomUUID();
  enrollment.change({ action: "enroll", id: next, root });
  const trust = memory.owner({ action: "list", enrollment: next }).trust;
  assert.equal(trust.configured, false);
  assert.deepEqual(trust.rules, []);
  assert.ok((await run({ ...a, sessionBinding: {} }, "status")).error);
  assert.equal((await run(fresh(), "status")).read, false);
});
