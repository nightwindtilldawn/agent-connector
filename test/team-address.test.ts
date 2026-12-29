// Who the Team page's one composer writes to (web/src/team-address.ts; docs/team-conversation.md): each view's own
// recipient, the owner's choice, and what becomes of a draft when the session it was begun for is no longer what it
// was. Read from what the page has: nothing here asks the engine.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  address,
  addressOptions,
  findOptions,
  type KeptAddress,
  keptAfterChoice,
  keptFor,
  optionLine,
  type TeamView,
  viewKey,
} from "../web/src/team-address.ts";
import type { TeamPageData } from "../web/src/team-contract.ts";
import { againAs, outgoing, outgoingAs, roster, sendAgain, sendOn } from "../web/src/team-room.ts";
import { teamSample } from "../web/src/team-sample.ts";
import { messageKey } from "../web/src/team-unsaved.ts";

const LEAD = "claude:sample-lead";
const AUTH = "codex:sample-auth";
const MOBILE = "codex:sample-mobile";
const DOCS = "claude:sample-docs";
const agentName = (agent: string) => (agent === "codex" ? "Codex" : "Claude Code");
const stamp = (n: number) => String(n).repeat(64).slice(0, 64);

/** The sample's run, with the engine's list of who can be written to: every session, each with a stamp of its own. */
const base = teamSample("run");
const withStamps = (data: TeamPageData, stamps: Record<string, string> = { [LEAD]: stamp(1), [AUTH]: stamp(2), [MOBILE]: stamp(3), [DOCS]: stamp(4) }) => ({
  ...data,
  recipients: Object.entries(stamps).map(([session, s]) => ({ session, agent: session.split(":")[0], title: null, roles: [], stamp: s })),
});
const run = withStamps(base);
const placeOf = (data: TeamPageData, session: string) => roster(data).sessions.find((s) => s.session === session)?.place.workstream ?? null;
const at = (data: TeamPageData, view: TeamView, kept?: KeptAddress, recent?: (session: string) => number) =>
  address(data, roster(data), view, kept, "current", agentName, recent);

test("each view has a recipient of its own: the leader for the team, the session for a session, one of an agent's sessions for a group", () => {
  // The whole team, where one session leads the project: its leader, written to as the leader.
  const all = at(run, { kind: "all" });
  assert.deepEqual([all.to.session, all.why, all.to.direct, all.to.blocked, all.to.held], [LEAD, "own", undefined, null, null]);
  assert.deepEqual(all.to.leading, { project: run.project, run: "run-sample", designation: run.leader!.designation });
  // What goes with it for the record only: from where it was sent, and the recipient's part and place as the row named them.
  assert.deepEqual(outgoing(all.to, " Go ahead. "), {
    from: "Team chat",
    role: "Leader",
    place: "Whole project",
    session: LEAD,
    text: "Go ahead.",
    leading: all.to.leading,
  });
  assert.deepEqual([all.option?.role, all.option?.as], ["Leader", "leading"]);
  assert.equal(all.options.length, 4, "from the whole team every session is offered");

  // One session: that session and no other, written to as itself with the engine's stamp for it.
  const stream = placeOf(run, AUTH);
  const one = at(run, { kind: "session", stream, session: AUTH });
  assert.deepEqual([one.to.session, one.why, one.to.blocked, one.to.held], [AUTH, "own", null, null]);
  assert.deepEqual(one.to.direct, { project: run.project, stamp: stamp(2) });
  const sends = outgoing(one.to, "Check the token refresh.");
  assert.deepEqual([sends?.session, sends?.direct, sends?.stream], [AUTH, { project: run.project, stamp: stamp(2) }, stream ?? undefined]);
  assert.equal(optionLine(one.option!), ["Worker", one.option?.place].filter(Boolean).join(" · "));

  // The leader looked at as a session is still written to as the leader of what it leads.
  const lead = at(run, { kind: "session", stream: null, session: LEAD });
  assert.deepEqual([lead.to.session, lead.to.direct, lead.option?.as], [LEAD, undefined, "leading"]);

  // An agent's two sessions in one workstream: the page suggests one, by who was last heard of in what is shown, and
  // says that it did.
  const both = (data: TeamPageData) => {
    const team = roster(data);
    const mobile = team.sessions.find((s) => s.session === MOBILE)!;
    return { ...team, groups: team.groups.map((g) => (g.id === stream ? { ...g, sessions: [...g.sessions, mobile] } : g)) };
  };
  const group: TeamView = { kind: "group", stream, group: stream ?? "", agent: "codex", sessions: [AUTH, MOBILE] };
  const heard = (last: string) => (session: string) => (session === last ? 2 : 1);
  const inGroup = (data: TeamPageData, last?: string) => address(data, both(data), group, undefined, "current", agentName, last ? heard(last) : undefined);
  assert.deepEqual([inGroup(run, MOBILE).to.session, inGroup(run, MOBILE).why], [MOBILE, "suggested"]);
  assert.deepEqual([inGroup(run, AUTH).to.session, inGroup(run, AUTH).why], [AUTH, "suggested"]);
  assert.deepEqual(outgoing(inGroup(run, MOBILE).to, "Go.")?.direct, { project: run.project, stamp: stamp(3) }, "one session gets it, as itself");
  // Where one of the two can't be written to, the other is the only one: nothing is suggested, it is the recipient.
  const alone = inGroup(withStamps(base, { [LEAD]: stamp(1), [AUTH]: stamp(2) }), MOBILE);
  assert.deepEqual([alone.to.session, alone.why], [AUTH, "own"]);
  // And with neither, nobody: nothing is sent, and nothing is sent to the leader in their place.
  const nobody = inGroup(withStamps(base, { [LEAD]: stamp(1) }));
  assert.deepEqual(
    [nobody.to.session, nobody.to.held, nobody.to.blocked],
    [null, { why: "No session here can be written to.", retry: false, choose: true }, null],
  );
  assert.equal(outgoing(nobody.to, "Anyone?"), null);
});

