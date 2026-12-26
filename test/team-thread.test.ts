import assert from "node:assert/strict";
import { test } from "node:test";
import { activityLine, assignments, deliveryOf, lastSeen } from "../web/src/team-activity.ts";
import { messageKey, unsaved, usedDraft } from "../web/src/team-unsaved.ts";
import { leaderTalk, ledSince } from "../web/src/team-compose.ts";
import {
  againAs,
  feed,
  NO_FILTER,
  outgoingAs,
  placeOf,
  readRoom,
  readTo,
  recipient,
  roster,
  seenElsewhere,
  seenIn,
  sendAgain,
  sendOn,
  sentIn,
  type SentMessage,
  unsentIn,
  writeRoom,
} from "../web/src/team-room.ts";
import { teamSample } from "../web/src/team-sample.ts";
import { sentStore } from "../web/src/team-sent.ts";
import { threadIndex, threadMessage } from "../web/src/team-thread.ts";

const a = "ws-login",
  b = "ws-mobile";
const filter = (stream: string) => ({ ...NO_FILTER, stream });
const storage = () => {
  const map = new Map<string, string>();
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
};

test("without a run, matching words in different threads stay separate through delivery, reload and loss of local history", async () => {
  const data = teamSample("no-run");
  const { project } = data;
  const to = recipient(data);
  const session = to.session!;
  const store = storage();
  const delivered: string[] = [];
  const deps = {
    now: () => 1,
    storage: () => store,
    async reply(key: string, message: string, leading: typeof to.leading) {
      assert.equal(key, session);
      assert.deepEqual(leading, { project, run: null });
      delivered.push(message);
      return { id: "sent-" + delivered.length };
    },
    async status() {
      return { state: "started" as const };
    },
  };
  const mail = sentStore(deps);
  const text = "What remains?";
  for (const stream of [a, b]) {
    const dest = { ...to, stream };
    const send = outgoingAs(dest, dest, text)!;
    assert.ok(await mail.send(project, send));
    assert.equal(feed(data, filter(stream), mail.read(project)).length, 1);
  }
  assert.deepEqual(
    mail.read(project).map((m) => [m.stream, m.state]),
    [
      [a, "waiting"],
      [b, "waiting"],
    ],
  );
  assert.notEqual(delivered[0], delivered[1]);
  assert.ok(delivered.every((m) => !m.includes(project) && !m.includes(a) && !m.includes(b)));
  await mail.check(project);
  const sent = sentStore(deps).read(project);
  const threads = await threadIndex(data.workstreams);
  data.conversation = leaderTalk(
    [
      { role: "user", id: "first", text: delivered[1].replace("\n", "\r\n"), at: 2 },
      { role: "assistant", id: "b", text: "Mobile", at: 3 },
      { role: "user", id: "second", text: delivered[0], at: 4 },
      { role: "assistant", id: "a", text: "Login", at: 5 },
      { role: "user", id: "third", text, at: 6 },
      { role: "assistant", id: "all", text: "Project", at: 7 },
    ],
    session,
    0,
    null,
    threads,
  );
  for (const [stream, answer, id] of [
    [a, "Login", "sent-1"],
    [b, "Mobile", "sent-2"],
  ] as const) {
    const view = feed(data, filter(stream), sent);
    assert.deepEqual(
      view.map((i) => i.kind),
      ["owner", "said"],
    );
    assert.equal(view[0].kind === "owner" && view[0].sent?.id, id);
    assert.deepEqual(
      feed(data, filter(stream)).map((i) => "text" in i && i.text),
      [text, answer],
    );
    assert.deepEqual(feed(data, { ...filter(stream), text: "Project" }, sent), []);
  }
  assert.equal(feed(data, NO_FILTER, sent).length, 6);
  assert.deepEqual(feed(data, filter("ws-private"), sent), []);
  assert.equal(
    feed(data, filter(b), sent, 3).some((i) => i.kind === "unread"),
    false,
  );
  assert.equal(
    feed(data, filter(a), sent, 3).some((i) => i.kind === "unread"),
    true,
  );
});

