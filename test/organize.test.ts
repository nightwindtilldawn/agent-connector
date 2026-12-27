// Session organization in the composed engine (docs/adr/0008-session-organization.md): what agents say, what the
// records show, what the owner decides, and what the Workbench and Team are then given. No session is started.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { type OrganizedSession, type OrganizeMode, PLAN_SCHEMA } from "../src/api-types.ts";
import { listSessions } from "../src/queries.ts";
import { engine, idOf, LEAD, OTHER, REVIEWS, TEAM_LEADER, task, WORKER, WORKER2 } from "./team-engine.ts";

async function world(organize: OrganizeMode = "auto") {
  const s = await engine();
  if (organize !== "off") s.workClaims.setSettings(s.project, { organize });
  let tasks = 0;
  const w = {
    ...s,
    s,
    view: () => s.organizer.view(s.project),
    of: (session: string) => w.view().sessions.find((x) => x.session === session) as OrganizedSession,
    at: (session: string) => {
      const id = w.of(session)?.place.workstream;
      return id ? w.view().workstreams.find((x) => x.id === id)?.name : null;
    },
    names: () => w.view().workstreams.map((x) => x.name),
    id: (name: string) => w.view().workstreams.find((x) => x.name === name)?.id as string,
    says: (session: string, entry: Record<string, unknown>) =>
      s
        .call(session, "organize_sessions", { sessions: [entry] })
        .then((a) => a.results[0] as { outcome: string; workstream?: string; related?: Array<{ id: string }> }),
    make: (name: string, purpose = `All of ${name}`) => ({ purpose, workstream: { create: { name, purpose } } }),
    /** The owner's own workstream. */
    owner: (name: string) =>
      s.workstreams.apply({ action: "create", expectedRevision: s.workstreams.snapshot().revision, project: s.project, name }).workstream as string,
    act: (action: Record<string, unknown>) => s.workstreams.apply({ expectedRevision: s.workstreams.snapshot().revision, ...action }),
    puts: (session: string, workstream: string) => w.act({ action: "place-sessions", sessions: [session], target: { kind: "workstream", workstream } }),
    hide: (workstream: string) => s.teamPlans.describeWorkstream(workstream, { hideFromAgents: true }),
    /** A task of the owner's in a workstream, which a session holds from now on. */
    async works(session: string, workstream: string, title = "Work", evidence: Array<{ label: string; ref: string }> = []) {
      const id = `t${++tasks}`;
      const [made] = s.workingState.create([{ id, title, objective: title, project: s.project, acceptance: ["It works"], evidence }]);
      w.act({
        action: "place-tasks",
        workstream,
        tasks: [{ project: s.project, id, createdAt: made.createdAt, expectedTaskRevision: made.revision }],
      });
      const asked = await s.call(session, "claim_task", { task: id });
      if (asked.request) await s.workClaims.decideRequest(asked.request, true);
      return id;
    },
    /** The owner puts a task in another workstream, or in none. */
    moves(id: string, workstream: string | null) {
      const { createdAt, revision } = s.workingState.task(id)!;
      w.act({ action: "place-tasks", workstream, tasks: [{ project: s.project, id, createdAt, expectedTaskRevision: revision }] });
    },
    async leaves(session: string, id: string) {
      const claim = (s.db.prepare("SELECT id FROM work_claims WHERE task = ? AND state = 'active'").get(id) as { id: string }).id;
      await s.call(session, "release_task", { claim, reason: "Done here" });
    },
    /** A session that only its log tells of. */
    async appears(id: string, more: { title?: string; rank?: number; cwd?: string } = {}) {
      if (more.cwd) mkdirSync(more.cwd, { recursive: true });
      appendFileSync(
        join(dirname(s.dataDir), "logs", `${id}.jsonl`),
        `${JSON.stringify({ session: id, at: Date.now(), ...(more.cwd && { cwd: more.cwd }) })}\n`,
      );
      await s.readLogs();
      if (more.title) s.db.prepare("UPDATE sessions SET title = ?, title_rank = ? WHERE key = ?").run(more.title, more.rank ?? 0, `test:${id}`);
      return `test:${id}`;
    },
    pass_: () => s.organizer.tick(),
    overview: (cursor?: string) => s.call(LEAD, "team_overview", cursor === undefined ? {} : { cursor }),
  };
  return w;
}
const run = (name: string, body: (w: Awaited<ReturnType<typeof world>>) => Promise<void>, mode: OrganizeMode = "auto") =>
  test(name, async () => {
    const w = await world(mode);
    try {
      await body(w);
    } finally {
      await w.close();
    }
  });

run(
  "off: no tool, no advice and nothing written; the owner's view still has every session of the project",
  async (w) => {
    assert.equal(w.tools.get("organize_sessions"), undefined);
    assert.equal(w.tools.get("team_overview"), undefined);
    assert.match(w.tools.get("list_tasks")!.guidance ?? "", /suggest a Workstream/);
    assert.equal((await w.read(OTHER)).organization, undefined);
    const stream = w.owner("Billing");
    await w.works(WORKER, stream);
    assert.equal(w.pass_(), false);
    const v = w.view();
    assert.equal(v.policy, "off");
    // The one that works shows where it works, as in the Workbench; the independent ones are there too.
    assert.deepEqual([w.at(WORKER), w.of(WORKER).place.by, w.at(OTHER), v.sessions.length], ["Billing", "work", null, 6]);
    assert.equal(w.db.prepare("SELECT count(*) AS n FROM session_places").get()?.n, 0);
  },
  "off",
);

run("a session's own word: a new workstream that agents see, and the next session is shown it before it can double it", async (w) => {
  assert.equal((await w.read(OTHER)).sessionOrganization, "on");
  const first = await w.says(OTHER, w.make("Billing ledger", "What each provider charges"));
  assert.equal(first.outcome, "placed");
  assert.deepEqual([w.at(OTHER), w.of(OTHER).place.by, w.of(OTHER).purpose], ["Billing ledger", "session", "What each provider charges"]);
  const [stream] = w.view().workstreams;
  assert.deepEqual([stream.madeBy, stream.hiddenFromAgents, stream.purpose], ["organization", false, "What each provider charges"]);
  // A plan can name it.
  assert.deepEqual(
    w.teamPlans.planning(w.project).map((p) => p.name),
    ["Billing ledger"],
  );
  for (const entry of [w.make("BILLING  Ledger"), { ...w.make("Ledger import") }]) {
    const answer = await w.call(WORKER, "organize_sessions", { sessions: [entry] });
    assert.deepEqual([answer.results[0].outcome, answer.results[0].related[0].id], ["choose", stream.id]);
    assert.deepEqual(answer.workstreams, [{ id: stream.id, name: "Billing ledger", purpose: "What each provider charges" }]);
  }
  assert.equal(w.at(WORKER), null);
  // The same name is never made twice, whatever the agent says; another name is, once it says it is different.
  const distinct = (name: string) => ({ purpose: "Import old bills", workstream: { create: { name, distinct: true } } });
  assert.equal((await w.says(WORKER, distinct("billing ledger"))).outcome, "choose");
  assert.equal((await w.says(WORKER, { purpose: "Import old bills", workstream: { existing: stream.id } })).outcome, "placed");
  assert.equal((await w.says(WORKER2, distinct("Ledger import"))).outcome, "placed");
  assert.deepEqual(w.names(), ["Billing ledger", "Ledger import"]);
  assert.equal(w.dispatched.length, 0);
});

run(
  "a workstream that waits for the owner is offered to the next session by name, so that both wait for one",
  async (w) => {
    assert.equal((await w.says(OTHER, w.make("Billing ledger", "What each provider charges"))).outcome, "waiting");
    const asked = await w.call(WORKER, "organize_sessions", { sessions: [w.make("Ledger of billing", "Provider charges")] });
    assert.equal(asked.results[0].outcome, "choose");
    const [first] = asked.results[0].related;
    assert.deepEqual(
      [first.name, first.suggested, first.id, asked.suggested],
      ["Billing ledger", true, undefined, [{ name: "Billing ledger", purpose: "What each provider charges" }]],
    );
    assert.equal((await w.says(WORKER, { purpose: "Charges", workstream: { create: { name: "billing LEDGER" } } })).outcome, "waiting");
    const read = await w.overview();
    assert.deepEqual(read.suggested, [{ name: "Billing ledger", purpose: "What each provider charges" }]);
    assert.deepEqual(read.sessions.find((x: { session: string }) => x.session === OTHER).waiting, { create: "Billing ledger" });
    assert.equal(w.s.organizer.decide({ project: w.project, action: "approve", ids: w.view().waiting.map((x) => x.id) }).done, 2);
    assert.deepEqual([w.names(), w.at(OTHER), w.at(WORKER)], [["Billing ledger"], "Billing ledger", "Billing ledger"]);
    // Once it is declined or made, it is offered no more.
    assert.equal((await w.overview()).suggested, undefined);
  },
  "suggest",
);

run("a name an agent can't know is held is suggested to nobody", async (w) => {
  w.hide(w.owner("Secret launch"));
  assert.equal((await w.says(OTHER, w.make("Secret launch", "The launch"))).outcome, "waiting");
  assert.equal((await w.overview()).suggested, undefined);
  const next = await w.call(WORKER, "organize_sessions", { sessions: [w.make("Launch secrets", "The launch")] });
  assert.deepEqual([next.results[0].outcome, next.suggested], ["placed", undefined]);
});

run("Team's plans: a leader reads organized workstreams as an agent's words, and the card names one that a plan would double", async (w) => {
  await w.says(OTHER, w.make("Billing ledger", "What each provider charges"));
  const run = w.start();
  const read = await w.read(LEAD);
  assert.deepEqual(
    read.run.workstreams.map((x: { name: string; organized?: object }) => [x.name, x.organized]),
    [["Billing ledger", { name: true, purpose: true }]],
  );
  assert.match(read.organizedNote, /an agent's, not the owner's/);
  // What the owner writes over it is the owner's.
  w.act({ action: "rename", workstream: w.id("Billing ledger"), name: "Billing" });
  assert.deepEqual(w.teamPlans.planning(w.project)[0].organized, { purpose: true });
  const plan = { schema: PLAN_SCHEMA, workstream: { create: { name: "BILLING", purpose: "Bills" } }, tasks: [task("one")] };
  await w.call(LEAD, "propose_plan", { run, designation: w.leader, plan });
  const card = () => w.teamPlans.card(w.teamPlans.waitingFor(run)!.id);
  assert.deepEqual([(await card())?.notes.map((n: { code: string }) => n.code), (await card())?.approvable], [["workstream-alike"], true]);
  w.workClaims.setSettings(w.project, { organize: "off" });
  assert.deepEqual((await card())?.notes, []);
  w.workClaims.setSettings(w.project, { organize: "auto" });
  // While the plan waits, its name is not given to a session: that waits for the owner.
  assert.equal((await w.says(WORKER, { purpose: "Bills", workstream: { create: { name: "billing", distinct: true } } })).outcome, "choose");
  w.act({ action: "archive", workstream: w.id("Billing") });
  assert.equal((await w.says(WORKER, { purpose: "Bills", workstream: { create: { name: "billing", distinct: true } } })).outcome, "waiting");
});

