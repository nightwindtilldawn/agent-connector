// What the Team page shows for where the owner is, and what becomes of what they typed for it (web/src/team-place.ts,
// web/src/team-address.ts; docs/team-conversation.md, "Who a message is for"). The page's own wiring, taken out of the
// page so that each rule is held here: one view and one draft for a session, a view that stays under its words, a
// draft that is never anybody else's by itself, and words that go back only to who they were written for.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { address, type KeptAddress, keptAfterChoice, keptAfterTyping, keptFor, keptOf, type TeamView, UNADDRESSED, viewKey } from "../web/src/team-address.ts";
import { composeTeam, withOwn } from "../web/src/team-compose.ts";
import type { TeamAnswers, TeamPageData, TeamTarget } from "../web/src/team-contract.ts";
import { heardIn, holdsWords, looking, NO_WORKSTREAM, OTHER_DRAFT, placeFor, putBack } from "../web/src/team-place.ts";
import { feed, outgoing, roster, type SentMessage } from "../web/src/team-room.ts";
import type { Roster } from "../web/src/team-roster.ts";
import { teamSample } from "../web/src/team-sample.ts";
import { messageKey, recipientKey, unsaved, usedDraft } from "../web/src/team-unsaved.ts";

const LEAD = "claude:sample-lead";
const AUTH = "codex:sample-auth";
const MOBILE = "codex:sample-mobile";
const DOCS = "claude:sample-docs";
const LOGIN = "ws-login";
const agentName = (agent: string) => (agent === "codex" ? "Codex" : "Claude Code");
const stamp = (n: number) => String(n).repeat(64).slice(0, 64);
const STAMPS = { [LEAD]: stamp(1), [AUTH]: stamp(2), [MOBILE]: stamp(3), [DOCS]: stamp(4) };

/** The sample's run, with the engine's list of who can be written to: each session with a stamp of its own. */
const base = teamSample("run");
const withStamps = (data: TeamPageData, stamps: Record<string, string> = STAMPS) => ({
  ...data,
  recipients: Object.entries(stamps).map(([session, s]) => ({ session, agent: session.split(":")[0], title: null, roles: [], stamp: s })),
});
const run = withStamps(base);
const p = run.project;
const at = (data: TeamPageData, team: Pick<Roster, "sessions" | "groups">, view: TeamView, kept?: KeptAddress, recent?: (session: string) => number) =>
  address(data, team as Roster, view, kept, "current", agentName, recent);
/** The roster once some sessions are no longer listed: they closed and were taken off it. */
const without = (team: Roster, ...gone: string[]): Roster => {
  const stays = <S extends { session: string }>(list: readonly S[]) => list.filter((s) => !gone.includes(s.session));
  return {
    ...team,
    sessions: stays(team.sessions),
    groups: team.groups
      .map((g) => ({
        ...g,
        sessions: stays(g.sessions),
        providers: g.providers.map((q) => ({ ...q, sessions: stays(q.sessions) })).filter((q) => q.sessions.length),
      }))
      .filter((g) => g.sessions.length),
  };
};
/** What a window keeps of drafts, as web/src/team-unsaved.ts does, for one test. */
const kept = (start: Record<string, unknown> = {}) => {
  const all = new Map(Object.entries(start));
  return { all, read: (key: string) => all.get(key), holds: (view: TeamView) => holdsWords(p, view, (key) => all.get(key)) };
};
const nothing = () => false;
const page = readFileSync(new URL("../web/src/TeamPage.tsx", import.meta.url), "utf8");

// ---- a project whose workstreams run on their own, as the page composes it ----