test("a new user turn ends routing, including peer messages, and labels from outside the project don't route", async () => {
  const data = teamSample("no-run");
  const threads = await threadIndex(data.workstreams);
  data.conversation = leaderTalk(
    [
      { role: "user", id: "a", at: 1, text: await threadMessage(a, "question") },
      { role: "assistant", id: "reply", at: 2, text: "answer" },
      { role: "user", id: "peer", at: 3, text: "[Agent Connector · automated]" },
      { role: "assistant", id: "other", at: 4, text: "unrelated" },
      { role: "user", id: "unknown", at: 5, text: await threadMessage("elsewhere", "other project") },
      { role: "assistant", id: "unknown-answer", at: 6, text: "unrelated too" },
    ],
    "s",
    0,
    null,
    threads,
  );
  assert.deepEqual(
    feed(data, filter(a)).map((i) => "text" in i && i.text),
    ["question", "answer"],
  );
  assert.deepEqual(feed(data, filter(b)), []);
  assert.equal(feed(data).length, 5);
});

test("a press can't cross threads, and a failed send is retried in its original thread", () => {
  const data = teamSample("no-run");
  const dest = { ...recipient(data), stream: a },
    changed = { ...dest, stream: b };
  assert.notEqual(sendOn(dest, "go"), sendOn(changed, "go"));
  assert.equal(outgoingAs(dest, changed, "go"), null);
  const m = { ...outgoingAs(dest, dest, "go")!, id: "m", at: 1, state: "failed" as const };
  const again = sendAgain(data, m);
  assert.equal(againAs(again, again, m)?.stream, a);
  assert.equal(feed(data, filter(a), [m]).length, 1);
  assert.deepEqual(feed(data, filter(b), [m]), []);
});

test("project and thread read positions advance independently across windows", () => {
  const store = storage();
  const local = readTo(readTo(readRoom(store), "p", 70), "p", 40, a);
  const other = readTo(readTo(readRoom(store), "p", 30, a), "p", 50, b);
  writeRoom(store, other);
  const place = placeOf(seenElsewhere(local, readRoom(store)), "p");
  assert.deepEqual([seenIn(place, null), seenIn(place, a), seenIn(place, b), seenIn(place, "empty")], [70, 40, 50, 0]);
});

test("a reply and queued send in one thread do not change delivery or assignment hints in another", () => {
  const data = teamSample("no-run");
  const session = data.leader!.session;
  const sent = { id: "a", session, stream: a, state: "started" as const, text: "Same words", at: 1 };
  const queued = { ...sent, id: "b", stream: b, state: "taken" as const, at: 4 };
  const all = [sent, queued];
  const messages = (stream: string | null) => sentIn(all, stream, null);
  const lines = [
    { id: "q", at: 2, role: "user" as const, text: sent.text },
    { id: "r", at: 3, role: "assistant" as const, text: "Reply" },
  ];
  data.seen = lastSeen(lines, session);
  data.conversation = [
    { id: `talk:${session}:q`, at: 2, kind: "to-leader", session, workstream: a, text: sent.text },
    { id: "r", at: 3, kind: "leader-said", session, workstream: a, text: "Reply" },
  ];
  assert.equal(deliveryOf(data, sent, true), null);
  for (const stream of [b, undefined]) assert.match(deliveryOf(data, { ...sent, stream }, true)!.text, /No reply visible/);
  const activity = (stream: string) => activityLine(data, messages(stream), 6)!;
  assert.deepEqual(activity(a).seen, activity(b).seen);
  assert.match(activity(a).about, /^Since your message/);
  assert.match(activity(b).about, /^Not tied to your message/);
  assert.deepEqual(messages(null), all);
  assert.deepEqual(sentIn(all, null, "different-session"), []);
  assert.equal(assignments(data, messages(a)).says, "No Team assignments for this message");
  assert.equal(assignments(data, messages("empty")).says, "No Team assignments");
  assert.deepEqual(assignments(data, messages(b)).open, []);
});

test("starting a project run clears only the source draft, even with identical drafts or later edits", () => {
  const key = (stream: string | null) => messageKey("draft-test", stream);
  const from = { kind: "draft" as const, text: "goal", draftStream: a };
  for (const stream of [a, b, null]) unsaved.set(key(stream), "goal");
  usedDraft("draft-test", "edited goal", from);
  assert.equal(unsaved.get(key(a)), "goal");
  unsaved.set(key(a), "new draft");
  usedDraft("draft-test", "goal", from);
  assert.equal(unsaved.get(key(a)), "new draft");
  unsaved.set(key(a), " goal ");
  usedDraft("draft-test", "goal", from);
  assert.equal(unsaved.get(key(a)), undefined);
  for (const stream of [b, null]) {
    assert.equal(unsaved.get(key(stream)), "goal");
    unsaved.set(key(stream), undefined);
  }
});