test("where workstreams run on their own, all workstreams writes to the coordinator, and to nobody until the owner picks where there is none", () => {
  const streams = { ...run, streams: [], target: null } as unknown as TeamPageData;
  const none = at(streams, { kind: "all" });
  assert.deepEqual([none.to.session, none.to.blocked, none.to.held], [null, null, { why: "Choose one session.", retry: false, choose: true }]);
  assert.equal(none.auto, null);
  assert.equal(outgoing(none.to, "Hello?"), null, "nothing is sent to nobody");
  // The leader of some workstream is no leader of all of it: from here it is one session among the others.
  assert.ok(none.options.every((o) => o.as === "session"));

  const coordinated = { ...streams, coordinator: { session: DOCS, designation: "d-coordinator" } };
  const to = at(coordinated, { kind: "all" });
  assert.deepEqual([to.to.session, to.why, to.option?.role, to.to.direct], [DOCS, "own", "Coordinator", { project: run.project, stamp: stamp(4) }]);
  assert.equal(to.to.from, "All workstreams");
  // The owner picks another session for this view: that one, until they change it.
  const chosen = at(coordinated, { kind: "all" }, { session: AUTH, id: `D:${stamp(2)}`, chosen: true });
  assert.deepEqual([chosen.to.session, chosen.why, chosen.to.held], [AUTH, "chosen", null]);
});

