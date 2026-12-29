// What the first independent review of the Team room found (docs/team.md, "The Team room"), each as it was reproduced
// there, so none of it comes back: whose words a line is and whether a message arrived (B1), a send that outlives the
// composer (B2), who a message goes to (B3), telling two sessions apart and a menu that fits a narrow window (B4), a
// session's part in what it sent before it led (B5), what a folded update still says (B6), and who is in the team by
// the engine's word (B7). The rules are in web/src/team-room.ts and web/src/team-sent.ts; what is drawn of B3 and B6
// is in test/team-page-render.test.ts, and who led between runs (B5) is in test/team-requests.test.ts, against the
// engine itself.
//
// What is new since that review is loaded where it is used, so a test fails for what it says and not for a name.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { TeamEntry, TeamPageData, TeamSession } from "../web/src/team-contract.ts";
import { feed, leaderOptions, NO_FILTER, partIn, readSent, roster, type SentMessage, sentNote } from "../web/src/team-room.ts";
import { teamSample } from "../web/src/team-sample.ts";
import { pressStep } from "../web/src/ui/press-state.ts";

const LEAD = "claude:sample-lead";
/** A message as the room sends it: to a session, as the leader of project p1 outside a run. */
const written = (session: string, text: string) => ({ session, text, leading: { project: "p1", run: null } });
const AUTH = "codex:sample-auth";
const DOCS = "claude:sample-docs";

