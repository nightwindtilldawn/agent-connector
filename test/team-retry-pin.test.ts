// "Send again" from the Team page goes only to who the message was written to, as it was written to it
// (ADR 0012, "At delivery": drafts, retries and queued messages carry the form they were written with). The record of
// what was sent keeps that form whole (web/src/team-sent.ts), through a refusal and through a reload of the page, and
// `sendAgain` compares it with what stands now (web/src/team-room.ts). What no longer matches is never sent anew from
// here: the owner edits the message and picks the recipient. A record that doesn't say what it was written to (an
// earlier version's) never matches.
import assert from "node:assert/strict";
import { test } from "node:test";
import { address, keptFor, type TeamView } from "../web/src/team-address.ts";
import type { TeamPageData, TeamTarget } from "../web/src/team-contract.ts";
import { putBack } from "../web/src/team-place.ts";
import { receiptOf } from "../web/src/team-receipt.ts";
import {
  type Again,
  againAs,
  type Direct,
  type Leading,
  outgoing,
  readSent,
  roster,
  SENT_KEY,
  type SentMessage,
  sendAgain,
  sentNote,
} from "../web/src/team-room.ts";
import { teamSample } from "../web/src/team-sample.ts";
import { sentStore } from "../web/src/team-sent.ts";

const LEAD = "claude:sample-lead";
const AUTH = "codex:sample-auth";
const agentName = (agent: string) => (agent === "codex" ? "Codex" : "Claude Code");
const stamp = (n: number) => String(n).repeat(64).slice(0, 64);
const base = teamSample("run");
const run: TeamPageData = {
  ...base,
  recipients: [LEAD, AUTH].map((session, i) => ({ session, agent: session.split(":")[0], title: null, roles: [], stamp: stamp(i + 1) })),
};
const p = run.project;
const to = (data: TeamPageData, view: TeamView) => address(data, roster(data), view, undefined, "current", agentName).to;

