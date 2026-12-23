// Team, milestone 6, on the engine's own wiring (src/compose.ts). The rules a wake-up follows are in
// test/team-wakes.test.ts; here it is that each reason is joined to the thing that really happens. For every reason:
// the real event raises it, once, for the session it concerns; it is sent; the recipient's own list_tasks settles it
// when that answer shows it; and it is dropped when it no longer stands. Sessions are a test agent's: none is started.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import type { Agent, Sink } from "../src/agents/types.ts";
import { type PlanTask, PLAN_SCHEMA, WAKE_REASONS, type WakeReason } from "../src/api-types.ts";
import { Billing } from "../src/billing.ts";
import { composeEngine } from "../src/compose.ts";
import { Integrations } from "../src/messaging/integration.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import { ledgerOwners } from "../src/session-hierarchy.ts";
import { LEADER_REASONS, wakeText } from "../src/team-wakes.ts";
import { teamShows } from "../src/team-work.ts";
import { roleTemplates } from "../src/working-roles.ts";

const TEAM_LEADER = roleTemplates().find((r) => r.actions.includes("propose"))!.id;
const REVIEWS = roleTemplates().find((r) => r.actions.includes("review"))!.id;
const [LEAD, WORKER, WORKER2, REVIEWER, REVIEWER2, OTHER] = ["lead", "worker", "worker2", "reviewer", "reviewer2", "other"].map((id) => `test:${id}`);
const SESSIONS = [LEAD, WORKER, WORKER2, REVIEWER, REVIEWER2, OTHER];
const idOf = (session: string) => session.slice("test:".length);

const task = (key: string, more: Partial<PlanTask> = {}): PlanTask => ({
  key,
  title: `Task ${key}`,
  objective: `Do ${key}.`,
  acceptance: [`${key} works`],
  dependencies: [],
  agent: WORKER,
  reviewer: REVIEWER,
  ...more,
});
/** Two dependent tasks: the run goes on after the first. */
const PLAN = [task("one"), task("two", { dependencies: ["one"] })];