run("a purpose alone is kept, and answered with the workstreams there are", async (w) => {
  const stream = w.owner("Docs");
  const hidden = w.owner("Secret plans");
  w.hide(hidden);
  const answer = await w.call(OTHER, "organize_sessions", { sessions: [{ purpose: "Write the manual" }] });
  assert.equal(answer.results[0].outcome, "noted");
  assert.deepEqual(answer.workstreams, [{ id: stream, name: "Docs", purpose: "" }]);
  assert.equal(JSON.stringify(answer).includes("Secret"), false);
  assert.deepEqual([w.of(OTHER).purpose, w.at(OTHER)], ["Write the manual", null]);
});

run("records: tasks place a session that says nothing; one errand moves nothing, a second does", async (w) => {
  const [a, b] = [w.owner("Alpha"), w.owner("Beta")];
  const t1 = await w.works(WORKER, a);
  assert.equal(w.pass_(), true);
  await w.leaves(WORKER, t1);
  assert.deepEqual([w.at(WORKER), w.of(WORKER).place.by, w.of(WORKER).place.why], ["Alpha", "records", 'It worked on "Work".']);
  await w.leaves(WORKER, await w.works(WORKER, a));
  await w.leaves(WORKER, await w.works(WORKER, b));
  w.pass_();
  assert.equal(w.at(WORKER), "Alpha");
  assert.deepEqual(w.of(WORKER).also, [{ workstream: b, as: "work" }]);
  await w.leaves(WORKER, await w.works(WORKER, b));
  w.pass_();
  assert.equal(w.at(WORKER), "Beta");
  assert.deepEqual(w.of(WORKER).also, [{ workstream: a, as: "work" }]);
  // Looked at again, nothing is written.
  w.pass(11 * 60_000);
  assert.equal(w.pass_(), false);
  assert.equal(w.pass_(), false);
});

run("a run's assignment places a session before it can start, and ends when another is named", async (w) => {
  const { ids } = await w.planned([task("one"), task("two", { dependencies: ["one"], agent: WORKER2 })]);
  w.pass_();
  assert.deepEqual([w.at(WORKER2), w.of(WORKER2).place.by], ["Work 1", "records"]);
  assert.deepEqual(
    w.of(WORKER2).tasks.map((t) => [t.id, t.column]),
    [[ids.two, "waiting"]],
  );
  await w.workClaims.readForTask(ids.two, OTHER);
  w.teamRuns.setAgent(ids.two, OTHER);
  await w.workClaims.teamSettled();
  w.pass_();
  // The one it was taken from never began it: nothing places it any more, and the leader is asked about it again.
  assert.deepEqual([w.at(OTHER), w.of(WORKER2).tasks.length, w.at(WORKER2)], ["Work 1", 0, null]);
  assert.equal(w.view().recent.find((c) => c.session === WORKER2)?.ended, "reassigned");
  // The leader of the run takes part in its workstream.
  assert.deepEqual(
    w.of(LEAD).also.map((x) => x.as),
    ["lead"],
  );
});

run("someone's word stands until the session works on something newer", async (w) => {
  const [a, b] = [w.owner("Alpha"), w.owner("Beta")];
  await w.leaves(WORKER, await w.works(WORKER, a));
  assert.equal((await w.says(WORKER, { purpose: "Beta now", workstream: { existing: b } })).outcome, "placed");
  w.pass_();
  assert.equal(w.at(WORKER), "Beta");
  await w.leaves(WORKER, await w.works(WORKER, a));
  w.pass_();
  assert.equal(w.at(WORKER), "Alpha");
});

run("the same evidence never moves a session twice, and it goes back only by its work", async (w) => {
  const [a, b] = [w.owner("Alpha"), w.owner("Beta")];
  assert.equal((await w.says(OTHER, { purpose: "One", workstream: { existing: a } })).outcome, "placed");
  assert.equal((await w.says(OTHER, { purpose: "One", workstream: { existing: b } })).outcome, "waiting");
  assert.deepEqual([w.at(OTHER), w.view().waiting[0].waits], ["Alpha", "same-evidence"]);
  // Another purpose is a reason, at once.
  assert.equal((await w.says(OTHER, { purpose: "Two", workstream: { existing: b } })).outcome, "placed");
  assert.deepEqual([w.at(OTHER), w.view().waiting.length], ["Beta", 0]);
  assert.equal((await w.says(OTHER, { purpose: "Three", workstream: { existing: a } })).outcome, "waiting");
  assert.equal(w.view().waiting[0].waits, "returned");
  await w.leaves(OTHER, await w.works(OTHER, a));
  w.pass_();
  assert.deepEqual([w.at(OTHER), w.view().waiting.length], ["Alpha", 0]);
});

run("the owner's own placement comes first and ends the automatic one; what they undo isn't tried again", async (w) => {
  const [a, b] = [w.owner("Alpha"), w.owner("Beta")];
  await w.says(OTHER, { purpose: "One", workstream: { existing: a } });
  w.puts(OTHER, b);
  assert.deepEqual([w.at(OTHER), w.of(OTHER).place.by], ["Beta", "owner"]);
  assert.equal((await w.says(OTHER, { purpose: "Two", workstream: { existing: a } })).outcome, "kept");
  await w.leaves(OTHER, await w.works(OTHER, a));
  w.pass_();
  assert.equal(w.at(OTHER), "Beta");
  assert.equal(w.of(OTHER).purpose, "Two");
  // Cleared, its work places it again.
  w.act({ action: "place-sessions", sessions: [OTHER], target: { kind: "automatic" } });
  w.pass_();
  assert.equal(w.at(OTHER), "Alpha");
  const { id } = w.of(OTHER).place;
  assert.deepEqual(w.organizer.decide({ project: w.project, action: "undo", ids: [id] }), { done: 1, skipped: [], notes: [] });
  assert.equal(w.at(OTHER), null);
  assert.equal(w.organizer.decide({ project: w.project, action: "undo", ids: [id] }).skipped.length, 1);
  await w.leaves(OTHER, await w.works(OTHER, a));
  w.pass_();
  assert.equal(w.at(OTHER), null);
  assert.equal((await w.says(OTHER, { purpose: "Three", workstream: { existing: a } })).outcome, "kept");
  assert.equal((await w.says(OTHER, { purpose: "Three", workstream: { existing: b } })).outcome, "placed");
});

run("a workstream that a move leaves empty is cleared away; the undo brings it and the place back", async (w) => {
  await w.says(OTHER, w.make("Quick look"));
  await w.says(OTHER, { purpose: "The real thing", workstream: { create: { name: "Antigravity support", purpose: "Add the Antigravity agent" } } });
  assert.deepEqual(w.names(), ["Antigravity support"]);
  w.organizer.decide({ project: w.project, action: "undo", ids: [w.of(OTHER).place.id] });
  assert.deepEqual([w.at(OTHER), w.names()], ["Quick look", ["Quick look"]]);
  // Another session that needs a cleared one gets it back, under the name it had.
  assert.equal((await w.says(WORKER, { purpose: "Agents", workstream: { create: { name: "Antigravity support", purpose: "Agents" } } })).outcome, "placed");
  assert.deepEqual(w.names().sort(), ["Antigravity support", "Quick look"]);
  // The session the owner took out of it doesn't.
  assert.equal((await w.says(OTHER, { purpose: "Again", workstream: { existing: w.id("Antigravity support") } })).outcome, "kept");
  // One the owner has put something in is left alone.
  w.puts(WORKER2, w.id("Quick look"));
  assert.equal((await w.says(OTHER, { purpose: "Else", workstream: { create: { name: "Printing", purpose: "Paper" } } })).outcome, "placed");
  assert.deepEqual(w.names().sort(), ["Antigravity support", "Printing", "Quick look"]);
});

run(
  "suggest: everything waits, an approval makes the workstream for all who asked for it, and a refusal lasts",
  async (w) => {
    const a = w.owner("Alpha");
    assert.equal((await w.says(OTHER, w.make("Docs"))).outcome, "waiting");
    assert.equal((await w.says(WORKER2, w.make("docs"))).outcome, "waiting");
    await w.leaves(WORKER, await w.works(WORKER, a));
    w.pass_();
    assert.deepEqual([w.names(), w.at(OTHER), w.at(WORKER)], [["Alpha"], null, null]);
    const { waiting } = w.view();
    assert.deepEqual(
      waiting.map((x) => [x.session, x.create?.name ?? x.workstream, x.by, x.waits]),
      [
        [OTHER, "Docs", "session", "suggest"],
        [WORKER2, "docs", "session", "suggest"],
        [WORKER, a, "records", "suggest"],
      ],
    );
    assert.equal(w.pass_(), false);
    assert.deepEqual(w.organizer.decide({ project: w.project, action: "approve", ids: [waiting[0].id, waiting[1].id] }), { done: 2, skipped: [], notes: [] });
    assert.deepEqual([w.names(), w.at(OTHER), w.at(WORKER2)], [["Alpha", "Docs"], "Docs", "Docs"]);
    w.organizer.decide({ project: w.project, action: "decline", ids: [waiting[2].id] });
    await w.leaves(WORKER, await w.works(WORKER, a));
    w.pass_();
    assert.equal(w.view().waiting.length, 0);
    assert.equal(w.organizer.decide({ project: w.project, action: "approve", ids: [waiting[2].id] }).skipped.length, 1);
  },
  "suggest",
);

run(
  "suggest, then auto: what waited only for the setting is done",
  async (w) => {
    await w.says(OTHER, w.make("Docs"));
    w.workClaims.setSettings(w.project, { organize: "auto" });
    w.pass_();
    assert.deepEqual([w.at(OTHER), w.view().waiting.length, w.view().recent[0].approved], ["Docs", 0, false]);
  },
  "suggest",
);

