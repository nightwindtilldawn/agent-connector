import assert from "node:assert/strict";
import { test } from "node:test";
import { activityLine, assignments, deliveryOf, lastSeen } from "../web/src/team-activity.ts";
import { messageKey, unsaved, usedDraft } from "../web/src/team-unsaved.ts";
import { composeTeam, type Led, leaderTalk, ledByOthers } from "../web/src/team-compose.ts";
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
      assert.deepEqual(leading, { project, run: null, designation: data.leader!.designation });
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
  // As the page's own record keeps it (web/src/team-sent.ts): a workstream's leader by the whole target.
  const { leading, ...out } = outgoingAs(dest, dest, "go")!;
  const m: SentMessage = { ...out, ...("epoch" in leading ? { target: leading } : { leading }), id: "m", at: 1, state: "failed" };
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
  const said = (since: number, until: number | null, others?: Led[]) =>
    leaderTalk(items, "s", since, until, threads, others).map((e) => [e.kind, "text" in e && e.text, "workstream" in e ? e.workstream : undefined]);
  // The run began at 50, while the same leader was on the message: the message stays before it, its answer keeps its thread.
  assert.deepEqual(said(50, null), [
    ["leader-said", "It is fine.", a],
    ["to-leader", "And the rest?", undefined],
    ["leader-said", "That too.", undefined],
  ]);
  // Another led between the message and the answer, for however short a time, or does since, or did when it was asked.
  for (const other of [
    { from: 25, until: 30 },
    { from: 55, until: null },
    { from: 0, until: 11 },
  ])
    assert.deepEqual(said(50, null, [other])[0], ["leader-said", "It is fine.", undefined], JSON.stringify(other));
  // Before the message, and after the answer, it is no matter who led.
  assert.deepEqual(
    said(50, null, [
      { from: 0, until: 10 },
      { from: 60, until: null },
    ])[0],
    ["leader-said", "It is fine.", a],
  );
  // It is asked of each answer, also within one session's time: what it said before the other came keeps its thread.
  const whole = said(0, null, [{ from: 30, until: 40 }]);
  assert.deepEqual(whole.slice(0, 2), [
    ["to-leader", "Review my checkout.", a],
    ["leader-said", "It is fine.", undefined],
  ]);
  assert.deepEqual(said(0, 30, [{ from: 30, until: 40 }])[1], ["leader-said", "Let me look.", a]);
  // Another user line before the start ends the thread there as well, also one that Agent Connector wrote or that has no text.
  for (const text of ["Something else", "[Agent Connector · automated]", ""]) {
    const between = [...items.slice(0, 2), { role: "user" as const, id: "x", at: 40, text }, ...items.slice(2)];
    assert.equal(
      leaderTalk(between, "s", 50, null, threads).find((e) => e.id === "talk:s:r" && "workstream" in e),
      undefined,
      text,
    );
  }
});

test("who else led, and when: by the run's record during a run, and by the project's designation outside it", () => {
  const span = (session: string, from: number, until: number | null) => ({ designation: `${session}${from}`, session, from, until });
  const led = (session: string | null, from: number, until: number | null) => ({ session, from, until });
  const one = { startedAt: 50, endedAt: null, leaders: [led("s", 50, null)] };
  // The project's leader starts a run it leads itself, or is appointed again with a moment in between: nobody else.
  assert.deepEqual(ledByOthers([span("s", 0, null)], [one], "s"), []);
  assert.deepEqual(ledByOthers([span("s", 0, 20), span("s", 21, null)], [one], "s"), []);
  // Another led the project until this session was appointed, or until the run was given to it.
  assert.deepEqual(ledByOthers([span("o", 0, 30), span("s", 30, null)], [one], "s"), [{ from: 0, until: 30 }]);
  assert.deepEqual(ledByOthers([span("o", 0, null)], [one], "s"), [{ from: 0, until: 50 }]);
  // During the run the project's designation leads nothing, and once it ended it leads again.
  assert.deepEqual(ledByOthers([span("s", 0, 30), span("o", 55, null)], [{ ...one, endedAt: 90 }], "s"), [{ from: 90, until: null }]);
  assert.deepEqual(
    ledByOthers(
      [span("o", 0, null)],
      [
        { ...one, endedAt: 90 },
        { ...one, startedAt: 20, endedAt: 40 },
      ],
      "s",
    ),
    [
      { from: 0, until: 20 },
      { from: 40, until: 50 },
      { from: 90, until: null },
    ],
  );
  // Another led a part of a run, or a run that comes and goes while this session leads the project; and one that kept
  // no record was led by somebody unknown.
  const other = { startedAt: 10, endedAt: 25, leaders: [led("o", 10, null)] };
  assert.deepEqual(ledByOthers([span("s", 0, null)], [other], "s"), [{ from: 10, until: 25 }]);
  assert.deepEqual(ledByOthers([span("s", 0, null)], [{ ...other, leaders: [led("s", 10, 15), led("o", 15, 20), led("s", 20, null)] }], "s"), [
    { from: 15, until: 20 },
  ]);
  for (const unknown of [
    { startedAt: 10, endedAt: 25 },
    { ...other, leaders: [led(null, 10, null)] },
  ])
    assert.deepEqual(ledByOthers([span("s", 0, null)], [unknown], "s"), [{ from: 10, until: 25 }]);
});