test("a draft is for whoever it was begun for: when another session leads, nothing is sent until the owner picks the recipient again", () => {
  const first = at(run, { kind: "all" });
  const kept = first.auto;
  assert.deepEqual(kept, { session: LEAD, id: first.option?.id, chosen: false });
  // The owner appoints another leader in another window while the draft stands.
  const changed = { ...run, leader: { ...run.leader!, session: DOCS } };
  const held = at(changed, { kind: "all" }, kept ?? undefined);
  assert.equal(held.to.session, LEAD, "the row still names the session the draft was for");
  assert.deepEqual(held.to.held, { why: "Leader changed. Confirm the recipient again.", retry: false, choose: true });
  assert.equal(held.option?.as, "session", "which is one session among the others now");
  assert.equal(outgoing(held.to, "Merge it."), null, "and nothing is sent to it, or to the new leader in its place");
  assert.equal(at(changed, { kind: "all" }).to.session, DOCS, "a view without a draft has its own recipient: who leads now");
  // The owner picks: the new leader as the leader, or the former one as itself. Either is then sent to, and only that one.
  const pick = (session: string) => {
    const option = held.options.find((o) => o.session === session)!;
    return at(changed, { kind: "all" }, { session, id: option.id, chosen: true });
  };
  assert.deepEqual([pick(DOCS).to.session, pick(DOCS).to.direct, pick(DOCS).to.held], [DOCS, undefined, null]);
  assert.deepEqual([pick(LEAD).to.session, pick(LEAD).to.direct, pick(LEAD).to.held], [LEAD, { project: run.project, stamp: stamp(1) }, null]);

  // Confirming who leads now is no choice against the view: the draft is held to that leader as it is, and once it is
  // sent the view follows whoever leads. Picking the former leader as itself is a choice, and stays one.
  const own = held.auto;
  const leads = held.options.find((o) => o.session === DOCS)!;
  assert.deepEqual(own, { session: DOCS, id: leads.id, chosen: false });
  assert.deepEqual(keptAfterChoice(own, leads, true), own, "with a draft, held to it as it leads now");
  assert.equal(keptAfterChoice(own, leads, false), undefined, "with nothing typed, the view's own recipient again");
  assert.equal(at(changed, { kind: "all" }, keptAfterChoice(own, leads, true)).to.held, null);
  const former = held.options.find((o) => o.session === LEAD)!;
  assert.deepEqual(keptAfterChoice(own, former, false), { session: LEAD, id: former.id, chosen: true });
  // The leader changes once more. A view that follows its own recipient asks nothing; the draft confirmed for DOCS is held again.
  const back = { ...run, leader: { ...run.leader!, session: LEAD, designation: "designation-back" } };
  assert.deepEqual([at(back, { kind: "all" }).to.session, at(back, { kind: "all" }).to.held], [LEAD, null]);
  assert.equal(at(back, { kind: "all" }, keptAfterChoice(own, leads, true)).to.held?.choose, true);

  // The same session was replaced and appointed again: it leads under another designation, and the draft is not for
  // it as it leads now until the owner says so.
  const changedWhy = { why: "The run or the leader's appointment changed. Confirm the recipient again.", retry: false, choose: true };
  const again = { ...run, leader: { ...run.leader!, designation: "designation-again" } };
  const reappointed = at(again, { kind: "all" }, kept ?? undefined);
  assert.deepEqual([reappointed.to.session, reappointed.to.held], [LEAD, changedWhy]);
  assert.equal(outgoing(reappointed.to, "Merge it."), null);
  // A run that ends, or begins, under one designation changes nothing for a draft: the same session leads, and the
  // draft goes out as what stands when it is sent, in that run or outside one.
  const ended = { ...run, run: { ...run.run!, state: "ended" as const } };
  const afterRun = at(ended, { kind: "all" }, kept ?? undefined);
  assert.deepEqual([afterRun.to.session, afterRun.to.held], [LEAD, null]);
  assert.equal(outgoing(afterRun.to, "Merge it.")?.leading.run, null, "sent outside a run, as the leader stands now");
  const next = { ...run, run: { ...run.run!, id: "run-next" } };
  const inNext = at(next, { kind: "all" }, kept ?? undefined);
  assert.equal(inNext.to.held, null);
  assert.equal(outgoing(inNext.to, "Merge it.")?.leading.run, "run-next", "sent in the run that is open now");
  // With nothing typed nothing is held, whatever changed: the view follows its leader.
  for (const data of [ended, next, again]) assert.equal(at(data, { kind: "all" }, keptFor("", kept ?? undefined)).to.held, null, "nothing typed, nothing held");
  assert.equal(
    at(again, { kind: "all" }, keptAfterChoice(at(again, { kind: "all" }).auto, at(again, { kind: "all" }).option!, true)).to.held,
    null,
    "confirmed",
  );
});

test("a session whose roles changed, or that closed, is no longer the recipient the owner chose: the draft stays and nothing is sent", () => {
  const view: TeamView = { kind: "session", stream: placeOf(run, AUTH), session: AUTH };
  const kept: KeptAddress = { session: AUTH, id: `D:${stamp(2)}`, chosen: false };
  assert.equal(at(run, view, kept).to.held, null);
  // The engine gives another stamp for it: a role was given to it or taken away, it was placed elsewhere, it joined
  // or left a run, or its channel was registered anew.
  const roles = at(withStamps(base, { [LEAD]: stamp(1), [AUTH]: stamp(9), [MOBILE]: stamp(3), [DOCS]: stamp(4) }), view, kept);
  assert.deepEqual([roles.to.session, roles.to.held?.why, roles.to.held?.choose], [AUTH, "This session's part changed. Confirm the recipient again.", true]);
  // The engine no longer lists it: it closed, left the project or lost its access.
  const gone = at(withStamps(base, { [LEAD]: stamp(1), [MOBILE]: stamp(3), [DOCS]: stamp(4) }), view, kept);
  assert.deepEqual([gone.to.session, gone.to.held?.why], [AUTH, "Session unavailable. Choose another recipient."]);
  assert.equal(gone.option?.unavailable, "Offline");
  assert.equal(outgoing(gone.to, "Still there?"), null);
  // An engine that lists nobody writes to a leader only, as before.
  const old = at(base, view);
  assert.equal(old.to.held?.choose, true);
  assert.equal(at(base, { kind: "all" }).to.session, LEAD);
});

