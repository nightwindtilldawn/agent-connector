// Exercise the real task tools, reviewer, completion transaction and dependent offers with synthetic sessions.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { PLAN_SCHEMA, type PlanTask } from "../src/api-types.ts";
import { join } from "node:path";
import { folder, setup, task, W1, W2, REV, REV2, LEAD, OUT, TEAM_LEADER, REVIEWS } from "./team-work-setup.ts";

type Fixture = ReturnType<typeof setup>;
const failed = { what: "Unit tests", result: "failed" };
const passed = { what: "Unit tests", result: "passed" };

async function submit(s: Fixture, id: string, claim: string, verification: unknown[] | undefined, worker = W1) {
  const row = s.ws.task(id)!;
  const turn = s.turn(worker, s.clock(), null);
  const report = {
    revision: row.revision,
    criteria: row.acceptance.map((_, index) => ({ index, status: "met", evidence: [0] })),
    ...(verification && { verification }),
  };
  const sent = await s.call(worker, "report_progress", {
    claim,
    proposal: { revision: row.revision, evidence: [{ label: "check", ref: "NOT_A_REAL_TEST_RESULT" }], report },
  });
  s.close(turn, s.clock(), ["src/importer.ts"]);
  s.claims.turnsChanged();
  await s.claims.teamSettled();
  assert.ok(sent.ok, JSON.stringify(sent));
  if (verification === undefined) assert.doesNotMatch(sent.awaiting, /verification failed/);
  if (verification?.[0] === failed) assert.match(sent.awaiting, /corrected proposal and fresh review/);
  return sent.proposal as string;
}

async function approve(s: Fixture, proposal: string, session = REV) {
  const designation = s.rows("SELECT id FROM work_designations WHERE session=? AND state='live'", session)[0].id;
  const taken = await s.call(session, "review_task", { designation, proposal });
  assert.ok(taken.ok, JSON.stringify(taken));
  const review = await s.call(session, "review_task", { review: taken.review, verdict: "approved" });
  assert.ok(review.ok, JSON.stringify(review));
  await s.claims.teamSettled();
}

const chain = () => [task("build", { acceptance: ["Unit tests pass"] }), task("package", { dependencies: ["build"] })];
function held(s: Fixture, run: string, ids: Record<string, string>) {
  assert.equal(s.ws.task(ids.build)!.status, "open");
  assert.equal(s.view(run, ids.build).listed?.last, "verification-failed");
  assert.deepEqual(s.marks(ids.build), []);
  assert.equal(s.pendingOffer(ids.package), undefined);
  assert.equal(s.ws.task(ids.package)!.status, "open");
  assert.equal(s.runs.run(run)!.state, "running");
}

test("an approved failed verification holds the chain until a replacement proposal earns its own review", async (t) => {
  const s = setup();
  t.after(() => s.db.close());
  const { run, ids } = await s.begin(chain());
  const claim = await s.accept(W1, ids.build);
  const first = await submit(s, ids.build, claim, [failed]);
  await approve(s, first);
  held(s, run, ids);
  assert.equal((await s.call(W2, "claim_task", { task: ids.package })).ok, false);
  const replacement = await submit(s, ids.build, claim, [passed]);
  assert.notEqual(replacement, first);
  assert.equal(s.ws.task(ids.build)!.status, "open");
  assert.equal(s.pendingOffer(ids.package), undefined);
  await approve(s, replacement);
  assert.equal(s.ws.task(ids.build)!.status, "done");
  const next = await s.accept(W1, ids.package);
  await approve(s, await submit(s, ids.package, next, [passed]));
  assert.equal(s.runs.run(run)!.reason, "completed");
  assert.equal(s.rows("SELECT count(*) AS n FROM work_offers WHERE task=?", ids.package)[0].n, 1);
  assert.deepEqual(s.failures, []);
});

test("a restart preserves the failed proposal and the owner's explicit confirmation path", async (t) => {
  const file = join(folder("failed-check"), "team.db");
  let s = setup({ db: openDb(file) });
  t.after(() => s.db.close());
  const { run, ids } = await s.begin(chain(), { acceptance: "owner-after-review" });
  const first = await submit(s, ids.build, await s.accept(W1, ids.build), [failed, passed]);
  await approve(s, first);
  held(s, run, ids);
  s.db.close();
  s = setup({ db: openDb(file) });
  s.pass(10000);
  s.claims.sweep();
  await s.claims.teamSettled();
  held(s, run, ids);
  assert.equal(s.confirm(first).state, "confirmed");
  await s.claims.teamSettled();
  assert.equal(s.view(run, ids.build).completed?.by, "owner");
  assert.ok(s.pendingOffer(ids.package));
});