/** The engine as it is composed, on a ledger of its own, with a project where Team is on and its leader and reviewers appointed. */
async function engine(opts: { freeMemoryMb?: () => number } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-team-wakes-engine-")));
  const [dataDir, folder, logs] = ["data", "project", "logs"].map((name) => join(root, name));
  for (const dir of [dataDir, folder, logs]) mkdirSync(dir);
  mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const agent: Agent = {
    id: "test",
    name: "Test",
    discover: () => (existsSync(logs) ? readdirSync(logs).map((f) => join(logs, f)) : []),
    parseLine(value: any, line, sink: Sink) {
      sink.session({ sessionId: value.session, file: line.path, cwd: folder, at: value.at, parent: "none" });
    },
    items: () => [],
  };
  const dispatched: Array<{ to: string; text: string }> = [];
  const parts = composeEngine({
    ledger: join(dataDir, "ledger.db"),
    dataDir,
    agents: [agent],
    freeMemoryMb: opts.freeMemoryMb ?? (() => 100_000),
    integrations: (db) => {
      const all = new Integrations({ billing: new Billing(db), ownerOf: ledgerOwners(db, [agent]) });
      const info = (id: string) => ({ agent: "test", sessionId: id, title: id, workspace: folder });
      all.register({
        id: "test",
        name: "Test",
        tools: ["list_tasks", "claim_task", "report_progress", "release_task", "review_task", "propose_plan"],
        // The calls below go to the tools themselves. The dispatcher lets an agent call only if it can be identified.
        identity: { resolve: async () => ({ ok: false, reason: "Not asked here." }), stillMatches: () => false, grantContextKey: () => "none" },
        billing: { verify: () => ({ source: "subscription", paidFallback: false }) },
        sessions: {
          eligibility: async (id: string) => ({ ok: true as const, session: info(id) }),
          folderNow: () => folder,
          list: () => SESSIONS.map((s) => info(idOf(s))),
        },
        delivery: {
          availability: () => ({ ok: true, needsWake: false }),
          turnActive: async () => false,
          observe: () => "pending",
          dispatch: async (session: string, message: { id: string; text: string }) => {
            dispatched.push({ to: `test:${session}`, text: message.text });
            return { state: "queued" as const, receipt: message.id };
          },
        },
      } as never);
      return all;
    },
  });
  for (const s of SESSIONS) appendFileSync(join(logs, `${idOf(s)}.jsonl`), `${JSON.stringify({ session: idOf(s), at: Date.now() })}\n`);
  parts.engine.discover();
  parts.engine.poll();
  assert.equal(parts.messaging.policy.update({ enabled: true }).ok, true);
  const registered = parts.projects.register(folder);
  assert.ok(registered.ok);
  const project = registered.root;
  const { workClaims: claims, teamRuns: runs, teamPlans: plans, teamWakes: wakes, db } = parts;
  claims.setSettings(project, { mode: "ask", team: "ask" });
  const leader = (await claims.designate(project, LEAD, TEAM_LEADER)).designation;
  const reviews = new Map<string, string>();
  for (const r of [REVIEWER, REVIEWER2]) reviews.set(r, (await claims.designate(project, r, REVIEWS)).designation);
  let calls = 0;
  const s = {
    ...parts,
    project,
    leader,
    dispatched,
    pass: (ms: number) => mock.timers.tick(ms),
    /** One call of a session's own, through the tool the relay's dispatcher would run. */
    async call(session: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
      mock.timers.tick(1000);
      const principal: AgentSessionPrincipal = {
        kind: "agent-session",
        agent: "test",
        sessionId: idOf(session),
        workspace: folder,
        evidence: [{ kind: "runtime-corroborated", source: "test" }],
        trust: "corroborated",
      };
      const answer: any = await parts.tools
        .get(name)!
        .run({ principal, integration: "test", args, idempotencyKey: `c${++calls}`, meta: undefined, grantExpiresAt: 0 } as never);
      assert.notEqual(answer.ok, false, `${name}: ${JSON.stringify(answer)}`);
      await claims.teamSettled();
      return answer;
    },
    read: (session: string) => s.call(session, "list_tasks"),
    /** The housekeeping pass, then a pass over the wake-ups once the leader's gathering time is over. */
    async tick() {
      claims.sweep();
      await claims.teamSettled();
      mock.timers.tick(61_000);
      await wakes.tick();
    },
    causes: (reason?: WakeReason) =>
      (
        db.prepare("SELECT reason, subject, task, recipient, state FROM team_wake_causes ORDER BY seq").all() as Array<{
          reason: WakeReason;
          subject: string;
          task: string | null;
          recipient: string | null;
          state: string;
        }>
      )
        .filter((c) => reason === undefined || c.reason === reason)
        .map((c) => ({ ...c })),
    /** Everything already waiting is sent and read, so what comes next stands by itself. */
    async quiet() {
      for (let i = 0; i < 3; i++) {
        await s.tick();
        for (const session of SESSIONS) await s.read(session);
      }
      assert.deepEqual(
        s.causes().filter((c) => c.state === "waiting"),
        [],
      );
    },
    start: () => runs.start(project, { goal: "Ship it.", leader }).id,
    propose: (run: string, tasks = PLAN) =>
      s.call(LEAD, "propose_plan", {
        run,
        designation: leader,
        plan: { schema: PLAN_SCHEMA, workstream: { create: { name: `Work ${++calls}`, purpose: "" } }, tasks },
      }),
    decide(run: string, decision: "approve" | "decline") {
      const plan = plans.waitingFor(run)!;
      plans[decision](plan.id, plan.revision);
      return plan.id;
    },
    /** A run whose approved plan has these tasks: their ids by key. */
    async planned(tasks = PLAN) {
      const run = s.start();
      await s.propose(run, tasks);
      s.decide(run, "approve");
      await claims.teamSettled();
      return { run, ids: Object.fromEntries(claims.runTasks(run).map((t) => [t.key, t.task])) as Record<string, string> };
    },
    offerOf: (id: string) => (db.prepare("SELECT id FROM work_offers WHERE task = ? AND state = 'pending'").get(id) as { id: string } | undefined)?.id,
    accept: async (id: string, session = WORKER) => (await s.call(session, "claim_task", { task: id, offer: s.offerOf(id) })).claim as string,
    async complete(id: string, claim: string, session = WORKER) {
      const { revision } = parts.workingState.task(id)!;
      const report = { revision, criteria: [{ index: 0, status: "met", evidence: [0] }] };
      return (await s.call(session, "report_progress", { claim, proposal: { revision, evidence: [{ label: "check", ref: "ran it" }], report } }))
        .proposal as string;
    },
    take: async (proposal: string, session = REVIEWER) =>
      (await s.call(session, "review_task", { designation: reviews.get(session), proposal })).review as string,
    askForChanges: (review: string, session = REVIEWER) =>
      s.call(session, "review_task", {
        review,
        verdict: "changes-requested",
        findings: [{ blocking: true, criterion: 0, text: "It doesn't." }],
        summary: "Looked.",
      }),
    close() {
      db.close();
      mock.timers.reset();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
  return s;
}
type Setup = Awaited<ReturnType<typeof engine>>;

interface Scenario {
  what: string;
  /** The session that is woken. */
  to: string;
  /** Up to the moment before the event. What it returns is given to the rest. */
  before(s: Setup): Promise<Record<string, string>>;
  /** The event itself, and the cause it must raise: the record's id and its task. */
  happens(s: Setup, c: Record<string, string>): Promise<{ subject: string; task: string | null }>;
  /** What makes it no longer stand, by an act that shows the recipient nothing. */
  undone(s: Setup, c: Record<string, string>): Promise<unknown>;
}

const one = async (s: Setup) => {
  const { run, ids } = await s.planned();
  return { run, one: ids.one, two: ids.two };
};
const held = async (s: Setup) => {
  const c = await one(s);
  return { ...c, claim: await s.accept(c.one) };
};
const proposed = async (s: Setup) => {
  const c = await held(s);
  return { ...c, proposal: await s.complete(c.one, c.claim) };
};

const SCENARIOS: Record<WakeReason, Scenario> = {
  "plan-requested": {
    what: "a run starts",
    to: LEAD,
    before: async () => ({}),
    async happens(s, c) {
      c.run = s.start();
      return { subject: c.run, task: null };
    },
    undone: (s, c) => s.propose(c.run),
  },
  "task-offered": {
    what: "the owner approves a plan and its first task is offered",
    to: WORKER,
    async before(s) {
      const run = s.start();
      await s.propose(run);
      return { run };
    },
    async happens(s, c) {
      s.decide(c.run, "approve");
      await s.workClaims.teamSettled();
      c.one = s.workClaims.runTasks(c.run)[0].task;
      return { subject: s.offerOf(c.one)!, task: c.one };
    },
    undone: async (s, c) => s.teamRuns.setAgent(c.one, null),
  },
  "review-ready": {
    what: "the worker proposes completion",
    to: REVIEWER,
    before: held,
    async happens(s, c) {
      c.proposal = await s.complete(c.one, c.claim);
      return { subject: c.proposal, task: c.one };
    },
    undone: async (s, c) => s.workClaims.decideProposal(c.proposal, false),
  },
  "changes-requested": {
    what: "the reviewer asks for changes",
    to: WORKER,
    async before(s) {
      const c = await proposed(s);
      return { ...c, review: await s.take(c.proposal) };
    },
    async happens(s, c) {
      await s.askForChanges(c.review);
      return { subject: c.review, task: c.one };
    },
    undone: (s, c) => s.complete(c.one, c.claim),
  },
  "task-blocked": {
    what: "the worker reports it is blocked",
    to: LEAD,
    before: held,
    async happens(s, c) {
      await s.call(WORKER, "report_progress", { claim: c.claim, progress: "blocked", blocker: "Waiting for a key." });
      return { subject: `${c.claim}:1`, task: c.one };
    },
    undone: (s, c) => s.call(WORKER, "report_progress", { claim: c.claim, progress: "in_progress" }),
  },
  "task-stalled": {
    what: "the worker gives the task back, and nobody is asked again",
    to: LEAD,
    before: held,
    async happens(s, c) {
      await s.call(WORKER, "release_task", { claim: c.claim, reason: "Not now." });
      const { seq } = s.db.prepare("SELECT seq FROM work_events WHERE action = 'team-held' AND task = ?").get(c.one) as { seq: number };
      return { subject: `held:${seq}`, task: c.one };
    },
    undone: (s, c) => s.workClaims.offerAgain(c.one),
  },
  "task-done": {
    what: "a task is confirmed done and the run goes on",
    to: LEAD,
    before: proposed,
    async happens(s, c) {
      s.workClaims.decideProposal(c.proposal, true);
      return { subject: `${c.one}:${s.workingState.task(c.one)!.revision}`, task: c.one };
    },
    async undone(s, c) {
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...done } = s.workingState.task(c.one)!;
      s.workingState.update({ ...done, status: "open" }, revision);
    },
  },
  "plan-decided": {
    what: "the owner declines a plan",
    to: LEAD,
    async before(s) {
      const run = s.start();
      await s.propose(run);
      return { run };
    },
    happens: async (s, c) => ({ subject: s.decide(c.run, "decline"), task: null }),
    undone: (s, c) => s.propose(c.run),
  },
};

for (const reason of WAKE_REASONS) {
  const { what, to, before, happens, undone } = SCENARIOS[reason];
  const recipient = LEADER_REASONS.includes(reason) ? null : to;
  /** The wake-ups that went to the recipient for this reason since `from`. */
  const went = (s: Setup, from: number) =>
    s.dispatched
      .slice(from)
      .filter((d) => d.to === to && s.teamWakes.list().some((w) => d.text.includes(wakeText(w.id)) && w.causes.some((c) => c.reason === reason)));

  test(`${reason}, when ${what}: one cause, for ${to}, sent once, and settled by that session's own read`, async () => {
    const s = await engine();
    try {
      const c = await before(s);
      await s.quiet();
      const [from, earlier] = [s.dispatched.length, s.causes(reason).length];
      const cause = { reason, ...(await happens(s, c)), recipient };
      const mine = () => s.causes(reason).slice(earlier);
      assert.deepEqual(mine(), [{ ...cause, state: "waiting" }]);
      s.workClaims.sweep();
      s.workClaims.sweep();
      await s.workClaims.teamSettled();
      assert.deepEqual(mine(), [{ ...cause, state: "waiting" }], "housekeeping raises nothing again");
      await s.tick();
      assert.equal(went(s, from).length, 1);
      assert.deepEqual(mine(), [{ ...cause, state: "sent" }]);
      await s.read(OTHER);
      assert.deepEqual(mine(), [{ ...cause, state: "sent" }], "another session's read settles nothing");
      await s.read(to);
      assert.deepEqual(mine(), [{ ...cause, state: "seen" }]);
      await s.tick();
      await s.tick();
      assert.equal(went(s, from).length, 1);
    } finally {
      s.close();
    }
  });

  test(`${reason}: a session that already read it isn't woken for it, and an answer from before the event didn't show it`, async () => {
    const s = await engine();
    try {
      const c = await before(s);
      await s.quiet();
      const [from, earlier] = [s.dispatched.length, s.causes(reason).length];
      const old = await s.read(to);
      const cause = { reason, ...(await happens(s, c)), at: 0 };
      const answer = await s.read(to);
      const run = s.teamRuns.openRun(s.project)!;
      assert.deepEqual(
        [old, answer].map((a) => teamShows(s.db)[reason](cause, to, run, a)),
        [false, true],
      );
      assert.deepEqual(
        s
          .causes(reason)
          .slice(earlier)
          .map((r) => r.state),
        ["seen"],
      );
      await s.tick();
      await s.tick();
      assert.deepEqual(went(s, from), []);
    } finally {
      s.close();
    }
  });

  test(`${reason}: dropped when it no longer stands before the send`, async () => {
    const s = await engine();
    try {
      const c = await before(s);
      await s.quiet();
      const [from, earlier] = [s.dispatched.length, s.causes(reason).length];
      await happens(s, c);
      await undone(s, c);
      await s.workClaims.teamSettled();
      await s.tick();
      const [mine] = s.causes(reason).slice(earlier);
      assert.equal(mine.state, "dropped");
      assert.equal(went(s, from).filter(() => s.teamWakes.list().some((w) => w.causes.some((x) => x.subject === mine.subject))).length, 0);
    } finally {
      s.close();
    }
  });
}

test("the engine decides every reason, and whether a read showed it", async () => {
  const s = await engine();
  try {
    assert.deepEqual(
      WAKE_REASONS.filter((r) => !s.teamWakes.stands.has(r) || !s.teamWakes.shows.has(r)),
      [],
    );
  } finally {
    s.close();
  }
});

test("a declined plan asks the leader for another, in the wake-up that says it was declined; an approved one says only that, gathered", async () => {
  const s = await engine();
  try {
    const run = s.start();
    await s.propose(run);
    await s.quiet();
    const declined = s.decide(run, "decline");
    await s.teamWakes.tick();
    const sent = (n: number) => s.teamWakes.list()[n].causes.map((c) => `${c.reason}:${c.subject}`);
    assert.deepEqual([s.teamWakes.list()[0].state, sent(0).sort()], ["sent", [`plan-decided:${declined}`, `plan-requested:after:${declined}`]]);
    // The answer shows the run asking for a plan, and the plan declined.
    const { run: shown } = await s.read(LEAD);
    assert.deepEqual([shown.id, shown.mayPropose, shown.plan.state], [run, true, "declined"]);
    await s.propose(run);
    await s.quiet();
    const approved = s.decide(run, "approve");
    await s.teamWakes.tick();
    const waiting = s.teamWakes.list().find((w) => w.recipient === LEAD)!;
    assert.deepEqual([waiting.state, waiting.hold], ["waiting", "grouping"]);
    await s.tick();
    assert.deepEqual(
      s.teamWakes.wake(waiting.id)!.causes.map((c) => `${c.reason}:${c.subject}`),
      [`plan-decided:${approved}`],
    );
    assert.equal(s.teamWakes.wake(waiting.id)!.state, "sent");
  } finally {
    s.close();
  }
});

test("a reviewer named again after another is asked for its review again", async () => {
  const s = await engine();
  try {
    const c = await proposed(s);
    await s.quiet();
    const from = s.dispatched.length;
    s.teamRuns.setReviewer(c.one, REVIEWER2);
    await s.tick();
    await s.read(REVIEWER2);
    s.teamRuns.setReviewer(c.one, REVIEWER);
    await s.tick();
    assert.deepEqual(
      s.dispatched.slice(from).map((d) => d.to),
      [REVIEWER2, REVIEWER],
    );
    await s.read(REVIEWER);
    assert.deepEqual(
      s.causes("review-ready").map((r) => [r.recipient, r.state]),
      [
        [REVIEWER, "seen"],
        [REVIEWER2, "seen"],
        [REVIEWER, "seen"],
      ],
    );
  } finally {
    s.close();
  }
});

test("a finished task the owner then edited still tells the leader it finished, and a read that shows it done settles it", async () => {
  const s = await engine();
  try {
    const c = await proposed(s);
    await s.quiet();
    s.workClaims.decideProposal(c.proposal, true);
    const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...done } = s.workingState.task(c.one)!;
    s.workingState.update({ ...done, title: "One, renamed" }, revision);
    await s.tick();
    assert.deepEqual(
      s.causes("task-done").map((r) => r.state),
      ["sent"],
    );
    await s.read(LEAD);
    assert.deepEqual(
      s.causes("task-done").map((r) => r.state),
      ["seen"],
    );
  } finally {
    s.close();
  }
});

test("the free memory reading is the one the engine is composed with: under the limit a wake-up waits", async () => {
  let free = 1000;
  const s = await engine({ freeMemoryMb: () => free });
  try {
    s.start();
    await s.teamWakes.tick();
    assert.deepEqual([s.teamWakes.list()[0].hold, s.dispatched.length], ["low-memory", 0]);
    free = 100_000;
    await s.teamWakes.tick();
    assert.deepEqual([s.teamWakes.list()[0].state, s.dispatched.length], ["sent", 1]);
  } finally {
    s.close();
  }
});
