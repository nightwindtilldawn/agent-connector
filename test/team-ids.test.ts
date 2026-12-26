// Team: an id or a revision in a request names one thing, for every check on the way and for the act itself
// (docs/adr/0007-team-coordination-loop.md: a decision is for what the owner was shown). A check that looks something
// up by the id as sent finds nothing when the id is written another way, and is skipped; if a later layer then reads
// the same id more kindly, the act goes through unchecked. So each owner route and agent tool of the Team rules that
// takes an id or a revision is sent it with spaces around it, in capitals, and as another type: the answer is the one
// the plain value gets, or a refusal that changes nothing.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { planTask, ROLE, teamWorld } from "./team-page-world.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-ids-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

type Json = Record<string, any>;
type Stage = "plan" | "offered" | "declined" | "claimed" | "proposed";
let worlds = 0;
/** The worlds still open: one that a failure left is closed at the end, so its server doesn't keep the test running. */
const left = new Set<{ stop(): Promise<void> }>();
after(async () => {
  for (const world of left) await world.stop().catch(() => {});
});

/** A run of two tasks, the second after the first, brought as far as `stage`. */
async function open(stage: Stage) {
  const port = await freePort();
  const world = teamWorld(mkdtempSync(join(root, `w${++worlds}-`)), {
    port,
    webDir: "ac-team-no-web",
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await world.ready();
  left.add(world);
  world.claims.setSettings(world.project, { mode: "ask", team: "ask" });
  const leader = (await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead)).designation;
  const reviews = (await world.claims.designate(world.project, world.keyOf("docs"), ROLE.review)).designation;
  const run = world.runs.start(world.project, { goal: "Get login stable.", leader });
  await world.propose("lead", {
    workstream: { create: { name: "Login fixes", purpose: "" } },
    tasks: [
      planTask("one", "One", { agent: world.keyOf("auth"), reviewer: world.keyOf("docs") }),
      planTask("two", "Two", { agent: world.keyOf("mobile"), reviewer: world.keyOf("docs"), dependencies: ["one"] }),
    ],
  });
  const plan = world.plans.waitingFor(run.id)!;
  const ids = { run: run.id, leader, reviews, plan: plan.id, planRevision: plan.revision, task: "", revision: 0, offer: "", held: "", claim: "", proposal: "" };
  const view = () => world.claims.runTasks(run.id)[0];
  if (stage !== "plan") {
    await world.claims.readWaiting(world.plans.named(plan.id));
    world.plans.approve(plan.id, plan.revision);
    await world.settled();
    Object.assign(ids, { task: view().task, revision: view().revision, offer: view().offer!.id });
  }
  if (stage === "declined") {
    await world.call("auth", "release_task", { offer: ids.offer });
    ids.held = view().listed!.id as string;
  }
  if (stage === "claimed" || stage === "proposed") ids.claim = (await world.call("auth", "claim_task", { task: ids.task, offer: ids.offer })).claim as string;
  if (stage === "proposed") {
    const report = { revision: ids.revision, criteria: [0, 1].map((index) => ({ index, status: "met", evidence: [0] })) };
    const proposal = { revision: ids.revision, evidence: [{ label: "check", ref: "ran it" }], report };
    ids.proposal = (await world.call("auth", "report_progress", { claim: ids.claim, proposal })).proposal as string;
  }
  const base = `http://127.0.0.1:${port}`;
  /** The owner's route: its status. */
  const owner = async (path: string, body: unknown) =>
    (await fetch(`${base}/api/v1/working-state/${path}`, wb({ method: "POST", headers: { origin: base }, body: JSON.stringify(body) }))).status;
  /** An agent's tool: 200, or 409 where it is refused. */
  const agent = (p: Parameters<typeof world.call>[0], tool: string, args: Json) =>
    world.call(p, tool, args).then(
      () => 200,
      () => 409,
    );
  /** How everything a decision can change stands, by the plan's keys: the same in every world. */
  const stands = () =>
    JSON.stringify(
      [
        "SELECT rt.key, json_extract(t.body, '$.status') AS status, t.revision, rt.agent, rt.revision AS approved, rt.needs_owner FROM team_run_tasks rt JOIN work_tasks t ON t.id = rt.task ORDER BY rt.position",
        "SELECT rt.key, o.state, o.session FROM work_offers o JOIN team_run_tasks rt ON rt.task = o.task ORDER BY rt.position, o.state",
        "SELECT rt.key, c.state FROM work_claims c JOIN team_run_tasks rt ON rt.task = c.task ORDER BY rt.position, c.state",
        "SELECT rt.key, p.state FROM work_proposals p JOIN team_run_tasks rt ON rt.task = p.task ORDER BY rt.position, p.state",
        "SELECT state FROM work_reviews ORDER BY state",
        "SELECT state, revision FROM team_plans ORDER BY revision",
      ].map((sql) => world.db.prepare(sql).all()),
    );
  const edited = () => {
    const { schema, revision, createdAt, updatedAt, ...task } = world.state.task(ids.task)! as unknown as Json;
    return task;
  };
  const close = async () => {
    await world.stop();
    left.delete(world);
  };
  return { world, ids, owner, agent, stands, view, edited, close };
}
type World = Awaited<ReturnType<typeof open>>;

/** Each request, with the one value under test given by `v`: an id, or with `revision` a revision. */
const REQUESTS: ReadonlyArray<[name: string, stage: Stage, value: (w: World) => string | number, send: (w: World, v: unknown) => Promise<number>]> = [
  [
    "the owner's edit to Done over a proposal, with nothing shown: the task",
    "proposed",
    (w) => w.ids.task,
    (w, v) =>
      w.owner("tasks", {
        action: "update",
        task: { ...w.edited(), id: v, status: "done", evidence: [{ label: "seen", ref: "mine" }] },
        expectedRevision: w.ids.revision,
      }),
  ],
  [
    "the owner's edit to Done over a proposal, with nothing shown: the revision",
    "proposed",
    (w) => w.ids.revision,
    (w, v) => w.owner("tasks", { action: "update", task: { ...w.edited(), status: "done", evidence: [{ label: "seen", ref: "mine" }] }, expectedRevision: v }),
  ],
  [
    "the owner confirms: the proposal",
    "proposed",
    (w) => w.ids.proposal,
    (w, v) => w.owner("proposals", { action: "confirm", proposal: v, shown: w.view().proposal?.shown }),
  ],
  [
    "the owner confirms with nothing shown: the proposal",
    "proposed",
    (w) => w.ids.proposal,
    (w, v) => w.owner("proposals", { action: "confirm", proposal: v }),
  ],
  ["the owner declines: the proposal", "proposed", (w) => w.ids.proposal, (w, v) => w.owner("proposals", { action: "decline", proposal: v })],
  [
    "the owner names another session: the task",
    "offered",
    (w) => w.ids.task,
    (w, v) => w.owner("runs", { action: "set-agent", task: v, agent: w.world.keyOf("mobile") }),
  ],
  [
    "the owner names another session: the session",
    "offered",
    (w) => w.world.keyOf("mobile"),
    (w, v) => w.owner("runs", { action: "set-agent", task: w.ids.task, agent: v }),
  ],
  [
    "the owner approves a task as it stands: the task",
    "offered",
    (w) => w.ids.task,
    (w, v) => w.owner("runs", { action: "approve-task", task: v, revision: w.ids.revision }),
  ],
  [
    "the owner approves a task as it stands: the revision",
    "offered",
    (w) => w.ids.revision,
    (w, v) => w.owner("runs", { action: "approve-task", task: w.ids.task, revision: v }),
  ],
  [
    "the owner clears a mark: the task",
    "offered",
    (w) => w.ids.task,
    (w, v) => w.owner("runs", { action: "clear-mark", task: v, mark: "unassignable", reason: "Seen." }),
  ],
  ["the owner ends a claim: the claim", "claimed", (w) => w.ids.claim, (w, v) => w.owner("claims", { action: "revoke", claim: v })],
  ["the owner withdraws an offer: the offer", "offered", (w) => w.ids.offer, (w, v) => w.owner("offers", { action: "withdraw", offer: v })],
  ["the owner offers again: the task", "declined", (w) => w.ids.task, (w, v) => w.owner("runs", { action: "offer-again", task: v, held: w.ids.held })],
  ["the owner offers again: what was held", "declined", (w) => w.ids.held, (w, v) => w.owner("runs", { action: "offer-again", task: w.ids.task, held: v })],
  ["the owner approves a plan: the plan", "plan", (w) => w.ids.plan, (w, v) => w.owner("plans", { action: "approve", plan: v, revision: w.ids.planRevision })],
  [
    "the owner approves a plan: the revision",
    "plan",
    (w) => w.ids.planRevision,
    (w, v) => w.owner("plans", { action: "approve", plan: w.ids.plan, revision: v }),
  ],
  ["the owner declines a plan: the plan", "plan", (w) => w.ids.plan, (w, v) => w.owner("plans", { action: "decline", plan: v, revision: w.ids.planRevision })],
  [
    "claim_task by the session it is offered to: the task",
    "offered",
    (w) => w.ids.task,
    (w, v) => w.agent("auth", "claim_task", { task: v, offer: w.ids.offer }),
  ],
  [
    "claim_task by the session it is offered to: the offer",
    "offered",
    (w) => w.ids.offer,
    (w, v) => w.agent("auth", "claim_task", { task: w.ids.task, offer: v }),
  ],
  ["claim_task by another session, of a task reserved for one: the task", "offered", (w) => w.ids.task, (w, v) => w.agent("docs", "claim_task", { task: v })],
  [
    "assign_task by the leader, of a task reserved for another session: the task",
    "offered",
    (w) => w.ids.task,
    (w, v) => w.agent("lead", "assign_task", { designation: w.ids.leader, task: v, revision: w.ids.revision, to: w.world.keyOf("docs") }),
  ],
  ["release_task: the offer", "offered", (w) => w.ids.offer, (w, v) => w.agent("auth", "release_task", { offer: v })],
  ["release_task: the claim", "claimed", (w) => w.ids.claim, (w, v) => w.agent("auth", "release_task", { claim: v, reason: "Not mine." })],
  [
    "review_task by the named reviewer: the proposal",
    "proposed",
    (w) => w.ids.proposal,
    (w, v) => w.agent("docs", "review_task", { designation: w.ids.reviews, proposal: v }),
  ],
  [
    "review_task by another session than the named reviewer: the proposal",
    "proposed",
    (w) => w.ids.proposal,
    (w, v) => w.agent("lead", "review_task", { designation: w.ids.leader, proposal: v }),
  ],
];

/** The same value written another way. */
const WRITTEN: ReadonlyArray<[how: string, write: (plain: string | number) => unknown]> = [
  ["with spaces around it", (v) => (typeof v === "string" ? ` ${v} ` : ` ${v} `)],
  ["in capitals", (v) => (typeof v === "string" ? v.toUpperCase() : v)],
  ["as another type", (v) => (typeof v === "string" ? 12345 : String(v))],
  ["in a list", (v) => [v]],
];

test("an id or a revision written another way gets the plain one's answer, or a refusal that changes nothing: the owner's routes and the agents' tools", async () => {
  const wrong: string[] = [];
  for (const [name, stage, value, send] of REQUESTS) {
    const plain = await open(stage);
    const answer = { status: await send(plain, value(plain)), stands: "" };
    await plain.world.settled();
    answer.stands = plain.stands();
    await plain.close();
    for (const [how, write] of WRITTEN) {
      // A session's name in capitals is another session's name, which the owner may give: see the test below.
      if (name.endsWith(": the session") && how === "in capitals") continue;
      const w = await open(stage);
      const written = write(value(w));
      if (written === value(w)) {
        await w.close();
        continue;
      }
      const before = w.stands();
      const status = await send(w, written);
      await w.world.settled();
      const after = w.stands();
      await w.close();
      const same = status === answer.status && after === answer.stands;
      const refused = status >= 400 && after === before;
      if (!same && !refused) wrong.push(`${name}, ${how}: ${status} (plain: ${answer.status})${after === before ? "" : ", and something changed"}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test("a session's name in capitals names another session: the task is reserved for one that isn't there, and nobody is offered it", async () => {
  const w = await open("offered");
  const named = w.world.keyOf("mobile").toUpperCase();
  assert.equal(await w.owner("runs", { action: "set-agent", task: w.ids.task, agent: named }), 200);
  await w.world.settled();
  const now = w.view();
  const { agent } = w.world.db.prepare("SELECT agent FROM team_run_tasks WHERE task = ?").get(w.ids.task) as { agent: string };
  assert.deepEqual([agent, now.offer, now.claim, /unassignable/.test(JSON.stringify(now))], [named, null, null, true]);
  await w.close();
});
