// The Team room's own rules (web/src/team-room.ts; docs/team.md, "The Team room"): what the browser keeps of it, who is
// shown in the left column, how the one conversation is put together, filtered and marked, what becomes of a message
// the owner writes, and what the leader's menu offers. All of it is read from what the page already has: nothing here
// asks the engine, and nothing asks a model.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { TeamEntry, TeamPageData } from "../web/src/team-contract.ts";
import {
  brief,
  changeSent,
  feed,
  feedEnd,
  agentOfSession,
  filtered,
  followed,
  leaderOptions,
  matchSent,
  NO_FILTER,
  NO_PLACE,
  partIn,
  placeOf,
  quickPrompts,
  ROOM_KEY,
  readRoom,
  readSent,
  recipient,
  roomProject,
  roster,
  rosterInput,
  SENT_KEPT,
  SENT_KEY,
  SIDE_WIDTH,
  type SentMessage,
  sentNote,
  sentStep,
  unreadCount,
  updateStatus,
  withPlace,
  writeRoom,
} from "../web/src/team-room.ts";
import { groupRoster, NOT_ORGANIZED, type RosterInput, type RosterSession, rosterOf, WHOLE_PROJECT } from "../web/src/team-roster.ts";
import { teamSample } from "../web/src/team-sample.ts";

const LEAD = "claude:sample-lead";
const AUTH = "codex:sample-auth";
const DOCS = "claude:sample-docs";
const MOBILE = "codex:sample-mobile";