run("what an agent can't do alone waits: a name it can't see, the day's limit, an identity that isn't corroborated", async (w) => {
  w.hide(w.owner("Secret plans"));
  const secret = await w.call(OTHER, "organize_sessions", { sessions: [w.make("secret PLANS")] });
  assert.deepEqual(secret.results, [{ outcome: "waiting" }]);
  assert.equal(w.view().waiting[0].waits, "name");
  w.workClaims.setSettings(w.project, { limits: { workstreamsPerDay: 1 } });
  assert.equal((await w.says(WORKER, w.make("Printing", "Paper"))).outcome, "placed");
  assert.equal((await w.says(WORKER2, w.make("Billing", "Money"))).outcome, "waiting");
  assert.equal(w.view().waiting[1].waits, "limit");
  w.pass(25 * 60 * 60_000);
  w.pass_();
  assert.equal(w.at(WORKER2), "Billing");
  w.workClaims.setSettings(w.project, { limits: { workstreamsPerDay: 20 } });
  w.trust.set(OTHER, "routing");
  assert.equal((await w.says(OTHER, w.make("Zebra", "Stripes"))).outcome, "waiting");
  assert.equal(w.view().waiting[0].waits, "trust");
  assert.equal((await w.says(OTHER, { purpose: "Bills", workstream: { existing: w.id("Billing") } })).outcome, "placed");
});

run("a desktop Team grant shows only the current session, never historical sessions from the same integration", async (w) => {
  await w.appears("historical");
  await w.appears("current");
  const source = w.integrations.get("test")!;
  const integration = { ...source, workbench: { ...source.workbench, desktopOnly: true }, teamOverview: (id: string) => id === "current" };
  const get = w.integrations.get.bind(w.integrations);
  Object.assign(w.integrations, { get: (id: string) => (id === "test" ? integration : get(id)) });
  const view = await w.overview();
  assert.ok(view.sessions.some((s: { session: string }) => s.session === "test:current"));
  assert.ok(!JSON.stringify(view).includes("test:historical"));
});

run("the leader sees the project's sessions, in runs or not, and says where they belong", async (w) => {
  const a = w.owner("Alpha");
  const hidden = w.owner("Secret plans");
  w.hide(hidden);
  w.puts(WORKER2, hidden);
  await w.appears("named", { title: "Fix the printer", rank: 1 });
  await w.appears("prompted", { title: "please look at my private notes in PR #280", rank: 2 });
  await w.appears("elsewhere", { cwd: join(dirname(w.dataDir), "another") });
  assert.equal((await w.ask(OTHER, "team_overview")).code, "not-leader");
  assert.equal((await w.ask(OTHER, "organize_sessions", { sessions: [{ session: WORKER, purpose: "x" }] })).code, "not-leader");
  const seen = await w.overview();
  const row = (id: string) => seen.sessions.find((x: { session: string }) => x.session === `test:${id}`);
  assert.equal(row("named").name, "Fix the printer");
  assert.deepEqual([row("prompted").name, row("prompted").cites], [undefined, ["#280"]]);
  assert.equal(row("elsewhere"), undefined);
  assert.deepEqual(row("worker2").place, { workstream: null, organized: true });
  for (const secret of ["Secret", hidden, "private notes"]) assert.equal(JSON.stringify(seen).includes(secret), false, secret);
  assert.deepEqual([seen.total, seen.next, row("named").needsWord, row("worker2").needsWord], [8, null, true, undefined]);
  const answer = await w.call(LEAD, "organize_sessions", {
    sessions: [
      { session: "test:named", purpose: "Printing", workstream: { create: { name: "Printing", purpose: "Paper" } } },
      { session: OTHER, purpose: "Also printing", workstream: { create: { name: "Printing", purpose: "Paper" } } },
      { session: "test:prompted", purpose: "Notes", workstream: { existing: a } },
      { session: WORKER2, purpose: "Kept", workstream: { existing: a } },
      { session: "test:elsewhere", purpose: "No", workstream: { existing: a } },
      { session: "test:nobody", purpose: "No", workstream: { existing: a } },
      { session: WORKER, purpose: "Hidden", workstream: { existing: hidden } },
    ],
  });
  assert.deepEqual(
    answer.results.map((r: { outcome: string }) => r.outcome),
    ["placed", "placed", "placed", "kept", "kept", "kept", "choose"],
  );
  assert.deepEqual([w.at("test:named"), w.at(OTHER), w.of(OTHER).place.by, w.of(OTHER).purposeBy], ["Printing", "Printing", "lead", "lead"]);
  // Said once, it isn't asked again until something changes.
  assert.equal((await w.overview()).sessions.find((x: { session: string }) => x.session === OTHER).needsWord, undefined);
  w.db.prepare("UPDATE sessions SET title = 'Plan the party' WHERE key = 'test:named'").run();
  assert.equal((await w.overview()).sessions.find((x: { session: string }) => x.session === "test:named").needsWord, true);
});

run("more than forty sessions come in pages, and the leader works through them all", async (w) => {
  for (let i = 0; i < 45; i++) await w.appears(`old${i}`, { title: `Old ${i}` });
  const a = w.owner("Alpha");
  const first = await w.overview();
  assert.deepEqual([first.sessions.length, first.total], [40, 51]);
  assert.equal((await w.overview(first.next)).sessions.length, 11);
  assert.equal((await w.ask(LEAD, "team_overview", { cursor: "40" })).code, "invalid");
  // It says something of a page before it asks for the next: those are then no longer among the first, and none is passed over.
  let calls = 0;
  for (let page = first; ; page = await w.overview(page.next)) {
    const due = page.sessions.filter((x: any) => x.needsWord);
    if (!due.length) break;
    calls++;
    await w.call(LEAD, "organize_sessions", { sessions: due.map((x: any) => ({ session: x.session, purpose: "Old work", workstream: { existing: a } })) });
    if (!page.next) break;
  }
  assert.deepEqual([calls, (await w.overview()).needWord], [2, 0]);
  assert.equal(w.view().sessions.filter((x) => x.place.workstream === a).length, 51);
});

run("two workstreams that are one: the leader merges what organization made, never what the owner touched", async (w) => {
  await w.says(OTHER, w.make("Printing", "Paper"));
  await w.says(WORKER, { purpose: "Ink", workstream: { create: { name: "Inkjet", purpose: "Ink" } } });
  const merge = (from: string, into: string) =>
    w.call(LEAD, "organize_sessions", { merge: [{ from: w.id(from), into: w.id(into) }] }).then((x) => x.merged[0].outcome);
  assert.equal((await w.ask(OTHER, "organize_sessions", { merge: [{ from: w.id("Inkjet"), into: w.id("Printing") }] })).code, "not-leader");
  assert.equal(await merge("Inkjet", "Printing"), "merged");
  assert.deepEqual([w.at(WORKER), w.names()], ["Printing", ["Printing"]]);
  w.owner("Paper trays");
  assert.equal(await merge("Paper trays", "Printing"), "kept");
  w.act({ action: "rename", workstream: w.id("Printing"), name: "Printers" });
  assert.equal(await merge("Printers", "Paper trays"), "kept");
});

run("a repeated call shows nothing that was hidden since, and is refused once its caller may not ask", async (w) => {
  const a = w.owner("Alpha beta");
  const call = (session: string, args: Record<string, unknown>, key: string) =>
    w.tools
      .get("organize_sessions")!
      .run({ principal: w.principal(session), integration: "test", args, idempotencyKey: key, meta: undefined, grantExpiresAt: 0 } as never) as Promise<any>;
  const asks = { sessions: [w.make("Alpha gamma")] };
  assert.equal((await call(OTHER, asks, "same")).results[0].related[0].id, a);
  w.hide(a);
  const again = await call(OTHER, asks, "same");
  assert.deepEqual([again.results[0].outcome, again.results[0].related, again.workstreams], ["choose", [], []]);
  const other = { sessions: [{ session: OTHER, purpose: "Mine" }] };
  assert.equal((await call(LEAD, other, "led")).ok, true);
  w.workClaims.removeDesignation(w.leader);
  assert.equal((await call(LEAD, other, "led")).code, "not-leader");
  w.workClaims.setSettings(w.project, { organize: "off" });
  assert.equal(w.workClaims.organizeSessions({ principal: w.principal(OTHER), integration: "test", request: "same" }, asks).ok, false);
});

run("it goes off with Team, and what waited ends with it; places stay until the owner takes them back", async (w) => {
  await w.says(OTHER, w.make("Printing", "Paper"));
  w.hide(w.owner("Secret"));
  await w.says(WORKER, w.make("Secret"));
  assert.equal(w.view().waiting.length > 0, true);
  w.workClaims.setSettings(w.project, { team: "off" });
  assert.equal(w.workClaims.settings(w.project).organize, "off");
  assert.deepEqual([w.view().waiting.length, w.at(OTHER)], [0, "Printing"]);
  assert.equal(w.tools.get("organize_sessions"), undefined);
  assert.throws(() => w.workClaims.setSettings(w.project, { organize: "auto" }), /part of Team/);
  w.workClaims.setSettings(w.project, { team: "ask" });
  assert.equal(w.workClaims.settings(w.project).organize, "off");
  const { revision } = w.view();
  assert.throws(() => w.organizer.decide({ project: w.project, action: "undo", ids: "all", revision: revision - 1 }), /organized since/);
  assert.equal(w.organizer.decide({ project: w.project, action: "undo", ids: "all", revision }).done, 1);
  assert.equal(w.at(OTHER), null);
});

run("a session nothing places is reminded three times, in turns it is in anyway, and never woken", async (w) => {
  const a = w.owner("Alpha");
  for (let i = 0; i < 3; i++) assert.deepEqual((await w.read(OTHER)).organization?.workstreams, [{ id: a, name: "Alpha", purpose: "" }]);
  assert.equal((await w.read(OTHER)).organization, undefined);
  await w.works(WORKER, a);
  assert.equal((await w.read(WORKER)).organization, undefined);
  // The leader hears how many need its word, as often.
  const heard = [];
  for (let i = 0; i < 4; i++) heard.push((await w.read(LEAD)).organization?.sessionsThatNeedAWord ?? 0);
  assert.deepEqual([heard[0] > 0, heard[3]], [true, 0]);
  await w.sweep();
  await w.teamWakes.tick();
  assert.equal(w.dispatched.length, 0);
});

run("a pull request that one workstream cites places a session; one that two cite doesn't", async (w) => {
  const [a, b] = [w.owner("Alpha"), w.owner("Beta")];
  await w.works(WORKER, a, "Stabilize", [{ label: "PR", ref: "https://github.com/x/y/pull/280" }]);
  await w.works(WORKER2, b, "See #300");
  await w.works(WORKER2, a, "Also #300");
  const one = await w.appears("one", { title: "Look at PR #280", rank: 2 });
  const two = await w.appears("two", { title: "Look at PR #300", rank: 2 });
  w.pass_();
  assert.deepEqual([w.at(one), w.of(one).place.by, w.at(two)], ["Alpha", "reference", null]);
  // A weak place gives way to a word on the same evidence.
  assert.equal((await w.call(LEAD, "organize_sessions", { sessions: [{ session: one, workstream: { existing: b } }] })).results[0].outcome, "placed");
});

