import assert from "node:assert/strict";
import { test } from "node:test";
import { activityLine, assignments, deliveryOf, lastSeen } from "../web/src/team-activity.ts";
import { messageKey, unsaved, usedDraft } from "../web/src/team-unsaved.ts";
import { leaderTalk } from "../web/src/team-compose.ts";
import {
  againAs,
  feed,
  NO_FILTER,
  outgoingAs,
  placeOf,
  readRoom,
  readTo,
  recipient,
  seenElsewhere,
  seenIn,
  sendAgain,
  sendOn,
  sentIn,
  type SentMessage,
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
  const inA = on(a);
  assert.match(inA(a), /^Since your message from [^a-z]+ reached it$/);
  for (const about of [inA(b), inA(null), inA(null, "another session")])
    assert.ok(about.startsWith("Since your message from") && about.endsWith(` in ${name(a)} reached it`), about);
  // One that waits in the conversation that is shown comes first there, and changes nothing in the others.
  const waits = { id: "w", session, stream: b, state: "taken" as const, text: "Later", at: 3 };
  assert.match(inA(b, null, [waits]), /^Not tied to your message/);
  assert.match(inA(a, null, [waits]), /^Since your message from [^a-z]+ reached it$/);
  const inAll = on(undefined);
  assert.match(inAll(null), /^Since your message from [^a-z]+ reached it$/);
  assert.match(inAll(a), / in All workstreams reached it$/);
  // Something nobody sent from the room is still nobody's message.
  data.conversation = [{ id: `talk:${session}:q`, at: 2, kind: "to-leader", session, text: "Something else" }];
  assert.equal(activityLine(data, [], 6, true, b, [waits])!.about, "Session activity, not tied to a message of yours");
});