test("a run that another leads comes and goes while one session leads the project: what it says afterwards is in no thread", async () => {
  const project = "C:/work/shop";
  const threads = new Map([[(await threadMessage(a, "")).slice(13, 45), a]]);
  const actions = [{ action: "propose" }, { action: "offer" }];
  const items = [
    { role: "user" as const, id: "q", at: 10, text: await threadMessage(a, "Review my checkout.") },
    { role: "assistant" as const, id: "late", at: 60, text: "Checkout inspection finished." },
  ];
  type Run = {
    leaders?: Array<{ designation: string; session: string | null; from: number; until: number | null }>;
    startedAt: number;
    endedAt: number | null;
  };
  const compose = (runs: Run[]) =>
    composeTeam(
      {
        board: {
          projects: [{ project, name: "shop", team: "ask" }],
          roles: [{ id: "lead", label: "Leader", actions: ["propose", "offer"] }],
          designations: [{ id: "d", project, session: "claude:A", role: "lead", actions, state: "live", createdAt: 0, endedAt: null }],
          tasks: [],
        },
        runs: {
          runs: runs.map((r, i) => ({
            id: `run-${i}`,
            project,
            goal: "Mobile",
            state: r.endedAt === null ? "running" : "ended",
            pausedAt: null,
            tasks: [],
            leader: null,
            ...r,
          })),
          pausedAll: { paused: false },
        },
        plans: null,
        workstreams: [{ id: a, name: "Checkout", purpose: "", state: "active" }],
        threads,
        wakes: null,
        projectWakes: [],
        messaging: true,
        candidates: [],
        updates: null,
        unlisted: [],
        talks: { "claude:A": { items, cut: false } },
      } as never,
      { project, sessions: [], placed: new Map(), requests: [], agentName: (id) => id },
      100,
    );
  const answer = (runs: Run[]) => {
    const found = compose(runs).conversation.find((e) => e.kind === "leader-said");
    assert.ok(found?.kind === "leader-said");
    return found.workstream;
  };
  const by = (session: string | null) => [{ designation: "x", session, from: 20, until: null }];
  assert.equal(answer([]), a);
  // It led the run itself: the turn went on across all of it.
  assert.equal(answer([{ startedAt: 20, endedAt: 40, leaders: by("claude:A") }]), a);
  // Another led it, or nobody can say who did.
  assert.equal(answer([{ startedAt: 20, endedAt: 40, leaders: by("codex:B") }]), undefined);
  assert.equal(answer([{ startedAt: 20, endedAt: 40, leaders: by(null) }]), undefined);
  assert.equal(answer([{ startedAt: 20, endedAt: 40 }]), undefined);
  // The same history with a run of its own begun since says the same.
  const own = { startedAt: 50, endedAt: null, leaders: [{ designation: "d", session: "claude:A", from: 50, until: null }] };
  assert.equal(answer([own, { startedAt: 20, endedAt: 40, leaders: by("codex:B") }]), undefined);
  assert.equal(answer([own, { startedAt: 20, endedAt: 40, leaders: by("claude:A") }]), a);
  assert.equal(answer([own]), a);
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