const project = "C:/example/store";
const [G1, G2] = ["test:general-1", "test:general-2"];
const streams = ["a", "b"];
const listed = (key: string, title: string) => ({ key, agent: "test", title, state: "idle", working: false });
const grant = (scope: string) => ({
  id: `d-${scope}`,
  project,
  session: `test:${scope}`,
  scope,
  actions: [{ action: "propose" }, { action: "offer" }],
  role: "lead",
  label: "Leader",
  state: "live",
  createdAt: 1,
  endedAt: null,
});
const everyone = [G1, G2, ...streams.map((s) => grant(s).session)];
const context = {
  project,
  sessions: [listed(G1, "Alpha helper"), listed(G2, "Beta helper"), ...streams.map((s) => listed(grant(s).session, `Lead ${s}`))],
  placed: new Map(),
  requests: [],
  agentName: (id: string) => id,
};
const targets: TeamTarget[] = streams.map((scope, i) => ({
  project,
  scope,
  designation: grant(scope).id,
  session: grant(scope).session,
  run: `r-${scope}`,
  epoch: 100 + i,
}));
const said = (id: string, time: number, text: string) => ({ id, role: "assistant", at: time, text });
const own = {
  [G1]: { items: [said("g1-1", 100, "Alpha: done with the first pass.")], cut: false },
  [G2]: { items: [said("g2-1", 200, "Beta: I have a question.")], cut: false },
};
const answers = (scope: string | null): TeamAnswers =>
  ({
    scope,
    board: {
      projects: [{ project, mode: "ask", team: "ask" }],
      roles: [{ id: "lead", label: "Leader", actions: ["propose", "offer"] }],
      designations: [],
      roleScopes: { grants: streams.map(grant), ended: [], tasks: [] },
      tasks: [],
    },
    runs: {
      execution: { mode: "workstreams", revision: 1, targets: structuredClone(targets) },
      pausedAll: { paused: false, at: 0 },
      runs: streams.map((id) => ({
        id: `r-${id}`,
        project,
        state: "running",
        goal: `goal-${id}`,
        startedAt: 10,
        endedAt: null,
        pausedAt: null,
        tasks: [],
        leader: grant(id).id,
        leaderSession: grant(id).session,
        leaderScope: id,
        leaderLacks: [],
        leaders: [{ designation: grant(id).id, session: grant(id).session, from: 10, until: null }],
        turnsUsed: 0,
        turnLimit: 12,
        latestPlan: { revision: 1, state: "approved" },
      })),
    },
    plans: null,
    workstreams: streams.map((id) => ({ id, name: `stream-${id}`, state: "active", purpose: "" })),
    wakes: null,
    projectWakes: [],
    messaging: true,
    updates: null,
    candidates: everyone.map((session) => ({ session })),
    recipients: everyone.map((session, i) => ({ session, agent: "test", title: null, roles: [], stamp: stamp(i + 1) })),
    unlisted: [],
    talks: {},
    own,
  }) as unknown as TeamAnswers;
const composed = (scope: string | null) => composeTeam(answers(scope), context as never);
const name = (id: string) => id;

test("a session in no workstream is shown as itself whatever workstream was open: one view, one draft, and it is who the composer writes to", () => {
  const inA = composed("a");
  const team = roster(inA);
  assert.equal(inA.target?.scope, "a", "workstream a is open");
  assert.equal(team.sessions.find((s) => s.session === G1)?.place.workstream, null, "and this session is in none");
  // The owner presses it in the left column, which names no workstream for a session.
  assert.deepEqual(placeFor(team, true, { stream: null, session: G1 }), { stream: null, session: G1 });
  // The workstream that was open is not its place, also where a caller names it.
  assert.deepEqual(placeFor(team, true, { stream: "a", session: G1 }), { stream: null, session: G1 });
  // A session that leads a workstream is shown in that one.
  assert.equal(placeFor(team, true, { stream: null, session: "test:b" }).stream, "b");
  // Where one session leads the whole project nothing is moved: a session is picked beside what is shown.
  assert.deepEqual(placeFor(team, false, { stream: null, session: G1 }), { stream: null, session: G1 });
  assert.deepEqual(placeFor(team, true, { stream: "a", session: null }), { stream: "a", session: null }, "a workstream is itself");

  // Shown as itself: it is the recipient, as itself, and it is among those offered.
  const all = composed(null);
  const seen = looking(roster(all), { session: G1 }, null, nothing);
  assert.deepEqual(seen, { view: { kind: "session", stream: null, session: G1 }, only: G1, provider: null, group: null, among: null });
  const to = address(all, roster(all), seen.view, undefined, "current", name);
  assert.deepEqual([to.to.session, to.to.direct, to.to.held, to.why], [G1, { project, stamp: stamp(1) }, null, "own"]);
  assert.ok(to.options.some((o) => o.session === G1));

  // A place kept from before, with the workstream that was open then: the same draft, and still that session, as
  // itself. Never "choose one session" with the session missing from the list, and never a second draft for it.
  const stale: TeamView = { kind: "session", stream: "a", session: G1 };
  assert.equal(viewKey(project, stale), viewKey(project, seen.view));
  const still = address(inA, team, stale, undefined, "current", name);
  assert.deepEqual([still.to.session, still.to.direct, still.to.held, still.option?.as], [G1, { project, stamp: stamp(1) }, null, "session"]);
  assert.match(page, /const next = placeFor\(team, independent, picked\);/, "the page asks here where a pick leads");
});