function storage(start: Record<string, string> = {}) {
  const kept = new Map(Object.entries(start));
  return { kept, getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
}
/** A page over one browser's storage, whose engine answers every message as `answer` says. `asked`: what went to it. */
function pageOver(browser: ReturnType<typeof storage>, answer: () => Promise<{ id: string }>) {
  const asked: Array<{ session: string; text: string; leading: Leading; direct?: Direct }> = [];
  const store = sentStore({
    storage: () => browser,
    reply: (session, text, leading, direct) => {
      asked.push({ session, text, leading, ...(direct && { direct }) });
      return answer();
    },
    status: async () => ({ state: "waiting" }),
    now: () => 1000,
    after: () => () => {},
  });
  return { store, asked };
}
/** The engine's refusal of a message whose session doesn't lead as the page said: a 409 with its code. */
const refuses = () =>
  Promise.reject(Object.assign(new Error("That session no longer leads this project's team. Nothing was sent."), { status: 409, code: "not-leading" }));
const why = (again: Again) => ("why" in again ? again.why : "");

test("a failed message to the leader keeps the run and the designation it was written with, through a reload, and is sent again only while both stand", async () => {
  const browser = storage();
  const first = pageOver(browser, refuses);
  const written = outgoing(to(run, { kind: "all" }), "Hold the release.")!;
  const asLeader = { project: p, run: "run-sample", designation: base.leader!.designation };
  assert.deepEqual(written.leading, asLeader);
  assert.equal(await first.store.send(p, written), false);
  assert.deepEqual(first.asked, [{ session: LEAD, text: "Hold the release.", leading: asLeader }]);
  // The record has what the message said of itself, whole.
  const failed = first.store.read(p)[0];
  assert.deepEqual([failed.state, failed.leading, failed.target, failed.direct], ["failed", asLeader, undefined, undefined]);
  assert.deepEqual([failed.role, failed.place, failed.from], ["Leader", "Whole project", "Team chat"]);

  // The page is loaded again: another window's store over the same browser reads the same.
  const again = pageOver(browser, async () => ({ id: "reply-1" }));
  const m = again.store.read(p)[0];
  assert.deepEqual(m, failed);
  assert.deepEqual(readSent(browser, p)[0].leading, asLeader);

  // Nothing changed: it goes again, to that session, with the form it was written with.
  const drawn = sendAgain(run, m);
  assert.ok(drawn.session === LEAD && /^Send again to /.test(drawn.label));
  assert.deepEqual([drawn.confirm, drawn.leading, drawn.direct], [null, asLeader, undefined]);
  const go = againAs(drawn, sendAgain(run, m), m)!;
  assert.deepEqual([go.session, go.text, go.leading, go.direct], [LEAD, "Hold the release.", asLeader, undefined]);

  // The same session was replaced and appointed again: it leads under another designation.
  const reappointed = { ...run, leader: { ...run.leader!, designation: "designation-again" } };
  // Another run is open with the same leader, the run ended, or none had begun when it was written.
  const otherRun = { ...run, run: { ...run.run!, id: "run-next" } };
  const ended = { ...run, run: { ...run.run!, state: "ended" as const } };
  for (const [what, data, says] of [
    ["appointed again", reappointed, /was appointed again since you wrote this\. Edit the message and confirm the recipient/],
    ["another run", otherRun, /The run changed since you wrote this\. Edit the message and confirm the recipient/],
    ["the run ended", ended, /The run changed since you wrote this/],
  ] as const) {
    const now = sendAgain(data, m);
    assert.equal(now.session, null, `${what}: nothing is offered`);
    assert.match(why(now), says, what);
    // A button drawn before the change, released after it, sends nothing: never the tuple that stands now.
    assert.equal(againAs(drawn, now, m), null, what);
    // And what is drawn after the change offers nothing to press.
    assert.equal(againAs(now, now, m), null, what);
    // The owner edits it instead: its words come back held to the leader as it was, until they pick the recipient.
    const back = putBack(
      p,
      m,
      () => undefined,
      () => true,
    );
    assert.ok("to" in back, what);
    const held = address(data, roster(data), { kind: "all" }, keptFor(back.text, back.to), "current", agentName).to;
    assert.deepEqual([held.session, held.held?.choose, outgoing(held, back.text)], [LEAD, true, null], what);
  }
  assert.equal(again.asked.length, 0, "nothing went to the engine for any of it");

  // A record kept before the page recorded this (no `leading`, no `target`, no `direct`) is never taken to match.
  const all = JSON.parse(browser.kept.get(SENT_KEY)!);
  const { leading: _, ...earlier } = all[p][0];
  browser.kept.set(SENT_KEY, JSON.stringify({ [p]: [earlier] }));
  const old = pageOver(browser, async () => ({ id: "reply-2" })).store.read(p)[0];
  assert.deepEqual([old.text, old.leading], ["Hold the release.", undefined], "it is read, with its words");
  assert.equal(sendAgain(run, old).session, null);
  assert.match(why(sendAgain(run, old)), /wasn't recorded\. Edit the message and confirm the recipient before sending\./);
  assert.equal(againAs(drawn, sendAgain(run, old), old), null);
  // So is one whose `leading` isn't one: the record keeps its words and loses that.
  for (const bad of ["x", 7, null, {}, { project: p }, { project: p, run: 3 }, { project: p, run: null, designation: 9 }]) {
    browser.kept.set(SENT_KEY, JSON.stringify({ [p]: [{ ...earlier, leading: bad }] }));
    const read = readSent(browser, p);
    assert.deepEqual([read.length, read[0].text, read[0].leading], [1, "Hold the release.", undefined], JSON.stringify(bad));
    assert.equal(sendAgain(run, read[0]).session, null, JSON.stringify(bad));
  }
  // Written outside a run, and none is open now: that is the same, and it goes again.
  const none = { ...run, run: null } as TeamPageData;
  const outside = { project: p, run: null, designation: base.leader!.designation };
  assert.deepEqual(sendAgain(none, { ...old, leading: outside }).session, LEAD);
  assert.equal(sendAgain(run, { ...old, leading: outside }).session, null, "a run began since");
});

test("a message sent again keeps what it was written with, and a session written to as itself or a workstream's leader is recorded whole too", async () => {
  // Sent again, the new record carries the same form: a second refusal leaves a record that is still held to it.
  const browser = storage();
  const { store, asked } = pageOver(browser, refuses);
  const written = outgoing(to(run, { kind: "all" }), "Hold the release.")!;
  await store.send(p, written);
  const m = store.read(p)[0];
  const drawn = sendAgain(run, m);
  const go = againAs(drawn, sendAgain(run, m), m)!;
  store.dismiss(p, m.id);
  await store.send(p, go);
  assert.deepEqual(asked[1], asked[0], "the same request");
  const second = store.read(p);
  assert.deepEqual([second.length, second[0].leading, second[0].role, second[0].from], [1, written.leading, "Leader", "Team chat"]);

  // A session as itself: the engine's stamp for it, and nothing about a leader.
  const direct = outgoing(to(run, { kind: "session", stream: null, session: AUTH }), "Check the token refresh.")!;
  await store.send(p, direct);
  const own = store.read(p).find((x) => x.session === AUTH)!;
  assert.deepEqual([own.direct, own.leading, own.target], [{ project: p, stamp: stamp(2) }, undefined, undefined]);
  assert.deepEqual(asked.at(-1), { session: AUTH, text: "Check the token refresh.", leading: direct.leading, direct: { project: p, stamp: stamp(2) } });
  assert.equal(sendAgain(run, own).session, AUTH);

  // A workstream's leader: the whole target, and it is read back as it was written.
  const target: TeamTarget = { project: p, scope: "ws-login", run: "run-login", designation: "d-login", session: LEAD, epoch: 7 };
  await store.send(p, { session: LEAD, text: "For login.", leading: target, stream: "ws-login" });
  const scoped = pageOver(browser, refuses)
    .store.read(p)
    .find((x) => x.text === "For login.")!;
  assert.deepEqual([scoped.target, scoped.leading, scoped.stream], [target, undefined, "ws-login"]);
});

test("what is said of a message names who it waits for and where it went: a session written to as itself is no leader, and its conversation no workstream's", () => {
  const direct: SentMessage = {
    id: "d-1",
    session: AUTH,
    text: "t",
    at: 1,
    state: "waiting",
    direct: { project: p, stamp: stamp(2) },
    stream: "w1",
    role: "Reviewer",
    place: "Checkout",
  };
  const led: SentMessage = { id: "d-2", session: LEAD, text: "t", at: 1, state: "waiting", leading: { project: p, run: null } };
  assert.equal(sentNote(direct), "Sent. Waiting for the session to pick it up…");
  assert.equal(sentNote(led), "Sent. Waiting for the leader to pick it up…");
  assert.equal(sentNote({ ...direct, state: "failed", reason: "Refused." }), "Not sent: Refused.");
  const stream = (id: string) => ({ w1: "Checkout" })[id] ?? id;
  assert.equal(receiptOf(direct, stream).where, "None. It went into the session's own conversation, sent from Checkout.");
  assert.equal(receiptOf({ ...direct, stream: undefined }, stream).where, "None. It went into the session's own conversation.");
  assert.equal(receiptOf({ ...led, stream: "w1" }, stream).where, "Checkout");
  assert.equal(receiptOf(led, stream).where, "None. It was written to the whole team's conversation.");
  // The recipient's part and place as the row named them when it was sent, where the record has them.
  assert.deepEqual(
    [receiptOf(direct, stream).part, receiptOf(led, stream).part, receiptOf({ ...led, role: "Leader" }, stream).part],
    ["Reviewer · Checkout", null, "Leader"],
  );
});