const source = (path: string) => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");
function storage(start: Record<string, string> = {}) {
  const kept = new Map(Object.entries(start));
  return { kept, getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
}
const withLines = (lines: TeamEntry[], data = teamSample("run")): TeamPageData => ({
  ...data,
  conversation: [...data.conversation, ...lines].sort((a, b) => a.at - b.at),
});
const session = (key: string, agentName: string, title: string, more: Partial<TeamSession> = {}): TeamSession => ({
  session: key,
  agent: key.split(":")[0],
  agentName,
  title,
  open: true,
  working: false,
  trust: null,
  ...more,
});

test("B1: a message that was refused, wasn't sent or still waits is never taken for the same words written earlier, and is never shown as delivered", () => {
  const data = teamSample("run");
  const end = data.conversation.at(-1)!.at;
  // "Please go ahead" stands in the leader's conversation. A minute later the owner writes the same words here.
  const earlier = withLines([{ kind: "to-leader", id: "w0", at: end + 60_000, text: "Please go ahead", session: LEAD }]);
  const message = (state: string, more: Partial<SentMessage> = {}): SentMessage =>
    ({ id: "m1", session: LEAD, text: "Please go ahead", at: end + 120_000, state, ...more }) as SentMessage;
  const shown = (d: TeamPageData, m: SentMessage) =>
    feed(d, NO_FILTER, [m])
      .filter((i) => i.kind === "note" || (i.kind === "owner" && !i.goal))
      .map((i) => [i.kind, i.id, i.kind === "owner" ? i.sent?.state : null]);
  for (const m of [
    message("refused", { reason: "The session closed." }),
    // The same with other spaces between the words.
    message("refused", { text: " Please  go\nahead ", reason: "The session closed." }),
    message("sending"),
    message("waiting"),
    message("taken"),
    message("failed", { reason: "Agent Connector isn't reachable." }),
    message("unknown"),
  ])
    assert.deepEqual(
      shown(earlier, m),
      [
        // The earlier line is what it was: something written to the leader, which nothing says the owner wrote.
        ["note", "w0", null],
        // The owner's message stands as the engine left it, with what can be done about it.
        ["owner", "sent:m1", m.state],
      ],
      `${m.state}: ${JSON.stringify(m.text)}`,
    );
  // A refusal is shown as one, with the engine's reason.
  const refused = feed(earlier, NO_FILTER, [message("refused", { reason: "The session closed." })]).find((i) => i.id === "sent:m1");
  assert.ok(refused?.kind === "owner" && refused.sent && sentNote(refused.sent) === "Not delivered: The session closed.");

  // The words written there before the message was written aren't it either once the engine says it was delivered.
  assert.deepEqual(shown(earlier, message("started")), [
    ["note", "w0", null],
    ["owner", "sent:m1", "started"],
  ]);
  // A line that came after it, with its words, in its session, is it: once, and delivered by the engine's own word.
  const both = withLines([{ kind: "to-leader", id: "w1", at: end + 121_000, text: "Please go ahead", session: LEAD }], earlier);
  assert.deepEqual(shown(both, message("started")), [
    ["note", "w0", null],
    ["owner", "w1", "started"],
  ]);
  // Without the engine's word that it went in, the later line isn't the owner's yet, and a refused one never is.
  for (const state of ["refused", "sending", "waiting", "taken", "failed"])
    assert.deepEqual(
      shown(both, message(state)),
      [
        ["note", "w0", null],
        ["owner", "sent:m1", state],
        ["note", "w1", null],
      ],
      state,
    );
  // Another session's conversation is never searched for it.
  const elsewhere = withLines([{ kind: "to-leader", id: "w2", at: end + 121_000, text: "Please go ahead", session: DOCS }], earlier);
  assert.deepEqual(shown(elsewhere, message("started")).at(-1), ["note", "w2", null]);
});

test("B2: a send that outlives the composer is recorded all the same, and a record left as sending never keeps the composer from sending", async () => {
  const { sentStore } = await import("../web/src/team-sent.ts");
  const { followed, settled, undelivered, LOST_SENDING, LOST_DELIVERY } = await import("../web/src/team-room.ts");
  const kept = storage();
  let answer!: (reply: { id: string }) => void;
  let status: () => Promise<{ state: "waiting" | "taken" | "started" | "refused" }> = async () => ({ state: "waiting" });
  const deps = {
    storage: () => kept,
    reply: () => new Promise<{ id: string }>((done) => (answer = done)),
    status: () => status(),
    now: () => 5000,
  };
  const page = sentStore(deps);
  const busy = (store: typeof page) => store.read("p1").some((m) => m.state === "sending");

  // The composer is drawn and the owner sends. The reply is slow.
  let drawn = 0;
  const leave = page.subscribe(() => drawn++);
  const sending = page.send("p1", written(LEAD, "Hello"));
  assert.deepEqual([page.read("p1").map((m) => m.state), busy(page), drawn], [["sending"], true, 1]);
  // The owner goes to another page: the composer is taken away while the message is on its way.
  leave();
  answer({ id: "reply-1" });
  assert.equal(await sending, true);
  assert.equal(drawn, 1, "nothing is told to a composer that is gone");
  // The owner comes back to Team, for the same project. The record has the engine's answer, in the browser as well.
  assert.deepEqual(
    page.read("p1").map((m) => [m.id, m.state]),
    [["reply-1", "waiting"]],
  );
  assert.deepEqual(
    readSent(kept, "p1").map((m) => [m.id, m.state]),
    [["reply-1", "waiting"]],
  );
  assert.equal(busy(page), false, "the composer can send again");
  // It is followed again from there, however long it waits: only the engine's word ends that.
  assert.deepEqual(
    followed(page.read("p1")).map((m) => m.id),
    ["reply-1"],
  );
  status = async () => ({ state: "started" });
  assert.equal(await page.check("p1"), true);
  assert.equal(page.read("p1")[0].state, "started");

  // The page itself was closed or read again before the engine answered: nothing waits for that answer any more.
  const left = storage();
  left.kept.set("agent-connector.team-sent", JSON.stringify({ p1: [{ id: "local:1:1", session: LEAD, text: "Hello", at: 1000, state: "sending" }] }));
  const next = sentStore({ ...deps, storage: () => left });
  const [found] = next.read("p1");
  assert.deepEqual([found.state, found.reason, busy(next)], ["unknown", LOST_SENDING, false]);
  assert.ok(undelivered(found), "it can be sent again or taken back");
  assert.match(sentNote(found), /^Not known whether it was delivered: The page was left before Agent Connector answered/);
  // One that this page is sending now is still sending.
  assert.deepEqual(
    settled([{ id: "local:2:1", session: LEAD, text: "x", at: 1, state: "sending" }], new Set(["local:2:1"])).map((m) => m.state),
    ["sending"],
  );
  // And the new page sends: the old record doesn't stand in its way.
  const again = next.send("p1", written(LEAD, "Hello again"));
  answer({ id: "reply-2" });
  assert.equal(await again, true);
  assert.deepEqual(
    next.read("p1").map((m) => m.state),
    ["unknown", "waiting"],
  );

  // An engine that no longer knows a delivery says so, and that ends it. One missed check ends nothing.
  status = () => Promise.reject(new Error("fetch failed"));
  assert.equal(await next.check("p1"), false);
  assert.equal(next.read("p1")[1].state, "waiting");
  status = () => Promise.reject(Object.assign(new Error("/api/sessions/x/reply/reply-2: 404"), { status: 404 }));
  await next.check("p1");
  assert.deepEqual([next.read("p1")[1].state, next.read("p1")[1].reason], ["unknown", LOST_DELIVERY]);
  assert.deepEqual(followed(next.read("p1")), []);
  // A send the engine refuses is the owner's to send again, and never leaves the composer busy. A refusal is the
  // engine's own answer, with its status, as the app's delivery rejects with it (ApiWriteError in web/src/api.ts).
  const refusal = Object.assign(new Error("The session is closed."), { status: 409 });
  // One storage, as a browser has one: the record is read from it again at every step (the fifth review, B3).
  const empty = storage();
  const refusing = sentStore({ ...deps, storage: () => empty, reply: () => Promise.reject(refusal) });
  assert.equal(await refusing.send("p1", written(LEAD, "Hello")), false);
  assert.deepEqual([refusing.read("p1")[0].state, refusing.read("p1")[0].reason, busy(refusing)], ["failed", "The session is closed.", false]);

  // The composer reads the record and never holds it: what was sent can't be lost with a component.
  const composer = source("TeamComposer.tsx");
  assert.match(composer, /useSyncExternalStore\(\s*store\.subscribe/);
  assert.doesNotMatch(composer, /readSent|writeSent/);
});

test("B3: Send acts only for the recipient its press began with, and a message is sent again only to the session the button names", async () => {
  // The press began while the composer wrote to one leader. Before the release the page drew another.
  const began = pressStep(null, { type: "pointer" }, `send:${LEAD}`);
  assert.equal(pressStep(began.press, { type: "click", detail: 1 }, `send:${DOCS}`).acts, false, "nothing is sent to the leader that came under the press");
  assert.equal(pressStep(began.press, { type: "click", detail: 1 }, `send:${LEAD}`).acts, true);
  // The composer's own send button follows its press, as every button that acts for the owner does.
  const composer = source("ui/Composer.tsx");
  assert.doesNotMatch(composer, /<button\b/, "no button of its own beside the shared ones");
  assert.match(composer, /<IconButton\b[\s\S]*?subject=\{subject\}/);
  // Since the fifth review the subject is the message as it would leave, whole: also the project and the run.
  assert.match(source("TeamComposer.tsx"), /subject=\{sendOn\(to, draft\)\}/);

  const { sendAgain } = await import("../web/src/team-room.ts");
  const data = teamSample("run");
  // As the record of a sent message has it: with what the message said of itself when it was written.
  const failed = { session: LEAD, leading: { project: data.project, run: data.run!.id, designation: data.leader!.designation } };
  // While the session it was written to still leads as it did then, the button says where it goes.
  assert.deepEqual(sendAgain(data, failed), {
    session: LEAD,
    label: "Send again to Claude Code · Lead the login work",
    confirm: null,
    // As the leader of the run it was written in, under the designation it led by: the engine holds the message to that.
    leading: failed.leading,
  });
  // A record that doesn't say what it was written to is never taken to match (test/team-retry-pin.test.ts).
  assert.equal(sendAgain(data, { session: LEAD }).session, null);
  // Another session leads now: nothing is sent to the former leader, and nothing to the new one unseen.
  const changed = { ...data, leader: { ...data.leader!, session: DOCS } };
  const after = sendAgain(changed, failed);
  assert.equal(after.session, null);
  assert.ok(
    after.session === null &&
      after.why === "It was written to Claude Code · Lead the login work, which doesn't lead now. Edit it to send it to Claude Code · Docs and reviews.",
  );
  // Nobody leads, or the leader can't be written to: not offered either, with why.
  const none = sendAgain(teamSample("no-leader"), failed);
  assert.ok(none.session === null && /doesn't lead now\. Edit it to send it to whoever leads next\.$/.test(none.why));
  const closed = sendAgain(teamSample("leader-closed"), failed);
  assert.ok(closed.session === null && /is closed/.test(closed.why));
  // The page sends again through the same rule, asked at the moment of the press by how current the window says it
  // is. Since the fifth review that only ever refuses: what is sent is what the button that was pressed had drawn
  // (`againAs`), as what its session was written to then, and never something made anew at the release.
  assert.match(
    source("TeamPage.tsx"),
    /const go = againAs\(drawn, sendAgain\(data, m, room\.fresh\(\)\), m\);\s+if \(!go\) return;\s+mail\.dismiss\(m\.id\);\s+mail\.send\(go\);/,
  );
  // And the composer asks who it writes to at the moment of the press too, to refuse and for nothing else.
  assert.match(source("TeamComposer.tsx"), /const go = outgoingAs\(to, toNow\(\), draft\);/);
  assert.match(source("TeamPage.tsx"), /toNow=\{\(\) => addressedAt\(fresh === "stale" \? fresh : room\.fresh\(\)\)\.to\}/);
});

test("B4: two sessions with one title are told apart in the leader's menu, and a menu is moved until all of it is in the window", async () => {
  const base = teamSample("run");
  const [one, two] = ["codex:11112222-review", "codex:33334444-review"];
  const data: TeamPageData = {
    ...base,
    sessions: [...base.sessions, session(one, "Codex", "Review"), session(two, "Codex", "Review")],
    candidates: [...(base.candidates ?? []), one, two],
  };
  const options = leaderOptions(data).filter((o) => o.session === one || o.session === two);
  assert.deepEqual(
    options.map((o) => [o.help, o.action?.to]),
    [
      ["Available", "designate"],
      ["Available", "designate"],
    ],
  );
  assert.notEqual(options[0].name, options[1].name, "the owner can tell which session would be appointed");
  for (const o of options) assert.match(o.name, /^Codex · Review · \w+/);
  assert.ok(options[0].name.includes("1111") && options[1].name.includes("3333"));
  // Also where one of them has no part in the project yet, and is listed under the others.
  const apart: TeamPageData = {
    ...base,
    sessions: [...base.sessions, session(one, "Codex", "Review")],
    candidates: [...(base.candidates ?? []), one],
    others: [...base.others, session(two, "Codex", "Review")],
  };
  const names = leaderOptions(apart).map((o) => o.name);
  assert.equal(new Set(names).size, names.length, "no two rows read the same");
  // Everyone else is named as everywhere on the page.
  assert.equal(leaderOptions(data)[0].name, "Claude Code · Lead the login work");

  // The leader's menu in a 390-pixel window opened from 86 pixels left of it to 196. It is moved inside.
  const { shiftInto } = await import("../web/src/ui/fit.ts");
  assert.equal(shiftInto(-86, 196, 390), 94);
  assert.equal(-86 + shiftInto(-86, 196, 390), 8, "it begins at the margin");
  // Past the right edge it is moved back; inside, it stays; wider than the window, its beginning is what shows.
  assert.deepEqual([shiftInto(200, 420, 390), shiftInto(20, 300, 390), shiftInto(8, 382, 390), shiftInto(100, 600, 390)], [-38, 0, 0, -92]);
  assert.match(source("ui/overlay.tsx"), /shiftInto\(box\.left, box\.right, document\.documentElement\.clientWidth\)/);
});

test("B5: a session's part in what it sent is what it was then: choosing a reviewer to lead doesn't make its review the leader's", () => {
  const data = teamSample("run");
  const start = data.run!.startedAt;
  const review = { session: DOCS, did: "approved" as const, at: start + 1000 };
  const work = { session: DOCS, did: "progress" as const, at: start + 2000 };
  assert.deepEqual([partIn(data, review), partIn(data, work)], ["Reviewer", "Worker"]);
  // The owner makes the reviewer the leader. The run's record says from when.
  const handed = start + 5000;
  const led: TeamPageData = {
    ...data,
    leader: { ...data.leader!, session: DOCS },
    run: {
      ...data.run!,
      leaderSession: DOCS,
      leaders: [
        { designation: "designation-sample", session: LEAD, from: start, until: handed },
        { designation: "designation-docs", session: DOCS, from: handed, until: null },
      ],
    },
  };
  assert.deepEqual([partIn(led, review), partIn(led, work)], ["Reviewer", "Worker"], "what it sent before it led is as it was");
  // What it sends while it leads is the leader's, and what the earlier leader sent while it led stays the leader's.
  assert.equal(partIn(led, { session: DOCS, did: "progress", at: handed + 1 }), "Leader");
  assert.equal(partIn(led, { session: LEAD, did: "progress", at: start + 10 }), "Leader");
  assert.equal(partIn(led, { session: LEAD, did: "progress", at: handed + 1 }), "Worker");
  // A verdict is a reviewer's, whoever gave it.
  assert.equal(partIn(led, { session: DOCS, did: "changes-requested", at: handed + 1 }), "Reviewer");
  // Nothing of who led is kept by the browser any more: the engine's record is the only one.
  assert.doesNotMatch(source("team-room.ts"), /\bledStep\b|\bLedBefore\b/);
  assert.doesNotMatch(source("team-compose.ts"), /context\.led\b/);
});

test("B6: a folded update is still found by everything its session wrote", () => {
  const base = teamSample("run");
  const t = base.conversation.at(-1)!.at;
  const from = base.conversation.find((e) => e.kind === "update" && e.session === AUTH);
  assert.ok(from?.kind === "update");
  const progress = (id: string, at: number, original: string): TeamEntry => ({ ...from, id, at, did: "progress", summary: null, original, report: null });
  const data = withLines([
    progress("p1", t + 1, "Checked the reset mail.\nThe link is right.\nThe third line: the token expires too early."),
    progress("p2", t + 2, "Now on the token."),
  ]);
  const folded = feed(data).at(-1);
  assert.ok(folded?.kind === "update" && folded.id === "p2");
  assert.deepEqual(
    folded.earlier.map((e) => [e.id, e.original]),
    [["p1", "Checked the reset mail.\nThe link is right.\nThe third line: the token expires too early."]],
    "the earlier update is kept whole under the newer one",
  );
  // A search for words only the folded one has still finds the update they are under.
  const found = feed(data, { ...NO_FILTER, text: "expires too early" });
  assert.deepEqual(
    found.map((i) => i.id),
    ["p2"],
  );
});

test("B7: everyone the engine says is in the run is in the left column, also when closed: whoever was offered a task, and whoever reviews one", () => {
  const base = teamSample("run");
  const [offered, reviewing, unlisted] = ["codex:offered", "claude:reviewing", "grok:unlisted"];
  // A task of the Mobile app that waits and names nobody: the engine's one offer for it is out.
  const task = base.tasks.find((t) => t.id === "t-progress")!;
  assert.deepEqual([task.workstream, task.agent, task.holder, task.reviewer], ["ws-mobile", null, null, null]);
  const data: TeamPageData = {
    ...base,
    // Neither holds a role, is named by a task or holds one. Both are closed.
    sessions: [
      ...base.sessions,
      session(offered, "Codex", "Offered one", { open: false }),
      session(reviewing, "Claude Code", "Takes a review", { open: false }),
    ],
    run: { ...base.run!, sessions: { now: [...base.sessions.map((s) => s.session), offered, reviewing, unlisted], earlier: [] } },
    taskStates: {
      ...base.taskStates,
      [task.id]: { ...base.taskStates![task.id], phase: "offered", offer: { id: "offer-1", to: offered, state: "pending", reason: null, expiresAt: null } },
    },
  };
  const r = roster(data);
  const row = (key: string) => r.sessions.find((s) => s.session === key);
  assert.deepEqual(
    [offered, reviewing, unlisted].map((key) => [key, row(key)?.state, row(key)?.role, row(key)?.place.workstream ?? null]),
    [
      // The session an offer waits for is under the workstream of the task it was offered.
      [offered, "closed", "Offered a task", "ws-mobile"],
      [reviewing, "closed", "In this run", null],
      // One that no list of sessions has is in the run all the same.
      [unlisted, "unknown", "In this run", null],
    ],
  );
  // Each is in a group, so each can be filtered to and opened.
  const grouped = r.groups.flatMap((g) => g.sessions.map((s) => s.session));
  for (const key of [offered, reviewing, unlisted]) assert.ok(grouped.includes(key), key);
  assert.equal(new Set(grouped).size, grouped.length);
  // Once the run has ended, its list says nothing about who is in the team now.
  const ended = roster({ ...data, run: { ...data.run!, state: "ended", endedAt: 1 } });
  assert.ok(!ended.sessions.some((s) => s.session === offered));

  // An archived workstream that the run still has tasks in can still be filtered to, as on the page before.
  const archived = roster({
    ...base,
    workstreams: base.workstreams.map((w) => (w.id === "ws-mobile" || w.id === "ws-private" ? { ...w, archived: true } : w)),
  });
  assert.deepEqual(
    archived.workstreams.map((w) => [w.id, w.note]),
    [
      ["ws-login", "0 of 3 done, 2 in review"],
      ["ws-mobile", "0 of 3 done, 1 blocked, 1 in review, 1 changed after approval · archived"],
      ["ws-docs", "1 of 1 done"],
      // One with nothing of the run in it is left out once it is archived.
    ],
  );
});