test("from all workstreams, a session or an agent's row in no workstream has its own conversation, and its suggestion goes by that", () => {
  const all = composed(null);
  const team = roster(all);
  assert.deepEqual(
    team.groups.find((g) => g.id === "none")?.sessions.map((s) => s.session),
    [G1, G2],
  );
  // Nothing picked: all of it, which the page shows as the summary of the workstreams.
  assert.deepEqual(looking(team, { session: null }, null, nothing).view, { kind: "all" });
  // An agent's row outside every workstream: that group's own view, with its sessions.
  const seen = looking(team, { session: null, agent: "test", group: "none" }, null, nothing);
  assert.deepEqual(seen, {
    view: { kind: "group", stream: null, group: "none", agent: "test", sessions: [G1, G2] },
    only: null,
    provider: "test",
    group: "none",
    among: [G1, G2],
  });
  // The page shows the summary only where the view is all of it, and else the view's own feed.
  assert.match(page, /const summary = overview && view\.kind === "all";/);
  assert.match(page, /const items = summary\s+\? feed\(talk, \{ stream: null, session: coordinator \?\? ""/);
  assert.match(page, /const ownTalk = overview \? !summary && overTab === "talk" : tab === "talk";/);
  assert.match(page, /\) : summary \? \(\s+<AllWorkstreams/);
  assert.match(page, /const heard = heardIn\(items\);/);

  const talk = withOwn(all, own as never, seen.among ?? [], undefined);
  const items = feed(talk, { stream: null, session: seen.only, agent: seen.provider, among: seen.among, text: "" }, [], 0);
  assert.deepEqual(
    items.flatMap((i) => (i.kind === "said" ? [[i.session, i.text]] : [])),
    [
      [G1, "Alpha: done with the first pass."],
      [G2, "Beta: I have a question."],
    ],
    "each line under the session it is from, in the order things happened",
  );
  // The one last heard of in that feed is suggested, and not the first listed.
  const suggested = address(all, team, seen.view, undefined, "current", name, heardIn(items));
  assert.deepEqual([suggested.to.session, suggested.why, suggested.to.direct], [G2, "suggested", { project, stamp: stamp(2) }]);
  // What the coordinator's feed holds says nothing of them: by it, nobody was heard of.
  const coordinators = feed(talk, { stream: null, session: "", also: [], text: "" }, [], 0);
  assert.equal(heardIn(coordinators)(G2), 0);
});

test("a session or an agent's row that is no longer listed keeps its view while it holds words: they stay in sight, and go to nobody else", () => {
  const team = roster(run);
  const place = { session: AUTH };
  const view: TeamView = { kind: "session", stream: null, session: AUTH };
  assert.deepEqual(looking(team, place, null, nothing).view, view);
  // It closed and was taken off the list. With nothing typed and nothing kept, the page shows what it was part of.
  const left = without(team, AUTH);
  const data = withStamps(base, { [LEAD]: stamp(1), [MOBILE]: stamp(3), [DOCS]: stamp(4) });
  assert.deepEqual(looking(left, place, null, kept().holds), { view: { kind: "all" }, only: null, provider: null, group: null, among: null });
  assert.deepEqual(looking(left, place, LOGIN, kept().holds).view, { kind: "stream", stream: LOGIN });

  // With a draft begun for it: the view stays, with the draft, under the same key.
  const began = at(run, team, view).auto!;
  assert.deepEqual(began, { session: AUTH, id: `D:${stamp(2)}`, chosen: false });
  const drafting = kept({ [viewKey(p, view)]: "Check the token refresh.", [recipientKey(viewKey(p, view))]: began });
  const seen = looking(left, place, null, drafting.holds);
  assert.deepEqual([seen.view, seen.only], [view, AUTH]);
  const held = at(data, left, seen.view, keptFor("Check the token refresh.", began));
  assert.deepEqual([held.to.session, held.to.held], [AUTH, { why: "Session unavailable. Choose another recipient.", retry: false, choose: true }]);
  assert.equal(outgoing(held.to, "Check the token refresh."), null, "nothing is sent, to it or to the leader in its place");
  assert.equal(held.auto, null, "and the view has no recipient of its own any more");
  // There is somebody to choose: every session of the project, none of them taken by itself.
  assert.deepEqual(held.options.map((o) => o.session).sort(), [DOCS, LEAD, MOBILE].sort());
  const picked = keptAfterChoice(held.auto, held.options.find((o) => o.session === LEAD)!, true);
  assert.deepEqual([picked?.session, picked?.chosen], [LEAD, true]);
  assert.equal(at(data, left, seen.view, picked).to.held, null, "the owner's pick is sent to");
  // Words with nothing kept for them stay too, and are nobody's.
  const words = kept({ [viewKey(p, view)]: "Still there?" });
  const unbound = at(data, left, looking(left, place, null, words.holds).view, keptFor("Still there?", undefined));
  assert.deepEqual([unbound.to.session, unbound.to.held?.why], [null, "Session unavailable. Choose another recipient."]);
  // A session the owner chose for the view keeps it as well, with nothing typed.
  const chose = kept({ [recipientKey(viewKey(p, view))]: { session: LEAD, id: "x", chosen: true } });
  assert.equal(looking(left, place, null, chose.holds).only, AUTH);

  // An agent's row: shown while its group is listed; once the group is gone, only while it holds words.
  const row = { session: null, agent: "codex", group: LOGIN };
  const group = looking(team, row, LOGIN, nothing);
  assert.deepEqual(group, {
    view: { kind: "group", stream: LOGIN, group: LOGIN, agent: "codex", sessions: [AUTH] },
    only: null,
    provider: "codex",
    group: LOGIN,
    among: [AUTH],
  });
  const emptied = without(team, AUTH, DOCS);
  assert.equal(
    emptied.groups.some((g) => g.id === LOGIN),
    false,
  );
  assert.deepEqual(looking(emptied, row, LOGIN, kept().holds).view, { kind: "stream", stream: LOGIN }, "nothing held: the workstream");
  const typed = kept({ [viewKey(p, group.view)]: "Rebase, please." });
  const goneRow = looking(emptied, row, LOGIN, typed.holds);
  assert.deepEqual(goneRow, {
    view: { kind: "group", stream: LOGIN, group: LOGIN, agent: "codex", sessions: [] },
    only: null,
    provider: "codex",
    group: LOGIN,
    among: [],
  });
  const nobody = at(data, emptied, goneRow.view, keptFor("Rebase, please.", began));
  assert.deepEqual([nobody.to.session, nobody.to.held?.why, nobody.to.held?.choose], [AUTH, "Session unavailable. Choose another recipient.", true]);
  assert.equal(outgoing(nobody.to, "Rebase, please."), null);
  // The row left a group that is still listed: its sessions are none, and nobody is written to in their place.
  const rowGone = looking(without(team, AUTH), row, LOGIN, nothing);
  assert.deepEqual([rowGone.view.kind, rowGone.among], ["group", []]);
  assert.equal(at(data, without(team, AUTH), rowGone.view).to.held?.why, "No session here can be written to.");
  // Before anything was read there is no list to go by.
  assert.deepEqual(looking(null, place, LOGIN, () => true).view, { kind: "stream", stream: LOGIN });
  assert.match(page, /looking\(team, place, shown, \(of\) => holdsWords\(here, of, unsaved\.get\)\)/);
});

test("in an agent's row a session the owner picked stays the recipient, also when it was the one suggested", () => {
  const team = roster(run);
  const both: Roster = {
    ...team,
    groups: team.groups.map((g) => (g.id === LOGIN ? { ...g, sessions: [...g.sessions, team.sessions.find((s) => s.session === MOBILE)!] } : g)),
  };
  const view: TeamView = { kind: "group", stream: LOGIN, group: LOGIN, agent: "codex", sessions: [AUTH, MOBILE] };
  const heard = (last: string) => (session: string) => (session === last ? 2 : 1);
  const first = at(run, both, view, undefined, heard(MOBILE));
  assert.deepEqual([first.to.session, first.why], [MOBILE, "suggested"]);
  // The owner picks the very session the page suggested, with nothing typed yet.
  const chosen = keptAfterChoice(first.auto, first.option!, false, true);
  assert.deepEqual(chosen, { session: MOBILE, id: `D:${stamp(3)}`, chosen: true });
  assert.deepEqual(keptAfterChoice(first.auto, first.option!, true, true), chosen, "and the same with a draft");
  // The other session speaks: the suggestion would move, and the owner's pick does not.
  const later = at(run, both, view, keptFor("", chosen), heard(AUTH));
  assert.deepEqual([later.to.session, later.why, later.to.held, later.auto?.session], [MOBILE, "chosen", null, AUTH]);
  assert.equal(at(run, both, view, undefined, heard(AUTH)).to.session, AUTH, "without a pick it follows who was heard of last");
  // Elsewhere the view's own recipient, picked again, is no choice against the view.
  const all = at(run, team, { kind: "all" });
  assert.equal(keptAfterChoice(all.auto, all.option!, false), undefined);
  assert.match(page, /keptAfterChoice\(addressed\.auto, chosen, draft !== "", view\.kind === "group"\)/);
});

test("a draft begun while nobody could be written to is nobody's until the owner picks, also once a recipient is there", () => {
  const team = roster(run);
  const streamsOnly = { ...run, streams: [], target: null } as unknown as TeamPageData;
  const none = at(streamsOnly, team, { kind: "all" });
  assert.deepEqual([none.to.session, none.auto, none.to.blocked], [null, null, null], "no coordinator: nobody, and the field takes text");
  // The owner types. Nothing is kept for anybody.
  const begun = keptAfterTyping(undefined, "", "Who", none.auto);
  assert.deepEqual(begun, UNADDRESSED);
  assert.equal(keptAfterTyping(begun, "Who", "Who coordinates?", none.auto), begun);
  // A coordinator is appointed while the draft stands.
  const coordinated = { ...streamsOnly, coordinator: { session: DOCS, designation: "d-coordinator" } };
  assert.equal(at(coordinated, team, { kind: "all" }).to.session, DOCS, "a view without a draft writes to it");
  const held = at(coordinated, team, { kind: "all" }, keptFor("Who coordinates?", begun));
  assert.deepEqual(
    [held.to.session, held.to.blocked, held.to.held],
    [null, null, { why: "This was begun with nobody to write to. Choose the recipient to send it.", retry: false, choose: true }],
  );
  assert.equal(outgoing(held.to, "Who coordinates?"), null, "the draft is not the coordinator's by itself");
  // Typing on changes nothing about that: the recipient that appeared is not taken up with the next keystroke.
  assert.equal(keptAfterTyping(begun, "Who coordinates?", "Who coordinates? And", held.auto), begun);
  // The owner picks the coordinator: the draft is then held to it as it is now, and sent.
  const confirmed = keptAfterChoice(held.auto, held.options.find((o) => o.session === DOCS)!, true);
  assert.deepEqual(confirmed, { session: DOCS, id: `D:${stamp(4)}`, chosen: false });
  const sends = at(coordinated, team, { kind: "all" }, keptFor("Who coordinates?", confirmed));
  assert.deepEqual([sends.to.session, sends.to.held, outgoing(sends.to, "Who coordinates?")?.direct], [DOCS, null, { project: p, stamp: stamp(4) }]);

  // Words that are in a view's draft with nothing kept for them, however they came there, are held the same way.
  const loose = at(run, team, { kind: "all" }, keptFor("Merge it.", undefined));
  assert.deepEqual([loose.to.session, loose.to.held?.choose, outgoing(loose.to, "Merge it.")], [null, true, null]);
  // With nothing typed the view follows its own recipient, and what was kept for a draft that is gone holds nothing.
  assert.equal(keptFor("", begun), undefined);
  assert.equal(keptAfterTyping(begun, "Who", undefined, held.auto), undefined);
  assert.deepEqual([at(run, team, { kind: "all" }, keptFor("", undefined)).to.session, at(run, team, { kind: "all" }).to.held], [LEAD, null]);
  // A draft that begins is for the view's own recipient at that moment, and a session the owner chose stays through it all.
  const ownNow = at(run, team, { kind: "all" }).auto;
  assert.deepEqual(keptAfterTyping(undefined, "", "Go", ownNow), ownNow);
  assert.deepEqual(keptAfterTyping({ session: LEAD, id: "L:old", chosen: false }, "", "Go", ownNow), ownNow, "nothing left over is taken up");
  const choice: KeptAddress = { session: AUTH, id: `D:${stamp(2)}`, chosen: true };
  for (const [was, text] of [
    ["", "Go"],
    ["Go", "Go on"],
    ["Go", undefined],
  ] as const)
    assert.equal(keptAfterTyping(choice, was, text, ownNow), choice);
  assert.equal(keptFor("", choice), choice);
  assert.match(page, /address\(data, team, view, keptFor\(draft, keptTo\), state, agentName, heard\)/);
  assert.match(page, /const next = keptAfterTyping\(keptTo, draft, text, addressed\.auto\);/);
});

const failed = (session: string, text: string, more: Partial<SentMessage>): SentMessage => ({
  id: `local:1:x:${text.length}`,
  session,
  text,
  at: 1,
  state: "failed",
  ...more,
});
const asLeader = { project: p, run: "run-sample", designation: base.leader!.designation };
const toAuth = failed(AUTH, "Failed for auth", { direct: { project: p, stamp: stamp(2) } });
const toLead = failed(LEAD, "Failed for the leader", { leading: asLeader });
const allKey = messageKey(p, null);
const authView: TeamView = { kind: "session", stream: null, session: AUTH };
const authKey = viewKey(p, authView);
const canOpen = (stream: string | null) => stream === null || stream === LOGIN;
/** What the page does with a message's words once `putBack` says where they go. */
const apply = (store: ReturnType<typeof kept>, m: SentMessage) => {
  const back = putBack(p, m, store.read, canOpen);
  if ("why" in back) return back;
  store.all.set(recipientKey(back.key), back.to);
  store.all.set(back.key, back.text);
  return back;
};

test("editing a failed message written to a session as itself never touches the draft the owner looks at: its words go to that session's own view", () => {
  const team = roster(run);
  // Team chat, with a failed message to Auth in sight. The owner picked Mobile there and typed for it.
  const mobile: KeptAddress = { session: MOBILE, id: `D:${stamp(3)}`, chosen: true };
  const store = kept({ [allKey]: "Private for mobile", [recipientKey(allKey)]: mobile });
  const back = apply(store, toAuth);
  assert.deepEqual(back, {
    key: authKey,
    text: "Failed for auth",
    to: { session: AUTH, id: `D:${stamp(2)}`, chosen: false },
    place: { stream: null, session: AUTH },
  });
  // What was typed for Mobile is as it was, and still Mobile's alone.
  assert.deepEqual([store.read(allKey), store.read(recipientKey(allKey))], ["Private for mobile", mobile]);
  const chat = at(run, team, { kind: "all" }, keptFor(store.read(allKey) as string, store.read(recipientKey(allKey)) as KeptAddress));
  assert.deepEqual(outgoing(chat.to, store.read(allKey) as string), {
    from: "Team chat",
    role: "Worker",
    place: "Mobile app",
    session: MOBILE,
    text: "Private for mobile",
    leading: chat.to.leading,
    direct: { project: p, stamp: stamp(3) },
  });
  // Auth's words are in Auth's own view, for Auth as it was written to.
  const seen = looking(team, back.place, null, store.holds);
  assert.deepEqual(seen.view, authView);
  const own = at(run, team, seen.view, keptFor(store.read(authKey) as string, store.read(recipientKey(authKey)) as KeptAddress));
  assert.deepEqual([own.to.session, own.to.held, own.why], [AUTH, null, "own"], "no choice is left on the view");
  assert.deepEqual([outgoing(own.to, "Failed for auth")?.session, outgoing(own.to, "Failed for auth")?.direct], [AUTH, { project: p, stamp: stamp(2) }]);
  // Its part changed since it was written: held until the owner confirms. Gone from the list: the view stays, held.
  const changed = withStamps(base, { ...STAMPS, [AUTH]: stamp(9) });
  assert.equal(
    at(changed, team, seen.view, store.read(recipientKey(authKey)) as KeptAddress).to.held?.why,
    "This session's part changed. Confirm the recipient again.",
  );
  const left = without(team, AUTH);
  const stays = looking(left, back.place, null, store.holds);
  assert.equal(stays.only, AUTH);
  assert.equal(
    at(withStamps(base, { [LEAD]: stamp(1) }), left, stays.view, store.read(recipientKey(authKey)) as KeptAddress).to.held?.why,
    "Session unavailable. Choose another recipient.",
  );

  // direct, onto a draft for the same session as it was then: one draft, both texts, still that session's.
  const second = apply(store, failed(AUTH, "And one more", { direct: { project: p, stamp: stamp(2) } }));
  assert.deepEqual(
    ["text" in second && second.text, "to" in second && second.to],
    ["Failed for auth\nAnd one more", { session: AUTH, id: `D:${stamp(2)}`, chosen: false }],
  );
  // direct, onto a draft for the same session as it is now, written to as it was before its part changed: not merged.
  assert.deepEqual(apply(store, failed(AUTH, "Older", { direct: { project: p, stamp: stamp(8) } })), { why: OTHER_DRAFT });
  // direct, onto a draft the owner addressed to another session in that view (direct/direct), or to the leader (direct/leader).
  for (const other of [mobile, { ...at(run, team, { kind: "all" }).auto!, chosen: true }]) {
    const busy = kept({ [authKey]: "For someone else", [recipientKey(authKey)]: other });
    assert.deepEqual(apply(busy, toAuth), { why: OTHER_DRAFT });
    assert.deepEqual([busy.read(authKey), busy.read(recipientKey(authKey))], ["For someone else", other], "nothing is added, and nobody's recipient changes");
  }
  // Words there with nothing kept for them are nobody's: nothing is added to them either.
  assert.deepEqual(apply(kept({ [authKey]: "Loose words" }), toAuth), { why: OTHER_DRAFT });
  // A field with only blanks in it holds no draft.
  assert.equal("text" in apply(kept({ [authKey]: "  \n" }), toAuth), true);
});

test("editing a failed message to a leader puts it where its leader is written to, held to that leader as it was: never onto a draft for somebody else", () => {
  const team = roster(run);
  // leader/direct: the team's draft is for a session the owner chose. The two are not merged, and the message stays.
  const mobile: KeptAddress = { session: MOBILE, id: `D:${stamp(3)}`, chosen: true };
  const busy = kept({ [allKey]: "Private for mobile", [recipientKey(allKey)]: mobile });
  assert.deepEqual(apply(busy, toLead), { why: OTHER_DRAFT });
  assert.deepEqual([busy.read(allKey), busy.read(recipientKey(allKey))], ["Private for mobile", mobile]);

  // Nothing typed there: the words go in, for the leader as the message named it.
  const own = at(run, team, { kind: "all" }).auto!;
  const store = kept();
  const back = apply(store, toLead);
  // Held to what a draft begun for that leader keeps, and to the run the message was written in besides.
  const written = { ...own, run: asLeader.run };
  assert.deepEqual(back, { key: allKey, text: "Failed for the leader", to: written, place: { stream: null, session: null } });
  assert.deepEqual(keptOf(toLead), written);
  const sends = at(run, team, { kind: "all" }, keptFor("Failed for the leader", written));
  assert.deepEqual([sends.to.session, sends.to.held, sends.to.direct], [LEAD, null, undefined]);
  // Onto a draft begun for the same leader, as it led then: one draft.
  const more = apply(store, failed(LEAD, "And this", { leading: asLeader }));
  assert.deepEqual(["text" in more && more.text, "to" in more && more.to], ["Failed for the leader\nAnd this", written]);

  // A changed leader. Another session leads now: the words are put back for who they were written to, and held.
  const other = { ...run, leader: { ...run.leader!, session: DOCS, designation: "designation-docs" } };
  const put = apply(kept(), toLead);
  assert.ok("to" in put);
  const held = at(other, team, { kind: "all" }, keptFor(put.text, put.to));
  assert.deepEqual([held.to.session, held.to.held], [LEAD, { why: "Leader changed. Confirm the recipient again.", retry: false, choose: true }]);
  assert.equal(outgoing(held.to, put.text), null, "nothing goes to the new leader, or to the former one, unasked");
  // The owner already began a draft for the new leader there: the earlier leader's words are not added to it.
  const begun = at(other, team, { kind: "all" }).auto!;
  assert.equal(begun.session, DOCS);
  const forNew = kept({ [allKey]: "For the new leader", [recipientKey(allKey)]: begun });
  assert.deepEqual(apply(forNew, toLead), { why: OTHER_DRAFT });
  assert.deepEqual([forNew.read(allKey), forNew.read(recipientKey(allKey))], ["For the new leader", begun]);
  // The same session appointed again, a run that ended, another run: no longer what the message was written to.
  const changes: Array<[string, TeamPageData]> = [
    ["appointed again", { ...run, leader: { ...run.leader!, designation: "designation-again" } }],
    ["the run ended", { ...run, run: { ...run.run!, state: "ended" as const } }],
    ["another run", { ...run, run: { ...run.run!, id: "run-next" } }],
  ];
  for (const [what, data] of changes) {
    const now = at(data, team, { kind: "all" }, keptFor(put.text, put.to));
    assert.deepEqual(
      [now.to.session, now.to.held?.why, outgoing(now.to, put.text)],
      [LEAD, "The run or the leader's appointment changed. Confirm the recipient again.", null],
      what,
    );
    // A draft begun for the leader under another appointment is another recipient's draft. One begun for the same
    // appointment, in another run or outside one, is the same leader's: the words join it, and the whole draft is
    // then held as the words alone would be, until the owner confirms who it is for.
    const begunNow = at(data, team, { kind: "all" }).auto!;
    const fresh = kept({ [allKey]: "Typed since", [recipientKey(allKey)]: begunNow });
    const joined = apply(fresh, toLead);
    if (what === "appointed again") assert.deepEqual(joined, { why: OTHER_DRAFT }, what);
    else {
      assert.ok("to" in joined, what);
      assert.deepEqual([joined.text, joined.to], ["Typed since\nFailed for the leader", { ...begunNow, run: put.to.run }], what);
      const both = at(data, team, { kind: "all" }, keptFor(joined.text, joined.to));
      assert.deepEqual([both.to.held?.choose, outgoing(both.to, joined.text)], [true, null], what);
    }
  }
  // The owner's own draft has no run of its own, and is held by none: typed in the run, it goes out after it.
  const typed = at(run, team, { kind: "all" }).auto!;
  assert.equal(typed.run, undefined);
  assert.equal(at({ ...run, run: { ...run.run!, state: "ended" as const } }, team, { kind: "all" }, keptFor("Typed in the run", typed)).to.held, null);
  // A record from before the page kept what its leader led as matches nothing: put back, it is held.
  const old = apply(kept(), failed(LEAD, "From an earlier version", {}));
  assert.ok("to" in old);
  assert.equal(at(run, team, { kind: "all" }, keptFor(old.text, old.to)).to.held?.choose, true);

  // A workstream's: into that workstream's draft, wherever the owner is. One whose workstream is gone stays as it is.
  const target: TeamTarget = { project: p, scope: LOGIN, run: "run-login", designation: "d-login", session: LEAD, epoch: 7 };
  const scoped = apply(kept(), failed(LEAD, "For login", { stream: LOGIN, target }));
  assert.deepEqual(["key" in scoped && scoped.key, "place" in scoped && scoped.place], [messageKey(p, LOGIN), { stream: LOGIN, session: null }]);
  assert.deepEqual("to" in scoped && scoped.to, keptOf({ session: LEAD, target }));
  assert.notDeepEqual(keptOf({ session: LEAD, target }), keptOf({ session: LEAD, target: { ...target, epoch: 8 } }), "the whole target, its epoch included");
  assert.deepEqual(
    keptOf({ session: LEAD, target }),
    keptOf({ session: LEAD, target: { epoch: 7, session: LEAD, designation: "d-login", run: "run-login", scope: LOGIN, project: p } }),
  );
  assert.deepEqual(apply(kept(), failed(LEAD, "For a workstream that is gone", { stream: "ws-gone", leading: asLeader })), { why: NO_WORKSTREAM });
  // One written to a session as itself needs no workstream to go back to.
  assert.equal("key" in apply(kept(), failed(AUTH, "Direct", { stream: "ws-gone", direct: { project: p, stamp: stamp(2) } })), true);

  // The page says why where the words stay, offers "Edit it" only where they can go, and takes the message out of
  // the record only once its words are in a draft.
  assert.match(page, /editWhy=\{\(m\) => \{\s+const back = putBack\(here, m, unsaved\.get, canOpen\);\s+return "why" in back \? back\.why : null;/);
  assert.match(
    page,
    /if \("why" in back\) return;[\s\S]{0,400}unsaved\.set\(recipientKey\(back\.key\), back\.to\);\s+unsaved\.set\(back\.key, back\.text\);\s+setPlace\(back\.place\);[\s\S]{0,200}mail\.dismiss\(m\.id\);\s+arriveAt\(field\.current\);/,
  );
  const message = readFileSync(new URL("../web/src/TeamOwnerMessage.tsx", import.meta.url), "utf8");
  assert.match(message, /const noEdit = sent && failed && takeBack \? editWhy\(sent\) : null;/);
  assert.match(message, /\{takeBack && noEdit === null && \(/);
});

test("starting a run from the draft leaves nothing that would hold the empty field, and a session the owner chose stays", () => {
  const project1 = "place-test";
  const key = messageKey(project1, "w1");
  const from = { kind: "draft" as const, text: "goal", draftStream: "w1" };
  const begun: KeptAddress = { session: LEAD, id: "L:as-it-led-before-the-run", chosen: false };
  unsaved.set(key, "goal");
  unsaved.set(recipientKey(key), begun);
  // The form was opened from the draft and its goal rewritten: the draft, and who it is for, stay.
  usedDraft(project1, "another goal", from);
  assert.deepEqual([unsaved.get(key), unsaved.get(recipientKey(key))], ["goal", begun]);
  usedDraft(project1, "goal", from);
  assert.deepEqual([unsaved.get(key), unsaved.get(recipientKey(key))], [undefined, undefined], "the recipient goes with the words");
  const choice: KeptAddress = { session: AUTH, id: `D:${stamp(2)}`, chosen: true };
  unsaved.set(key, "goal");
  unsaved.set(recipientKey(key), choice);
  usedDraft(project1, "goal", from);
  assert.deepEqual([unsaved.get(key), unsaved.get(recipientKey(key))], [undefined, choice]);
  unsaved.set(recipientKey(key), undefined);

  // And whatever is left of a draft that is gone holds nothing: the leader of the run that began is written to at once.
  const team = roster(run);
  const before = { ...run, run: null } as TeamPageData;
  // The leader of the run that began is the leader that was written to before it, under the same appointment.
  const was = at(before, team, { kind: "all" }).auto!;
  assert.deepEqual(was, at(run, team, { kind: "all" }).auto, "a run that begins under one appointment is no other recipient for a draft");
  assert.deepEqual([at(run, team, { kind: "all" }, keptFor("", was)).to.session, at(run, team, { kind: "all" }, keptFor("", was)).to.held], [LEAD, null]);
});