test("the leader's work for a message of another conversation is said to be that, and never not to be the owner's", () => {
  const data = teamSample("no-run");
  const session = data.leader!.session;
  const name = (id: string) => data.workstreams.find((w) => w.id === id)!.name;
  const on = (stream: string | undefined) => {
    const m = { id: "m", session, state: "started" as const, text: "Same words", at: 1, ...(stream && { stream }) };
    data.seen = lastSeen([{ id: "q", at: 2, role: "user" as const, text: m.text }], session);
    data.conversation = [{ id: `talk:${session}:q`, at: 2, kind: "to-leader", session, text: m.text, ...(stream && { workstream: stream }) }];
    return (shown: string | null, only: string | null = null, more: SentMessage[] = []) =>
      activityLine(data, sentIn([m, ...more], shown, only), 6, true, shown, [m, ...more])!.about;
  };
  const waits = { id: "w", session, stream: b, state: "taken" as const, text: "Later", at: 3 };
  const inA = on(a);
  assert.match(inA(a), /^Since your message from [^a-z]+ reached it$/);
  // The same in a few words, for the strip of one line.
  const brief = (shown: string | null) =>
    activityLine(data, sentIn([{ ...waits, state: "started" }], shown, null), 6, true, shown, [
      { id: "m", session, state: "started", text: "Same words", at: 1, stream: a },
    ])!.brief;
  assert.match(brief(a), /^Since your message from [^a-z]+$/);
  assert.equal(brief(b), `Since your message in ${name(a)}`);
  for (const about of [inA(b), inA(null), inA(null, "another session")])
    assert.ok(about.startsWith("Since your message from") && about.endsWith(` in ${name(a)} reached it`), about);
  // One that waits in the conversation that is shown comes first there, and changes nothing in the others.
  assert.match(inA(b, null, [waits]), /^Not tied to your message/);
  assert.match(inA(a, null, [waits]), /^Since your message from [^a-z]+ reached it$/);
  const inAll = on(undefined);
  assert.match(inAll(null), /^Since your message from [^a-z]+ reached it$/);
  assert.match(inAll(a), / in All workstreams reached it$/);
  // Something nobody sent from the room is still nobody's message.
  data.conversation = [{ id: `talk:${session}:q`, at: 2, kind: "to-leader", session, text: "Something else" }];
  assert.equal(activityLine(data, [], 6, true, b, [waits])!.about, "Session activity, not tied to a message of yours");
});

test("a turn that goes on across the start or the end of a run still answers the message it began with", async () => {
  const data = teamSample("no-run");
  const threads = await threadIndex(data.workstreams);
  const items = [
    { role: "user" as const, id: "q", at: 10, text: await threadMessage(a, "Review my checkout.") },
    { role: "assistant" as const, id: "early", at: 20, text: "Let me look." },
    { role: "assistant" as const, id: "r", at: 60, text: "It is fine." },
    { role: "user" as const, id: "next", at: 70, text: "And the rest?" },
    { role: "assistant" as const, id: "rest", at: 80, text: "That too." },
  ];
  const said = (since: number, until: number | null, led?: number) =>
    leaderTalk(items, "s", since, until, threads, led).map((e) => [e.kind, "text" in e && e.text, "workstream" in e ? e.workstream : undefined]);
  // The run began at 50, while the same leader was on the message: the message stays before it, its answer keeps its thread.
  assert.deepEqual(said(50, null, 0), [
    ["leader-said", "It is fine.", a],
    ["to-leader", "And the rest?", undefined],
    ["leader-said", "That too.", undefined],
  ]);
  // Another led between, so what was asked before isn't this leader's to answer.
  assert.deepEqual(said(50, null, 30)[0], ["leader-said", "It is fine.", undefined]);
  assert.deepEqual(said(50, null)[0], ["leader-said", "It is fine.", undefined]);
  // Another user line before the start ends the thread there as well, also one that Agent Connector wrote or that has no text.
  for (const text of ["Something else", "[Agent Connector · automated]", ""]) {
    const between = [...items.slice(0, 2), { role: "user" as const, id: "x", at: 40, text }, ...items.slice(2)];
    assert.equal(
      leaderTalk(between, "s", 50, null, threads, 0).find((e) => e.id === "talk:s:r" && "workstream" in e),
      undefined,
      text,
    );
  }
});