async function scoped(s: Fixture, leader: string, reviewer: string, tasks: PlanTask[]) {
  const scope = s.streams.apply({ action: "create", expectedRevision: s.streams.snapshot().revision, project: s.P, name: "Lane " + leader.split(":")[1] })
    .workstream as string;
  const here = { scope, verify: () => "root-identity" };
  await s.claims.designate(s.P, leader, TEAM_LEADER, here);
  await s.claims.designate(s.P, reviewer, REVIEWS, here);
  const target = s.runs.execution(s.P).targets.find((t) => t.scope === scope)!;
  const run = s.runs.start(s.P, { goal: "Independent lane", scope, leader: target.designation, epoch: target.epoch });
  const plan = { schema: PLAN_SCHEMA, workstream: { existing: scope }, tasks };
  const result = await s.call(leader, "propose_plan", { run: run.id, designation: run.leader, plan });
  assert.ok(result.ok, JSON.stringify(result));
  const waiting = s.plans.waitingFor(run.id)!;
  await s.claims.readWaiting(s.plans.named(waiting.id));
  s.plans.approve(waiting.id, waiting.revision);
  await s.claims.teamSettled();
  const ids = Object.fromEntries(s.claims.runTasks(run.id).map((task) => [task.key, task.task]));
  return { run: run.id, ids };
}

test("a failed prerequisite holds only its own workstream while another run finishes", async (t) => {
  const s = setup();
  t.after(() => s.db.close());
  s.claims.setSettings(s.P, { mode: "ask", team: "ask" });
  s.runs.setExecution(s.P, "workstreams", 0);
  const a = await scoped(s, LEAD, REV, chain());
  const b = await scoped(s, OUT, REV2, [task("build", { agent: W2, reviewer: REV2 })]);
  const claim = await s.accept(W1, a.ids.build);
  const other = await s.accept(W2, b.ids.build);
  await approve(s, await submit(s, a.ids.build, claim, [failed]));
  held(s, a.run, a.ids);
  await approve(s, await submit(s, b.ids.build, other, [passed], W2), REV2);
  assert.equal(s.runs.run(b.run)!.reason, "completed");
  held(s, a.run, a.ids);
  await approve(s, await submit(s, a.ids.build, claim, [passed]));
  assert.ok(s.pendingOffer(a.ids.package));
  assert.equal(s.runs.run(a.run)!.state, "running");
  assert.deepEqual(s.failures, []);
});

test("verification scope comes from structured fields, never wording or a later pass in the same proposal", async () => {
  for (const [checks, expected] of [
    [
      [
        { ...failed, criterion: 0, what: "optional example" },
        { ...passed, criterion: 0 },
      ],
      "open",
    ],
    [[{ ...failed, what: "exploratory" }], "open"],
    [[{ ...failed, exploratory: true, what: "required test" }, passed], "done"],
    [[{ ...passed, result: "not-run", criterion: 0 }], "done"],
    [undefined, "done"],
    [[], "done"],
  ] as const) {
    const s = setup();
    try {
      const { run, ids } = await s.begin(chain());
      const proposal = await submit(s, ids.build, await s.accept(W1, ids.build), checks && [...checks]);
      assert.deepEqual((await s.sees(REV, ids.build)).review.proposal.report.verification, checks);
      await approve(s, proposal);
      assert.equal(s.ws.task(ids.build)!.status, expected);
      assert.equal(!!s.pendingOffer(ids.package), expected === "done");
      const view = s.view(run, ids.build);
      assert.deepEqual(view.proposal?.verification, checks ?? null);
      assert.equal(view.reviews.at(-1)?.summary, null);
      if (expected === "open") {
        s.access.revoke({ kind: "session", agent: "gamma", sessionId: "rev" });
        await s.claims.teamSettled();
        held(s, run, ids);
      }
    } finally {
      s.db.close();
    }
  }
});
