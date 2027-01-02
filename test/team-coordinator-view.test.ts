// What the Team page says of a project's coordinator (web/src/team-coordinator-view.ts; ADR 0012): how the authority
// stands, what it allows, what each act did, what the coordinator asks, and the writes the owner's forms ask for. The
// helpers read the engine's view and decide nothing, so the form is held against the real engine here: what it would
// send is what the engine takes, and its limits are the engine's.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  COORDINATION_ACTS,
  COORDINATION_POWERS,
  COORDINATION_REQUEST_KINDS,
  type CoordinationEscalation,
  type CoordinationStop,
  type CoordinatorWakeups,
  WAKE_HOLDS,
  WAKE_STATES,
} from "../src/api-types.ts";
import { COORDINATION_LIMITS, PLANS_CONSEQUENCE } from "../src/team-coordination.ts";
import {
  type AuthorityDraft,
  actSaid,
  appointmentWrite,
  authorityAllows,
  authorityDraft,
  authorityMoved,
  authorityOver,
  authorityWrite,
  COORDINATION_FORM,
  coordinationStatus,
  escalationSaid,
  moveSaid,
  type Names,
  POWERS,
  requestSaid,
  requestsWaiting,
  spare,
  wakeupsSaid,
} from "../web/src/team-coordinator-view.ts";
import { type Held, heldNow, pickOf } from "../web/src/team-pick.ts";
import { limitReviewed } from "../web/src/turn-limit.ts";
import { coordinationWorld, ROLE } from "./team-coordination-world.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-coordinator-view-"));
after(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const world = () => coordinationWorld(join(root, `w${++made}`));

const names: Names = { session: (key) => `<${key}>`, stream: (id) => `[${id}]`, run: (id) => (id.startsWith("gone") ? null : `[run ${id}]`) };
const time = (at: number) => `t${at}`;

test("the form's limits and powers are the engine's", () => {
  assert.equal(COORDINATION_FORM.hours.min * 60 >= COORDINATION_LIMITS.minutes.min, true);
  assert.equal(COORDINATION_FORM.hours.max * 60, COORDINATION_LIMITS.minutes.max);
  assert.equal(COORDINATION_FORM.acts.max, COORDINATION_LIMITS.acts.max);
  assert.equal(COORDINATION_FORM.acts.default, COORDINATION_LIMITS.acts.default);
  assert.equal(COORDINATION_FORM.objective, COORDINATION_LIMITS.objective);
  assert.equal(COORDINATION_FORM.sessions, COORDINATION_LIMITS.sessions);
  assert.deepEqual([...POWERS.map((p) => p.id)].sort(), [...COORDINATION_POWERS].sort());
  // The consequence of approving plans is said in the form in the engine's own sentence.
  assert.ok(POWERS.find((p) => p.id === "plans")?.help?.includes(PLANS_CONSEQUENCE));
  assert.match(
    POWERS.find((p) => p.id === "plans")!.help!,
    /^It can read the tasks in the plans it may approve\./,
    "what it reads is said where the owner allows it",
  );
});

test("what the form sends is what the engine takes, and the view it answers reads back as the form", async () => {
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  await w.appoint();
  const before = w.coordination.view(w.project);
  assert.deepEqual(coordinationStatus(before, time), {
    label: "No authority",
    tone: "neutral",
    text: "No authority. The coordinator reads and reports, and decides nothing.",
  });
  const empty = authorityDraft(before);
  assert.deepEqual([empty.objective, empty.scope, empty.powers, empty.leaders], ["", [], [], []]);

  const draft = {
    ...empty,
    objective: "  Ship the release.  ",
    scope: [a.scope, b.scope],
    powers: [...COORDINATION_POWERS],
    leaders: ["beta:l3"],
    endOpen: true,
    hours: "2",
    acts: "7",
  };
  const write = authorityWrite(draft, before, ROLE.lead, authorityOver(before));
  assert.ok("body" in write, JSON.stringify(write));
  const after = w.coordination.grant(w.project, write.body.authority);
  assert.equal(after.stands, true);
  assert.equal(after.authority?.objective, "Ship the release.");
  assert.equal(after.authority?.actsMax, 7);
  assert.equal(after.authority?.until, (after.authority?.writtenAt ?? 0) + 2 * 3_600_000);
  const status = coordinationStatus(after, time);
  assert.deepEqual([status.label, status.tone], ["Authority", "info"]);
  assert.equal(status.text, `Until t${after.authority?.until} · 0 of 7 acts used`);

  // Opened over an authority that stands, the form is that authority.
  const again = authorityDraft(after);
  assert.deepEqual(
    [again.objective, again.scope, [...again.powers].sort(), again.leaders, again.endOpen, again.acts],
    ["Ship the release.", [a.scope, b.scope], [...COORDINATION_POWERS].sort(), ["beta:l3"], true, "7"],
  );
  const allows = authorityAllows(after.authority!, names.session, names.stream);
  assert.equal(allows[0], "In Auth, Mobile.");
  assert.ok(allows.some((l) => l.includes("<beta:l3>") && l.includes("may end the open offers")));
  assert.equal(allows.length, 1 + COORDINATION_POWERS.length);

  // A form opened before that write names the revision it was opened over, and the engine refuses it.
  assert.throws(() => w.coordination.grant(w.project, write.body.authority), /changed since you opened this/);
  // Saved over the new one it names the new revision.
  const next = authorityWrite({ ...again, hours: "1" }, after, ROLE.lead, authorityOver(after));
  assert.ok("body" in next);
  assert.equal(next.body.authority.expected, after.authority?.revision);
  assert.equal(w.coordination.grant(w.project, next.body.authority).authority?.revision, (after.authority?.revision ?? 0) + 1);
});

test("a form that can't be saved says what is missing, and sends nothing", async () => {
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  await w.appoint();
  const view = w.coordination.view(w.project);
  const full: AuthorityDraft = { ...authorityDraft(view), objective: "Ship.", scope: [a.scope], powers: ["turns"] };
  const error = (part: Partial<typeof full>, role: string | null = ROLE.lead) => {
    const write = authorityWrite({ ...full, ...part }, view, role, authorityOver(view));
    return "error" in write ? write.error : null;
  };
  assert.equal(error({}), null);
  assert.match(error({ objective: "  " }) ?? "", /objective/);
  assert.match(error({ powers: [] }) ?? "", /at least one/);
  assert.match(error({ hours: "0" }) ?? "", /1 to 24 hours/);
  assert.match(error({ hours: "2.5" }) ?? "", /1 to 24 hours/);
  assert.match(error({ acts: "201" }) ?? "", /1 to 200 acts/);
  assert.match(error({ scope: [] }) ?? "", /workstreams it covers/);
  // Creating workstreams alone needs none in scope: what it creates is covered.
  assert.equal(error({ scope: [], powers: ["workstreams"] }), null);
  assert.match(error({ powers: ["leaders"] }) ?? "", /sessions it may name/);
  assert.match(error({ powers: ["leaders"], leaders: ["alpha:coord"] }) ?? "", /can't name itself/);
  assert.match(error({ powers: ["leaders"], leaders: ["beta:l3"] }, null) ?? "", /no role that leads/);
  // Without a coordinator that can be given authority there is nothing to write.
  assert.ok("error" in authorityWrite(full, { ...view, coordinator: null }, ROLE.lead, authorityOver(view)));
  assert.ok("error" in authorityWrite(full, { ...view, coordinator: { ...view.coordinator!, directs: false } }, ROLE.lead, authorityOver(view)));
});

test("a form for an authority stays the coordinator's it was opened for: for another one it says so, and the engine refuses it", async () => {
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  const first = await w.appoint("alpha:coord");
  const shown = w.coordination.view(w.project);
  const opened = authorityOver(shown);
  assert.deepEqual(opened, { designation: first, version: 0 });
  assert.equal(authorityMoved(opened, shown), null);
  const draft: AuthorityDraft = { ...authorityDraft(shown), objective: "Written for the first one.", scope: [a.scope], powers: ["turns"] };
  // Another session, and then the same one again, coordinates before the page is read again: neither has an authority,
  // so the version is what it was.
  for (const session of ["beta:spare", "alpha:coord"]) {
    w.claims.removeDesignation(w.coordination.view(w.project).coordinator!.designation);
    const next = await w.appoint(session);
    const now = w.coordination.view(w.project);
    assert.deepEqual([now.coordinator?.session, now.version, now.coordinator?.designation], [session, opened.version, next]);
    assert.match(authorityMoved(opened, now) ?? "", /^The coordinator changed since you opened this\./);
    const write = authorityWrite(draft, now, ROLE.lead, opened);
    assert.ok("body" in write);
    assert.equal(write.body.authority.designation, first, "what is sent names who it was written for");
    assert.throws(() => w.coordination.grant(w.project, write.body.authority), /Appoint a coordinator with authority/);
    assert.deepEqual([w.coordination.view(w.project).stands, w.coordination.view(w.project).authority], [false, null]);
  }
  // The same coordinator with another authority by now is said as that.
  const before = w.coordination.view(w.project);
  w.grant([a.scope], { turns: {} });
  assert.match(authorityMoved(authorityOver(before), w.coordination.view(w.project)) ?? "", /^The authority changed since you opened this\./);
  // A window opened over nobody isn't over whoever was appointed since.
  assert.deepEqual(authorityOver(null), { designation: null, version: 0 });
});

test("the window that appoints a coordinator sends it with its authority as one change, or without one as a role that allows nothing", async () => {
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  const view = { ...w.coordination.view(w.project), canGrant: true };
  const roles = { direct: ROLE.directs, lead: ROLE.lead };
  // It opens with nothing chosen and nothing allowed.
  const authority = authorityDraft(null);
  assert.deepEqual([authority.objective, authority.scope, authority.powers, authority.leaders, authority.endOpen], ["", [], [], [], false]);
  const full: AuthorityDraft = { ...authority, objective: " Ship. ", scope: [a.scope], powers: ["turns"], hours: "2", acts: "7" };
  const write = (
    part: Partial<Parameters<typeof appointmentWrite>[0]> = {},
    seen: typeof view = view,
    offered: Parameters<typeof appointmentWrite>[2] = roles,
  ) => appointmentWrite({ session: "alpha:coord", decides: true, authority: full, ...part }, seen, offered);
  const error = (...of: Parameters<typeof write>) => {
    const written = write(...of);
    return "error" in written ? written.error : null;
  };
  assert.match(error({ session: "" }) ?? "", /Choose the session/);
  assert.match(error({ authority }) ?? "", /objective/);
  assert.match(error({ authority: { ...full, powers: [] } }) ?? "", /at least one thing it may do, or let it read and report only/);
  assert.match(error({ authority: { ...full, powers: ["leaders"], leaders: ["alpha:coord"] } }) ?? "", /can't name itself/);
  assert.match(error({}, view, { direct: null, lead: ROLE.lead }) ?? "", /no coordinator role/);
  // Where the engine doesn't say that this page may write one, it isn't asked to: a browser page, or an engine before this.
  assert.match(error({}, { ...view, canGrant: false }) ?? "", /desktop app/);
  assert.match(error({}, w.coordination.view(w.project) as typeof view) ?? "", /desktop app/);

  // Without an authority it is the role alone, also from a browser page, whatever was typed before.
  const reads = { to: "designate", project: w.project, session: "alpha:coord", role: ROLE.directs, run: null, vacant: true };
  assert.deepEqual(write({ decides: false }), { action: reads });
  assert.deepEqual(write({ decides: false, authority }, { ...view, canGrant: false }), { action: reads });

  // With one, what is sent is what the engine takes.
  const sent = write();
  assert.ok("action" in sent && sent.action.to === "coordination" && sent.action.change.action === "appoint", JSON.stringify(sent));
  const { project, session, role, authority: terms } = sent.action.change;
  const after = await w.coordination.appoint(project, session, role, terms);
  assert.deepEqual([after.coordinator?.session, after.stands, after.authority?.objective, after.authority?.actsMax], ["alpha:coord", true, "Ship.", 7]);
  assert.equal(after.authority?.until, (after.authority?.writtenAt ?? 0) + 2 * 3_600_000);
  // The window was opened over nobody: sent again over who coordinates now, it changes nothing.
  await assert.rejects(w.coordination.appoint(project, "beta:spare", role, terms), /Another session got this role after you opened this/);
  assert.equal(w.coordination.view(w.project).coordinator?.session, "alpha:coord");
});

test("every reason an authority allows nothing has words of its own", () => {
  const whys: CoordinationStop[] = ["none", "withdrawn", "expired", "designation-ended", "team-off", "single-run", "paused", "acts-used", "folder-changed"];
  const said = new Set<string>();
  for (const why of whys) {
    const status = coordinationStatus({ stands: false, why, authority: null, actsUsed: 0 } as never, time);
    assert.equal(status.label, "No authority");
    assert.ok(status.text.length > 20, why);
    said.add(status.text);
  }
  assert.equal(said.size, whys.length);
});

test("each act the engine records is said in a sentence, with the names the page has", async () => {
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  await w.appoint();
  w.grant([a.scope, b.scope], { workstreams: {}, turns: {}, priority: {} });
  const turns = w.coordination.view(w.project).turns.revision;
  assert.equal((await w.act("move-turns", { from: a.run.id, to: b.run.id, turns: 3, seen: { turns } })).ok, true);
  assert.equal((await w.act("set-order", { workstreams: [b.scope, a.scope], seen: { order: 0 } })).ok, true);
  assert.equal((await w.act("create-workstream", { name: "Docs" })).ok, true);
  const acts = w.coordination.view(w.project).acts;
  assert.equal(acts.length, 3);
  const said = Object.fromEntries(acts.map((act) => [act.kind, actSaid(act, names)]));
  assert.equal(
    said["move-turns"],
    `Moved 3 turns from [run ${a.run.id}] to [run ${b.run.id}]. Their limits are now 7 and 13. The project's total stayed the same.`,
  );
  assert.equal(said["set-order"], `Set which workstream goes first: [${b.scope}], then [${a.scope}].`);
  assert.match(said["create-workstream"], /^Created the workstream \[.+\]\.$/);
  // Every kind has a sentence, whatever its detail holds: one from a newer engine is never shown as nothing.
  for (const kind of COORDINATION_ACTS) {
    const line = actSaid({ seq: 1, revision: 1, kind, session: "alpha:coord", detail: {}, reason: "", at: 0 }, names);
    assert.ok(line.endsWith(".") && !line.includes("undefined") && !line.includes("null"), `${kind}: ${line}`);
  }
});

test("what a leader asked the coordinator is said by its kind, its workstream and how it stands, whatever its state", async () => {
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  await w.appoint();
  w.grant([a.scope], { attention: {} });
  const asked = await w.ask("alpha:l1", a.run, { kind: "order", words: "We block Mobile: may we go first?" });
  const [open] = w.coordination.view(w.project).requests;
  assert.deepEqual(requestSaid(open, names), { title: `Asks for a place in the order · [${a.scope}]`, state: "Waiting for the coordinator", answer: null });
  assert.equal((await w.act("answer", { asked: asked.asked, words: "Yes." })).ok, true);
  const shown = () => requestSaid(w.coordination.view(w.project).requests[0], names);
  assert.equal(shown().state, "Answered");
  // The answer is shown as its author's: with nobody appointed, and when another session coordinates.
  const answer = { by: "alpha:coord", words: "Yes." };
  assert.deepEqual(shown().answer, answer);
  w.claims.removeDesignation(w.coordination.view(w.project).coordinator!.designation);
  assert.deepEqual([w.coordination.view(w.project).coordinator, shown().answer], [null, answer]);
  await w.appoint("beta:spare");
  assert.deepEqual([w.coordination.view(w.project).coordinator?.session, shown().answer], ["beta:spare", answer]);
  // Every kind and state has words of its own.
  const lines = new Set<string>();
  for (const kind of COORDINATION_REQUEST_KINDS)
    for (const state of ["open", "answered", "withdrawn", "lapsed"] as const) {
      const said = requestSaid({ ...open, kind, state }, names);
      assert.ok(said.title && said.state && !`${said.title}${said.state}`.includes("undefined"), `${kind} ${state}`);
      lines.add(`${said.title}|${said.state}`);
    }
  assert.equal(lines.size, COORDINATION_REQUEST_KINDS.length * 4);
});

test("beside what leaders asked, the page says how many requests still wait, never a bare number of something", () => {
  const of = (...states: Array<"open" | "answered" | "withdrawn" | "lapsed">) => requestsWaiting(states.map((state) => ({ state })));
  assert.equal(of("open"), "1 waiting");
  assert.equal(of("open", "answered", "open", "lapsed"), "2 waiting");
  // A list of requests that are all settled isn't headed by a nought, which would read as an empty list.
  assert.equal(of("answered", "withdrawn", "lapsed"), "None waiting");
});

test("what waking the coordinator came to is said with what couldn't be measured, never as nothing", () => {
  const none: CoordinatorWakeups = {
    runs: [],
    hours: 24,
    coordinator: 0,
    leaders: 0,
    tokens: { input: 0, cached: 0, output: 0 },
    unmeasured: 0,
    withoutWake: 0,
    recent: [],
  };
  // Where no run pays for it and none did, the page says nothing of it. Nor where an earlier engine doesn't.
  assert.deepEqual([wakeupsSaid(undefined, names), wakeupsSaid(none, names)], [null, null]);
  const said = wakeupsSaid(
    {
      ...none,
      runs: [
        { run: "r1", workstream: "a", allowed: 5, used: 2, waiting: 1, hold: "busy" },
        { run: "r2", workstream: "b", allowed: 0, used: 1, waiting: 0, hold: null },
      ],
      coordinator: 3,
      leaders: 1,
      tokens: { input: 1200, cached: 80_000, output: 950 },
      unmeasured: 1,
      withoutWake: 2,
      recent: [
        {
          id: "w1",
          run: "r1",
          answer: false,
          reasons: ["coordination-asked", "coordination-plan"],
          state: "answered",
          at: 7,
          tokens: { input: 1200, cached: 80_000, output: 950 },
        },
        { id: "w2", run: "gone", answer: true, reasons: ["coordination-answered"], state: "sent", at: 6, tokens: null },
      ],
    },
    names,
  )!;
  assert.equal(said.meta, "3");
  assert.deepEqual(
    said.runs.map((r) => [r.says, r.waits]),
    [
      ["[a]: 2 of 5 used.", "1 decision waits to be told. Its session is in a turn."],
      ["[b]: 1 used, none allowed now.", ""],
    ],
  );
  assert.deepEqual(said.lines, [
    "In the last 24 hours the coordinator was woken 3 times, and leaders 1 time for its answers.",
    "3 turns measured: 1.2K input, 80K cached input, 950 output tokens.",
    "1 turn not measured: still going on, or its client's log doesn't say what it used.",
    "2 decisions needed no wake-up of their own: they went with another, or were read in a turn that was going on anyway.",
  ]);
  assert.deepEqual(
    said.recent.map((r) => [r.says, r.used]),
    [
      [
        "Coordinator woken for [run r1], about what a leader asks the coordinator and about a plan the coordinator may approve.",
        "Read · 1.2K input, 80K cached input, 950 output tokens",
      ],
      ["Leader woken for a run that ended, about the coordinator's answer.", "Sent, not read yet · Tokens not measured"],
    ],
  );
  // With nothing measured there is no sum to read as zero.
  assert.doesNotMatch(wakeupsSaid({ ...none, coordinator: 1, unmeasured: 1 }, names)!.lines.join(" "), /measured: 0/);
  // Every state and every hold has words.
  const each = (state: (typeof WAKE_STATES)[number]) =>
    wakeupsSaid(
      { ...none, coordinator: 1, recent: [{ id: "w", run: "r1", answer: false, reasons: ["coordination-turns"], state, at: 1, tokens: null }] },
      names,
    )!.recent[0]!.used;
  for (const state of WAKE_STATES) assert.doesNotMatch(each(state), /undefined/);
  for (const hold of WAKE_HOLDS)
    assert.doesNotMatch(
      wakeupsSaid({ ...none, runs: [{ run: "r", workstream: "a", allowed: 1, used: 0, waiting: 2, hold }] }, names)!.runs[0]!.waits,
      /no words/,
    );
});

test("a request for turns says what accepting it would change now, and offers nothing that can't be done", () => {
  const ask: CoordinationEscalation = {
    id: "e1",
    kind: "turns",
    session: "alpha:coord",
    run: "r1",
    seenLimit: 20,
    askedLimit: 28,
    words: "Billing needs eight more.",
    state: "open",
    createdAt: 0,
    decidedAt: null,
  };
  const said = escalationSaid(ask, names, 20, 80);
  assert.equal(said.title, "8 turns more for [run r1]");
  assert.equal(said.accept, "Allow 8 turns more");
  assert.match(said.consequence ?? "", /^Its limit would go from 20 to 28, and the project's total from 80 to 88\. Only you can raise a limit\./);
  assert.match(said.consequence ?? "", /counts turns, not spending/);
  // The run's limit moved since it asked: the page says what it would change from now.
  assert.equal(escalationSaid(ask, names, 27, 80).accept, "Allow 1 turn more");
  // It has that many already, or the run ended: nothing to accept, and the page says why.
  assert.deepEqual(escalationSaid(ask, names, 30, 80).accept, null);
  assert.match(escalationSaid(ask, names, 30, 80).consequence ?? "", /nothing to raise/);
  assert.deepEqual(escalationSaid({ ...ask, run: "gone-1" }, names, null, 80).accept, null);
  // A decision asked in words is read, never accepted.
  assert.deepEqual(escalationSaid({ ...ask, kind: "decision", run: null, seenLimit: null, askedLimit: null }, names, null, 80), {
    title: "A decision outside the coordinator's authority",
    consequence: null,
    accept: null,
  });
});

test("a move of turns is offered only within what the giving run can spare, as the engine counts it", async () => {
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  w.turnsUsed(a.run.id, 4);
  const runs = [a, b].map((s, i) => {
    const run = w.runs.run(s.run.id)!;
    return { id: run.id, name: ["Auth", "Mobile"][i], turnLimit: run.turnLimit, turnsUsed: run.turnsUsed };
  });
  assert.deepEqual(runs.map(spare), [6, 9]);
  assert.deepEqual(moveSaid(runs, a.run.id, b.run.id, "6"), { turns: 6, text: "Auth will have 0 left. Mobile will have 16 left." });
  assert.deepEqual(moveSaid(runs, a.run.id, b.run.id, "7"), { error: "Auth can give at most 6." });
  // A run that used nothing keeps one turn.
  assert.deepEqual(moveSaid(runs, b.run.id, a.run.id, "10"), { error: "Mobile can give at most 9." });
  assert.deepEqual(moveSaid(runs, a.run.id, a.run.id, "1"), { error: "Choose two different runs." });
  assert.deepEqual(moveSaid(runs, a.run.id, b.run.id, ""), { error: "Type how many turns to move." });
  assert.deepEqual(moveSaid(runs, a.run.id, b.run.id, "1.5"), { error: "Type how many turns to move." });
  assert.deepEqual(moveSaid(runs, "nope", b.run.id, "1"), { error: "Choose the run that gives and the run that receives." });
  // The engine agrees at both edges: the most the page offers moves, and one more is refused.
  const revision = w.runs.turnsRevision(w.project);
  assert.throws(() => w.runs.moveTurns({ project: w.project, from: a.run.id, to: b.run.id, amount: 7, revision }));
  const moved = w.runs.moveTurns({ project: w.project, from: a.run.id, to: b.run.id, amount: 6, revision });
  assert.deepEqual([moved.from.turnLimit, moved.to.turnLimit], [4, 16]);
});

test("a limit typed over one version of the project's turns is dropped when another run's limit changes, never sent with the newer version", async () => {
  // Checkpoint 2, finding 8. A and B at 10. The owner types 15 for A. Another window raises B to 15 meanwhile. The
  // draft was kept and sent with the newer version, so A's edit was taken over a total the owner never reviewed.
  const w = world();
  const a = await w.workstream("Auth", "alpha:l1", 10);
  const b = await w.workstream("Mobile", "alpha:l2", 10);
  const shown = () => ({ run: w.runs.run(a.run.id)!, revision: w.runs.turnsRevision(w.project) });
  const opened = shown();
  const typed: Held = { about: limitReviewed(opened.run, opened.revision), value: "15", dropped: null };
  assert.deepEqual(pickOf(heldNow(typed, limitReviewed(opened.run, opened.revision), "10", null), "10"), { value: "15", dropped: null });
  w.runs.setLimit(b.run.id, 15, { limit: 10, revision: opened.revision });
  const now = shown();
  assert.equal(now.revision, opened.revision + 1);
  assert.equal(now.run.turnLimit, 10, "A's own limit is as it was: only the project's version moved");
  // The page as it is read again: what was typed is dropped and said to be, and the field shows the limit that stands.
  const after = heldNow(typed, limitReviewed(now.run, now.revision), String(now.run.turnLimit), null);
  assert.deepEqual(pickOf(after, String(now.run.turnLimit)), { value: "10", dropped: "moved" });
  // The engine refuses the edit as it was reviewed, so nothing but dropping it is right. The total is what B's owner set.
  assert.throws(() => w.runs.setLimit(a.run.id, 15, { limit: 10, revision: opened.revision }), /changed/);
  assert.equal(w.runs.turnsAuthorized(w.project), 25);
  // In a project with one run nothing moves, and the key has no version to change.
  assert.equal(limitReviewed({ id: "r", turnLimit: 10 }, undefined), limitReviewed({ id: "r", turnLimit: 10 }, undefined));
  assert.notEqual(limitReviewed({ id: "r", turnLimit: 10 }, 2), limitReviewed({ id: "r", turnLimit: 10 }, 3));
});