test("a session has led since the last other leader, by the run's record during a run and the project's designation outside it", () => {
  const span = (session: string, from: number, until: number | null) => ({ designation: `${session}${from}`, session, from, until });
  const led = (session: string | null, from: number, until: number | null) => ({ session, from, until });
  const never = Number.NEGATIVE_INFINITY;
  // The project's leader starts a run it leads itself: nobody came between.
  const one = { startedAt: 50, endedAt: null, leaders: [led("s", 50, null)] };
  assert.equal(ledSince([span("s", 0, null)], [one], "s", 50), never);
  // Appointed again, with a moment in between: still the same leader.
  assert.equal(ledSince([span("s", 0, 20), span("s", 21, null)], [one], "s", 50), never);
  // Another led the project before, until this session was appointed.
  assert.equal(ledSince([span("o", 0, 30), span("s", 30, null)], [one], "s", 50), 30);
  // The run was given to this session, and the project had another leader until it began.
  assert.equal(ledSince([span("o", 0, null)], [one], "s", 50), 50);
  // Another led a part of this run, or an earlier one; a run that kept no record was led by somebody unknown.
  assert.equal(ledSince([span("s", 0, null)], [{ startedAt: 50, endedAt: null, leaders: [led("o", 50, 60), led("s", 60, null)] }], "s", 60), 60);
  assert.equal(ledSince([span("s", 0, null)], [{ startedAt: 10, endedAt: 25, leaders: [led("o", 10, null)] }, one], "s", 50), 25);
  assert.equal(ledSince([span("s", 0, null)], [{ startedAt: 10, endedAt: 25 }, one], "s", 50), 25);
  // During the run the project's own designation leads nothing, so it isn't somebody who came between.
  assert.equal(ledSince([span("s", 0, 30), span("o", 55, null)], [{ ...one, endedAt: 90 }], "s", 90), never);
});

test("an answer to the message before isn't an answer to one that waited behind it", () => {
  const data = teamSample("no-run");
  const session = data.leader!.session;
  const m = { id: "q2", session, stream: a, state: "started" as const, text: "And the second?", at: 3 };
  const line = (id: string, at: number, text: string) => ({ id, at, kind: "to-leader" as const, session, workstream: a, text });
  const reply = (id: string, at: number) => ({ id, at, kind: "leader-said" as const, session, workstream: a, text: "Reply" });
  // Written while the first was worked on, and in the log only after that one's answer.
  data.conversation = [line("l1", 1, "The first"), reply("r1", 4), line("l2", 5, m.text)];
  const item = feed(data, filter(a), [m]).find((i) => i.kind === "owner" && i.sent?.id === "q2")!;
  assert.equal(deliveryOf(data, m, true, item.id)?.text, "Delivered. No reply visible here yet.");
  data.conversation = [...data.conversation, reply("r2", 6)];
  assert.equal(deliveryOf(data, m, true, item.id), null);
});

test("an archived workstream stays within reach while it holds words of the owner's that weren't sent", () => {
  const base = teamSample("no-run");
  const data = { ...base, tasks: [], workstreams: base.workstreams.map((w) => (w.id === a ? { ...w, archived: true } : w)) };
  const listed = (drafts: Record<string, string>, sent: SentMessage[] = []) =>
    roster(
      data,
      unsentIn(data, (stream) => drafts[stream], sent),
    ).workstreams.some((w) => w.id === a);
  assert.equal(listed({}), false);
  assert.equal(listed({ [a]: "  " }), false);
  assert.equal(listed({ [b]: "elsewhere" }), false);
  assert.equal(listed({ [a]: "Half a sentence" }), true);
  const m = { id: "m", session: base.leader!.session, stream: a, text: "Refund", at: 1 };
  for (const state of ["failed", "refused", "unknown"] as const) assert.equal(listed({}, [{ ...m, state }]), true, state);
  for (const state of ["sending", "waiting", "taken", "started"] as const) assert.equal(listed({}, [{ ...m, state }]), false, state);
  assert.equal(listed({}, [{ ...m, stream: b, state: "failed" }]), false);
});