test("a press sends to the session it began for, as it was then, and a message is sent again only to the same session as it still is", () => {
  const view: TeamView = { kind: "session", stream: placeOf(run, AUTH), session: AUTH };
  const began = at(run, view).to;
  const since = at(withStamps(base, { [LEAD]: stamp(1), [AUTH]: stamp(9), [MOBILE]: stamp(3), [DOCS]: stamp(4) }), view).to;
  assert.equal(since.held, null, "with no draft kept, the view's own recipient stands as it is now");
  assert.notEqual(sendOn(began, "Rebase."), sendOn(since, "Rebase."), "what a press is on says which session, as what");
  assert.equal(outgoingAs(began, since, "Rebase."), null, "its roles changed under the press: nothing is sent");
  assert.deepEqual(outgoingAs(began, at(run, view).to, "Rebase.")?.direct, { project: run.project, stamp: stamp(2) });

  const m = { id: "m1", session: AUTH, text: "Rebase.", at: 1, state: "failed" as const, direct: { project: run.project, stamp: stamp(2) } };
  const again = sendAgain(run, m);
  assert.deepEqual([again.session, "direct" in again && again.direct], [AUTH, { project: run.project, stamp: stamp(2) }]);
  assert.deepEqual(againAs(again, sendAgain(run, m), m), {
    session: AUTH,
    text: "Rebase.",
    leading: { project: run.project, run: "run-sample", designation: run.leader!.designation },
    direct: m.direct,
  });
  // Its part changed, or it is gone: not sent again from here, and never to whoever leads instead.
  const other = sendAgain(withStamps(base, { [LEAD]: stamp(1), [AUTH]: stamp(9) }), m);
  assert.deepEqual([other.session, "why" in other && /part in this project changed/.test(other.why)], [null, true]);
  const gone = sendAgain(withStamps(base, { [LEAD]: stamp(1) }), m);
  assert.deepEqual([gone.session, "why" in gone && /isn't open in this project now/.test(gone.why)], [null, true]);
  assert.equal(againAs(again, other, m), null);
});

test("each view keeps a draft of its own, and two sessions of one name are told apart where the owner picks", () => {
  const p = "project-1";
  const views: TeamView[] = [
    { kind: "all" },
    { kind: "stream", stream: "w1" },
    { kind: "stream", stream: "w2" },
    { kind: "group", stream: "w1", group: "w1", agent: "codex", sessions: [AUTH, MOBILE] },
    { kind: "group", stream: "w1", group: "w1", agent: "claude", sessions: [DOCS] },
    { kind: "session", stream: "w1", session: AUTH },
    { kind: "session", stream: "w1", session: MOBILE },
    { kind: "group", stream: null, group: "none", agent: "codex", sessions: [AUTH] },
  ];
  assert.equal(new Set(views.map((v) => viewKey(p, v))).size, views.length);
  assert.notEqual(viewKey(p, views[0]), viewKey("project-2", views[0]));
  // A session has one draft, and so has an agent's row in a group, whatever workstream was open when it was picked:
  // nothing typed for a session is kept in a second place, out of sight.
  assert.equal(viewKey(p, { kind: "session", stream: null, session: AUTH }), viewKey(p, views[5]));
  assert.equal(viewKey(p, { kind: "group", stream: "w2", group: "w1", agent: "codex", sessions: [] }), viewKey(p, views[3]));
  // The team's and a workstream's are where they always were, so nothing typed before is lost.
  assert.deepEqual([viewKey(p, views[0]), viewKey(p, views[1])], [messageKey(p, null), messageKey(p, "w1")]);

  const twins = withStamps(teamSample("same-names"), {
    [LEAD]: stamp(1),
    "codex:7f3a9c21-sample-review": stamp(5),
    "codex:b84e0d56-sample-review": stamp(6),
  });
  const options = addressOptions(twins, roster(twins), { kind: "all" }, agentName).filter((o) => o.session.endsWith("sample-review"));
  assert.equal(options.length, 2);
  assert.equal(options[0].label, options[1].label, "one name");
  assert.deepEqual(options.map((o) => o.mark).sort(), ["7f3a9c21…", "b84e0d56…"], "and what tells them apart");
  assert.deepEqual(
    findOptions(options, "b84e").map((o) => o.session),
    ["codex:b84e0d56-sample-review"],
  );
  assert.equal(findOptions(options, "review codex").length, 2);
  assert.equal(findOptions(options, "nobody-is-called-this").length, 0);
});

test("on data that isn't current nothing is sent, whoever it is for, and the owner is not asked to pick again for that", () => {
  const view: TeamView = { kind: "session", stream: placeOf(run, AUTH), session: AUTH };
  for (const fresh of ["reading", "stale"] as const) {
    const addressed = address(run, roster(run), view, undefined, fresh, agentName);
    assert.equal(addressed.to.session, AUTH);
    assert.equal(addressed.to.held?.choose, undefined, fresh);
    assert.equal(addressed.to.held?.retry, fresh === "stale");
    assert.equal(outgoing(addressed.to, "Go."), null);
  }
});