run("a workstream the owner brought back is the owner's: organization neither clears it away nor opens it again", async (w) => {
  const a = w.owner("Alpha");
  await w.says(OTHER, w.make("Printing", "Paper"));
  const id = w.id("Printing");
  await w.says(OTHER, { purpose: "Alpha now", workstream: { existing: a } });
  assert.deepEqual(w.names(), ["Alpha"], "left empty, it was cleared away");
  w.act({ action: "restore", workstream: id });
  await w.says(WORKER, { purpose: "Paper", workstream: { existing: id } });
  await w.says(WORKER, { purpose: "Alpha too", workstream: { existing: a } });
  assert.deepEqual(w.names().sort(), ["Alpha", "Printing"], "empty again, and still there");
  w.act({ action: "archive", workstream: id });
  assert.equal((await w.says(WORKER2, w.make("Printing", "Paper"))).outcome, "waiting");
  assert.deepEqual(w.names(), ["Alpha"]);
  // The same for one the owner had archived as well.
  await w.says(OTHER, w.make("Inkjet", "Ink"));
  const second = w.id("Inkjet");
  w.act({ action: "archive", workstream: second });
  w.act({ action: "restore", workstream: second });
  await w.says(WORKER, { purpose: "Ink", workstream: { existing: second } });
  assert.equal(w.at(WORKER), "Inkjet");
  await w.says(WORKER, { purpose: "Beta", workstream: { existing: w.owner("Beta") } });
  assert.equal(w.at(WORKER), "Beta");
  assert.deepEqual(w.names().sort(), ["Alpha", "Beta", "Inkjet"]);
});

run("an undo is done also where the workstream before can't come back, and says so", async (w) => {
  const a = w.owner("Alpha");
  await w.says(OTHER, w.make("Printing", "Paper"));
  await w.says(OTHER, { purpose: "Alpha now", workstream: { existing: a } });
  w.owner("Printing");
  const undone = w.organizer.decide({ project: w.project, action: "undo", ids: [w.of(OTHER).place.id] });
  assert.deepEqual([undone.done, undone.skipped, w.at(OTHER)], [1, [], null]);
  assert.match(undone.notes.join(), /"Printing", where the session was before, stays archived: something else has its name now/);
});