function storage(start: Record<string, string> = {}) {
  const kept = new Map(Object.entries(start));
  return { kept, getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
}
const kinds = (data: TeamPageData, ...more: Parameters<typeof feed> extends [unknown, ...infer R] ? R : never) =>
  feed(data, ...more).map((i) => `${i.kind}:${i.id}`);
/** The sample's run, with more lines put into its conversation at their times. */
const withLines = (lines: TeamEntry[], data = teamSample("run")): TeamPageData => ({
  ...data,
  conversation: [...data.conversation, ...lines].sort((a, b) => a.at - b.at),
});
const update = (data: TeamPageData, id: string, change: Partial<Extract<TeamEntry, { kind: "update" }>>, at: number): TeamEntry => {
  const from = data.conversation.find((e) => e.kind === "update" && e.session === (change.session ?? AUTH));
  assert.ok(from?.kind === "update");
  return { ...from, ...change, id, at };
};

test("the room remembers the project, the filter, what was read and the overview's width, and guesses nothing it can't read", () => {
  const s = storage();
  assert.deepEqual(readRoom(s), { project: null, side: true, sideWidth: SIDE_WIDTH.reset, places: {} });
  assert.deepEqual(readRoom(undefined), readRoom(s), "a browser without storage has the defaults");
  let prefs = withPlace({ ...readRoom(s), project: "p1", side: false, sideWidth: 400 }, "p1", { stream: "ws-1", seen: 50 });
  prefs = withPlace(prefs, "p2", { session: "codex:a" });
  writeRoom(s, prefs);
  assert.deepEqual([...s.kept.keys()], [ROOM_KEY], "one key, and no other");
  assert.deepEqual(readRoom(s), prefs);
  // The agent whose sessions are shown together is kept with the place, and none is kept as none.
  writeRoom(s, withPlace(prefs, "p1", { agent: "codex" }));
  assert.equal(placeOf(readRoom(s), "p1").agent, "codex");
  writeRoom(s, withPlace(prefs, "p1", { agent: null }));
  assert.equal("agent" in placeOf(readRoom(s), "p1"), false);
  // The group its row is in is kept with it, and never without it.
  writeRoom(s, withPlace(prefs, "p1", { agent: "codex", group: "none" }));
  assert.deepEqual([placeOf(readRoom(s), "p1").agent, placeOf(readRoom(s), "p1").group], ["codex", "none"]);
  writeRoom(s, withPlace(prefs, "p1", { agent: null, group: "none" }));
  assert.equal("group" in placeOf(readRoom(s), "p1"), false);
  writeRoom(s, prefs);
  assert.deepEqual(placeOf(prefs, "p1"), { stream: "ws-1", session: null, seen: 50 });
  assert.equal(placeOf(prefs, "elsewhere"), NO_PLACE);
  // One project's place never changes another's.
  assert.deepEqual(placeOf(withPlace(prefs, "p1", { stream: null }), "p2"), placeOf(prefs, "p2"));

  // What can't be read is left out. A width outside its bounds is brought inside them.
  for (const bad of ["{", "null", "7", '"text"', "[]"]) assert.deepEqual(readRoom(storage({ [ROOM_KEY]: bad })), readRoom(storage()), bad);
  const odd = readRoom(
    storage({
      [ROOM_KEY]: JSON.stringify({
        project: 7,
        side: "no",
        sideWidth: 9000,
        places: {
          p1: {
            stream: 3,
            session: "",
            seen: "soon",
            led: [{ session: "a", from: 1, until: null }, { session: 4, from: 1, until: null }, "x", { session: "b", from: "then", until: 2 }],
          },
          p2: null,
          p3: "x",
        },
      }),
    }),
  );
  // Who led is never read from the browser, also where an earlier version of the room kept it: the engine's record
  // is the only one (test/team-room-findings.test.ts, B5).
  assert.deepEqual(odd, {
    project: null,
    side: true,
    sideWidth: SIDE_WIDTH.max,
    places: { p1: { stream: null, session: null, seen: 0 } },
  });
  assert.equal(readRoom(storage({ [ROOM_KEY]: JSON.stringify({ sideWidth: 10 }) })).sideWidth, SIDE_WIDTH.min);
  // A browser that refuses to keep anything changes nothing else.
  writeRoom(
    {
      getItem: () => null,
      setItem() {
        throw new Error("full");
      },
    },
    prefs,
  );

  // The room opens on the remembered project while it still has Team on, else on the first that has, else on none.
  const projects = [{ id: "p0" }, { id: "p1" }];
  assert.equal(roomProject(prefs, projects), "p1");
  assert.equal(roomProject({ ...prefs, project: "gone" }, projects), "p0");
  assert.equal(roomProject(prefs, []), null);
});

test("the left column: every workstream with its progress and what needs the owner, and each session once under its primary workstream", () => {
  const data = teamSample("run");
  const r = roster(data);
  assert.deepEqual(
    r.workstreams.map((w) => [w.name, w.note, w.needs]),
    [
      ["Login fixes", "0 of 3 done, 2 in review", 3],
      ["Mobile app", "0 of 3 done, 1 blocked, 1 in review, 1 changed after approval", 4],
      ["Docs cleanup", "1 of 1 done", 0],
      // A workstream without a task of the run is listed all the same.
      ["Pricing ideas", "No tasks in this run", 0],
    ],
  );
  assert.deepEqual(r.all, { note: "1 of 7 done, 1 blocked, 3 in review, 1 changed after approval", needs: 7, done: 1, total: 7 });
  assert.deepEqual(
    r.groups.map((g) => [g.name, g.sessions.map((s) => [s.session, s.role, s.activity, s.state])]),
    [
      // The project's leader has a part in all of it.
      ["Whole project", [[LEAD, "Leader", "Available", "open"]]],
      [
        "Login fixes",
        [
          [AUTH, "Worker", "Working on “Fix the reset email bug”", "running"],
          [DOCS, "Reviewer", "Reviewing “Fix the reset email bug”", "open"],
        ],
      ],
      ["Mobile app", [[MOBILE, "Worker", "Working on “Retry failed uploads”", "open"]]],
    ],
  );
  // Each session has one row, wherever else it has work: that is said on its row.
  const rows = r.groups.flatMap((g) => g.sessions.map((s) => s.session));
  assert.equal(new Set(rows).size, rows.length);
  assert.deepEqual(rows.toSorted(), r.sessions.map((s) => s.session).toSorted());
  assert.deepEqual(r.sessions.find((s) => s.session === DOCS)?.also, [{ workstream: "ws-mobile", as: "review" }]);
  assert.equal(r.sessions.filter((s) => s.leader).length, 1);

  // Several sessions of one agent are each their own row: a provider is never taken for one agent.
  assert.equal(r.sessions.filter((s) => s.agent === "codex").length, 2);
  assert.equal(r.sessions.filter((s) => s.agent === "claude").length, 2);

  // With no run nobody has a task, so nobody has a primary workstream: they are in the project, not organized yet.
  const idle = roster(teamSample("no-run"));
  assert.deepEqual(
    idle.groups.map((g) => g.name),
    ["Whole project", NOT_ORGANIZED],
  );
  assert.ok(idle.groups[1].sessions.every((s) => s.place.workstream === null));
  // A closed session is still shown, as closed.
  const closed = roster(teamSample("leader-closed")).sessions.find((s) => s.session === LEAD);
  assert.deepEqual([closed?.state, closed?.activity], ["closed", "Closed"]);

  // The groups are made from each session's place as it is given, never worked out again: the shape an
  // organization answer can fill later.
  const moved = groupRoster(
    r.workstreams,
    r.sessions.map((s) => (s.session === MOBILE ? { ...s, place: { workstream: null } } : s)),
  );
  assert.deepEqual(
    moved.map((g) => [g.name, g.sessions.length]),
    [
      ["Whole project", 1],
      ["Login fixes", 2],
      [NOT_ORGANIZED, 1],
    ],
  );
});

test("the left column's adapter takes a plain input from whoever knows where the sessions are, and decides no place itself", () => {
  const session = (key: string, more: Partial<RosterSession> = {}): RosterSession => ({
    session: key,
    agent: key.split(":")[0],
    name: key,
    state: "open",
    leader: false,
    role: "In this project",
    activity: "Available",
    place: { workstream: null },
    whole: false,
    also: [],
    tasks: [],
    ...more,
  });
  const stream = (id: string, name: string) => ({
    id,
    name,
    purpose: "",
    hiddenFromAgents: false,
    tasks: { total: 0, done: 0, blocked: 0, review: 0 },
    note: "No tasks yet",
    needs: 0,
  });
  const input: RosterInput = {
    // Workstreams no run has a task in, in the order they are given.
    workstreams: [stream("w2", "Second"), stream("w1", "First"), stream("w3", "Empty")],
    all: { note: "No tasks yet", needs: 0, done: 0, total: 0 },
    sessions: [
      session("codex:z", { place: { workstream: "w1" }, state: "closed" }),
      session("codex:a", { place: { workstream: "w1" }, also: [{ workstream: "w2", as: "part" }] }),
      session("claude:lead", { leader: true, whole: true, role: "Leader" }),
      session("claude:b", { place: { workstream: "w2" }, state: "running" }),
      // A place that isn't a listed workstream is no place here; a part in the whole project is.
      session("grok:c", { place: { workstream: "archived" } }),
      session("grok:d", { place: { workstream: "gone" }, whole: true }),
      session("muse:e"),
      // A place is taken as given, also for a session with a part in all of it.
      session("muse:f", { place: { workstream: "w2" }, whole: true }),
    ],
  };
  const made = rosterOf(input);
  assert.deepEqual(
    made.groups.map((g) => [g.id, g.name, g.sessions.map((s) => s.session)]),
    [
      ["project", WHOLE_PROJECT, ["claude:lead", "grok:d"]],
      ["w2", "Second", ["claude:b", "muse:f"]],
      ["w1", "First", ["codex:a", "codex:z"]],
      ["none", NOT_ORGANIZED, ["grok:c", "muse:e"]],
    ],
  );
  // Under each group the same sessions by the agent they came with: workstream, then agent, then session. An agent
  // is listed once in a group, where its first session comes, and nothing about it is worked out.
  assert.deepEqual(
    made.groups.map((g) => [g.id, g.providers.map((p) => [p.agent, p.sessions.map((s) => s.session)])]),
    [
      [
        "project",
        [
          ["claude", ["claude:lead"]],
          ["grok", ["grok:d"]],
        ],
      ],
      [
        "w2",
        [
          ["claude", ["claude:b"]],
          ["muse", ["muse:f"]],
        ],
      ],
      ["w1", [["codex", ["codex:a", "codex:z"]]]],
      [
        "none",
        [
          ["grok", ["grok:c"]],
          ["muse", ["muse:e"]],
        ],
      ],
    ],
  );
  for (const g of made.groups)
    assert.deepEqual(
      g.providers.flatMap((p) => p.sessions),
      [...g.sessions].sort((a, b) => g.providers.findIndex((p) => p.agent === a.agent) - g.providers.findIndex((p) => p.agent === b.agent)),
      "every session of the group once, and no other",
    );
  // Each session has one row, the leader first, then whoever works, then by name; the input is left as it was.
  assert.deepEqual(
    made.sessions.map((s) => s.session),
    ["claude:lead", "claude:b", "codex:a", "grok:c", "grok:d", "muse:e", "muse:f", "codex:z"],
  );
  assert.equal(input.sessions[0].session, "codex:z");
  assert.equal(new Set(made.groups.flatMap((g) => g.sessions)).size, input.sessions.length);
  assert.deepEqual([made.workstreams, made.all], [input.workstreams, input.all]);
  assert.deepEqual(rosterOf({ ...input, sessions: [] }).groups, []);
  // The module stands alone: it imports nothing, so another source of the same input needs nothing of the page.
  const source = readFileSync(new URL("../web/src/team-roster.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^import /m);
  // What the page has today goes through the same adapter.
  assert.deepEqual(roster(teamSample("run")), rosterOf(rosterInput(teamSample("run"))));
});

test("the left column: a task is its holder's work alone, and a review with its verdict in is over", () => {
  const data = teamSample("run");
  const held = data.tasks.find((t) => !t.moved && t.holder && t.reviewer && t.column === "in_progress")!;
  assert.ok(held, "the sample has a task that is held and has a reviewer");
  const other = data.sessions.find((s) => s.session !== held.holder && s.session !== held.reviewer && s.session !== data.leader?.session)!.session;
  const named = { ...data, tasks: data.tasks.map((t) => (t.id === held.id ? { ...t, agent: other } : t)) };
  const of = (d: TeamPageData, session: string) => rosterInput(d).sessions.find((s) => s.session === session);
  assert.ok(of(named, held.holder!)!.tasks.some((t) => t.id === held.id && t.as === "work"));
  assert.ok(!of(named, other)?.tasks.some((t) => t.id === held.id), "named for it, but another session holds it");
  const free = { ...data, tasks: data.tasks.map((t) => (t.id === held.id ? { ...t, agent: other, holder: null } : t)) };
  assert.ok(
    of(free, other)!.tasks.some((t) => t.id === held.id && t.as === "work"),
    "nobody holds it: it is the named session's",
  );
  const proposed = (verdict: "approved" | "changes-requested" | null) => ({
    ...data,
    tasks: data.tasks.map((t) =>
      t.id === held.id ? { ...t, proposal: { id: "p", verdict, confirmable: false } } : { ...t, reviewer: t.reviewer === held.reviewer ? null : t.reviewer },
    ),
  });
  assert.match(of(proposed(null), held.reviewer!)!.activity, /^Reviewing /);
  for (const verdict of ["approved", "changes-requested"] as const) assert.doesNotMatch(of(proposed(verdict), held.reviewer!)!.activity, /^Reviewing /);
});

test("the feed: one conversation, with the owner's words, the leader's, each session's updates and Agent Connector's own lines in their order", () => {
  const data = teamSample("run");
  const items = feed(data);
  assert.deepEqual(
    items.map((i) => i.kind),
    ["owner", "line", "line", "said", "line", "update", "update", "update", "said"],
  );
  assert.deepEqual(
    items.map((i) => i.id),
    data.conversation.map((e) => e.id),
    "nothing is left out and nothing is put in another place",
  );
  const [goal] = items;
  assert.ok(goal.kind === "owner" && goal.goal && goal.sent === null);
  // A goal the project's coordinator wrote under its authority is that agent's words: the same line in the same
  // place, and never an item of the owner's, with or without the session that wrote it still known.
  for (const session of [DOCS, null]) {
    const [first, ...rest] = data.conversation;
    assert.ok(first.kind === "owner");
    const theirs = feed({ ...data, conversation: [{ ...first, delegated: { session } }, ...rest] });
    assert.deepEqual(theirs[0], { kind: "note", id: first.id, at: first.at, text: first.text, to: null, goal: { by: session } });
    assert.deepEqual(theirs.slice(1), items.slice(1));
    assert.equal(
      theirs.some((i) => i.kind === "owner"),
      false,
    );
  }
  // An update that waits for the owner says so; one that doesn't, doesn't.
  assert.deepEqual(
    items.flatMap((i) => (i.kind === "update" ? [[i.entry.session, i.needsOwner]] : [])),
    [
      [AUTH, false],
      [MOBILE, true],
      [DOCS, false],
    ],
  );
  assert.equal(feedEnd(items), data.conversation.at(-1)?.at);
  assert.equal(feedEnd([]), 0);
  // What a session did, in a word, and the part it had in it.
  assert.deepEqual(
    (["progress", "blocked", "proposed", "approved", "changes-requested"] as const).map((did) => [
      updateStatus(did).label,
      partIn(data, { session: AUTH, did, at: data.run!.startedAt + 1 }),
    ]),
    [
      ["Progress", "Worker"],
      ["Blocked", "Worker"],
      ["Ready for review", "Worker"],
      ["Approved", "Reviewer"],
      ["Changes requested", "Reviewer"],
    ],
  );
  // The leader's own report is the leader's while the run's record says it led.
  assert.equal(partIn(data, { session: LEAD, did: "progress", at: data.run!.startedAt + 1 }), "Leader");
});

test("the feed folds an update that only replaces the one before it, and drops a line of its own that repeats", () => {
  const base = teamSample("run");
  const t = base.conversation.at(-1)!.at;
  const progress = (id: string, at: number, text: string, more: Partial<Extract<TeamEntry, { kind: "update" }>> = {}) =>
    update(base, id, { did: "progress", original: text, report: null, ...more }, at);
  const data = withLines([
    progress("p1", t + 1, "Started."),
    progress("p2", t + 2, "Half way."),
    progress("p3", t + 3, "Nearly there."),
    // Another task, or another session, is another update.
    progress("p4", t + 4, "Other task.", { task: "t-stay" }),
    progress("p5", t + 5, "Other session.", { session: MOBILE }),
    // The same again from the first session is not folded across what came between.
    progress("p6", t + 6, "Later."),
    { kind: "run", id: "r1", at: t + 7, event: "paused" },
    { kind: "run", id: "r2", at: t + 8, event: "paused" },
  ]);
  const items = feed(data).slice(base.conversation.length);
  assert.deepEqual(
    items.map((i) => [i.id, i.kind === "update" ? i.earlier.map((e) => e.id) : null]),
    [
      ["p3", ["p1", "p2"]],
      ["p4", []],
      ["p5", []],
      ["p6", []],
      ["r1", null],
    ],
  );
  const folded = items[0];
  assert.ok(folded.kind === "update" && folded.at === t + 3 && folded.entry.original === "Nearly there.", "the newest stands, with the earlier ones under it");

  // A proposal sent twice with the same words is one; with other words, two. A different kind is never folded.
  const again = withLines([
    update(base, "q1", { did: "proposed" }, t + 1),
    update(base, "q2", { did: "proposed" }, t + 2),
    update(base, "q3", { did: "blocked" }, t + 3),
  ]);
  const last = feed(again).slice(5);
  // The sample's own proposal comes first, and is the same one: three in a row are one.
  assert.deepEqual(
    last.filter((i) => i.kind === "update" && i.entry.session === AUTH).map((i) => [i.id, i.kind === "update" ? i.earlier.length : 0]),
    [
      ["c6", 0],
      ["q2", 1],
      ["q3", 0],
    ],
  );
});

test("workstreams exclude project messages, sessions show their activity and search narrows the result", () => {
  const data = teamSample("run");
  assert.equal(filtered(NO_FILTER), false);
  assert.deepEqual(
    [
      filtered({ ...NO_FILTER, stream: "ws-mobile" }),
      filtered({ ...NO_FILTER, session: AUTH }),
      filtered({ ...NO_FILTER, text: " x " }),
      filtered({ ...NO_FILTER, text: "  " }),
    ],
    [true, true, true, false],
  );
  assert.deepEqual(kinds(data, { ...NO_FILTER, stream: "ws-mobile" }), ["update:c7"]);
  assert.deepEqual(kinds(data, { ...NO_FILTER, stream: "ws-private" }), []);
  assert.deepEqual(kinds(data, { ...NO_FILTER, session: AUTH }), ["update:c6"]);
  assert.deepEqual(kinds(data, { ...NO_FILTER, session: LEAD }), ["said:c4", "said:c9"]);
  // Both at once: that session's updates in that workstream.
  assert.deepEqual(kinds(data, { stream: "ws-mobile", session: AUTH, text: "" }), []);
  assert.deepEqual(kinds(data, { stream: "ws-login", session: AUTH, text: "" }), ["update:c6"]);
  // Search reads what was said, who said it and where, whatever the case.
  assert.deepEqual(kinds(data, { ...NO_FILTER, text: "CAMERA" }), ["update:c7"]);
  assert.deepEqual(kinds(data, { ...NO_FILTER, text: "docs and reviews" }), ["update:c8"]);
  assert.deepEqual(kinds(data, { ...NO_FILTER, text: "by friday" }), ["owner:c1"]);
  assert.deepEqual(kinds(data, { ...NO_FILTER, text: "no such words anywhere" }), []);
  // What was written to a session is shown under that session's filter.
  const written = withLines([{ kind: "to-leader", id: "w1", at: data.conversation.at(-1)!.at + 1, text: "And the docs?", session: LEAD }]);
  assert.deepEqual(kinds(written, { ...NO_FILTER, session: LEAD }), ["said:c4", "said:c9", "note:w1"]);
  assert.deepEqual(kinds(written, { ...NO_FILTER, session: AUTH }), ["update:c6"]);

  // One agent's sessions together: what any of them said and what was written to any of them, in the order it
  // happened, each line still its own session's. Lines that are nobody's in particular are left out.
  assert.equal(filtered({ ...NO_FILTER, agent: "codex" }), true);
  const codex = feed(written, { ...NO_FILTER, agent: "codex" });
  assert.deepEqual(
    codex.map((i) => `${i.kind}:${i.id}`),
    ["update:c6", "update:c7"],
  );
  assert.deepEqual(
    codex.map((i) => (i.kind === "update" ? i.entry.session : null)),
    [AUTH, MOBILE],
  );
  assert.deepEqual(kinds(written, { ...NO_FILTER, agent: "claude" }), ["said:c4", "update:c8", "said:c9", "note:w1"]);
  // With a workstream, that agent's sessions there. With a session, that session, if it is the agent's.
  assert.deepEqual(kinds(written, { stream: "ws-mobile", session: null, agent: "codex", text: "" }), ["update:c7"]);
  assert.deepEqual(kinds(written, { ...NO_FILTER, session: AUTH, agent: "codex" }), ["update:c6"]);
  assert.deepEqual(kinds(written, { ...NO_FILTER, session: AUTH, agent: "claude" }), []);
  assert.deepEqual(kinds(written, { ...NO_FILTER, agent: "nobody" }), []);
  // An agent's row is one group's: with the group's sessions given, that agent's sessions listed in another group are
  // left out, where both groups stand for no workstream. Without an agent the list narrows nothing.
  assert.deepEqual(kinds(written, { ...NO_FILTER, agent: "codex", among: [AUTH] }), ["update:c6"]);
  assert.deepEqual(kinds(written, { ...NO_FILTER, agent: "codex", among: [MOBILE] }), ["update:c7"]);
  assert.deepEqual(kinds(written, { ...NO_FILTER, agent: "codex", among: [] }), []);
  assert.deepEqual(kinds(written, { ...NO_FILTER, among: [AUTH] }), kinds(written, NO_FILTER));
  // The agent is the one the page lists the session with, not something read from its key.
  assert.equal(agentOfSession(written, AUTH), "codex");
  assert.equal(agentOfSession({ sessions: [{ ...written.sessions[0], session: "x:1", agent: "listed" }] }, "x:1"), "listed");
  assert.equal(agentOfSession(written, "grok:not-listed"), "grok");
});

test("what is new since the owner last read is marked once, before the first line that isn't their own", () => {
  const data = teamSample("run");
  const at = (id: string) => data.conversation.find((e) => e.id === id)!.at;
  // Never read here: the whole conversation is new, and nothing marks that.
  assert.ok(feed(data, NO_FILTER, [], 0).every((i) => i.kind !== "unread"));
  // Read to the end: nothing is new.
  assert.ok(feed(data, NO_FILTER, [], at("c9")).every((i) => i.kind !== "unread"));
  assert.ok(
    feed(data).every((i) => i.kind !== "unread"),
    "and so when nothing says what was read",
  );
  const since = feed(data, NO_FILTER, [], at("c6"));
  assert.deepEqual(
    since.map((i) => (i.kind === "unread" ? `unread ${i.count}` : i.id)),
    ["c1", "c2", "c3", "c4", "c5", "c6", "unread 3", "c7", "c8", "c9"],
  );
  assert.equal(unreadCount(since, at("c6")), 3, "the mark itself isn't counted");
  assert.equal(unreadCount(feed(data), at("c9")), 0);
  // The owner's own message is never what is new to them: the mark waits for the first line after it.
  const mine: SentMessage = { id: "m1", session: LEAD, text: "And the docs?", at: at("c9") + 10, state: "waiting" };
  const answered = withLines([{ kind: "leader-said", id: "a1", at: at("c9") + 20, session: LEAD, text: "They are done." }]);
  assert.deepEqual(
    feed(answered, NO_FILTER, [mine], at("c9"))
      .map((i) => (i.kind === "unread" ? `unread ${i.count}` : i.id))
      .slice(-3),
    ["sent:m1", "unread 1", "a1"],
  );
  // Under a filter the mark counts what the filter shows.
  assert.deepEqual(
    feed(data, { ...NO_FILTER, session: DOCS }, [], at("c6")).map((i) => (i.kind === "unread" ? `unread ${i.count}` : i.id)),
    ["unread 1", "c8"],
  );
});

test("a message written here is the owner's in the feed: on its way before the conversation has it, then that line, and never twice", () => {
  const data = teamSample("run");
  const end = data.conversation.at(-1)!.at;
  const sent = (m: Partial<SentMessage> = {}): SentMessage => ({ id: "m1", session: LEAD, text: "How is login?", at: end + 100, state: "started", ...m });
  // Not in the conversation yet: shown at its time, as it stands.
  let items = feed(data, NO_FILTER, [sent({ state: "waiting" })]);
  const pending = items.at(-1)!;
  assert.ok(pending.kind === "owner" && !pending.goal && pending.id === "sent:m1" && pending.sent?.state === "waiting" && pending.to === LEAD);
  // The engine says it went in, and the conversation has it: that line is the owner's, once. A line's end written
  // another way, and one after the last word, are the same text; nothing else is (test/team-room-round2.test.ts, B1).
  const arrived = withLines([{ kind: "to-leader", id: "w1", at: end + 150, text: "How is login?\r\n", session: LEAD }]);
  items = feed(arrived, NO_FILTER, [sent()]);
  assert.deepEqual(
    items.filter((i) => i.kind === "owner" && !i.goal).map((i) => [i.id, i.kind === "owner" && i.sent?.state]),
    [["w1", "started"]],
  );
  // Without the record, nothing says the owner wrote it: it is something written to the leader.
  assert.equal(feed(arrived).at(-1)?.kind, "note");
  // The same words sent twice are two messages: each record stands for one line.
  const twice = withLines([
    { kind: "to-leader", id: "w1", at: end + 150, text: "How is login?", session: LEAD },
    { kind: "to-leader", id: "w2", at: end + 6 * 60_000, text: "How is login?", session: LEAD },
  ]);
  const both = matchSent(twice.conversation, [sent(), sent({ id: "m2", at: end + 5 * 60_000 })]);
  assert.deepEqual(
    [[...both.mine].map(([line, m]) => [line, m.id]), both.pending],
    [
      [
        ["w1", "m1"],
        ["w2", "m2"],
      ],
      [],
    ],
  );
  const one = matchSent(twice.conversation, [sent({ id: "m2", at: end + 5 * 60_000 })]);
  assert.deepEqual(
    [[...one.mine].map(([line, m]) => [line, m.id]), one.pending.length],
    [[["w2", "m2"]], 0],
    "a line from before the message was sent isn't it",
  );
  // Another session's line, other words, a line long after, or one dated before the message was written aren't it:
  // the same words written there earlier are somebody else's (test/team-room-findings.test.ts, B1).
  const not = (line: Partial<Extract<TeamEntry, { kind: "to-leader" }>>, m: Partial<SentMessage> = {}) =>
    matchSent([{ kind: "to-leader", id: "w", at: end + 150, text: "How is login?", session: LEAD, ...line }], [sent(m)]).mine.size === 0;
  assert.deepEqual(
    [
      not({ session: DOCS }),
      not({ text: "How is signup?" }),
      not({ text: "How  is login?" }),
      not({ at: end + 100 + 25 * 3_600_000 }),
      not({ at: end + 100 - 60_000 }),
      not({ at: end + 99 }),
      not({ at: end - 10 * 60_000 }),
      not({ at: end + 100 }),
    ],
    [true, true, true, true, true, true, true, false],
  );
  // One that failed was never sent, so no line is it; it stays in the feed as not sent.
  assert.ok(not({}, { state: "failed" }));
  const failed = feed(arrived, NO_FILTER, [sent({ state: "failed", reason: "The engine didn't answer." })]);
  assert.deepEqual(
    failed.slice(-2).map((i) => [i.kind, i.kind === "owner" ? i.sent?.state : null]),
    [
      ["owner", "failed"],
      ["note", null],
    ],
  );
  // A message is put before the first line that came after it, and the others keep their order.
  const early = feed(data, NO_FILTER, [sent({ at: data.conversation[5].at + 1 })]).map((i) => i.id);
  assert.deepEqual(early.slice(5, 8), ["c6", "sent:m1", "c7"]);
  // A session's filter shows what was written to that session, and not to another.
  assert.equal(feed(data, { ...NO_FILTER, session: LEAD }, [sent()]).at(-1)?.id, "sent:m1");
  assert.ok(feed(data, { ...NO_FILTER, session: AUTH }, [sent()]).every((i) => i.kind !== "owner"));
  // One that was delivered into a part of the conversation that is no longer read isn't shown out of place.
  assert.ok(feed(data, NO_FILTER, [sent({ state: "started", at: data.conversation[0].at - 5000 })]).every((i) => i.id !== "sent:m1"));
});

test("a sent message's record: each step the engine reports, kept for the project, followed only while it can still change", () => {
  let sent = sentStep([], { type: "send", local: "local-1", session: LEAD, text: "Hello", at: 1000 });
  assert.deepEqual(sent, [{ id: "local-1", session: LEAD, text: "Hello", at: 1000, state: "sending" }]);
  assert.equal(sentNote(sent[0]), "Sending…");
  sent = sentStep(sent, { type: "accepted", local: "local-1", id: "reply-9" });
  assert.deepEqual([sent[0].id, sent[0].state], ["reply-9", "waiting"]);
  sent = sentStep(sent, { type: "status", id: "reply-9", state: "taken" });
  assert.match(sentNote(sent[0]), /^Queued\./);
  sent = sentStep(sent, { type: "status", id: "reply-9", state: "started" });
  assert.equal(sentNote(sent[0]), "Delivered");
  // Checks can answer out of order: one that began never goes back.
  assert.equal(sentStep(sent, { type: "status", id: "reply-9", state: "waiting" })[0].state, "started");
  // A refusal keeps the engine's reason, and stays a refusal.
  let refused = sentStep([{ id: "r", session: LEAD, text: "x", at: 1, state: "waiting" }], {
    type: "status",
    id: "r",
    state: "refused",
    reason: "The session closed.",
  });
  assert.equal(sentNote(refused[0]), "Not delivered: The session closed.");
  refused = sentStep(refused, { type: "status", id: "r", state: "started" });
  assert.equal(refused[0].state, "refused");
  // One the engine never took may not have been sent. It says so, and is the owner's to send again or dismiss.
  let failed = sentStep(sentStep([], { type: "send", local: "l", session: LEAD, text: "y", at: 2 }), {
    type: "failed",
    local: "l",
    reason: "Agent Connector isn't reachable.",
  });
  assert.deepEqual([failed[0].state, sentNote(failed[0])], ["failed", "Not sent: Agent Connector isn't reachable."]);
  assert.equal(sentNote({ state: "failed" }), "Not sent.");
  failed = sentStep(failed, { type: "dismiss", id: "l" });
  assert.deepEqual(failed, []);
  // A step for another message changes nothing.
  assert.deepEqual(sentStep(sent, { type: "status", id: "other", state: "refused" }), sent);

  // Followed: the engine has it and hasn't said how it ended. A leader's turn can be long, so its age ends nothing:
  // the engine saying that it no longer knows the delivery does (test/team-room-findings.test.ts, B2).
  const all: SentMessage[] = (["sending", "waiting", "taken", "started", "refused", "failed"] as const).map((state) => ({
    id: state,
    session: LEAD,
    text: "t",
    at: 5000,
    state,
  }));
  assert.deepEqual(
    followed(all).map((m) => m.id),
    ["waiting", "taken"],
  );
  const lost = sentStep(sentStep(all, { type: "lost", id: "waiting" }), { type: "lost", id: "started" });
  assert.deepEqual(
    lost.map((m) => m.state),
    ["sending", "unknown", "taken", "started", "refused", "failed"],
    "only one the engine still had is lost; one that was delivered stays delivered",
  );
  assert.deepEqual(
    followed(lost).map((m) => m.id),
    ["taken"],
  );

  // Kept by project, the newest only, and nothing that isn't a message is read back.
  const s = storage();
  // Since the fifth review nothing writes a whole list: each thing that happens to a message is put into what the
  // browser holds at that moment (`changeSent`; two windows over one record are in test/team-room-round5.test.ts).
  assert.deepEqual(readSent(s, "p1"), []);
  // One project's record, as the same steps leave it in the browser. Another project's is already there, and stays.
  s.kept.set(SENT_KEY, JSON.stringify({ p2: all }));
  changeSent(s, "p1", { type: "send", local: "local-1", session: LEAD, text: "Hello", at: 1000 });
  changeSent(s, "p1", { type: "accepted", local: "local-1", id: "reply-9" });
  changeSent(s, "p1", { type: "status", id: "reply-9", state: "taken" });
  assert.deepEqual(changeSent(s, "p1", { type: "status", id: "reply-9", state: "started" }), sent);
  assert.deepEqual([...s.kept.keys()], [SENT_KEY]);
  assert.deepEqual([readSent(s, "p1"), readSent(s, "p2").length, readSent(s, "p3")], [sent, 6, []]);
  // The newest only: what the browser holds is cut at each change, from its oldest end.
  s.kept.set(
    SENT_KEY,
    JSON.stringify({ ...JSON.parse(s.kept.get(SENT_KEY)!), p1: Array.from({ length: SENT_KEPT + 19 }, (_, i) => ({ ...sent[0], id: `m${i}` })) }),
  );
  assert.deepEqual(changeSent(s, "p1", { type: "send", local: `m${SENT_KEPT + 19}`, session: LEAD, text: "The newest", at: 5000 })?.length, SENT_KEPT);
  assert.deepEqual([readSent(s, "p1").length, readSent(s, "p1").at(-1)?.id, readSent(s, "p2").length], [SENT_KEPT, `m${SENT_KEPT + 19}`, 6]);
  s.kept.set(SENT_KEY, JSON.stringify({ p1: [null, "x", { id: 1 }, { id: "ok", session: LEAD, text: "t", at: 1, state: "waiting" }], p2: "no" }));
  assert.deepEqual([readSent(s, "p1").map((m) => m.id), readSent(s, "p2")], [["ok"], []]);
  s.kept.set(SENT_KEY, "{");
  assert.deepEqual(readSent(s, "p1"), []);
  // A record that can't be read is no record: the next message is kept, in a new one.
  assert.equal(changeSent(s, "p1", { type: "send", local: "after", session: LEAD, text: "t", at: 1 })?.length, 1);
  assert.deepEqual(
    readSent(s, "p1").map((m) => m.id),
    ["after"],
  );
  // A browser with no storage, or with a full one, keeps nothing, and says so: the window then holds the record itself.
  assert.equal(changeSent(undefined, "p1", { type: "dismiss", id: "after" }), null);
  const full = { getItem: () => null, setItem: () => assert.fail("full") };
  assert.equal(changeSent(full, "p1", { type: "send", local: "x", session: LEAD, text: "t", at: 1 }), null);
});

test("the composer writes to whoever leads now, and says why it can't and what to do about it", () => {
  const run = teamSample("run");
  const ready = recipient(run);
  // As what the session is written to goes with it: the leader of the open run.
  // As the leader of the run that is open, under the designation it leads by now.
  const designation = run.leader!.designation;
  const inRun = { project: run.project, run: run.run!.id, designation };
  assert.deepEqual(ready, { session: LEAD, name: "Claude Code · Lead the login work", leading: inRun, blocked: null, held: null });
  // It doesn't need a run: the leader can be written to before one and after one, as the project's leader then.
  for (const state of ["no-run", "ended", "paused", "paused-all", "limit", "nothing"] as const) {
    const sample = teamSample(state);
    const open = sample.run !== null && sample.run.state !== "ended";
    assert.equal(open, state !== "no-run" && state !== "ended", state);
    assert.deepEqual(recipient(sample), { ...ready, leading: { project: sample.project, run: open ? sample.run!.id : null, designation } }, state);
  }
  assert.deepEqual(recipient(teamSample("no-leader")), {
    session: null,
    name: "the leader",
    // Nobody leads, so there is no designation to name, and nothing is sent.
    leading: { project: run.project, run: run.run!.id },
    blocked: { why: "Nobody leads yet. Choose a leader to write to.", fix: "choose-leader" },
    held: null,
  });
  const closed = recipient(teamSample("leader-closed"));
  assert.deepEqual([closed.session, closed.blocked?.fix], [LEAD, "choose-leader"]);
  assert.match(closed.blocked?.why ?? "", /is closed\. Agent Connector doesn't open it/);
  // A session the app can't write into: its own conversation is where to write.
  const data = teamSample("run");
  const unreachable = recipient({ ...data, sessions: data.sessions.map((s) => (s.session === LEAD ? { ...s, replies: false } : s)) });
  assert.deepEqual(
    [unreachable.blocked?.fix, unreachable.blocked?.why],
    ["open-session", "Agent Connector can't write to Claude Code · Lead the login work from here. Write in its own conversation."],
  );

  // Quick prompts only fill the composer. With a run open they ask about it; without one, about the next.
  assert.deepEqual(
    quickPrompts(teamSample("run")).map((q) => q.id),
    ["status", "blockers", "review", "priorities"],
  );
  assert.deepEqual(
    quickPrompts(teamSample("ended")).map((q) => q.id),
    ["status", "blockers", "plan"],
  );
  for (const q of [...quickPrompts(teamSample("run")), ...quickPrompts(teamSample("no-run"))]) assert.ok(q.label && q.text.trim().length > 10, q.id);
});

test("the leader's menu: who leads, who could, and each one's action is the existing designation", () => {
  const data = teamSample("run");
  const options = leaderOptions(data);
  assert.deepEqual(
    options.map((o) => [o.session, o.current, o.other, o.help, o.action?.to ?? null]),
    [
      [LEAD, true, false, "Leads now · Ready", null],
      [AUTH, false, false, "Working", "designate"],
      [DOCS, false, false, "Available", "designate"],
      // Sessions with no part in the project yet: the engine checks each when it is chosen.
      [MOBILE, false, true, "Available · checked when chosen", "designate"],
      ["codex:sample-old-lead", false, true, "Closed · checked when chosen", "designate"],
    ],
  );
  assert.equal(new Set(options.map((o) => o.session)).size, options.length, "each session once");
  // During a run the new leader is the run's as well: one action, and the run stays the same run.
  for (const o of options.slice(1))
    assert.deepEqual(o.action, { to: "designate", project: data.project, session: o.session, role: "sample-lead-role", run: data.run?.id });
  // Nobody leads: nobody is marked, and every session can be chosen.
  const none = leaderOptions(teamSample("no-leader"));
  assert.ok(none.length > 0 && none.every((o) => !o.current && o.action !== null));
  // A closed leader still leads, and the menu says how it stands.
  assert.deepEqual(leaderOptions(teamSample("leader-closed"))[0].help, "Leads now · Leader closed");
});

test("a long answer is shown by its beginning, cut at a line or a word, and a short one whole", () => {
  assert.equal(brief("Short."), "Short.");
  const lines = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}`).join("\n");
  assert.equal(brief(lines), `${Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`).join("\n")}…`);
  const long = "word ".repeat(400).trim();
  const cut = brief(long);
  assert.ok(cut.length <= 901 && cut.endsWith("word…") && long.startsWith(cut.slice(0, -1)));
  const unbroken = "x".repeat(2000);
  assert.equal(brief(unbroken), `${"x".repeat(900)}…`);
  assert.equal(brief("x".repeat(900)), "x".repeat(900));
});
