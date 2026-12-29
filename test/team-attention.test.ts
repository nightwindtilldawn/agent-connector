// Asking the project's coordinator (src/team-attention.ts; ADR 0012, "Asking the coordinator"). These
// tests hold that a workstream's leader can ask only where the owner wrote that power into a standing authority that
// covers its workstream, that a request changes nothing by itself, that only the coordinator the authority names
// answers it, that a stale or repeated call changes nothing, and that without the power everything is as it was.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { COORDINATION_LIMITS } from "../src/team-coordination.ts";
import { coordinationWorld, ROLE } from "./team-coordination-world.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-attention-"));
after(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const world = () => coordinationWorld(join(root, `w${++made}`));

/** Three workstreams with their own leaders and runs, a coordinator, and an authority over the first two. */
async function three(powers: Record<string, unknown> = { attention: {}, turns: {} }, w = world()) {
  const a = await w.workstream("Auth", "alpha:l1", 10);
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  const c = await w.workstream("Docs", "beta:l3", 10);
  await w.appoint();
  w.grant([a.scope, b.scope], powers);
  return { w, a, b, c };
}
const refusedAs = (answer: Record<string, unknown>) => (answer.ok === false ? answer.code : null);
const limits = (w: ReturnType<typeof world>, ...runs: Array<{ run: { id: string } }>) => runs.map((r) => w.runs.run(r.run.id)!.turnLimit);
const rows = (w: ReturnType<typeof world>) => w.count("SELECT count(*) AS n FROM team_coordination_requests");

test("a leader asks the coordinator only where the owner wrote that power, for a workstream the authority covers", async () => {
  const { w, a, c } = await three();
  // In scope, with the power: recorded, open, and nothing else changed.
  const before = { limits: limits(w, a, c), total: w.runs.turnsAuthorized(w.project), turns: w.runs.turnsRevision(w.project) };
  const asked = await w.ask("alpha:l1", a.run);
  assert.deepEqual([asked.ok, asked.state], [true, "open"]);
  assert.deepEqual(limits(w, a, c), before.limits, "a request moves no turn");
  assert.deepEqual([w.runs.turnsAuthorized(w.project), w.runs.turnsRevision(w.project)], [before.total, before.turns]);
  assert.equal(w.count("SELECT count(*) AS n FROM team_coordination_acts WHERE project = ?", w.project), 0, "and is no act of the coordinator");
  // Its own status says so, and that it can ask.
  const answered = await w.status("alpha:l1", a.run);
  assert.equal(answered.allowance, null, "the run has no policy of its own: the tool is there for asking alone");
  const status = answered.asking as { canAsk: boolean; requests: Array<Record<string, unknown>> };
  assert.equal(status.canAsk, true);
  assert.deepEqual(status.requests, [{ asked: asked.asked, kind: "turns", state: "open" }]);
  // A workstream outside the authority's scope has nobody to ask.
  assert.equal(refusedAs(await w.ask("beta:l3", c.run)), "no-coordinator");
  assert.equal(((await w.status("beta:l3", c.run)).asking as { canAsk: boolean }).canAsk, false);
  // Nobody but the session that leads the run, under the designation it leads by.
  assert.equal(refusedAs(await w.ask("alpha:l2", a.run)), "not-leading");
  assert.equal(refusedAs(await w.ask("alpha:l1", { id: a.run.id, leader: c.run.leader })), "not-leading");
  assert.equal(refusedAs(await w.ask("alpha:coord", a.run)), "not-leading");
  assert.equal(rows(w), 1);
  // Shape: a kind from the list, words, an id of its own.
  for (const bad of [{ kind: "money" }, { words: "" }, { request: "" }, { extra: 1 }]) assert.equal(refusedAs(await w.ask("alpha:l1", a.run, bad)), "invalid");
  assert.equal(rows(w), 1);
});

test("without the power, without a standing authority, or without a coordinator, the leader is told to ask the owner and nothing is recorded", async () => {
  // An authority that grants other powers and not this one.
  const without = await three({ turns: {} });
  assert.equal(refusedAs(await without.w.ask("alpha:l1", without.a.run)), "no-coordinator");
  assert.equal(without.w.leaderTool.listed?.(), false, "and the leader's tool offers nothing for it");
  // The power, and then each way an authority stops standing.
  const { w, a } = await three();
  assert.equal(w.leaderTool.listed?.(), true);
  const ask = async () => refusedAs(await w.ask("alpha:l1", a.run));
  w.runs.pauseAll();
  assert.equal(await ask(), "no-coordinator", "everything is paused");
  w.runs.resumeAll();
  w.time.now += 61 * 60_000;
  assert.equal(await ask(), "no-coordinator", "its time has passed");
  w.grant([a.scope], { attention: {} });
  w.coordination.withdraw(w.project, w.coordination.view(w.project).version);
  assert.equal(await ask(), "no-coordinator", "the owner withdrew it");
  w.grant([a.scope], { attention: {} });
  w.world.identity = "another-root";
  // In another folder the leader's own scoped designation doesn't hold either, and that is asked first.
  assert.equal(await ask(), "no-designation", "the project's folder is another");
  assert.equal(w.coordination.attending(w.project, a.scope), null, "and no authority stands for it");
  w.world.identity = "root-identity";
  assert.ok(w.coordination.attending(w.project, a.scope));
  w.claims.removeDesignation(w.coordination.view(w.project).coordinator!.designation);
  assert.equal(await ask(), "no-coordinator", "the coordinator was removed");
  assert.equal(rows(w), 0);
  // With no coordinator at all, every workstream goes on as it did.
  const alone = world();
  const solo = await alone.workstream("Auth", "alpha:l1", 10);
  assert.equal(refusedAs(await alone.ask("alpha:l1", solo.run)), "no-coordinator");
  assert.equal(alone.runs.run(solo.run.id)!.state, "running");
});

test("a request is capped, idempotent by its id, and taken back only by the leader that leads now", async () => {
  const { w, a, b } = await three();
  const first = await w.ask("alpha:l1", a.run, { request: "need-turns", words: "Four more turns for the review." });
  // The same id and the same request answers what was recorded. The same id for another request is refused.
  const again = await w.ask("alpha:l1", a.run, { request: "need-turns", words: "Four more turns for the review." });
  assert.deepEqual([again.ok, again.repeated, again.asked, again.state], [true, true, first.asked, "open"]);
  assert.equal(refusedAs(await w.ask("alpha:l1", a.run, { request: "need-turns", words: "Forty more turns." })), "request-reused");
  assert.equal(rows(w), 1);
  // Three open for a run, and no more. Another run has its own three.
  await w.ask("alpha:l1", a.run, { kind: "order" });
  await w.ask("alpha:l1", a.run, { kind: "decision" });
  assert.equal(COORDINATION_LIMITS.requests, 3);
  assert.equal(refusedAs(await w.ask("alpha:l1", a.run, { kind: "dependency" })), "limit");
  assert.equal((await w.ask("alpha:l2", b.run)).ok, true);
  // Storage holds the cap whoever writes.
  assert.throws(
    () =>
      w.db
        .prepare(
          `INSERT INTO team_coordination_requests(id, project, run, workstream, revision, request, request_hash, session, designation, kind, words, state, created_at)
           VALUES ('raw', ?, ?, ?, 1, 'raw', 'h', 'alpha:l1', ?, 'turns', 'More.', 'open', ?)`,
        )
        .run(w.project, a.run.id, a.scope, a.run.leader, w.time.now),
    /Nobody can be asked for this run now/,
  );
  // The same id and words with another kind is another request too.
  assert.equal(refusedAs(await w.ask("alpha:l1", a.run, { request: "need-turns", kind: "order", words: "Four more turns for the review." })), "request-reused");
  // Another run's leader can't take it back. Its own leader can, once, and that frees a place.
  assert.equal(refusedAs(await w.takeBack("alpha:l2", b.run, first.asked)), "unknown");
  assert.equal(refusedAs(await w.takeBack("alpha:l2", a.run, first.asked)), "not-leading");
  assert.deepEqual(
    [(await w.takeBack("alpha:l1", a.run, first.asked)).state, (await w.takeBack("alpha:l1", a.run, first.asked)).repeated],
    ["withdrawn", true],
  );
  assert.equal((await w.ask("alpha:l1", a.run, { kind: "dependency" })).ok, true);
  // A request is kept, and only ever settled once.
  assert.throws(() => w.db.prepare("DELETE FROM team_coordination_requests").run(), /is kept/);
  assert.throws(
    () => w.db.prepare("UPDATE team_coordination_requests SET state = 'open', settled_at = NULL WHERE id = ?").run(first.asked as string),
    /settled, once/,
  );
  assert.throws(
    () => w.db.prepare("UPDATE team_coordination_requests SET words = 'Other words.', state = 'withdrawn', settled_at = 1 WHERE state = 'open'").run(),
    /settled, once/,
  );
});

test("only the coordinator the standing authority names answers, an answer changes nothing by itself, and the leader reads it", async () => {
  const { w, a, b, c } = await three();
  const asked = await w.ask("alpha:l1", a.run, { words: "Three more turns: the review found two defects." });
  // The coordinator reads the request with the leader's words, as an agent's.
  const reading = (await w.reading()) as { requests: Array<Record<string, unknown>> };
  assert.deepEqual(reading.requests, [
    { asked: asked.asked, run: a.run.id, workstream: a.scope, kind: "turns", words: "Three more turns: the review found two defects.", by: "alpha:l1" },
  ]);
  // It acts by its own powers, and then answers naming that act. The answer itself moves nothing.
  const moved = await w.act("move-turns", { from: b.run.id, to: a.run.id, turns: 3, seen: { turns: w.runs.turnsRevision(w.project) } });
  assert.equal(moved.ok, true);
  const before = { limits: limits(w, a, b, c), total: w.runs.turnsAuthorized(w.project), acts: w.count("SELECT count(*) AS n FROM team_coordination_acts") };
  assert.equal(refusedAs(await w.act("answer", { asked: asked.asked, words: "Moved.", did: 999 })), "unknown", "an act that isn't its own");
  assert.equal(refusedAs(await w.act("answer", { asked: "no-such-request", words: "Moved." })), "unknown");
  assert.equal(refusedAs(await w.act("answer", { asked: asked.asked, words: "Moved.", seen: { authority: 99 } })), "stale");
  const answer = await w.act("answer", { asked: asked.asked, words: "Three turns moved from Mobile.", did: moved.act });
  assert.deepEqual([answer.ok, answer.state], [true, "answered"]);
  assert.deepEqual(limits(w, a, b, c), before.limits);
  assert.equal(w.runs.turnsAuthorized(w.project), before.total);
  assert.equal(w.count("SELECT count(*) AS n FROM team_coordination_acts"), before.acts, "an answer is no act and counts against no cap");
  // The same answer again says what was recorded; another answer to a settled request is refused.
  assert.equal((await w.act("answer", { asked: asked.asked, words: "Three turns moved from Mobile.", did: moved.act })).repeated, true);
  assert.equal(refusedAs(await w.act("answer", { asked: asked.asked, words: "On second thought, no." })), "stale");
  // The leader reads it in its own status, and can't withdraw what was answered.
  const status = (await w.status("alpha:l1", a.run)).asking as { requests: Array<Record<string, unknown>> };
  assert.deepEqual(status.requests, [{ asked: asked.asked, kind: "turns", state: "answered", answer: "Three turns moved from Mobile.", did: moved.act }]);
  assert.equal(refusedAs(await w.takeBack("alpha:l1", a.run, asked.asked)), "stale");
  // The owner's page lists it.
  assert.deepEqual(
    w.coordination.view(w.project).requests.map((r) => [r.id, r.state, r.answerAct]),
    [[asked.asked, "answered", moved.act]],
  );

  // Nobody else answers, and the act an answer cites is this authority's own and about the request's work.
  const open = await w.ask("alpha:l2", b.run, { kind: "decision", words: "May we drop the tablet layout?" });
  assert.equal(refusedAs(await w.act("answer", { asked: open.asked, words: "Yes." }, "alpha:l1")), "not-coordinating");
  const answering = (by: string, act: unknown = null) =>
    w.db
      .prepare("UPDATE team_coordination_requests SET state = 'answered', answer = 'Yes.', answered_by = ?, answer_act = ?, settled_at = ? WHERE id = ?")
      .run(by, act as number | null, w.time.now, open.asked as string);
  assert.throws(() => answering(b.run.leader!), /No authority allows this answer now/, "storage: the leader's own designation");
});

test("an answer cites only an act of the same authority about the request's own work, and is given also after the last act allowed", async () => {
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  const c = await w.workstream("Docs", "beta:l3", 10);
  const coordinator = await w.appoint();
  const all = [a.scope, b.scope, c.scope];
  w.grant(all, { attention: {}, turns: {} });
  const move = (from: { run: { id: string } }, to: { run: { id: string } }) =>
    w.act("move-turns", { from: from.run.id, to: to.run.id, turns: 1, seen: { turns: w.runs.turnsRevision(w.project) } });
  // An act of an earlier revision, about the very run: it was allowed by other terms, so it is not cited now.
  const earlier = await move(b, a);
  w.grant(all, { attention: {}, turns: {} }, { actsMax: 2 });
  const asked = await w.ask("alpha:l1", a.run);
  assert.equal(refusedAs(await w.act("answer", { asked: asked.asked, words: "Moved.", did: earlier.act })), "unknown");
  // An act of this revision between two other workstreams says nothing about this request.
  const elsewhere = await move(b, c);
  assert.equal(refusedAs(await w.act("answer", { asked: asked.asked, words: "Moved.", did: elsewhere.act })), "unknown");
  const set = (act: unknown) =>
    w.db
      .prepare("UPDATE team_coordination_requests SET state = 'answered', answer = 'Moved.', answered_by = ?, answer_act = ?, settled_at = ? WHERE id = ?")
      .run(coordinator, act as number, w.time.now, asked.asked as string);
  assert.throws(() => set(earlier.act), /No authority allows this answer now/, "storage refuses the earlier revision's act");
  assert.throws(() => set(elsewhere.act), /No authority allows this answer now/, "and the act about other work");
  // Its last act is for this request. The cap is used, and the answer that says so is still given.
  const mine = await move(b, a);
  assert.equal(mine.ok, true);
  assert.equal(refusedAs(await move(b, a)), "acts-used");
  assert.deepEqual([w.coordination.view(w.project).stands, w.coordination.view(w.project).why], [false, "acts-used"]);
  const answer = await w.act("answer", { asked: asked.asked, words: "One turn moved from Mobile. I have no act left.", did: mine.act });
  assert.deepEqual([answer.ok, answer.state], [true, "answered"]);
  // With no act left the coordinator can do nothing more for a leader, so a new request is the owner's to hear.
  assert.equal(refusedAs(await w.ask("alpha:l1", a.run)), "no-coordinator");
  assert.equal(w.count("SELECT count(*) AS n FROM team_coordination_acts WHERE project = ?", w.project), 3, "three moves, and no answer among the acts");
});

test("a request lapses with the authority it was made under, and a later authority or coordinator begins with none", async () => {
  const { w, a, b } = await three();
  const open = (run: { id: string }) => w.count("SELECT count(*) AS n FROM team_coordination_requests WHERE run = ? AND state = 'open'", run.id);
  const state = (asked: unknown) => w.coordination.view(w.project).requests.find((r) => r.id === asked)?.state;
  // A later revision, also one with the same coordinator, scope and power: what was asked under the earlier one is
  // over in the statement that writes it, and nobody answers it.
  for (let i = 0; i < 3; i++) await w.ask("alpha:l1", a.run, { kind: "decision" });
  const old = await w.ask("alpha:l2", b.run);
  w.grant([a.scope, b.scope], { attention: {}, turns: {} });
  assert.deepEqual([open(a.run), open(b.run), state(old.asked)], [0, 0, "lapsed"]);
  assert.equal(refusedAs(await w.act("answer", { asked: old.asked, words: "Yes." })), "stale");
  assert.deepEqual(((await w.reading()) as { requests: unknown[] }).requests, []);
  // The earlier three take no place under the new authority.
  const again = await w.ask("alpha:l1", a.run);
  assert.equal(again.ok, true);
  // The owner withdraws it.
  w.coordination.withdraw(w.project, w.coordination.view(w.project).version);
  assert.equal(state(again.asked), "lapsed");
  // Its time passes: nobody's statement, so the engine's pass lapses it, and so does the next request before it counts.
  w.grant([a.scope, b.scope], { attention: {} }, { minutes: 5 });
  const timed = await w.ask("alpha:l1", a.run);
  w.time.now += 6 * 60_000;
  assert.equal(state(timed.asked), "open");
  assert.equal(refusedAs(await w.act("answer", { asked: timed.asked, words: "Yes." })), "no-authority");
  assert.equal(w.attention.sweep(), 1);
  assert.equal(state(timed.asked), "lapsed");
  assert.equal(w.attention.sweep(), 0);
  // The coordinator is removed and another appointed with the same terms: it reads nothing of the one before.
  w.grant([a.scope, b.scope], { attention: {} });
  const before = await w.ask("alpha:l2", b.run);
  w.claims.removeDesignation(w.coordination.view(w.project).coordinator!.designation);
  assert.equal(state(before.asked), "lapsed");
  await w.appoint("beta:spare");
  w.grant([a.scope, b.scope], { attention: {} });
  assert.deepEqual(((await w.reading("beta:spare")) as { requests: unknown[] }).requests, []);
  assert.equal(refusedAs(await w.act("answer", { asked: before.asked, words: "Yes." }, "beta:spare")), "stale");
  const fresh = await w.ask("alpha:l2", b.run);
  assert.equal((await w.act("answer", { asked: fresh.asked, words: "Yes, drop it." }, "beta:spare")).state, "answered");
  // The leader reads each of its requests as it ended.
  const status = (await w.status("alpha:l2", b.run)).asking as { requests: Array<{ asked: string; state: string }> };
  assert.deepEqual(
    status.requests.map((r) => [r.asked, r.state]).sort(),
    [
      [before.asked, "lapsed"],
      [fresh.asked, "answered"],
      [old.asked, "lapsed"],
    ].sort(),
  );
});

test("a request lapses with its run, a new leader of the run reads and withdraws what the one before asked, and a restart keeps all of it", async (t) => {
  const dir = join(root, `restart-${++made}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "ledger.db");
  const { w, a, b } = await three(undefined, coordinationWorld(dir, { file }));
  t.after(() => w.db.close());
  const first = await w.ask("alpha:l1", a.run, { request: "kept" });
  const other = await w.ask("alpha:l2", b.run);
  // The owner names another leader for the workstream: the request stays with the run.
  await w.lead(a.scope, "beta:l4");
  const led = w.runs.run(a.run.id)!;
  assert.equal(refusedAs(await w.takeBack("alpha:l1", a.run, first.asked)), "not-leading", "the leader it replaced leads nothing");
  const status = (await w.status("beta:l4", led)).asking as { requests: Array<Record<string, unknown>> };
  assert.deepEqual(status.requests, [{ asked: first.asked, kind: "turns", state: "open" }]);
  // The same id and words from the run's next leader is its own request, not the one before's: it gets no answer
  // meant for another asker.
  assert.equal(refusedAs(await w.ask("beta:l4", led, { request: "kept" })), "request-reused");
  // The engine stops and starts on the same ledger: a request made before answers the same after.
  const again = coordinationWorld(dir, { file });
  t.after(() => again.db.close());
  assert.deepEqual(
    again.coordination
      .view(again.project)
      .requests.map((r) => [r.id, r.state])
      .sort(),
    [
      [first.asked, "open"],
      [other.asked, "open"],
    ].sort(),
  );
  // The run ends: what its leader asked lapses in the statement that ends it, and nobody answers it afterwards.
  w.runs.stop(b.run.id);
  assert.deepEqual(
    w.coordination
      .view(w.project)
      .requests.map((r) => [r.id, r.state])
      .sort(),
    [
      [first.asked, "open"],
      [other.asked, "lapsed"],
    ].sort(),
  );
  assert.equal(refusedAs(await w.act("answer", { asked: other.asked, words: "Too late." })), "stale");
  assert.equal(refusedAs(await w.ask("alpha:l2", b.run)), "not-leading", "an ended run has no leader to ask for it");
  assert.equal((await w.takeBack("beta:l4", led, first.asked)).state, "withdrawn");
  assert.ok(ROLE.lead);
});