run("an undo puts nobody back where the owner declined them, or over a plan that waits for the name", async (w) => {
  const [a, b] = [w.owner("Alpha"), w.owner("Beta")];
  await w.says(OTHER, { purpose: "Alpha", workstream: { existing: a } });
  await w.says(OTHER, { purpose: "Beta", workstream: { existing: b } });
  assert.equal((await w.says(OTHER, { purpose: "Alpha again", workstream: { existing: a } })).outcome, "waiting");
  w.organizer.decide({ project: w.project, action: "decline", ids: w.view().waiting.map((x) => x.id) });
  const undo = (session: string) => w.organizer.decide({ project: w.project, action: "undo", ids: [w.of(session).place.id] });
  assert.match(undo(OTHER).notes.join(), /isn't put back in "Alpha": you had taken it out of there, or declined it/);
  assert.equal(w.at(OTHER), null);

  await w.says(WORKER, w.make("Printing", "Paper"));
  await w.says(WORKER, { purpose: "Beta", workstream: { existing: b } });
  const plan = { schema: PLAN_SCHEMA, workstream: { create: { name: "PRINTING", purpose: "Paper" } }, tasks: [task("one")] };
  await w.call(LEAD, "propose_plan", { run: w.start(), designation: w.leader, plan });
  const undone = undo(WORKER);
  assert.deepEqual([undone.done, w.at(WORKER), w.names().sort()], [1, null, ["Alpha", "Beta"]]);
  assert.match(undone.notes.join(), /something else has its name now, or asks for it/);
});

run("a name organization cleared away isn't given back over a plan that waits for it, or a hidden workstream that has it", async (w) => {
  const cleared = async (name: string, next: string) => {
    const to = w.owner(next);
    await w.says(OTHER, { purpose: `All of ${name}`, workstream: { create: { name, distinct: true } } });
    assert.equal(w.at(OTHER), name);
    await w.says(OTHER, { purpose: `${next}, not ${name}`, workstream: { existing: to } });
    assert.ok(!w.names().includes(name));
  };
  await cleared("Printing", "Alpha");
  const run = w.start();
  const plan = { schema: PLAN_SCHEMA, workstream: { create: { name: "Printing", purpose: "Paper" } }, tasks: [task("one")] };
  await w.call(LEAD, "propose_plan", { run, designation: w.leader, plan });
  assert.equal((await w.says(WORKER, w.make("Printing", "Paper"))).outcome, "waiting");
  assert.deepEqual([w.names(), (await w.overview()).suggested], [["Alpha"], undefined]);
  await cleared("Inkjet", "Beta");
  w.hide(w.owner("Inkjet"));
  assert.equal((await w.says(WORKER2, w.make("Inkjet", "Ink"))).outcome, "waiting");
  assert.equal((await w.overview()).suggested, undefined);
});

run("after a merge each session can be put back by itself, in any order", async (w) => {
  await w.says(OTHER, w.make("Printing", "Paper"));
  await w.says(WORKER, w.make("Inkjet", "Ink"));
  await w.says(WORKER2, { purpose: "Ink too", workstream: { existing: w.id("Inkjet") } });
  await w.call(LEAD, "organize_sessions", { merge: [{ from: w.id("Inkjet"), into: w.id("Printing") }] });
  assert.deepEqual([w.names(), w.at(WORKER), w.at(WORKER2)], [["Printing"], "Printing", "Printing"]);
  for (const session of [WORKER, WORKER2]) {
    assert.equal(w.organizer.decide({ project: w.project, action: "undo", ids: [w.of(session).place.id] }).done, 1);
    assert.equal(w.at(session), "Inkjet");
  }
});

run(
  "a declined workstream stays declined for that session, whoever makes one of its name later",
  async (w) => {
    await w.says(OTHER, w.make("Docs", "The manual"));
    w.organizer.decide({ project: w.project, action: "decline", ids: w.view().waiting.map((x) => x.id) });
    w.workClaims.setSettings(w.project, { organize: "auto" });
    await w.says(WORKER, w.make("Docs", "The manual"));
    assert.equal((await w.says(OTHER, { purpose: "The manual", workstream: { existing: w.id("Docs") } })).outcome, "kept");
    await w.leaves(OTHER, await w.works(OTHER, w.id("Docs")));
    w.pass_();
    assert.deepEqual([w.at(OTHER), w.at(WORKER)], [null, "Docs"]);
  },
  "suggest",
);

run("who holds a task the leader could review isn't told by what looks related either", async (w) => {
  const a = w.owner("Alpha");
  await w.leaves(OTHER, await w.works(OTHER, a));
  const says = { session: OTHER, purpose: "Something else", workstream: { create: { name: "Gardening" } } };
  await w.workClaims.designate(w.project, LEAD, REVIEWS);
  const [answer] = (await w.call(LEAD, "organize_sessions", { sessions: [says] })).results;
  assert.deepEqual([answer.outcome, answer.related], ["placed", undefined]);
});

run("a repeated answer about another session counts no work whose holder is secret since, and names no hidden workstream", async (w) => {
  const a = w.owner("Alpha");
  await w.leaves(OTHER, await w.works(OTHER, a));
  const repeat = (key: string, args: object) =>
    w.tools
      .get("organize_sessions")!
      .run({ principal: w.principal(LEAD), integration: "test", args, idempotencyKey: key, meta: undefined, grantExpiresAt: 0 } as never) as Promise<any>;
  const asks = () => repeat("asked", { sessions: [{ session: OTHER, purpose: "Something else", workstream: { create: { name: "Gardening" } } }] });
  assert.deepEqual((await asks()).results[0].related, [{ id: a, sameName: false, words: [], refs: [], tasks: 1 }]);
  assert.equal((await asks()).results[0].related[0].tasks, 1);
  await w.workClaims.designate(w.project, LEAD, REVIEWS);
  assert.deepEqual((await asks()).results[0].related, []);

  // One shared word doesn't make it related by itself, so it isn't given as a reason that is left either.
  w.workClaims.removeDesignation(
    w.db.prepare("SELECT id FROM work_designations WHERE session = ? AND id <> ? AND state = 'live'").get(LEAD, w.leader)!.id as string,
  );
  w.teamPlans.describeWorkstream(a, { purpose: "Colour printing for every large customer" });
  const weak = () =>
    repeat("weak", { sessions: [{ session: OTHER, purpose: "Fold printing paper into small birds", workstream: { create: { name: "Gardening" } } }] });
  assert.deepEqual((await weak()).results[0].related, [{ id: a, sameName: false, words: ["printing"], refs: [], tasks: 1 }]);
  await w.workClaims.designate(w.project, LEAD, REVIEWS);
  assert.deepEqual((await weak()).results[0].related, []);

  // Nor is anything said of a session that is another project's since: as if it were asked now.
  const cwd = join(w.folder, "part");
  const session = await w.appears("part", { cwd, title: "Parts" });
  const moved = () => repeat("moved", { sessions: [{ session, purpose: "Parts", workstream: { existing: a } }] }).then((x) => x.results);
  assert.deepEqual(await moved(), [{ session, outcome: "placed", workstream: a }]);
  assert.ok(w.projects.register(cwd).ok);
  assert.deepEqual(await moved(), [{ session, outcome: "kept" }]);

  await w.says(WORKER, w.make("Printing", "Paper"));
  await w.says(WORKER2, w.make("Inkjet", "Ink"));
  const [from, into] = [w.id("Inkjet"), w.id("Printing")];
  const merges = () => repeat("merged", { merge: [{ from, into }] }).then((x) => x.merged);
  assert.deepEqual(await merges(), [{ from, into, outcome: "merged" }]);
  w.hide(into);
  assert.deepEqual(await merges(), [{ from, outcome: "merged" }]);
});

run("a session whose folder can't be told for certain is given none of a project's names", async (w) => {
  w.owner("Alpha");
  const nested = join(w.folder, "nested");
  mkdirSync(nested);
  writeFileSync(join(nested, ".git"), "gitdir: ../gone\n");
  const from = (name: string, args: object = {}) =>
    w.tools.get(name)!.run({
      principal: { ...w.principal(OTHER), workspace: nested },
      integration: "test",
      args,
      idempotencyKey: name,
      meta: undefined,
      grantExpiresAt: 0,
    } as never) as Promise<any>;
  const said = await from("organize_sessions", { sessions: [{ purpose: "Alpha things" }] });
  assert.deepEqual([said.ok, said.workstreams], [false, undefined]);
  assert.equal((await from("list_tasks")).organization, undefined);
});

run("a repeated answer names no place that was hidden since", async (w) => {
  const a = w.owner("Alpha");
  const call = () =>
    w.tools.get("organize_sessions")!.run({
      principal: w.principal(OTHER),
      integration: "test",
      args: { sessions: [{ purpose: "Alpha work", workstream: { existing: a } }] },
      idempotencyKey: "same",
      meta: undefined,
      grantExpiresAt: 0,
    } as never) as Promise<any>;
  assert.deepEqual((await call()).results, [{ outcome: "placed", workstream: a }]);
  w.hide(a);
  assert.deepEqual((await call()).results, [{ outcome: "placed" }]);
});

run(
  "in Suggest too, a name an agent can't know is held is suggested to nobody, also when it is hidden later",
  async (w) => {
    w.hide(w.owner("Secret launch"));
    assert.equal((await w.says(OTHER, w.make("Secret launch", "The launch"))).outcome, "waiting");
    assert.deepEqual([(await w.overview()).suggested, w.view().waiting[0].waits], [undefined, "name"]);
    await w.says(WORKER, w.make("Garden party", "Cake"));
    assert.equal((await w.overview()).suggested.length, 1);
    w.hide(w.owner("Garden party"));
    assert.equal((await w.overview()).suggested, undefined);
  },
  "suggest",
);

run(
  "suggest, then auto: two that waited for the same new workstream both go there",
  async (w) => {
    await w.says(OTHER, w.make("Docs", "The manual"));
    await w.says(WORKER, { purpose: "The manual", workstream: { create: { name: "docs" } } });
    w.workClaims.setSettings(w.project, { organize: "auto" });
    w.pass_();
    assert.deepEqual([w.at(OTHER), w.at(WORKER), w.names(), w.view().waiting], ["Docs", "Docs", ["Docs"], []]);
  },
  "suggest",
);

run("a session whose folder became a project of its own leaves what it had, and is organized there", async (w) => {
  const cwd = join(w.folder, "part");
  const session = await w.appears("part", { cwd, title: "See PR #9" });
  await w.call(LEAD, "organize_sessions", { sessions: [{ session, purpose: "Parts", workstream: { existing: w.owner("Alpha") } }] });
  assert.equal(w.at(session), "Alpha");
  const own = w.projects.register(cwd);
  assert.ok(own.ok);
  w.workClaims.setSettings(own.root, { mode: "ask", team: "ask", organize: "auto" });
  w.act({ action: "create", project: own.root, name: "Work of PR #9" });
  w.pass_();
  const place = w.organizer.view(own.root).sessions.find((x) => x.session === session)?.place;
  assert.equal(place?.by, "reference");
  assert.deepEqual(
    w.organizer
      .places()
      .places.filter((p) => p.session === session)
      .map((p) => p.project),
    [own.root],
  );
});

run("what a session is asked in its new project isn't undone by the leader of the one it left", async (w) => {
  const cwd = join(w.folder, "part");
  const session = await w.appears("part", { cwd, title: "See PR #9" });
  await w.says(OTHER, w.make("Printing", "Paper"));
  await w.call(LEAD, "organize_sessions", { sessions: [{ session, ...w.make("Inkjet", "Ink") }] });
  assert.equal(w.at(session), "Inkjet");
  const own = w.projects.register(cwd);
  assert.ok(own.ok);
  w.workClaims.setSettings(own.root, { mode: "ask", team: "ask", organize: "suggest" });
  w.act({ action: "create", project: own.root, name: "Work of PR #9" });
  const before = w.id("Inkjet");
  w.pass_();
  assert.ok(!w.organizer.places().places.some((p) => p.session === session), "its place in the first project ended");
  const waits = () => w.organizer.view(own.root).waiting.map((x) => x.session);
  assert.deepEqual(waits(), [session]);
  await w.call(LEAD, "organize_sessions", { merge: [{ from: before, into: w.id("Printing") }] });
  assert.deepEqual(waits(), [session]);
});

run("an assignment taken back before it was begun puts a session where it was before", async (w) => {
  await w.says(WORKER2, { purpose: "Printing", workstream: { existing: w.owner("Alpha") } });
  w.pass(1000);
  const { ids } = await w.planned([task("one"), task("two", { dependencies: ["one"], agent: WORKER2 })]);
  w.pass_();
  assert.equal(w.at(WORKER2), "Work 1");
  await w.workClaims.readForTask(ids.two, OTHER);
  w.teamRuns.setAgent(ids.two, OTHER);
  await w.workClaims.teamSettled();
  w.pass_();
  assert.deepEqual([w.at(WORKER2), w.of(WORKER2).place.by, w.at(OTHER)], ["Alpha", "session", "Work 1"]);
});

run("after an undo of everything, old work puts nobody back where they were moved on from", async (w) => {
  const [a, b] = [w.owner("Alpha"), w.owner("Beta")];
  await w.leaves(OTHER, await w.works(OTHER, a));
  w.pass_();
  assert.equal(w.at(OTHER), "Alpha");
  w.pass(1000);
  await w.says(OTHER, { purpose: "Something else now", workstream: { existing: b } });
  assert.equal(w.at(OTHER), "Beta");
  w.organizer.decide({ project: w.project, action: "undo", ids: "all", revision: w.view().revision });
  w.pass(1000);
  w.pass_();
  assert.deepEqual([w.at(OTHER), w.view().waiting], [null, []]);
  // New work there does.
  await w.leaves(OTHER, await w.works(OTHER, a, "More"));
  w.pass_();
  assert.equal(w.at(OTHER), "Alpha");
});

run("a leader that reviews too isn't told by what becomes of its word that a session took up a task", async (w) => {
  const [a, b] = [w.owner("Alpha"), w.owner("Beta")];
  await w.workClaims.designate(w.project, LEAD, REVIEWS);
  const puts = (to: string) => w.says(LEAD, { session: OTHER, purpose: "Printing", workstream: { existing: to } });
  assert.equal((await puts(a)).outcome, "placed");
  const [made] = w.workingState.create([{ id: "quiet", title: "Quiet", objective: "Quiet", project: w.project, acceptance: ["It works"], evidence: [] }]);
  const asked = await w.call(OTHER, "claim_task", { task: made.id });
  if (asked.request) await w.workClaims.decideRequest(asked.request, true);
  assert.equal((await puts(b)).outcome, "waiting");
  assert.deepEqual([w.at(OTHER), w.view().waiting[0].waits], ["Alpha", "same-evidence"]);
  // What it can see changed is new.
  w.db.prepare("UPDATE sessions SET title = 'Paper', title_rank = 0 WHERE key = ?").run(OTHER);
  assert.equal((await puts(b)).outcome, "placed");
});

run("what a session did on a task while it was another project's is no work of this one", async (w) => {
  const cwd = join(w.folder, "part");
  const session = await w.appears("part", { cwd });
  const id = await w.works(session, w.owner("Alpha"));
  await w.leaves(session, id);
  const own = w.projects.register(cwd);
  assert.ok(own.ok);
  w.workClaims.setSettings(own.root, { mode: "ask", team: "ask", organize: "auto" });
  const { title, objective, acceptance, dependencies, status, blocker, evidence, revision } = w.workingState.tasks().find((t) => t.id === id)!;
  const moved = w.workingState.update({ id, title, objective, acceptance, dependencies, status, blocker, evidence, project: own.root }, revision);
  const stream = w.act({ action: "create", project: own.root, name: "Bravo" }).workstream as string;
  w.act({
    action: "place-tasks",
    workstream: stream,
    tasks: [{ project: own.root, id, createdAt: moved.createdAt, expectedTaskRevision: moved.revision }],
  });
  w.pass_();
  const row = w.organizer.view(own.root).sessions.find((x) => x.session === session)!;
  assert.deepEqual([row.place.workstream, row.also, w.organizer.places().places], [null, [], []]);
});

run(
  "what a leader asked for isn't done once it leads no more: the owner decides",
  async (w) => {
    await w.says(LEAD, { session: OTHER, ...w.make("Printing", "Paper") });
    await w.says(WORKER, w.make("Inkjet", "Ink"));
    w.workClaims.removeDesignation(w.leader);
    w.workClaims.setSettings(w.project, { organize: "auto" });
    w.pass_();
    assert.deepEqual([w.names(), w.at(OTHER), w.at(WORKER)], [["Inkjet"], null, "Inkjet"]);
    const [left] = w.view().waiting;
    assert.equal(left.session, OTHER);
    assert.equal(w.organizer.decide({ project: w.project, action: "approve", ids: [left.id] }).done, 1);
    assert.equal(w.at(OTHER), "Printing");
  },
  "suggest",
);

run(
  "nothing asked for the folder before is done in another one at the same path, not by the owner's approval either",
  async (w) => {
    await w.says(OTHER, w.make("Printing", "Paper"));
    const ids = w.view().waiting.map((x) => x.id);
    w.db.prepare("UPDATE work_project_settings SET organize_identity = 'another folder' WHERE project = ?").run(w.project);
    const { done, skipped } = w.organizer.decide({ project: w.project, action: "approve", ids });
    assert.deepEqual([done, skipped.length, w.names(), w.workClaims.settings(w.project).organize], [0, 1, [], "off"]);
  },
  "suggest",
);

run("a workstream that an undo opens again is the one that others waited for by its name", async (w) => {
  await w.says(OTHER, w.make("Printing", "Paper"));
  const printing = w.id("Printing");
  await w.says(OTHER, { purpose: "Something else", workstream: { existing: w.owner("Beta") } });
  assert.deepEqual(w.names(), ["Beta"]);
  w.workClaims.setSettings(w.project, { organize: "suggest" });
  await w.says(WORKER, w.make("PRINTING", "Paper"));
  assert.equal(w.view().waiting[0].workstream, null);
  w.organizer.decide({ project: w.project, action: "undo", ids: [w.of(OTHER).place.id] });
  const [waits] = w.view().waiting;
  assert.deepEqual([w.at(OTHER), waits.workstream], ["Printing", printing]);
  assert.equal(w.organizer.decide({ project: w.project, action: "approve", ids: [waits.id] }).done, 1);
  assert.equal(w.at(WORKER), "Printing");
});

run("a task that was offered to a session shows on it until it answers, and says nothing of where it belongs", async (w) => {
  const a = w.owner("Alpha");
  const [made] = w.workingState.create([{ id: "offered", title: "Try it", objective: "Try it", project: w.project, acceptance: ["It works"], evidence: [] }]);
  w.act({
    action: "place-tasks",
    workstream: a,
    tasks: [{ project: w.project, id: made.id, createdAt: made.createdAt, expectedTaskRevision: made.revision }],
  });
  await w.workClaims.offer(made.id, made.revision, OTHER);
  w.pass_();
  const { tasks, also } = w.of(OTHER);
  assert.deepEqual([tasks.map((t) => [t.id, t.as]), also, w.at(OTHER)], [[["offered", "offer"]], [{ workstream: a, as: "part" }], null]);
  const { request } = await w.call(OTHER, "claim_task", { task: made.id });
  if (request) await w.workClaims.decideRequest(request, true);
  assert.deepEqual([w.of(OTHER).tasks.map((t) => t.as), w.at(OTHER)], [["work"], "Alpha"]);
});

run("a leader that says again where a session is changes nothing by what it can't see", async (w) => {
  await w.workClaims.designate(w.project, LEAD, REVIEWS);
  const a = w.owner("Alpha");
  for (const session of [OTHER, WORKER]) await w.says(session, { purpose: "Printing", workstream: { existing: a } });
  const [made] = w.workingState.create([{ id: "quiet", title: "Quiet", objective: "Quiet", project: w.project, acceptance: ["It works"], evidence: [] }]);
  const { request } = await w.call(OTHER, "claim_task", { task: made.id });
  if (request) await w.workClaims.decideRequest(request, true);
  for (const session of [OTHER, WORKER]) {
    assert.equal((await w.says(LEAD, { session, purpose: "Printing", workstream: { existing: a } })).outcome, "unchanged");
    assert.equal(w.of(session).place.by, "session", session);
  }
});

run(
  "what waits for a workstream that the owner hid since isn't done by itself",
  async (w) => {
    const a = w.owner("Alpha");
    await w.says(OTHER, { purpose: "Printing", workstream: { existing: a } });
    w.hide(a);
    w.workClaims.setSettings(w.project, { organize: "auto" });
    w.pass_();
    assert.deepEqual([w.at(OTHER), w.view().waiting.map((x) => x.session)], [null, [OTHER]]);
  },
  "suggest",
);

run(
  "what the engine suggested itself is worked out anew when Auto is turned on",
  async (w) => {
    const [a, b] = [w.owner("Alpha"), w.owner("Beta")];
    const id = await w.works(OTHER, a);
    await w.leaves(OTHER, id);
    w.pass_();
    assert.equal(w.view().waiting[0].workstream, a);
    w.moves(id, b);
    w.workClaims.setSettings(w.project, { organize: "auto" });
    w.pass_();
    assert.deepEqual([w.at(OTHER), w.view().waiting], ["Beta", []]);
    // A suggestion that the records don't make any more goes.
    w.workClaims.setSettings(w.project, { organize: "suggest" });
    const next = await w.works(WORKER, a);
    await w.leaves(WORKER, next);
    w.pass_();
    assert.equal(w.view().waiting[0].session, WORKER);
    w.moves(next, null);
    w.pass_();
    assert.deepEqual(w.view().waiting, []);
  },
  "suggest",
);

run("an assignment taken back leaves no place behind for other work the session did, and opens the workstream it left empty", async (w) => {
  const [made] = w.workingState.create([{ id: "loose", title: "Loose", objective: "Loose", project: w.project, acceptance: ["It works"], evidence: [] }]);
  const { request } = await w.call(WORKER2, "claim_task", { task: made.id });
  if (request) await w.workClaims.decideRequest(request, true);
  await w.leaves(WORKER2, made.id);
  await w.says(WORKER2, w.make("Printing", "Paper"));
  w.pass(1000);
  const { ids } = await w.planned([task("one"), task("two", { dependencies: ["one"], agent: WORKER2 })]);
  w.pass_();
  assert.deepEqual([w.at(WORKER2), w.names()], ["Work 1", ["Work 1"]]);
  await w.workClaims.readForTask(ids.two, OTHER);
  w.teamRuns.setAgent(ids.two, OTHER);
  await w.workClaims.teamSettled();
  w.pass_();
  assert.deepEqual([w.at(WORKER2), w.of(WORKER2).place.by, w.names().sort()], ["Printing", "session", ["Printing", "Work 1"]]);
});

run("records put a session back where it was only by a task that wasn't there then", async (w) => {
  const [a, b] = [w.owner("Alpha"), w.owner("Beta")];
  await w.leaves(OTHER, await w.works(OTHER, a, "First"));
  w.pass_();
  const later: string[] = [];
  for (const title of ["Second", "Third"]) {
    w.pass(1000);
    later.push(await w.works(OTHER, b, title));
    await w.leaves(OTHER, later.at(-1) as string);
  }
  w.pass_();
  assert.equal(w.at(OTHER), "Beta");
  // Its work in Beta is taken out of there. What is left of Alpha was known when it moved on.
  for (const id of later) w.moves(id, null);
  w.pass_();
  assert.equal(w.at(OTHER), "Beta");
  // The owner says that work was Alpha's all along: that is new.
  for (const id of later) w.moves(id, a);
  w.pass_();
  assert.equal(w.at(OTHER), "Alpha");
});

run("a session only its integration lists stays in the Workbench's list too, once it is placed", async (w) => {
  await w.says(OTHER, w.make("Printing", "Paper"));
  const row = w.db.prepare("SELECT * FROM session_places").get()!;
  const own: Record<string, unknown> = { ...row, id: "outside", session: "outside:s800" };
  const columns = Object.keys(own).filter((c) => c !== "seq");
  w.db.prepare(`INSERT INTO session_places(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...columns.map((c) => own[c] as string));
  const listed = listSessions(w.db, w.integrations, new Map(), new Set())[0];
  const every = Array.from({ length: 900 }, (_, i) => ({
    ...listed,
    key: `outside:s${i}`,
    sessionId: `s${i}`,
    agent: "outside",
    updatedAt: Date.now() + 1e6 - i,
  }));
  const list = (limit: number, one?: string) => every.filter((s) => one === undefined || s.sessionId === one).slice(0, limit);
  const integrations = { all: () => [...w.integrations.all(), { id: "outside", workbench: { list } }], get: (id: string) => w.integrations.get(id) };
  const keys = listSessions(w.db, integrations as never, new Map(), new Set(), 300, new Set(), undefined, w.organizer.listed()).map((s) => s.key);
  // The newest 300, all of them from outside, then the two that are placed.
  assert.deepEqual([keys.length, keys.includes("outside:s800"), keys.includes("outside:s799"), keys.includes(OTHER)], [302, true, false, true]);
  // Team keeps it as well, also once the owner has put it elsewhere themselves.
  const outside = { id: "outside", workbench: { list } };
  const [all, get] = [w.integrations.all(), w.integrations.get.bind(w.integrations)];
  Object.assign(w.integrations, { all: () => [...all, outside], get: (id: string) => (id === "outside" ? outside : get(id)) });
  assert.equal(w.at("outside:s800"), "Printing");
  w.puts("outside:s800", w.owner("Beta"));
  assert.deepEqual([w.at("outside:s800"), w.of("outside:s800").place.by], ["Beta", "owner"]);
});

run("a place from records that an undo gave back stays, wherever its task is now", async (w) => {
  const [a, b] = [w.owner("Alpha"), w.owner("Beta")];
  const id = await w.works(OTHER, a);
  await w.leaves(OTHER, id);
  w.pass_();
  w.pass(1000);
  await w.says(OTHER, { purpose: "Something else now", workstream: { existing: b } });
  w.moves(id, null);
  w.organizer.decide({ project: w.project, action: "undo", ids: [w.of(OTHER).place.id] });
  w.pass_();
  assert.deepEqual([w.at(OTHER), w.of(OTHER).place.by], ["Alpha", "records"]);
});

run("what moved a session once moves it no second time after an undo", async (w) => {
  const [a, b, c] = [w.owner("Alpha"), w.owner("Beta"), w.owner("Gamma")];
  await w.leaves(OTHER, await w.works(OTHER, a));
  w.pass_();
  w.pass(1000);
  await w.says(OTHER, { purpose: "Something else now", workstream: { existing: b } });
  w.organizer.decide({ project: w.project, action: "undo", ids: [w.of(OTHER).place.id] });
  assert.equal(w.at(OTHER), "Alpha");
  assert.equal((await w.says(LEAD, { session: OTHER, workstream: { existing: c } })).outcome, "waiting");
  assert.equal(w.at(OTHER), "Alpha");
});

run(
  "what only a task says whose holder a reviewing leader isn't told of is suggested to the owner, not to the leader",
  async (w) => {
    const a = w.owner("Alpha");
    await w.workClaims.designate(w.project, LEAD, REVIEWS);
    w.db.prepare("UPDATE sessions SET title = 'Paper', title_rank = 0 WHERE key = ?").run(OTHER);
    const row = async () => (await w.overview()).sessions.find((x: { session: string }) => x.session === OTHER);
    const before = await row();
    assert.equal(before.needsWord, true);
    const id = await w.works(OTHER, a);
    await w.leaves(OTHER, id);
    w.pass_();
    assert.deepEqual(
      w.view().waiting.map((x) => [x.session, x.by, x.workstream]),
      [[OTHER, "records", a]],
    );
    assert.deepEqual(await row(), before);
    // Once the owner approves it, it is where it is, and no word is needed.
    w.organizer.decide({ project: w.project, action: "approve", ids: w.view().waiting.map((x) => x.id) });
    const placed = await row();
    assert.deepEqual([placed.place, placed.needsWord, placed.tasks], [{ workstream: a, by: "records" }, undefined, []]);
  },
  "suggest",
);

run(
  "nothing in a reviewing leader's page changes with work it isn't told of: not a reference's suggestion, nor an agent's word",
  async (w) => {
    const [a, b] = [w.owner("Work of PR #77"), w.owner("Beta")];
    await w.workClaims.designate(w.project, LEAD, REVIEWS);
    w.db.prepare("UPDATE sessions SET title = 'See PR #77', title_rank = 0 WHERE key = ?").run(OTHER);
    await w.says(WORKER, { purpose: "Printing", workstream: { existing: a } });
    w.pass_();
    const rows = async () => (await w.overview()).sessions.filter((x: { session: string }) => [OTHER, WORKER].includes(x.session));
    const waits = () => new Map(w.view().waiting.map((x) => [x.session, [x.by, x.workstream]]));
    assert.deepEqual(
      [waits().get(OTHER), waits().get(WORKER)],
      [
        ["reference", a],
        ["session", a],
      ],
    );
    const before = await rows();
    assert.equal(before.length, 2);
    w.pass(1000);
    for (const session of [OTHER, WORKER]) await w.leaves(session, await w.works(session, b));
    w.pass_();
    // The owner is told what the records say now. An agent's word waits for its answer.
    assert.deepEqual(
      [waits().get(OTHER), waits().get(WORKER)],
      [
        ["records", b],
        ["session", a],
      ],
    );
    const steady = (all: Array<Record<string, unknown>>) => all.map(({ state: _state, reachable: _reachable, ...row }) => row);
    assert.deepEqual(steady(await rows()), steady(before));
  },
  "suggest",
);

run("a session's own request stays its own when its leader asks for the same, whatever each waits for", async (w) => {
  w.workClaims.setSettings(w.project, { limits: { workstreamsPerDay: 1 } });
  await w.says(WORKER, w.make("Printing", "Paper"));
  assert.equal((await w.says(OTHER, w.make("Launch", "The launch"))).outcome, "waiting");
  const [mine] = w.view().waiting;
  assert.deepEqual([mine.by, mine.waits], ["session", "limit"]);
  w.workClaims.setSettings(w.project, { organize: "suggest" });
  await w.says(LEAD, { ...w.make("Launch", "The launch"), session: OTHER });
  assert.deepEqual(
    w.view().waiting.map((x) => [x.id, x.by, x.waits]),
    [[mine.id, "session", "suggest"]],
  );
  // Looked at in Auto again, it waits for the limit as before: a page that is open hears of that too.
  w.workClaims.setSettings(w.project, { organize: "auto" });
  const { revision } = w.view();
  w.pass(11 * 60_000);
  w.pass_();
  assert.deepEqual(
    w.view().waiting.map((x) => [x.id, x.waits]),
    [[mine.id, "limit"]],
  );
  assert.ok(w.view().revision > revision);
  // Said again in other words, the owner is asked about those, and not under the request they saw before.
  await w.says(OTHER, w.make("Launch", "The launch"));
  assert.equal(w.view().waiting[0].id, mine.id);
  await w.says(OTHER, w.make("Launch", "The launch party"));
  const [now] = w.view().waiting;
  assert.deepEqual([now.create?.purpose, now.by, now.id === mine.id], ["The launch party", "session", false]);
});

run("a reviewing leader isn't told that a place comes from work a session has now", async (w) => {
  const a = w.owner("Alpha");
  for (const session of [OTHER, WORKER]) await w.says(session, { purpose: "Printing", workstream: { existing: a } });
  await w.workClaims.designate(w.project, LEAD, REVIEWS);
  const [made] = w.workingState.create([{ id: "sole", title: "Sole", objective: "Sole", project: w.project, acceptance: ["It works"], evidence: [] }]);
  w.moves(made.id, a);
  const { request } = await w.call(OTHER, "claim_task", { task: made.id });
  if (request) await w.workClaims.decideRequest(request, true);
  assert.equal(w.of(OTHER).place.by, "work");
  const rows = new Map((await w.overview()).sessions.map((x: { session: string }) => [x.session, x])) as Map<string, Record<string, unknown>>;
  const same = (key: string) => [rows.get(key)?.place, rows.get(key)?.tasks, rows.get(key)?.pendingReviews];
  assert.deepEqual(same(OTHER), [{ workstream: a, by: "session" }, [], 0]);
  assert.deepEqual(same(OTHER), same(WORKER));
});

run("a session with a part here that the owner put in another project's workstream isn't counted as in one here", async (w) => {
  await w.planned([task("one"), task("two", { agent: WORKER2 })]);
  const elsewhere = join(dirname(w.folder), "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  const own = w.projects.register(elsewhere);
  assert.ok(own.ok);
  w.act({ action: "create", project: own.root, name: "Theirs" });
  const theirs = w.workstreams.snapshot().workstreams.find((x) => x.name === "Theirs")!.id;
  w.puts(WORKER2, theirs);
  w.pass_();
  const v = w.view();
  assert.equal(w.of(WORKER2).place.workstream, null);
  assert.equal(v.placed.all, v.sessions.filter((x) => x.place.workstream).length);
});

run(
  "an approved place whose task went to another session needs a leader's word no more than before",
  async (w) => {
    const { ids } = await w.planned([task("one"), task("two", { dependencies: ["one"], agent: WORKER2 })]);
    w.pass_();
    w.organizer.decide({
      project: w.project,
      action: "approve",
      ids: w
        .view()
        .waiting.filter((x) => x.session === WORKER2)
        .map((x) => x.id),
    });
    await w.workClaims.readForTask(ids.two, OTHER);
    w.teamRuns.setAgent(ids.two, OTHER);
    await w.workClaims.teamSettled();
    w.pass_();
    const row = (await w.overview()).sessions.find((x: { session: string }) => x.session === WORKER2);
    assert.deepEqual([w.at(WORKER2), w.of(WORKER2).tasks.length, row.needsWord], ["Work 1", 0, undefined]);
  },
  "suggest",
);

run(
  "a session's own word takes the place of its leader's, and outlives the leader; a leader's takes none of the session's",
  async (w) => {
    const a = w.owner("Alpha");
    await w.says(LEAD, { session: OTHER, workstream: { existing: a } });
    await w.says(OTHER, { purpose: "Printing", workstream: { existing: a } });
    const [mine] = w.view().waiting;
    assert.equal(mine.by, "session");
    await w.says(LEAD, { session: OTHER, workstream: { existing: a } });
    assert.deepEqual(
      w.view().waiting.map((x) => [x.id, x.by]),
      [[mine.id, "session"]],
    );
    await w.workClaims.designate(w.project, WORKER2, TEAM_LEADER);
    w.workClaims.setSettings(w.project, { organize: "auto" });
    w.pass_();
    assert.deepEqual([w.at(OTHER), w.of(OTHER).place.by], ["Alpha", "session"]);
  },
  "suggest",
);

run(
  "a suggestion from records goes once the records say another workstream, also one the owner declined",
  async (w) => {
    const [a, b] = [w.owner("Alpha"), w.owner("Beta")];
    await w.says(OTHER, { purpose: "Printing", workstream: { existing: b } });
    w.organizer.decide({ project: w.project, action: "decline", ids: w.view().waiting.map((x) => x.id) });
    w.pass(1000);
    const id = await w.works(OTHER, a);
    await w.leaves(OTHER, id);
    w.pass_();
    assert.deepEqual(
      w.view().waiting.map((x) => x.workstream),
      [a],
    );
    w.moves(id, b);
    w.pass_();
    assert.deepEqual(w.view().waiting, []);
  },
  "suggest",
);

run("neither a merge nor who needs a word tells a leader that reviews too of work it isn't told of", async (w) => {
  const a = w.owner("Alpha");
  for (const session of [OTHER, WORKER]) {
    await w.says(session, { purpose: "Printing", workstream: { existing: a } });
    await w.says(session, { workstream: { create: { name: "Paper", purpose: "Sheets", distinct: true } } });
  }
  await w.says(WORKER2, { purpose: "Sheets", workstream: { create: { name: "Paper", purpose: "Sheets", distinct: true } } });
  await w.workClaims.designate(w.project, LEAD, REVIEWS);
  const [made] = w.workingState.create([{ id: "quiet", title: "Quiet", objective: "Quiet", project: w.project, acceptance: ["It works"], evidence: [] }]);
  const { request } = await w.call(OTHER, "claim_task", { task: made.id });
  if (request) await w.workClaims.decideRequest(request, true);
  assert.deepEqual(
    w.view().waiting.map((x) => x.workstream),
    [w.id("Paper"), w.id("Paper")],
  );
  await w.call(LEAD, "organize_sessions", { merge: [{ from: w.id("Paper"), into: a }] });
  assert.deepEqual([w.of(OTHER).place.by, w.of(WORKER).place.by], ["session", "session"]);
});

run("a session the owner took out of a workstream needs a leader's word as before, whatever it worked on there unseen", async (w) => {
  const a = w.owner("Alpha");
  w.workClaims.setSettings(w.project, { organize: "suggest" });
  await w.says(LEAD, { session: OTHER, workstream: { existing: a } });
  w.organizer.decide({ project: w.project, action: "decline", ids: w.view().waiting.map((x) => x.id) });
  w.workClaims.setSettings(w.project, { organize: "auto" });
  await w.workClaims.designate(w.project, LEAD, REVIEWS);
  w.db.prepare("UPDATE sessions SET title = 'Paper', title_rank = 0 WHERE key = ?").run(OTHER);
  const needs = async () => (await w.overview()).sessions.find((x: { session: string }) => x.session === OTHER).needsWord;
  assert.equal(await needs(), true);
  await w.leaves(OTHER, await w.works(OTHER, a));
  w.pass_();
  assert.deepEqual([w.at(OTHER), await needs()], [null, true]);
});

run(
  "what a session asked for waits for the owner once its folder can't be told any more",
  async (w) => {
    const cwd = join(w.folder, "gone");
    const session = await w.appears("gone", { cwd });
    await w.workClaims.organizeSessions(
      { principal: { ...w.principal(session), workspace: cwd }, integration: "test", request: "asks" },
      { sessions: [w.make("Printing", "Paper")] },
    );
    assert.equal(w.view().waiting.length, 1);
    rmSync(cwd, { recursive: true });
    w.workClaims.setSettings(w.project, { organize: "auto" });
    w.pass(11 * 60_000);
    w.pass_();
    assert.deepEqual([w.names(), w.view().waiting.length], [[], 1]);
  },
  "suggest",
);

run(
  "an agent's own word for what the records suggested stands when the records change",
  async (w) => {
    const a = w.owner("Alpha");
    const id = await w.works(OTHER, a);
    await w.leaves(OTHER, id);
    w.pass_();
    assert.equal(w.view().waiting[0].by, "records");
    w.pass(1000);
    await w.says(OTHER, { purpose: "Printing", workstream: { existing: a } });
    assert.deepEqual(
      w.view().waiting.map((x) => x.by),
      ["session"],
    );
    w.moves(id, null);
    w.workClaims.setSettings(w.project, { organize: "auto" });
    w.pass_();
    assert.deepEqual([w.at(OTHER), w.of(OTHER).place.by], ["Alpha", "session"]);
  },
  "suggest",
);

run("one project's sessions being organized changes nothing for another's", async (w) => {
  const elsewhere = join(dirname(w.folder), "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  const own = w.projects.register(elsewhere);
  assert.ok(own.ok);
  w.workClaims.setSettings(own.root, { mode: "ask", team: "ask" });
  const read = (await w.tools.get("list_tasks")!.run({
    principal: { ...w.principal(OTHER), workspace: elsewhere },
    integration: "test",
    args: {},
    idempotencyKey: "elsewhere",
    grantExpiresAt: 0,
  } as never)) as Record<string, unknown>;
  assert.deepEqual([read.project, "sessionOrganization" in read, "organization" in read], [own.root, false, false]);
  assert.equal((await w.read(OTHER)).sessionOrganization, "on");
  // Tools are listed before any project is known: each says where it holds, and the advice for the others is still there.
  assert.match(w.tools.get("list_tasks")!.guidance ?? "", /Where list_tasks answers sessionOrganization.*Elsewhere: .*suggest a Workstream/);
  for (const tool of ["organize_sessions", "team_overview"]) assert.match(w.tools.get(tool)!.guidance ?? "", /list_tasks answers sessionOrganization/);
});

run("whoever has a part in the run is in the answer, however many sessions there are and wherever the owner put them", async (w) => {
  const { ids } = await w.planned([task("one"), task("two", { agent: WORKER2 })]);
  w.act({ action: "place-sessions", sessions: [WORKER2], target: { kind: "unassigned" } });
  const like = w.db.prepare("SELECT * FROM sessions WHERE key = ?").get(OTHER)!;
  const columns = Object.keys(like);
  const put = w.db.prepare(`INSERT INTO sessions(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
  for (let i = 0; i < 1100; i++) {
    const own: Record<string, unknown> = {
      key: `test:many${i}`,
      session_id: `many${i}`,
      updated_at: Date.now() + i,
      title: "See PR #77",
      title_rank: 0,
      file: null,
    };
    put.run(...columns.map((c) => (own[c] === undefined ? like[c] : own[c]) as string));
  }
  w.act({ action: "create", project: w.project, name: "Work of PR #77" });
  while (w.pass_());
  const v = w.view();
  assert.deepEqual([v.sessions.length, v.standing >= 1100], [1000, true]);
  assert.deepEqual([v.placed.automatic >= 1100, v.placed.all >= v.placed.automatic], [true, true]);
  const row = (key: string) => v.sessions.find((x) => x.session === key);
  // It was offered its task, and hasn't answered.
  assert.deepEqual(
    row(WORKER)?.tasks.map((t) => [t.id, t.as]),
    [[ids.one, "offer"]],
  );
  assert.deepEqual([row(WORKER2)?.place.workstream, row(WORKER2)?.also.length, row(WORKER2)?.tasks.length], [null, 1, 1]);
  assert.ok(row(LEAD));
});

run("the newest changes are those the reader may see, however many others there were since", async (w) => {
  await w.says(OTHER, w.make("Printing", "Paper"));
  const row = w.db.prepare("SELECT * FROM session_places").get()!;
  const own: Record<string, unknown> = { ...row, session: WORKER, state: "ended", reason: "moved", ended_at: Date.now() };
  const columns = Object.keys(own).filter((c) => c !== "seq");
  const put = w.db.prepare(`INSERT INTO session_places(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
  for (let i = 0; i < 60; i++) put.run(...columns.map((c) => (c === "id" ? `later-${i}` : own[c]) as string));
  const { recent, standing } = w.organizer.view(w.project, (key) => key !== WORKER);
  assert.deepEqual([recent.map((c) => c.session), standing], [[OTHER], 1]);
  assert.equal(w.view().recent.length, 50);
});

run("an undo in a project that a session left leaves what its new project asks", async (w) => {
  const cwd = join(w.folder, "part");
  const session = await w.appears("part", { cwd, title: "See PR #9" });
  const puts = (to: string) => w.call(LEAD, "organize_sessions", { sessions: [{ session, purpose: `Now ${to}`, workstream: { existing: w.owner(to) } }] });
  await puts("Alpha");
  w.db.prepare("UPDATE sessions SET title = 'Beta work, see PR #9' WHERE key = ?").run(session);
  await puts("Beta");
  assert.equal(w.at(session), "Beta");
  const { id } = w.of(session).place;
  w.workClaims.setSettings(w.project, { organize: "off" });
  const own = w.projects.register(cwd);
  assert.ok(own.ok);
  w.workClaims.setSettings(own.root, { mode: "ask", team: "ask", organize: "suggest" });
  w.act({ action: "create", project: own.root, name: "Work of PR #9" });
  w.pass_();
  const waits = () => w.organizer.view(own.root).waiting.map((x) => x.session);
  assert.deepEqual(waits(), [session]);
  const undone = w.organizer.decide({ project: w.project, action: "undo", ids: [id as string] });
  assert.match(undone.notes.join(), /isn't in this project any more/);
  assert.deepEqual([waits(), w.organizer.places().places], [[session], []]);
});

run("organization turned on again for another folder at the same path keeps none of the first one's places", async (w) => {
  await w.says(OTHER, w.make("Printing", "Paper"));
  w.workClaims.setSettings(w.project, { organize: "off" });
  w.db.prepare("UPDATE work_project_settings SET organize_identity = 'another folder' WHERE project = ?").run(w.project);
  assert.equal(w.organizer.places().places.length, 1);
  w.workClaims.setSettings(w.project, { organize: "auto" });
  assert.deepEqual([w.organizer.places().places, w.view().recent[0].ended, w.workClaims.settings(w.project).organize], [[], "folder", "auto"]);
  // For the same folder they stay.
  await w.says(WORKER, w.make("Inkjet", "Ink"));
  w.workClaims.setSettings(w.project, { organize: "off" });
  w.workClaims.setSettings(w.project, { organize: "auto" });
  assert.equal(w.at(WORKER), "Inkjet");
});

run("in a very large project the listed sessions are first those in a workstream, however old they are", async (w) => {
  await w.says(OTHER, w.make("Printing", "Paper"));
  await w.says(WORKER, { purpose: "Paper", workstream: { existing: w.id("Printing") } });
  w.db.prepare("UPDATE sessions SET updated_at = 1 WHERE key = ?").run(OTHER);
  const columns = w.db
    .prepare("SELECT name FROM pragma_table_info('sessions')")
    .all()
    .map((c) => c.name as string);
  const like = w.db.prepare("SELECT * FROM sessions WHERE key = ?").get(OTHER)!;
  const put = w.db.prepare(`INSERT INTO sessions(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
  for (let i = 0; i < 520; i++) {
    const own: Record<string, unknown> = { key: `test:past${i}`, session_id: `past${i}`, updated_at: 1000 + i, title: `Past ${i}`, file: null };
    put.run(...columns.map((c) => (own[c] === undefined ? like[c] : own[c]) as string));
  }
  const { sessions, moreSessions } = w.view();
  assert.deepEqual([sessions.length, moreSessions], [500, 26]);
  assert.deepEqual([w.at(OTHER), w.at(WORKER)], ["Printing", "Printing"]);
  // The Workbench's own list has it too, beyond the newest it lists otherwise.
  const listed = () => listSessions(w.db, w.integrations, new Map(), new Set(), 300, new Set(), undefined, w.organizer.listed()).map((s) => s.key);
  assert.deepEqual([listed().length, listed().includes(OTHER)], [301, true]);
  // One the owner puts elsewhere since is listed there. One they take out of every workstream is as old as it is.
  w.puts(OTHER, w.owner("Beta"));
  assert.deepEqual([listed().length, listed().includes(OTHER), w.of(OTHER).place.by], [301, true, "owner"]);
  w.act({ action: "place-sessions", sessions: [OTHER], target: { kind: "unassigned" } });
  assert.equal(listed().includes(OTHER), false);
  w.organizer.decide({ project: w.project, action: "undo", ids: "all", revision: w.view().revision });
  assert.deepEqual([listed().length, listed().includes(OTHER)], [300, false]);
});

run(
  "a suggestion for a session that left the project can't be approved any more",
  async (w) => {
    const cwd = join(w.folder, "part");
    const session = await w.appears("part", { cwd, title: "Parts" });
    await w.call(LEAD, "organize_sessions", { sessions: [{ session, ...w.make("Inkjet", "Ink") }] });
    const ids = w.view().waiting.map((x) => x.id);
    assert.ok(ids.length === 1 && w.projects.register(cwd).ok);
    const said = w.organizer.decide({ project: w.project, action: "approve", ids });
    assert.deepEqual([said.done, said.skipped[0].reason], [0, "The session isn't in this project any more."]);
  },
  "suggest",
);

run(
  "where sessions aren't organized, the tool another project's setting offers does nothing: no claim ends, nothing is counted",
  async (w) => {
    const other = join(w.folder, "other");
    mkdirSync(other);
    const made = w.projects.register(other);
    assert.ok(made.ok);
    w.workClaims.setSettings(w.project, { mode: "allow" });
    w.workClaims.setSettings(made.root, { mode: "ask", team: "ask", organize: "auto" });
    await w.works(OTHER, w.owner("Alpha"));
    const counts = () =>
      w.db
        .prepare(
          "SELECT (SELECT count(*) FROM work_events) AS events, (SELECT count(*) FROM work_claims WHERE state = 'active' AND basis = 'allow-corroborated') AS claims",
        )
        .get();
    const before = counts();
    assert.equal((before as { claims: number }).claims, 1);
    w.trust.set(OTHER, "routing");
    assert.equal((await w.ask(OTHER, "organize_sessions", { sessions: [{ purpose: "Alpha" }] })).ok, false);
    w.workClaims.dispatchRefused({ principal: w.principal(OTHER), integration: "test", request: "r" }, "organize", {});
    assert.deepEqual(counts(), before);
  },
  "off",
);

run("another folder at the project's path ends its places, whoever finds that out first", async (w) => {
  await w.says(OTHER, w.make("Printing", "Paper"));
  w.db.exec("BEGIN");
  w.workClaims.suspendProject(w.project, "identity-changed");
  w.db.exec("COMMIT");
  assert.deepEqual([w.workClaims.settings(w.project).organize, w.organizer.places().places, w.view().recent[0].ended], ["off", [], "folder"]);
});

run("malformed calls are refused whole", async (w) => {
  w.workClaims.setSettings(w.project, { limits: { writesPerMinute: 100 } });
  for (const args of [
    {},
    { sessions: [] },
    { sessions: [{}] },
    { sessions: [{ purpose: "two\nlines" }] },
    { sessions: [{ purpose: "x".repeat(201) }] },
    { sessions: [{ workstream: {} }] },
    { sessions: [{ workstream: { existing: "a", create: { name: "b" } } }] },
    { sessions: [{ workstream: { create: { name: "\u200b" } } }] },
    { sessions: [{ purpose: "a" }, { purpose: "b" }] },
    { sessions: [{ purpose: "a", more: 1 }] },
    { merge: [{ from: "a" }] },
  ])
    assert.equal((await w.ask(OTHER, "organize_sessions", args)).code, "invalid", JSON.stringify(args));
  assert.equal(idOf(OTHER), "other");
});
