import "./team/homes.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { copyLedger, KEPT, LEDGER } from "../src/deployment/checkpoint.ts";
import { bringBack } from "../src/deployment/kept.ts";
import { restoredLedger } from "../src/deployment/plan.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { LaunchRefusal, type NativeHeadless, NativeStarts } from "../src/native-start.ts";
import { type SessionCommand, sessionCall, sessionCommand } from "../src/team-headless.ts";
import { TeamRuns } from "../src/team-runs.ts";
import { TeamWorkers } from "../src/team-workers.ts";
import { command, ownerCommand, type SessionAction, type WorkerAction, type WorkerPolicy } from "../src/team-worker-api.ts";
import { openingWorkers } from "../src/team-worker-schema.ts";
import { workerTool } from "../src/team-worker-tools.ts";
import { WorkClaims, type AgentCaller } from "../src/working-claims.ts";
import { WorkingState } from "../src/working-state.ts";
import { engine, LEAD, WORKER, task } from "./team-engine.ts";
import { tempDir } from "./temp-dir.ts";
import { serveWorkbench, wb } from "./workbench-client.ts";

const project = "C:\\synthetic";
/**
 * One engine with its ledger. `ledger`: a file, for a test that takes a checkpoint and goes back to it. On a ledger
 * that has its run already, as after a restoration, nothing is made again: the engine starts on what is there.
 */
async function setup(named = false, more: string[] = [], ledger = ":memory:") {
  const db = openDb(ledger);
  const ws = new WorkingState(db);
  const status = {
    identity: "scope-proof",
    now: Date.now(),
    tools: true,
    ready: true,
    capacity: true,
    idle: true,
    probes: 0,
    unavailable: true,
    during: {} as { unavailable?: () => Promise<void>; list?: () => void; eligibility?: () => void; window?: () => void; models?: () => Promise<void> },
    /** What the client's adapter reads of its installation: its own name for it, the models it offers, the settings a session would keep. */
    installation: "build-1" as string | undefined,
    models: [{ id: "permitted", name: "Permitted" }],
    retained: "owner-reviewed",
    /** How often the adapter was asked for its list: nothing but a grant and a recheck after a restart asks. */
    reads: 0,
    /** A second provider, which confirms its model and shows no settings. */
    spare: { available: true, launches: 0, reads: 0 },
    held: false,
    contact: true,
    current: true,
    access: true,
    billing: true,
    settings: true,
    launches: 0,
    open: async () => "fresh",
    /** What the client's adapter says of a session it opened, where a test has it say anything (NativeStart.ready, .untouched). */
    adapter: {} as { ready?: (id: string, root: string) => Promise<boolean>; untouched?: (id: string, root: string) => boolean },
    /** Until when the owner's policy for the run stands, as the autonomy part would answer. */
    window: null as number | null,
    /**
     * The first provider's headless sessions (NativeStart.headless), declared only where a test says so: what its
     * client was asked, the conversations it still has, and what taking one up again does.
     */
    headless: {
      declared: false,
      opens: 0,
      resumes: [] as string[],
      ends: [] as string[],
      kept: new Set<string>(),
      resume: async (_id: string): Promise<void> => {},
      end: async (_id: string): Promise<void> => {},
    },
  };
  const headless: NativeHeadless = {
    async open(root, _name, check, model, key) {
      assert.equal(root, project);
      assert.ok(status.models.some((m) => m.id === model));
      assert.equal(key, "owner-reviewed");
      check();
      status.launches++;
      status.headless.opens++;
      const id = await status.open();
      status.headless.kept.add(id);
      return id;
    },
    resumable: (id, root) => root === project && status.headless.kept.has(id),
    async resume(id, root, check) {
      assert.equal(root, project);
      check();
      status.headless.resumes.push(id);
      await status.headless.resume(id);
    },
    async end(id) {
      status.headless.ends.push(id);
      await status.headless.end(id);
    },
  };
  const clock = () => status.now;
  const runs: TeamRuns = new TeamRuns(db, { settings: (p) => claims.settings(p), agentChanged: (c) => claims.agentChanged(c), clock });
  const claims: WorkClaims = new WorkClaims(db, ws, {
    access: new AgentAccess(db),
    team: runs,
    scopeIdentity: () => status.identity,
    scopeProject: (w) => w,
    projectOf: (w) => w,
    projectNow: (w) => w,
    clock,
    sessionNow: async () => {
      status.during.eligibility?.();
      return { workspace: project };
    },
    sessionsListed: async () => {
      status.during.list?.();
      return ["leader", "old", "existing"].map((sessionId) => ({ agent: "sample", sessionId, title: sessionId, workspace: project }));
    },
    contact: { check: () => (status.held ? "hold" : status.contact ? "allow" : "deny"), hierarchy: () => "ok" },
    related: () => "none",
  });
  const task = "write";
  const apply = async (input: Record<string, unknown>) =>
    claims.applyScope(claims.previewScope({ project, scope: "one", ...input } as Parameters<WorkClaims["previewScope"]>[0]).token);
  const there = db.prepare("SELECT id, leader FROM team_runs LIMIT 1").get() as { id: string; leader: string } | undefined;
  const begin = async () => {
    claims.setSettings(project, { mode: "ask", team: "ask", offers: "designated" });
    db.prepare("INSERT INTO workstreams(id,project,name,position,state,revision,created_at,updated_at) VALUES('one',?,'One',0,'active',0,1,1)").run(project);
    ws.create([{ id: task, title: "synthetic", objective: "write", acceptance: ["works"], project }]);
    await apply({ kind: "delegate", task });
    const { designation } = (await apply({ kind: "grant", session: "sample:leader", role: "leader-2" })) as unknown as { designation: string };
    runs.setExecution(project, "workstreams", 0);
    const epoch = runs.execution(project).targets.find((t) => t.scope === "one")!.epoch;
    const run = runs.start(project, { leader: designation, goal: "Test", scope: "one", epoch }).id;
    runs.recordTask(run, { task, key: task, revision: ws.task(task)!.revision, ...(named && { agent: "sample:old" }) });
    for (const id of more) {
      ws.create([{ id, title: "synthetic", objective: id, acceptance: ["works"], project }]);
      await apply({ kind: "delegate", task: id });
      runs.recordTask(run, { task: id, key: id, revision: ws.task(id)!.revision });
    }
    return { run, designation };
  };
  const { run, designation } = there ? { run: there.id, designation: there.leader } : await begin();
  const integrations = new Integrations().register({
    id: "sample",
    replies: {
      send() {
        throw Error("no prompt");
      },
      status: () => undefined,
    },
    workbench: {
      nativeStart: {
        note: "synthetic",
        blankWorker: true,
        unavailable: () => undefined,
        models: async () => {
          status.reads++;
          await status.during.models?.();
          return { models: status.models, current: () => status.current, installation: status.installation };
        },
        review: async () => ({ rows: [], key: status.retained }),
        ready: async (id, root) => status.adapter.ready?.(id, root) ?? true,
        untouched: (id, root) => status.adapter.untouched?.(id, root) ?? true,
        get headless() {
          return status.headless.declared ? headless : undefined;
        },
        async open(root, _name, check, model, key) {
          assert.equal(root, project);
          assert.ok(status.models.some((m) => m.id === model));
          assert.equal(key, "owner-reviewed");
          check();
          if (!status.settings) throw new LaunchRefusal("settings changed");
          status.launches++;
          return status.open();
        },
      },
    },
  });
  integrations.register({
    id: "spare",
    replies: {
      send() {
        throw Error("no prompt");
      },
      status: () => undefined,
    },
    workbench: {
      nativeStart: {
        note: "synthetic",
        blankWorker: true,
        unavailable: () => (status.spare.available ? undefined : "The spare client is unavailable."),
        models: async () => {
          status.spare.reads++;
          return { models: [{ id: "steady", name: "Steady" }], current: () => true, installation: "spare-1" };
        },
        async open(_root, _name, check) {
          check();
          return "spare-" + ++status.spare.launches;
        },
      },
    },
  });
  const starts = new NativeStarts(integrations, { providerReady: () => status.billing }, () => status.identity);
  const make = () =>
    new TeamWorkers(db, {
      runs,
      claims,
      starts,
      clock,
      onChange: () => {},
      window: () => {
        const until = status.window;
        status.during.window?.();
        return until;
      },
      tools: () => status.tools,
      // What the Capability Registry recorded is shown to the owner and decides nothing here.
      adapters: () => ["sample", "spare"].map((id) => ({ id, startup: "ready" })),
      wakes: { workerCapacity: () => status.capacity, workerReady: async () => status.ready, workerCurrent: () => status.ready },
      unavailableNow: () => status.unavailable,
      unavailable: async () => {
        await status.during.unavailable?.();
        return status.unavailable;
      },
      idle: async () => {
        status.probes++;
        return status.idle;
      },
    });
  const workers = make();
  let sequence = 0;
  // An engine that starts on a ledger that was used before numbers its calls apart from the ones made then.
  const calls = there ? "again-" : "";
  const caller = (id = "leader"): AgentCaller => ({
    principal: { kind: "agent-session", agent: "sample", sessionId: id, trust: "corroborated", workspace: project, evidence: [] },
    integration: "sample",
    request: "transport-" + calls + ++sequence,
    current: () => status.access,
  });
  const scope = { run, task, designation, revision: ws.task(task)!.revision };
  type Answer = {
    ok: boolean;
    state: string;
    id: string;
    code: string;
    workers?: string[];
    offer?: string;
    grant?: string;
    expires?: number;
    mode?: string;
    choices?: Array<{ id: string; model: string; available: boolean; reason?: string; headless?: boolean }>;
    limits?: { simultaneous: number; total: number; open: number; started: number };
    creations?: Array<{ id: string; state: string; worker?: string; headless?: boolean }>;
    refused?: string;
  };
  /** A leader's call to one engine: the one that runs, or the one made after a restart (`make`). */
  const acting =
    (to: TeamWorkers) =>
    (input: Pick<SessionAction, "action"> & Partial<SessionAction>, person = caller()) =>
      to.act(person, { ...scope, request: "request-" + calls + sequence, ...input }) as Promise<Answer>;
  const act = acting(workers);
  const view = () => workers.owner({ action: "view", run });
  /** One reviewed choice: the owner's own preview of it, its list and, where its adapter shows settings, their review. */
  const choice = async (model = "permitted", id = "sample", extra: { unverifiedModel?: true } = {}) => {
    const token = starts.preview(project).token!;
    await starts.models(token, id);
    const review = id === "sample" ? (await starts.review(token, id, model)).id : undefined;
    return { id, token, model, ...(review && { review }), ...extra };
  };
  const grant = async (extra: Partial<WorkerPolicy> = {}, of = task) => {
    const t = (await view()).tasks.find((row) => row.task === of);
    assert.ok(t);
    const policy: WorkerPolicy = {
      ...scope,
      task: of,
      revision: t.revision,
      binding: t.binding,
      action: "grant",
      replace: t.agent,
      reuse: ["sample:existing"],
      choices: extra.choices ?? [await choice()],
      minutes: 10,
      simultaneous: 1,
      total: 2,
      ...extra,
    };
    return (await workers.owner(policy)).grants.find((g) => g.task === of)!.id;
  };
  const starting =
    (to: TeamWorkers) =>
    (grant: string, extra: Partial<SessionAction> = {}) =>
      acting(to)({ action: "create", grant, provider: "sample", model: "permitted", ...extra });
  const start = starting(workers);
  /**
   * A leader's request for a headless session as its tool makes it (team_run, src/team-headless.ts), to one engine.
   * `task`: another task of the run than the first, with its own grant.
   */
  const asking =
    (to: TeamWorkers) =>
    (
      action: SessionCommand["action"],
      grant: string,
      request: string,
      extra: { provider?: string; model?: string; creation?: string; task?: string } = {},
      person = caller(),
    ) => {
      const of = extra.task ?? task;
      const named = { ...scope, task: of, revision: ws.task(of)!.revision, grant, request };
      const said =
        action === "start-session"
          ? { ...named, action, provider: extra.provider ?? "sample", model: extra.model ?? "permitted" }
          : { ...named, action, creation: extra.creation ?? "none" };
      return sessionCall(to, person, sessionCommand.parse(said)) as Promise<Answer>;
    };
  const ask = asking(workers);
  /** What the run's history holds under one action, oldest first. */
  const noted = (action: string) =>
    (
      db.prepare("SELECT actor, detail FROM team_run_events WHERE run=? AND action=? ORDER BY seq").all(run, action) as Array<{ actor: string; detail: string }>
    ).map((e): Record<string, unknown> => ({ actor: e.actor, ...JSON.parse(e.detail) }));
  return {
    db,
    ws,
    runs,
    claims,
    make,
    status,
    workers,
    caller,
    act,
    acting,
    starting,
    asking,
    ask,
    choice,
    noted,
    grant,
    start,
    view,
    scope,
    apply,
    integrations,
    starts,
  };
}

test("a dormant owner handoff cannot accompany a named worker back into its previous run", async () => {
  const { db, runs, scope, claims, apply } = await setup(true);
  runs.setAgent(scope.task, null);
  db.prepare("INSERT INTO workstreams(id,project,name,position,state,revision,created_at,updated_at) VALUES('two',?,'Two',1,'active',0,1,1)").run(project);
  await apply({ kind: "grant", scope: "two", session: "sample:old", role: "leader-2" });
  const target = runs.execution(project).targets.find((t) => t.scope === "two")!;
  claims.replying("sample:old", target)!(undefined, true);
  const assign = () => runs.setAgent(scope.task, "sample:old");
  assert.throws(assign, { code: "participant-unavailable" });
  assert.throws(() => db.prepare("UPDATE team_run_tasks SET agent='sample:old' WHERE task=?").run(scope.task), /Team session unavailable/);
  assert.equal(runs.tasks(scope.run)[0].agent, null);
  await runs.resolveHandoff(project, runs.execution(project).unresolved![0].id);
  assert.equal(assign().agent, "sample:old");
  db.close();
});

test("worker requests default to owner only and exact role, task and trust", async () => {
  const s = await setup();
  assert.equal((await s.start("none")).ok, false);
  const request = await s.act({ action: "help", reason: "need a worker", request: "help" });
  assert.equal(request.state, "requested");
  await s.workers.owner({ action: "resolve", id: request.id, run: s.scope.run });
  assert.equal((await s.act({ action: "help", reason: "need a worker", request: "help" })).state, "released");
  assert.equal((await s.act({ action: "request-review" })).state, "requested");
  assert.equal(s.status.launches, 0);
  assert.equal(s.runs.tasks(s.scope.run)[0].reviewer, null);
  assert.equal((await s.act({ action: "list" }, s.caller("existing"))).ok, false);
  const caller = s.caller();
  caller.principal.trust = "routing";
  assert.equal((await s.act({ action: "list" }, caller)).ok, false);
  assert.equal((await s.act({ action: "list", revision: 22 })).ok, false);
  assert.equal(ownerCommand({ action: "grant", ...s.scope }), undefined);
  assert.equal(workerTool(s.workers).requiredTrust, "corroborated");
});

test("a delegation longer than an hour is given only for the time of the run's policy, and ends with it", async () => {
  const s = await setup();
  const hour = 3_600_000;
  const expiry = () => Number((s.db.prepare("SELECT expires FROM team_worker_grants WHERE revoked IS NULL").get() as { expires: number } | undefined)?.expires);
  // With no policy for the run, an hour is the most there is.
  await assert.rejects(s.grant({ minutes: 61 }), { code: "worker-window" });
  assert.equal(
    ownerCommand({ action: "grant", ...s.scope, binding: "b", replace: null, reuse: [], choices: [], minutes: 1441, simultaneous: 1, total: 1 }),
    undefined,
  );
  await s.grant({ minutes: 60 });
  assert.equal(expiry(), s.status.now + hour);

  // The owner's policy stands for three hours: a delegation for eight ends with it, and one for two lasts two.
  const until = s.status.now + 3 * hour;
  s.db
    .prepare("INSERT INTO team_autonomy(run, revision, written_at, until, grace_ms, acts_max) VALUES (?, 1, ?, ?, 600000, 40)")
    .run(s.scope.run, s.status.now, until);
  s.status.window = until;
  await s.workers.owner({ action: "revoke", grant: (await s.view()).grants[0].id, run: s.scope.run });
  await s.grant({ minutes: 480 });
  assert.equal(expiry(), until);
  await s.workers.owner({ action: "revoke", grant: (await s.view()).grants[0].id, run: s.scope.run });
  const long = await s.grant({ minutes: 120 });
  assert.equal(expiry(), s.status.now + 2 * hour);

  // A new revision that lasts as long keeps it. One that ends sooner, or a withdrawal, ends it in the same statement.
  s.db
    .prepare("INSERT INTO team_autonomy(run, revision, written_at, until, grace_ms, acts_max) VALUES (?, 2, ?, ?, 600000, 40)")
    .run(s.scope.run, s.status.now, until);
  assert.equal((await s.view()).grants[0]?.id, long);
  s.db.prepare("UPDATE team_autonomy SET withdrawn_at = ? WHERE run = ? AND revision = 2").run(s.status.now, s.scope.run);
  assert.deepEqual((await s.view()).grants, []);
  // The policy went between the owner's reading and the grant's own transaction: nothing is granted.
  s.status.window = until;
  s.status.during.window = () => {
    s.status.window = null;
    s.status.during.window = undefined;
  };
  await assert.rejects(s.grant({ minutes: 240 }), { code: "worker-window" });
  // A short delegation never depended on a policy.
  s.status.window = null;
  await s.grant({ minutes: 30 });
  s.db
    .prepare("INSERT INTO team_autonomy(run, revision, written_at, until, grace_ms, acts_max) VALUES (?, 3, ?, ?, 600000, 40)")
    .run(s.scope.run, s.status.now, until);
  s.db.prepare("UPDATE team_autonomy SET withdrawn_at = ? WHERE run = ? AND revision = 3").run(s.status.now, s.scope.run);
  assert.equal((await s.view()).grants.length, 1);
  await s.workers.owner({ action: "revoke", grant: (await s.view()).grants[0].id, run: s.scope.run });

  // Eight hours asked for with 45 minutes of the policy left: the grant is cut to those 45 minutes, and is still the
  // policy's. It ends when the policy is withdrawn, however short it came to be.
  const soon = s.status.now + 45 * 60_000;
  const policy = (revision: number, ends: number) =>
    s.db
      .prepare("INSERT INTO team_autonomy(run, revision, written_at, until, grace_ms, acts_max) VALUES (?, ?, ?, ?, 600000, 40)")
      .run(s.scope.run, revision, s.status.now, ends);
  policy(4, soon);
  s.status.window = soon;
  await s.grant({ minutes: 480 });
  assert.equal(expiry(), soon);
  s.db.prepare("UPDATE team_autonomy SET withdrawn_at = ? WHERE run = ? AND revision = 4").run(s.status.now, s.scope.run);
  assert.deepEqual((await s.view()).grants, []);
  // The same, ended by a revision that takes the policy's place and ends sooner than the grant does.
  policy(5, soon);
  await s.grant({ minutes: 480 });
  assert.equal(expiry(), soon);
  policy(6, soon - 60_000);
  assert.deepEqual((await s.view()).grants, []);
});

test("one durable receipt per identical request, no divergent replay, both launch caps and retirement", async () => {
  const s = await setup();
  const grant = await s.grant();
  const [first, second] = await Promise.all([s.start(grant, { request: "one" }), s.start(grant, { request: "one" })]);
  assert.equal(first.state, "waiting", JSON.stringify(first));
  assert.equal(first.id, second.id);
  assert.equal(s.status.launches, 1);
  assert.equal((await s.start(grant, { request: "one", model: "other" })).code, "request-reused");
  assert.equal((await s.start(grant)).code, "worker-limit");
  assert.deepEqual((await s.act({ action: "list" })).workers, ["sample:existing", "sample:fresh"]);
  assert.equal((await s.act({ action: "retire", grant: "foreign", creation: first.id })).ok, false);
  assert.equal(s.status.probes, 0);
  s.status.idle = false;
  assert.equal((await s.act({ action: "retire", grant, creation: first.id })).code, "worker-busy");
  s.status.idle = true;
  assert.equal((await s.act({ action: "retire", grant, creation: first.id })).state, "released");
  s.status.open = async () => "second";
  const next = await s.start(grant);
  assert.equal(next.state, "waiting");
  await s.act({ action: "retire", grant, creation: next.id });
  assert.equal((await s.start(grant)).code, "worker-limit");
  assert.equal(s.status.launches, 2);
});

test("designated offers preserve Ask and reviewer independence, permit no claim theft or implicit promotion", async () => {
  const s = await setup();
  const grant = await s.grant();
  const created = await s.start(grant);
  const worker = "sample:fresh";
  s.status.ready = false;
  assert.equal((await s.act({ action: "assign", grant, worker })).ok, false);
  s.status.ready = true;
  const offer = await s.act({ action: "assign", grant, worker });
  assert.equal(offer.state, "assigned", JSON.stringify(offer));
  const accepted = await s.claims.claimTask(s.caller("fresh"), { task: s.scope.task, offer: offer.offer });
  assert.ok(accepted.ok && accepted.state === "pending-approval", JSON.stringify(accepted));
  assert.equal((await s.act({ action: "retire", grant, creation: created.id })).ok, false);
  assert.equal((await s.act({ action: "assign", worker: "sample:existing", grant })).ok, false);
  assert.equal((await s.act({ action: "list" }, s.caller("fresh"))).ok, false);
  assert.equal(s.runs.run(s.scope.run)?.turnsUsed, 0);
  assert.equal(s.db.prepare("SELECT 1 FROM work_designations WHERE session=?").get(worker), undefined);
  await s.apply({ kind: "grant", session: worker, role: "reviewer" });
  assert.equal(s.claims.reviewerStop(worker, s.scope.task), "not-separate");
});

test("a created worker is found ready by the engine itself: its adapter is asked on the way to the offer, with no page open to ask", async () => {
  const s = await setup();
  const grant = await s.grant();
  const created = await s.start(grant);
  assert.equal(created.state, "waiting");
  const worker = "sample:fresh";
  // An adapter like Claude Code's: it knows the folder of a session it opened only once it was asked whether that
  // session is ready, and until then it can't say the conversation is the blank one it made. Nothing but the engine
  // asks here: this test has no server, so no page polls it.
  const asked: string[] = [];
  let checkedIn = false;
  let folder: string | undefined;
  s.status.adapter.ready = async (id, root) => {
    asked.push(id);
    if (checkedIn) folder = root;
    return checkedIn;
  };
  s.status.adapter.untouched = (id, root) => id === "fresh" && folder === root;
  // Not checked in yet: asked, not ready, neither listed nor offered work.
  assert.deepEqual((await s.act({ action: "list" })).workers, ["sample:existing"]);
  assert.equal((await s.act({ action: "assign", grant, worker })).code, "worker-not-ready");
  assert.deepEqual(asked, ["fresh", "fresh"]);
  // Checked in. The same two calls, and nothing in between asked the adapter anything.
  checkedIn = true;
  assert.deepEqual((await s.act({ action: "list" })).workers, ["sample:existing", worker]);
  const offer = await s.act({ action: "assign", grant, worker });
  assert.equal(offer.state, "assigned", JSON.stringify(offer));
  // A session the grant didn't create has no adapter readiness to ask: only the created one was ever asked.
  assert.deepEqual([...new Set(asked)], ["fresh"]);
});

test("a created worker whose adapter can't be asked, or that somebody used first, is offered nothing", async () => {
  const s = await setup();
  const grant = await s.grant();
  await s.start(grant);
  const worker = "sample:fresh";
  s.status.adapter.ready = async () => {
    throw Error("the client's table of sessions can't be read");
  };
  assert.equal((await s.act({ action: "assign", grant, worker })).code, "worker-not-ready");
  assert.deepEqual((await s.act({ action: "list" })).workers, ["sample:existing"]);
  // Ready, and used meanwhile: the readiness the engine asked for never stands in for the blank check.
  s.status.adapter.ready = async () => true;
  s.status.adapter.untouched = () => false;
  assert.equal((await s.act({ action: "assign", grant, worker })).code, "worker-not-ready");
  // Nor is it in the list the leader chooses from, with its start still said to wait: what is listed is what an
  // assignment would take.
  const used = (await s.act({ action: "list" })) as unknown as { workers: string[]; creations: Array<{ state: string; worker?: string }> };
  assert.deepEqual([used.workers, used.creations.map((c) => [c.state, c.worker])], [["sample:existing"], [["waiting", undefined]]]);
  s.status.adapter.untouched = () => true;
  assert.deepEqual((await s.act({ action: "list" })).workers, ["sample:existing", worker]);
  assert.equal((await s.act({ action: "assign", grant, worker })).state, "assigned");
});

test("replacement requires a specific unavailable worker, release and approved offer roll back together on contact refusal", async () => {
  const s = await setup(true);
  const grant = await s.grant();
  const offer = () => s.act({ action: "assign", grant, worker: "sample:existing" });
  s.status.unavailable = false;
  assert.equal((await offer()).ok, false);
  s.status.unavailable = true;
  s.status.contact = false;
  assert.equal((await offer()).ok, false);
  assert.equal(s.runs.tasks(s.scope.run)[0].agent, "sample:old");
  s.status.contact = true;
  const result = await offer();
  assert.equal(result.state, "assigned", JSON.stringify(result));
  assert.equal(s.runs.tasks(s.scope.run)[0].agent, null);
  assert.equal(s.runs.events(s.scope.run).at(-1)?.actor, "engine");
});

test("installation, identity, retained settings, provider, access, billing, tools and resources are never substituted", async () => {
  const s = await setup();
  const grant = await s.grant();
  assert.equal((await s.start(grant, { model: "fallback" })).ok, false);
  assert.equal((await s.start(grant, { provider: "fallback" })).ok, false);
  for (const key of ["current", "settings", "billing", "access", "tools", "capacity"] as const) {
    s.status[key] = false;
    assert.equal((await s.start(grant)).ok, false, key);
    s.status[key] = true;
  }
  s.status.identity = "different";
  assert.equal((await s.start(grant)).ok, false);
  assert.equal(s.status.launches, 0);
});

test("uncertain dispatch and same-workspace reuse never release capacity, adopt or retry", async () => {
  for (const open of [
    async () => "existing",
    async () => {
      throw Error("lost confirmation");
    },
    async () => "invalid:id",
  ]) {
    const s = await setup();
    const grant = await s.grant();
    s.status.open = open;
    const result = await s.start(grant, { request: "id" });
    assert.equal(result.state, "quarantined", JSON.stringify(result));
    assert.equal((await s.start(grant, { request: "id" })).id, result.id);
    assert.equal((await s.start(grant)).code, "worker-limit");
    assert.equal(s.status.launches, 1);
  }
});

test("restart, expiry, stop, cancellation, role removal and revocation isolate late success", async () => {
  for (const revoke of ["restart", "expiry", "stop", "cancel", "designation", "revoke"]) {
    const s = await setup();
    const grant = await s.grant();
    const started = Promise.withResolvers<void>();
    const launched = Promise.withResolvers<string>();
    s.status.open = () => {
      started.resolve();
      return launched.promise;
    };
    const pending = s.start(grant);
    await started.promise;
    const creation = (await s.view()).requests[0].id;
    if (revoke === "restart") s.make();
    if (revoke === "expiry") s.status.now += 700000;
    if (revoke === "stop") s.runs.stop(s.scope.run);
    if (revoke === "designation") await s.apply({ kind: "remove", designation: s.scope.designation });
    if (revoke === "cancel") await s.act({ action: "cancel", grant, creation });
    if (revoke === "revoke") await s.workers.owner({ action: "revoke", grant, run: s.scope.run });
    launched.resolve("late");
    assert.equal((await pending).state, "quarantined", revoke);
    assert.equal((await s.act({ action: "assign", worker: "sample:late", grant })).ok, false);
    assert.equal(s.status.launches, 1);
  }
});

test("composed server restricts desktop grants and debits one wake for a delegated offer", async (t) => {
  const s = await engine({
    scope: "Documentation",
    quickLooks: true,
    relayTools: ["team_workers", "list_tasks", "claim_task", "report_progress", "release_task", "assign_task", "propose_plan", "review_task"],
  });
  const { base, server } = await serveWorkbench({ ...s });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await s.close();
  });
  const path = "/api/v1/workbench/team-workers";
  const post = async (body: object, to = path, browser?: Record<string, string>) => {
    const init = { method: "POST", headers: { origin: base, "content-type": "application/json", ...browser }, body: JSON.stringify(body) };
    const r = await fetch(base + to, browser ? init : wb(init));
    return { status: r.status, body: await r.json(), headers: r.headers };
  };
  assert.equal(s.tools.get("team_workers"), undefined);
  s.workClaims.setSettings(s.project, { offers: "designated" });
  s.teamRuns.setExecution(s.project, "workstreams", 0);
  const epoch = s.teamRuns.execution(s.project).targets.find((t) => t.scope === s.scope)!.epoch;
  const run = s.teamRuns.start(s.project, { leader: s.leader, scope: s.scope, epoch, goal: "Document the installation" }).id;
  await s.propose(run, [task("slot", { agent: undefined })]);
  s.decide(run, "approve");
  await s.workClaims.teamSettled();
  const ids = s.idsOf(run);
  const { code } = (await post({}, "/api/v1/workbench/pair-codes")).body;
  const bind = "b".repeat(64);
  const pair = await post({ code, bind }, "/api/v1/workbench/pair", {});
  const browser = { cookie: pair.headers.get("set-cookie")!.split(";")[0], "x-workbench-bind": bind };
  assert.equal((await post({ action: "view", run }, path, browser)).status, 403);
  const view = await post({ action: "view", run });
  assert.equal(view.status, 200);
  const slot = view.body.tasks[0];
  assert.equal(slot?.task, ids.slot, JSON.stringify(view.body));
  const scope = { run, task: ids.slot, revision: slot.revision, designation: s.leader };
  const body = { action: "grant", ...scope, binding: slot.binding, replace: null, reuse: [WORKER], choices: [], minutes: 5, simultaneous: 1, total: 1 };
  assert.equal((await post(body, path, browser)).status, 403);
  const granted = await post(body);
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  const tool = s.tools.get("team_workers")!;
  const call = (args: Record<string, unknown>, id: string, principal = LEAD) =>
    tool.run({
      principal: s.principal(principal),
      integration: "test",
      args: { ...scope, ...args },
      meta: undefined,
      idempotencyKey: id,
      grantExpiresAt: Date.now() + 60000,
      transportCurrent: () => true,
    });
  const list = (await call({ action: "list" }, "one")) as { workers: string[]; grant: string };
  assert.deepEqual(list.workers, [WORKER]);
  assert.equal(((await call({ action: "list" }, "worker", WORKER)) as { ok: boolean }).ok, false);
  s.projects.approvePair(LEAD, WORKER);
  const assigned = (await call({ action: "assign", worker: WORKER, grant: list.grant, request: "reuse" }, "two")) as { state: string };
  assert.equal(assigned.state, "assigned", JSON.stringify(assigned));
  assert.equal(s.teamRuns.run(run)?.turnsUsed, 0);
  assert.equal(s.causes("task-offered").filter((c) => c.recipient === WORKER).length, 1);
  await s.tick();
  assert.equal(s.teamRuns.run(run)?.turnsUsed, 1);
  await s.tick();
  assert.equal(s.teamRuns.run(run)?.turnsUsed, 1);
});

test("a stale owner preview and a mutated adapter cannot authorize worker creation", async () => {
  const s = await setup();
  const before = (await s.view()).tasks[0];
  await s.apply({ kind: "grant", session: "sample:review", role: "reviewer" });
  await assert.rejects(s.grant({ binding: before.binding }));
  const grant = await s.grant();
  const start = s.integrations.get("sample")!.workbench!.nativeStart!;
  start.open = async () => {
    s.status.launches++;
    return "new";
  };
  assert.equal((await s.start(grant)).ok, false);
  assert.equal(s.status.launches, 0);
});

test("a retired grant cannot be replayed through assign_task and restart clears orphan preflights", async () => {
  const s = await setup();
  const grant = await s.grant();
  await s.start(grant);
  await s.workers.owner({ action: "revoke", grant, run: s.scope.run });
  const assignment = await s.claims.assignTask(s.caller(), {
    designation: s.scope.designation,
    task: s.scope.task,
    revision: s.scope.revision,
    to: "sample:fresh",
  });
  assert.equal(assignment.ok, false);
  const pending = await s.act({ action: "help" });
  s.db.prepare("UPDATE team_worker_requests SET state='reserved' WHERE id=?").run(pending.id);
  s.make();
  assert.equal((await s.view()).requests.find((r) => r.id === pending.id)?.state, "cancelled");
});

test("revoking the delegation cancels an outstanding designated offer without any permission upgrade", async () => {
  const s = await setup();
  const grant = await s.grant();
  const assigned = await s.act({ action: "assign", grant, worker: "sample:existing" });
  assert.equal(assigned.state, "assigned");
  await s.workers.owner({ action: "revoke", grant, run: s.scope.run });
  const claim = await s.claims.claimTask(s.caller("existing"), { task: s.scope.task, offer: assigned.offer });
  assert.equal(claim.ok, false);
  assert.equal(s.db.prepare("SELECT 1 FROM work_claims WHERE state='active'").get(), undefined);

  for (const mode of ["allow", "ask"] as const) {
    const temporary = await setup();
    temporary.claims.setSettings(project, { mode });
    const { designation, task, revision, run } = temporary.scope;
    const grant = await temporary.grant();
    const created = await temporary.start(grant);
    const assigned = await temporary.act({ action: "assign", grant, worker: "sample:fresh" });
    assert.equal(assigned.state, "assigned");
    await temporary.workers.owner({ action: "revoke", grant, run });
    const offer = (to: string) => temporary.claims.assignTask(temporary.caller(), { designation, task, revision, to });
    const retry = await offer("sample:fresh");
    assert.ok(!retry.ok && retry.code === "reserved", JSON.stringify(retry));
    assert.equal(temporary.db.prepare("SELECT 1 FROM work_offers WHERE state IN ('pending','held')").get(), undefined);
    const ordinary = await offer("sample:existing");
    assert.ok(ordinary.ok);
    const withdrew = await temporary.claims.assignTask(temporary.caller(), { designation, withdraw: ordinary.offer });
    assert.ok(withdrew.ok && withdrew.state === "withdrawn");
    await temporary.workers.owner({ action: "resolve", id: created.id, run });
    const released = await offer("sample:fresh");
    assert.ok(released.ok);
    const accepted = await temporary.claims.claimTask(temporary.caller("fresh"), { task, offer: released.offer });
    assert.ok(accepted.ok && accepted.state === (mode === "allow" ? "active" : "pending-approval"));
    temporary.db.close();
  }
});

test("withdrawal and a live claim remain available during temporary worker duties", async () => {
  for (const withdraw of [true, false]) {
    const s = await setup();
    s.claims.setSettings(project, { mode: "allow" });
    const grant = await s.grant();
    await s.start(grant);
    const assigned = await s.act({ action: "assign", grant, worker: "sample:fresh" });
    const { designation, task, run } = s.scope;
    if (withdraw) {
      const ended = await s.claims.assignTask(s.caller(), { designation, withdraw: assigned.offer });
      assert.ok(ended.ok && ended.state === "withdrawn");
    } else {
      const held = await s.claims.claimTask(s.caller("fresh"), { task, offer: assigned.offer });
      assert.ok(held.ok && held.state === "active");
      await s.workers.owner({ action: "revoke", grant, run });
      const progress = s.claims.report(s.caller("fresh"), { claim: held.claim, note: "Still working" });
      assert.ok(progress.ok, JSON.stringify(progress));
    }
    s.db.close();
  }
});

test("replacement consent is invalid after the named worker changes", async () => {
  const s = await setup(true);
  const old = (await s.view()).tasks[0];
  s.runs.setAgent(s.scope.task, "sample:new");
  const latest = (await s.view()).tasks[0];
  assert.notEqual(latest.binding, old.binding);
  await assert.rejects(s.grant({ binding: old.binding, replace: "sample:new" }));
  await assert.rejects(s.grant({ binding: latest.binding, replace: "sample:old" }));
  assert.equal((await s.view()).grants.length, 0);
});

test("an assignment round trip during the owner lookup invalidates earlier consent, even with unchanged names", async () => {
  for (const role of ["agent", "reviewer"]) {
    const s = await setup(true);
    const before = (await s.view()).tasks[0];
    s.status.during.list = () => {
      s.status.during.list = undefined;
      if (role === "agent") {
        s.runs.setAgent(s.scope.task, "sample:new");
        s.runs.setAgent(s.scope.task, before.agent);
      } else {
        s.runs.setReviewer(s.scope.task, "sample:review");
        s.runs.setReviewer(s.scope.task, null);
      }
    };
    await assert.rejects(
      s.workers.owner({
        action: "grant",
        ...s.scope,
        binding: before.binding,
        replace: before.agent,
        reuse: ["sample:existing"],
        choices: [],
        minutes: 15,
        simultaneous: 1,
        total: 1,
      }),
      /unavailable/,
    );
    const after = await s.view();
    assert.equal(after.tasks[0].agent, before.agent);
    assert.notEqual(after.tasks[0].binding, before.binding);
    assert.equal(after.grants.length, 0);
    assert.equal(s.runs.events(s.scope.run).filter((e) => e.action === "set-" + role && e.actor === "owner").length, 2);
    assert.ok(await s.grant({ binding: after.tasks[0].binding }));
  }
});

test("a named worker returning during recipient eligibility or the creation inventory prevents replacement", async () => {
  for (const type of ["offer", "create"]) {
    const s = await setup(true);
    const grant = await s.grant();
    const back = () => {
      s.status.unavailable = false;
    };
    if (type === "offer") s.status.during.eligibility = back;
    else s.status.during.list = back;
    const result = type === "offer" ? await s.act({ action: "assign", grant, worker: "sample:existing" }) : await s.start(grant);
    assert.equal(result.code, "worker-available", type);
    assert.equal(s.runs.tasks(s.scope.run)[0].agent, "sample:old");
    assert.equal(s.db.prepare("SELECT 1 FROM work_offers WHERE maker='designated'").get(), undefined);
    assert.equal(s.status.launches, 0);
  }
});

test("stop, explicit revocation or restart cancels an undispatched reservation, even without an active grant", async () => {
  for (const change of ["stop", "revoke", "restart"]) {
    const s = await setup(true);
    const grant = await s.grant();
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    s.status.during.unavailable = () => {
      waiting.resolve();
      return release.promise;
    };
    const start = s.start(grant);
    await waiting.promise;
    const request = (await s.view()).requests[0];
    assert.equal(request.state, "reserved");
    if (change === "stop") s.runs.stop(s.scope.run);
    if (change === "revoke") await s.workers.owner({ action: "revoke", run: s.scope.run, grant });
    if (change === "restart") s.make();
    const current = (await s.view()).requests.find((row) => row.id === request.id);
    release.resolve();
    assert.equal((await start).ok, false);
    assert.equal(current?.state, "cancelled", change);
    assert.equal(s.status.launches, 0);
    if (change !== "stop") s.runs.stop(s.scope.run);
    s.make();
    assert.equal(s.runs.setExecution(project, "single", 1).mode, "single");
  }
});

test("the owner can still find a created worker with a held or pending assignment after a hundred later requests", async () => {
  for (const held of [true, false]) {
    const s = await setup();
    const grant = await s.grant();
    const created = await s.start(grant);
    s.status.held = held;
    const assignment = await s.act({ action: "assign", grant, worker: "sample:fresh" });
    assert.equal(assignment.state, "assigned", JSON.stringify(assignment));
    assert.equal(s.db.prepare("SELECT state FROM work_offers WHERE id=?").get(assignment.offer!)?.state, held ? "held" : "pending");
    s.db
      .prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<115)
      INSERT INTO team_worker_requests(id,caller,request,transport,payload,run,task,revision,leader,action,state,created,updated)
      SELECT 'later-'||i,caller,'later-'||i,'later-'||i,'{}',run,task,revision,leader,'assign','refused',created+i,updated+i
      FROM team_worker_requests,n WHERE id=?`)
      .run(created.id);
    const list = (await s.view()).requests;
    assert.equal(list.length, 100);
    assert.equal(list.find((r) => r.id === created.id)?.state, "assigned");
    await s.claims.ownerWithdraws(assignment.offer);
    await s.workers.owner({ action: "resolve", run: s.scope.run, id: created.id });
    s.runs.stop(s.scope.run);
    assert.equal(s.runs.setExecution(project, "single", 1).mode, "single");
  }
});

// ---- Through a restart, an alternative choice, the count, and the model a worker ran ----

const PERMITTED = { id: "sample", model: "permitted" };
const STEADY = { id: "spare", model: "steady" };

test("a grant that stands is taken up after a restart only once its choices were compared again, with its own end, counts and receipts", async () => {
  const s = await setup();
  const run = s.scope.run;
  const grant = await s.grant({ simultaneous: 2, total: 3 });
  const first = await s.start(grant, { request: "one" });
  assert.equal(first.state, "waiting");
  const expires = () => Number(s.db.prepare("SELECT expires FROM team_worker_grants WHERE id=?").get(grant)?.expires);
  const end = expires();
  const reads = s.status.reads;

  const again = s.make();
  const [act, start] = [s.acting(again), s.starting(again)];
  // The restart ended nothing and took nothing up: the grant stands in the ledger, the engine holds nothing for it,
  // and no client was asked anything. What the registry recorded of the adapter ("ready") changes none of that.
  const dormant = await again.owner({ action: "view", run });
  assert.deepEqual(
    dormant.grants.map((g) => [g.id, g.active, g.expires]),
    [[grant, false, end]],
  );
  assert.deepEqual(
    dormant.adapters.map((a) => a.startup),
    ["ready", "ready"],
  );
  assert.equal(dormant.requests.find((r) => r.id === first.id)?.state, "waiting");
  // A caller that may not act is refused as before, and the client is asked nothing for it.
  assert.equal((await act({ action: "list" }, s.caller("existing"))).ok, false);
  assert.equal((await act({ action: "create", grant, provider: "sample", model: "permitted" }, s.caller("existing"))).ok, false);
  assert.deepEqual([s.status.reads, s.noted("worker-grant-resumed")], [reads, []]);

  // The leader's next call: one comparison, and then the grant as it was, with the end the owner gave it.
  const list = await act({ action: "list" });
  assert.deepEqual([list.ok, list.grant, list.expires], [true, grant, end]);
  assert.deepEqual(list.choices, [{ ...PERMITTED, available: true }]);
  assert.deepEqual(list.limits, { simultaneous: 2, total: 3, open: 1, started: 1 });
  // The worker that was created before the restart and still waits is the blank one it was, and is listed again.
  assert.deepEqual(list.workers, ["sample:existing", "sample:fresh"]);
  assert.equal(s.status.reads, reads + 1);
  assert.deepEqual(s.noted("worker-grant-resumed"), [{ actor: "engine", grant, task: s.scope.task, active: [PERMITTED], inactive: [], reuse: 1 }]);
  assert.equal((await again.owner({ action: "view", run })).grants[0].active, true);

  // The same request again is its receipt, and nothing is launched for it a second time.
  const replay = await start(grant, { request: "one" });
  assert.deepEqual([replay.id, replay.state, s.status.launches], [first.id, "waiting", 1]);
  // Neither count began again: one place of two was taken before the restart.
  s.status.open = async () => "second";
  assert.equal((await start(grant)).state, "waiting");
  assert.equal((await start(grant)).code, "worker-limit");
  assert.deepEqual((await act({ action: "list" })).limits, { simultaneous: 2, total: 3, open: 2, started: 2 });
  assert.deepEqual([s.status.launches, s.status.reads, expires()], [2, reads + 1, end]);
  assert.equal((await act({ action: "assign", grant, worker: "sample:fresh" })).state, "assigned");
});

test("after a restart a choice that is no longer what the owner reviewed is retired, and the old installation coming back doesn't bring it back", async () => {
  for (const change of ["upgrade", "unnamed", "settings", "model", "contract", "confirmation"] as const) {
    const s = await setup();
    const run = s.scope.run;
    const grant = await s.grant();
    const adapter = s.integrations.get("sample")!.workbench!.nativeStart!;
    const offered = s.status.models;
    const changes: Record<typeof change, () => () => void> = {
      upgrade: () => {
        s.status.installation = "build-2";
        return () => void (s.status.installation = "build-1");
      },
      unnamed: () => {
        s.status.installation = undefined;
        return () => void (s.status.installation = "build-1");
      },
      settings: () => {
        s.status.retained = "looser";
        return () => void (s.status.retained = "owner-reviewed");
      },
      model: () => {
        s.status.models = [{ id: "newer", name: "Newer" }];
        return () => void (s.status.models = offered);
      },
      contract: () => {
        adapter.blankWorker = undefined;
        return () => void (adapter.blankWorker = true);
      },
      // The same installation and settings, and the adapter now confirms the model only after a first turn.
      confirmation: () => {
        adapter.modelUnverified = true;
        return () => void (adapter.modelUnverified = undefined);
      },
    };
    const undo = changes[change]();
    const gone = [{ ...PERMITTED, available: false, reason: "inactive" }];
    let again = s.make();
    // The grant itself goes on with what it has left: the session the owner listed.
    const list = await s.acting(again)({ action: "list" });
    assert.deepEqual([list.ok, list.workers, list.choices], [true, ["sample:existing"], gone], change);
    assert.equal((await s.starting(again)(grant)).code, "choice-unavailable", change);
    assert.deepEqual((await again.owner({ action: "view", run })).grants[0].retired, [{ ...PERMITTED, reason: "changed" }], change);
    assert.deepEqual(
      s.noted("worker-grant-resumed").map((e) => [e.actor, e.active, e.inactive]),
      [["engine", [], [{ ...PERMITTED, reason: "changed" }]]],
      change,
    );
    // Everything is as the owner reviewed it again, and the engine starts again: retired is retired.
    undo();
    again = s.make();
    const reads = s.status.reads;
    assert.deepEqual((await s.acting(again)({ action: "list" })).choices, gone, change);
    assert.equal((await s.starting(again)(grant)).code, "choice-unavailable", change);
    assert.deepEqual([s.status.launches, s.status.reads], [0, reads], change);
    // The owner's own review brings it back, as a new grant.
    await again.owner({ action: "revoke", grant, run });
    assert.equal((await s.start(await s.grant())).state, "waiting", change);
  }
});

test("a provider that can't be asked after a restart is asked again later, and the leader creates on another approved choice meanwhile", async () => {
  const s = await setup();
  const grant = await s.grant({ choices: [await s.choice(), await s.choice("steady", "spare")], simultaneous: 2, total: 4 });
  s.status.spare.available = false;
  const again = s.make();
  const [act, start] = [s.acting(again), s.starting(again)];
  assert.deepEqual((await act({ action: "list" })).choices, [
    { ...PERMITTED, available: true },
    { ...STEADY, available: false, reason: "inactive" },
  ]);
  // Refused, with nothing taken from either bound, and nothing started in its place.
  assert.equal((await start(grant, { provider: "spare", model: "steady" })).code, "choice-unavailable");
  assert.deepEqual((await act({ action: "list" })).limits, { simultaneous: 2, total: 4, open: 0, started: 0 });
  assert.deepEqual([s.status.launches, s.status.spare.launches], [0, 0]);
  // The leader names the other approved choice itself.
  assert.equal((await start(grant)).state, "waiting");
  // The provider is back. It is asked again a minute later at the earliest, and what already passed isn't asked again.
  s.status.spare.available = true;
  const reads = [s.status.reads, s.status.spare.reads];
  assert.equal((await act({ action: "list" })).choices![1].available, false);
  assert.deepEqual([s.status.reads, s.status.spare.reads], reads);
  s.status.now += 61_000;
  assert.deepEqual((await act({ action: "list" })).choices![1], { ...STEADY, available: true });
  assert.deepEqual([s.status.reads, s.status.spare.reads], [reads[0], reads[1] + 1]);
  assert.equal((await start(grant, { provider: "spare", model: "steady" })).state, "waiting");
  assert.deepEqual([s.status.launches, s.status.spare.launches], [1, 1]);
  assert.deepEqual((await again.owner({ action: "view", run: s.scope.run })).grants[0].retired, []);
});

test("a leader is told which approved choices can start now, and a refused one takes nothing from either bound", async () => {
  const s = await setup();
  const grant = await s.grant({ choices: [await s.choice(), await s.choice("steady", "spare")], simultaneous: 1, total: 1 });
  s.status.spare.available = false;
  assert.deepEqual((await s.act({ action: "list" })).choices, [
    { ...PERMITTED, available: true },
    { ...STEADY, available: false, reason: "unavailable" },
  ]);
  const refused = await s.start(grant, { provider: "spare", model: "steady" });
  assert.deepEqual([refused.ok, refused.code], [false, "choice-unavailable"]);
  // The engine puts nothing in its place, and a pair the owner never approved is no choice.
  assert.deepEqual([s.status.launches, s.status.spare.launches], [0, 0]);
  assert.equal((await s.start(grant, { provider: "spare", model: "permitted" })).code, "model-not-permitted");
  // The one place there is was still free for the alternative the leader names.
  assert.equal((await s.start(grant)).state, "waiting");
  assert.deepEqual((await s.act({ action: "list" })).limits, { simultaneous: 1, total: 1, open: 1, started: 1 });
  s.status.spare.available = true;
  assert.equal((await s.start(grant, { provider: "spare", model: "steady" })).code, "worker-limit");
});

test("a restart revives nothing: a revoked, expired, withdrawn or stopped grant stays so, and one from before its choices were written down is revoked", async () => {
  for (const ended of ["revoked", "expired", "policy", "unwritten", "stopped"] as const) {
    const s = await setup();
    const run = s.scope.run;
    if (ended === "policy") {
      s.status.window = s.status.now + 3 * 3_600_000;
      s.db
        .prepare("INSERT INTO team_autonomy(run, revision, written_at, until, grace_ms, acts_max) VALUES (?, 1, ?, ?, 600000, 40)")
        .run(run, s.status.now, s.status.window);
    }
    const grant = await s.grant(ended === "policy" ? { minutes: 120 } : {});
    const created = await s.start(grant);
    assert.equal(created.state, "waiting", ended);
    const reads = s.status.reads;
    // While the engine is stopped, or right before it stops.
    if (ended === "revoked") await s.workers.owner({ action: "revoke", grant, run });
    if (ended === "expired") s.status.now += 11 * 60_000;
    if (ended === "policy") s.db.prepare("UPDATE team_autonomy SET withdrawn_at = ? WHERE run = ?").run(s.status.now, run);
    if (ended === "unwritten") s.db.prepare("UPDATE team_worker_grants SET pins='[]' WHERE id=?").run(grant);
    if (ended === "stopped") s.runs.stop(run);
    const again = s.make();
    const list = await s.acting(again)({ action: "list" });
    assert.deepEqual([list.ok, list.mode], ended === "stopped" ? [false, undefined] : [true, "owner"], ended);
    assert.equal((await s.starting(again)(grant)).ok, false, ended);
    assert.equal((await s.acting(again)({ action: "assign", grant, worker: "sample:fresh" })).ok, false, ended);
    assert.notEqual(s.db.prepare("SELECT revoked FROM team_worker_grants WHERE id=?").get(grant)?.revoked, null, ended);
    // The worker it had created holds its place until the owner has looked, as when a grant ends at any other time.
    assert.equal(s.db.prepare("SELECT state FROM team_worker_requests WHERE id=?").get(created.id)?.state, "quarantined", ended);
    assert.deepEqual([s.status.launches, s.status.reads, s.noted("worker-grant-resumed")], [1, reads, []], ended);
  }
});

test("a restart in the middle of a start launches nothing again: the start holds its place, and the same request gets its receipt", async () => {
  const s = await setup();
  const grant = await s.grant();
  const started = Promise.withResolvers<void>();
  const launched = Promise.withResolvers<string>();
  s.status.open = () => {
    started.resolve();
    return launched.promise;
  };
  const pending = s.start(grant, { request: "one" });
  await started.promise;
  const again = s.make();
  const [act, start] = [s.acting(again), s.starting(again)];
  const [request] = (await again.owner({ action: "view", run: s.scope.run })).requests;
  assert.equal(request.state, "quarantined");
  const replay = await start(grant, { request: "one" });
  assert.deepEqual([replay.id, replay.state], [request.id, "quarantined"]);
  // It may have reached the client, so it counts against both bounds until the owner releases it.
  assert.deepEqual((await act({ action: "list" })).limits, { simultaneous: 1, total: 2, open: 1, started: 1 });
  assert.equal((await start(grant)).code, "worker-limit");
  launched.resolve("late");
  assert.equal((await pending).state, "quarantined");
  assert.equal((await act({ action: "assign", grant, worker: "sample:late" })).ok, false);
  assert.equal(s.status.launches, 1);
});

test("a grant revoked while its choices are compared gets nothing, and two calls at once make one comparison", async () => {
  for (const revoked of [true, false]) {
    const s = await setup();
    const grant = await s.grant();
    const again = s.make();
    const asked = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    s.status.during.models = () => {
      asked.resolve();
      return go.promise;
    };
    const reads = s.status.reads;
    const calls = [s.acting(again)({ action: "list" }), s.acting(again)({ action: "list" })];
    await asked.promise;
    if (revoked) await again.owner({ action: "revoke", grant, run: s.scope.run });
    go.resolve();
    const answers = await Promise.all(calls);
    assert.equal(s.status.reads, reads + 1);
    if (!revoked) {
      assert.deepEqual(
        answers.map((a) => [a.grant, a.choices?.[0].available]),
        [
          [grant, true],
          [grant, true],
        ],
      );
      assert.equal(s.noted("worker-grant-resumed").length, 1);
      continue;
    }
    assert.deepEqual(
      answers.map((a) => [a.ok, a.mode]),
      [
        [true, "owner"],
        [true, "owner"],
      ],
    );
    assert.deepEqual(s.noted("worker-grant-resumed"), []);
    assert.equal((await s.starting(again)(grant)).ok, false);
    assert.equal(s.status.launches, 0);
  }
});

test("what is written down to compare with approves nothing and reaches nobody: no choice the grant doesn't name, no agent and no page", async () => {
  const s = await setup();
  s.status.models = [...s.status.models, { id: "second", name: "Second" }];
  const grant = await s.grant();
  // A record that names a model the owner never approved for this grant, as if the ledger had been written to.
  const pins = JSON.parse(String(s.db.prepare("SELECT pins FROM team_worker_grants WHERE id=?").get(grant)?.pins));
  assert.deepEqual(pins, [{ ...PERMITTED, identity: "scope-proof", installation: "build-1", retained: "owner-reviewed" }]);
  s.db.prepare("UPDATE team_worker_grants SET pins=? WHERE id=?").run(JSON.stringify([...pins, { ...pins[0], model: "second" }]), grant);
  const again = s.make();
  const list = await s.acting(again)({ action: "list" });
  assert.deepEqual(list.choices, [{ ...PERMITTED, available: true }]);
  assert.equal((await s.starting(again)(grant, { model: "second" })).code, "model-not-permitted");
  assert.equal(s.status.launches, 0);
  assert.doesNotMatch(JSON.stringify([list, await again.owner({ action: "view", run: s.scope.run })]), /build-1|owner-reviewed|scope-proof/);
});

test("the leader raises and lowers its number of workers inside the grants' bounds, across the run's tasks and a restart, and never beyond them", async () => {
  const s = await setup(false, ["second"]);
  const other = { task: "second", revision: s.ws.task("second")!.revision };
  const bounds = { simultaneous: 2, total: 3 };
  const a = await s.grant(bounds);
  const b = await s.grant(bounds, "second");
  const named = (name: string) => {
    s.status.open = async () => name;
  };
  const create = (to = s.act, grant = b) => to({ action: "create", grant, provider: "sample", model: "permitted", ...(grant === b && other) });
  const first = await s.start(a);
  named("two");
  const second = await create();
  assert.deepEqual([first.state, second.state], ["waiting", "waiting"]);
  // Two at once is the bound, whichever task's grant is asked: the count is the run's.
  assert.deepEqual((await s.act({ action: "list" })).limits, { ...bounds, open: 2, started: 2 });
  assert.deepEqual((await s.act({ action: "list", ...other })).limits, { ...bounds, open: 2, started: 2 });
  assert.equal((await s.start(a)).code, "worker-limit");
  assert.equal((await create()).code, "worker-limit");
  // Lowered by the leader's own retirement of a worker it created, and still so after a restart.
  assert.equal((await s.act({ action: "retire", grant: a, creation: first.id })).state, "released");
  const again = s.make();
  const act = s.acting(again);
  assert.deepEqual((await act({ action: "list", ...other })).limits, { ...bounds, open: 1, started: 2 });
  // Raised again, to the last start the owner allowed in all.
  named("three");
  assert.equal((await create(act)).state, "waiting");
  assert.equal((await act({ action: "retire", grant: b, creation: second.id, ...other })).state, "released");
  assert.deepEqual((await act({ action: "list" })).limits, { ...bounds, open: 1, started: 3 });
  assert.equal((await create(act, a)).code, "worker-limit");
  assert.equal((await create(act)).code, "worker-limit");
  assert.equal(s.status.launches, 3);
  // No call of a leader's carries a bound, and the owner's own stay inside the fixed ones.
  assert.equal(command.safeParse({ ...s.scope, action: "list", simultaneous: 4 }).success, false);
  assert.equal(command.safeParse({ ...s.scope, action: "create", total: 12 }).success, false);
  assert.equal(
    ownerCommand({ action: "grant", ...s.scope, binding: "b", replace: null, reuse: [], choices: [], minutes: 5, simultaneous: 5, total: 5 }),
    undefined,
  );
});

test("the owner's acceptance of an unconfirmed model is taken for one run, covers the choices it names, counts as it stands at each creation and creates nothing", async () => {
  const s = await setup();
  s.integrations.get("sample")!.workbench!.nativeStart!.modelUnverified = true;
  s.status.models = [...s.status.models, { id: "second", name: "Second" }];
  const run = s.scope.run;
  const accept = (choices = [PERMITTED], to = run) => s.workers.owner({ action: "accept-models", run: to, choices });
  // The owner's route takes the two acts as they are, for named choices, and nothing else with them.
  assert.ok(ownerCommand({ action: "accept-models", run, choices: [PERMITTED] }));
  assert.ok(ownerCommand({ action: "withdraw-models", run, choices: [PERMITTED] }));
  assert.equal(ownerCommand({ action: "accept-models", run, choices: [] }), undefined);
  assert.equal(ownerCommand({ action: "accept-models", run, choices: [{ ...PERMITTED, token: "t" }] }), undefined);
  assert.equal(command.safeParse({ ...s.scope, action: "accept-models" }).success, false);
  // Without it, as before: the engine never assumes it.
  await assert.rejects(s.grant(), LaunchRefusal);
  // There is nothing to accept for an adapter that confirms its model, nor for a run that isn't there.
  await assert.rejects(accept([STEADY]));
  await assert.rejects(accept([PERMITTED], "another-run"));
  // What was accepted for another run covers nothing here.
  s.db
    .prepare("INSERT INTO team_run_events(run, action, actor, detail, at) VALUES ('another-run', 'worker-model-accept', 'owner', ?, 1)")
    .run(JSON.stringify({ provider: "sample", model: "permitted" }));
  await assert.rejects(s.grant(), LaunchRefusal);

  assert.deepEqual((await accept()).accepted, [PERMITTED]);
  await accept();
  assert.deepEqual(s.noted("worker-model-accept"), [{ actor: "owner", provider: "sample", model: "permitted" }]);
  // It is no grant: nothing is delegated by it and nothing can be created.
  assert.deepEqual((await s.view()).grants, []);
  assert.equal((await s.start("none")).ok, false);
  // Another model of the same adapter isn't covered by it.
  await assert.rejects(s.grant({ choices: [await s.choice("second")] }), LaunchRefusal);
  const grant = await s.grant({ simultaneous: 3, total: 6 });
  assert.equal((await s.start(grant)).state, "waiting");

  // Withdrawn: the grant stands, and nothing more is created on that choice from the next call on.
  assert.deepEqual((await s.workers.owner({ action: "withdraw-models", run, choices: [PERMITTED] })).accepted, []);
  assert.deepEqual((await s.act({ action: "list" })).choices, [{ ...PERMITTED, available: false, reason: "not-accepted" }]);
  assert.equal((await s.start(grant)).code, "model-not-accepted");
  assert.equal(s.status.launches, 1);
  // The same through a restart: the choice waits, and is taken up once the owner accepts it again.
  const again = s.make();
  assert.equal((await s.starting(again)(grant)).code, "choice-unavailable");
  assert.deepEqual((await again.owner({ action: "accept-models", run, choices: [PERMITTED] })).accepted, [PERMITTED]);
  s.status.now += 61_000;
  s.status.open = async () => "two";
  assert.equal((await s.starting(again)(grant)).state, "waiting");
  assert.deepEqual((await again.owner({ action: "view", run })).grants[0].retired, []);

  // The owner's tick on one choice of one grant still stands by itself, also through a restart, with nothing accepted for the run.
  const t = await setup();
  t.integrations.get("sample")!.workbench!.nativeStart!.modelUnverified = true;
  const ticked = await t.grant({ choices: [await t.choice("permitted", "sample", { unverifiedModel: true })] });
  assert.equal((await t.start(ticked)).state, "waiting");
  assert.deepEqual((await t.view()).accepted, []);
  assert.deepEqual((await t.acting(t.make())({ action: "list" })).choices, [{ ...PERMITTED, available: true }]);
});

test("the model a created worker ran is read from its records once, and after a difference nothing more is created or offered on that choice in that run", async () => {
  const s = await setup();
  const adapter = s.integrations.get("sample")!.workbench!.nativeStart!;
  adapter.modelUnverified = true;
  // The adapter's own way of telling: the client's records name a longer id than the choice.
  adapter.sameModel = (chosen, reported) => reported.split("-").includes(chosen);
  s.status.models = [...s.status.models, { id: "second", name: "Second" }];
  const run = s.scope.run;
  const SECOND = { id: "sample", model: "second" };
  // What another run's worker ran holds nothing here.
  s.db
    .prepare("INSERT INTO team_run_events(run, action, actor, detail, at) VALUES ('another-run', 'worker-model', 'engine', ?, 1)")
    .run(JSON.stringify({ creation: "x", provider: "sample", model: "permitted", ran: "y", same: 0 }));
  await s.workers.owner({ action: "accept-models", run, choices: [PERMITTED, SECOND] });
  const grant = await s.grant({ choices: [await s.choice(), await s.choice("second")], simultaneous: 4, total: 8 });
  let at = s.status.now;
  const ran = (session: string, model: string) =>
    s.db
      .prepare(
        "INSERT INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write) VALUES (?, ?, 'sample', ?, ?, 0, 0, 0, 0, 0)",
      )
      .run(`${session}:${++at}`, session, model, at);
  const worker = async (name: string, extra: Partial<SessionAction> = {}) => {
    s.status.open = async () => name;
    const made = await s.start(grant, extra);
    assert.equal(made.state, "waiting", name);
    return made;
  };
  const first = await worker("fresh");
  // No turn yet, and then a record that names no model: nothing is read, and nothing is held.
  assert.deepEqual((await s.view()).models, []);
  ran("sample:fresh", "Unknown");
  assert.deepEqual((await s.view()).models, []);
  // The first model its records name is the one compared, once. A later change in that conversation isn't followed.
  ran("sample:fresh", "vendor-permitted-2");
  ran("sample:fresh", "vendor-other-1");
  await s.act({ action: "list" });
  await s.act({ action: "list" });
  assert.deepEqual((await s.view()).models, [{ creation: first.id, ...PERMITTED, ran: "vendor-permitted-2", same: true }]);

  const second = await worker("two");
  const third = await worker("three");
  ran("sample:two", "vendor-other-1");
  const list = await s.act({ action: "list" });
  assert.deepEqual(s.noted("worker-model").at(-1), {
    actor: "engine",
    creation: second.id,
    provider: "sample",
    model: "permitted",
    ran: "vendor-other-1",
    same: 0,
  });
  assert.deepEqual(list.choices, [
    { ...PERMITTED, available: false, reason: "model-differs" },
    { ...SECOND, available: true },
  ]);
  // A worker that waits on that choice is offered nothing, and no further one is created on it.
  assert.ok(!list.workers!.includes("sample:three"));
  assert.equal((await s.act({ action: "assign", grant, worker: "sample:three" })).code, "model-differs");
  const launches = s.status.launches;
  assert.equal((await s.start(grant)).code, "model-differs");
  // Storage refuses the same, whatever statement asks.
  s.db
    .prepare(`INSERT INTO team_worker_requests(id,caller,request,transport,payload,run,task,revision,leader,permission,action,state,created,updated)
      SELECT 'direct',caller,'direct','direct',payload,run,task,revision,leader,permission,'create','reserved',created,updated FROM team_worker_requests WHERE id=?`)
    .run(third.id);
  assert.throws(() => s.db.prepare("UPDATE team_worker_requests SET state='opening' WHERE id='direct'").run(), /another model/);
  // The owner's acceptance of it for this run counts for nothing any more, and can't be given again.
  assert.deepEqual((await s.view()).accepted, [SECOND]);
  await assert.rejects(s.workers.owner({ action: "accept-models", run, choices: [PERMITTED] }), { code: "model-differs" });
  // The leader goes on with the other approved choice.
  await worker("four", { model: "second" });
  assert.equal(s.status.launches, launches + 1);
  // It holds through a restart, and against a new grant for that choice.
  const again = s.make();
  assert.equal((await s.starting(again)(grant)).code, "model-differs");
  await again.owner({ action: "revoke", grant, run });
  await assert.rejects(s.grant(), { code: "model-differs" });
  assert.equal(s.status.launches, launches + 1);

  // An adapter that confirms its model before a turn has nothing read.
  const plain = await setup();
  const made = await plain.start(await plain.grant());
  assert.equal(made.state, "waiting");
  plain.db
    .prepare(
      "INSERT INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write) VALUES ('k', 'sample:fresh', 'sample', 'anything', 1, 0, 0, 0, 0, 0)",
    )
    .run();
  await plain.act({ action: "list" });
  assert.deepEqual([(await plain.view()).models, plain.noted("worker-model")], [[], []]);
});

test("a model record that comes while a client is awaited counts in the step that follows: nothing more is created or offered on that choice, and the difference is on record", async () => {
  const fixture = async () => {
    const s = await setup();
    s.integrations.get("sample")!.workbench!.nativeStart!.modelUnverified = true;
    await s.workers.owner({ action: "accept-models", run: s.scope.run, choices: [PERMITTED] });
    const grant = await s.grant({ simultaneous: 4, total: 5 });
    const worker = async (name: string) => {
      s.status.open = async () => name;
      const made = await s.start(grant);
      assert.equal(made.state, "waiting", name);
      return made;
    };
    /** The first worker's records name another model than the one approved. */
    const ran = () =>
      s.db
        .prepare(
          "INSERT INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write) VALUES ('k', 'sample:fresh', 'sample', 'other', ?, 0, 0, 0, 0, 0)",
        )
        .run(s.status.now + 1);
    const first = await worker("fresh");
    const differences = () => s.noted("worker-model").map((n) => [n.creation, n.same]);
    return { s, grant, worker, ran, first, differences };
  };

  // While a second creation waits for the client's sessions to be listed: the record is there before anything opens.
  const creating = await fixture();
  creating.s.status.open = async () => "two";
  creating.s.status.during.list = () => {
    creating.s.status.during.list = undefined;
    creating.ran();
  };
  const refused = await creating.s.start(creating.grant);
  assert.equal(refused.code, "model-differs", JSON.stringify(refused));
  assert.equal(creating.s.status.launches, 1, "no second client was started");
  assert.deepEqual(creating.differences(), [[creating.first.id, 0]], "the difference is on record though the act was refused");

  // While a second blank worker is asked whether it is ready, on the way to an offer.
  const offering = await fixture();
  await offering.worker("two");
  offering.s.status.adapter.ready = async (id) => {
    if (id === "two") offering.ran();
    return true;
  };
  const offer = await offering.s.act({ action: "assign", grant: offering.grant, worker: "sample:two" });
  assert.equal(offer.code, "model-differs", JSON.stringify(offer));
  assert.equal(offering.s.db.prepare("SELECT 1 FROM work_offers WHERE session='sample:two'").get(), undefined, "no offer was made");
  assert.deepEqual(offering.differences(), [[offering.first.id, 0]]);

  // The same record before the act began is refused the same way, as it was.
  const before = await fixture();
  before.ran();
  before.s.status.open = async () => "two";
  assert.equal((await before.s.start(before.grant)).code, "model-differs");
  assert.equal(before.s.status.launches, 1);

  // While the owner's new delegation waits for the sessions to be listed: refused, and on record at once.
  const granting = await fixture();
  await granting.s.workers.owner({ action: "revoke", grant: granting.grant, run: granting.s.scope.run });
  granting.s.status.during.list = () => {
    granting.s.status.during.list = undefined;
    granting.ran();
  };
  await assert.rejects(granting.s.grant(), { code: "model-differs" });
  assert.equal(granting.s.status.during.list, undefined, "the record came during the wait");
  assert.deepEqual(granting.differences(), [[granting.first.id, 0]]);
});

// ---- Going back to a checkpoint, the owner's two acceptances, listed sessions only, and offers made before a restart ----

/** Puts a checkpoint back as src/deployment does, while nothing runs. Says where the ledger it left is. */
async function putBack(dir: string, checkpoint: string) {
  const ledger = join(dir, LEDGER);
  const now = join(dir, "now.db");
  await copyLedger(ledger, now);
  const work = join(dir, "work");
  mkdirSync(work);
  await restoredLedger(checkpoint, now, work, dir);
  for (const end of ["", "-wal", "-shm"]) rmSync(ledger + end, { force: true });
  renameSync(join(work, LEDGER), ledger);
  if (existsSync(join(work, KEPT))) renameSync(join(work, KEPT), join(dir, KEPT));
  const db = openDb(ledger);
  bringBack(db, dir);
  db.close();
  return ledger;
}

/** The same, and starts an engine on what that left. */
async function goBack(dir: string, checkpoint: string) {
  const s = await setup(false, [], await putBack(dir, checkpoint));
  // Team is paused after a restoration, until the owner goes on.
  s.runs.resumeAll();
  return s;
}

test("going back to a checkpoint is no restart: every delegation is over, and what was started under one still counts and is still answered", async (t) => {
  for (const given of ["before", "after"] as const) {
    const dir = tempDir(t, "ac-worker-restoration-");
    const ledger = join(dir, LEDGER);
    const s = await setup(false, [], ledger);
    const run = s.scope.run;
    const checkpoint = join(dir, "checkpoint.db");
    const bounds = { minutes: 60, simultaneous: 1, total: 1 };
    // The delegation is in the checkpoint, or was given after it. The worker was started after it either way.
    let grant = given === "before" ? await s.grant(bounds) : "";
    await copyLedger(ledger, checkpoint);
    if (given === "after") grant = await s.grant(bounds);
    const first = await s.start(grant, { request: "one" });
    assert.deepEqual([first.state, s.status.launches], ["waiting", 1], given);
    s.db.close();

    // Only stopped and started again, the engine takes the delegation up, with that start counted.
    const restarted = await setup(false, [], ledger);
    const taken = await restarted.act({ action: "list" });
    assert.deepEqual(
      [taken.grant, taken.limits, taken.choices],
      [grant, { simultaneous: 1, total: 1, open: 1, started: 1 }, [{ ...PERMITTED, available: true }]],
      given,
    );
    assert.equal(restarted.noted("worker-grant-resumed").length, 1, given);
    restarted.db.close();

    const r = await goBack(dir, checkpoint);
    // The delegation is on record and over, whether the checkpoint knew it or not, though its hour isn't.
    const was = r.db.prepare("SELECT revoked, expires FROM team_worker_grants WHERE id=?").get(grant) as { revoked: number | null; expires: number };
    assert.ok(was.revoked !== null && was.expires > r.status.now, given);
    assert.deepEqual((await r.view()).grants, [], given);
    // So is the start. It may be a session out there, so it holds its place until the owner has looked.
    assert.deepEqual(
      { ...r.db.prepare("SELECT state, session FROM team_worker_requests WHERE id=?").get(first.id) },
      { state: "quarantined", session: "sample:fresh" },
      given,
    );
    assert.deepEqual(
      r.db
        .prepare("SELECT state FROM team_worker_history WHERE request=? ORDER BY seq")
        .all(first.id)
        .map((h) => h.state),
      ["reserved", "opening", "waiting", "quarantined"],
      given,
    );
    // The engine that starts on it takes nothing up: nothing is compared, no client is asked, and nothing is created.
    const list = await r.act({ action: "list" });
    assert.deepEqual([list.ok, list.mode], [true, "owner"], given);
    assert.equal((await r.start(grant)).ok, false, given);
    assert.deepEqual([r.status.reads, r.noted("worker-grant-resumed").length], [0, 1], given + ": only the restart before it took it up");
    // The same request again is its receipt, and starts nothing.
    const replay = await r.start(grant, { request: "one" });
    assert.deepEqual([replay.id, replay.state, r.status.launches], [first.id, "quarantined", 0], given);

    // The owner delegates again, for one start in all as before. That one was used.
    r.status.open = async () => "second";
    const next = await r.grant(bounds);
    assert.notEqual(next, grant, given);
    assert.deepEqual((await r.act({ action: "list" })).limits, { simultaneous: 1, total: 1, open: 1, started: 1 }, given);
    assert.equal((await r.start(next)).code, "worker-limit", given);
    // Also once the owner has looked at the held start and released it: what was started stays started.
    await r.workers.owner({ action: "resolve", id: first.id, run });
    assert.deepEqual((await r.act({ action: "list" })).limits, { simultaneous: 1, total: 1, open: 0, started: 1 }, given);
    assert.equal((await r.start(next)).code, "worker-limit", given);
    assert.equal(r.status.launches, 0, given);
    // A delegation for two starts in all allows exactly one more.
    await r.workers.owner({ action: "revoke", grant: next, run });
    const wider = await r.grant({ ...bounds, total: 2 });
    assert.equal((await r.start(wider)).state, "waiting", given);
    assert.equal((await r.start(wider)).code, "worker-limit", given);
    assert.equal(r.status.launches, 1, given);
    r.db.close();
  }
});

test("going back to before a run began holds no place for it: what was started for a run that isn't there is released, and stays as its receipt", async (t) => {
  for (const acknowledged of [true, false]) {
    const how = acknowledged ? "a started session" : "a start whose answer never came";
    const dir = tempDir(t, "ac-worker-restoration-");
    const ledger = join(dir, LEDGER);
    // The checkpoint is of a ledger with nothing in it: the run, the delegation and the start all came after it.
    openDb(ledger).close();
    const checkpoint = join(dir, "checkpoint.db");
    await copyLedger(ledger, checkpoint);
    const s = await setup(false, [], ledger);
    const run = s.scope.run;
    const bounds = { minutes: 60, simultaneous: 1, total: 1 };
    const grant = await s.grant(bounds);
    if (acknowledged) assert.equal((await s.start(grant, { request: "one" })).state, "waiting", how);
    else {
      const asked = Promise.withResolvers<void>();
      s.status.open = () => {
        asked.resolve();
        return new Promise<string>(() => {});
      };
      void s.start(grant, { request: "one" });
      await asked.promise;
    }
    const first = s.db.prepare("SELECT id, state FROM team_worker_requests WHERE run=? AND action='create'").get(run) as { id: string; state: string };
    assert.equal(first.state, acknowledged ? "waiting" : "opening", how);
    assert.equal(openingWorkers(s.db), acknowledged ? 0 : 1, how);
    s.db.close();

    // Read from the ledger the restoration left. (This file's engine would make its one task again under the id the
    // kept history already has, which no real project does.)
    const db = openDb(await putBack(dir, checkpoint));
    assert.deepEqual(db.prepare("SELECT 1 FROM team_runs WHERE id=?").all(run), [], `${how}: the run it was for isn't there`);
    // The delegation is over and on record, and so is the request: released, with the session it had if it had one.
    assert.ok((db.prepare("SELECT revoked FROM team_worker_grants WHERE id=?").get(grant) as { revoked: number | null }).revoked !== null, how);
    assert.deepEqual(
      { ...db.prepare("SELECT state, session FROM team_worker_requests WHERE id=?").get(first.id) },
      { state: "released", session: acknowledged ? "sample:fresh" : null },
      how,
    );
    assert.deepEqual(
      db
        .prepare("SELECT state FROM team_worker_history WHERE request=? ORDER BY seq")
        .all(first.id)
        .map((h) => h.state),
      acknowledged ? ["reserved", "opening", "waiting", "quarantined", "released"] : ["reserved", "opening", "quarantined", "released"],
      how,
    );
    // No working-session place of the installation is taken by it, and its session is held by nothing.
    assert.equal(openingWorkers(db), 0, how);
    assert.deepEqual(db.prepare("SELECT 1 FROM team_worker_requests WHERE action='create' AND state<>'released'").all(), [], how);
    db.close();
  }
});

test("the owner's tick on one choice of one grant and the acceptance for the run are two things, and each check reads both for itself", async () => {
  const s = await setup(false, ["second"]);
  s.integrations.get("sample")!.workbench!.nativeStart!.modelUnverified = true;
  const run = s.scope.run;
  const other = { task: "second", revision: s.ws.task("second")!.revision };
  const bounds = { simultaneous: 4, total: 8 };
  const say = (action: "accept-models" | "withdraw-models", to = s.workers) => to.owner({ action, run, choices: [PERMITTED] });
  const named = (name: string) => {
    s.status.open = async () => name;
  };
  // Ticked for this choice of this grant, with nothing accepted for the run.
  const ticked = await s.grant({ ...bounds, choices: [await s.choice("permitted", "sample", { unverifiedModel: true })] });
  // That covers no other grant: the same choice for another task needs its own tick, or the run's acceptance.
  await assert.rejects(s.grant(bounds, "second"), LaunchRefusal);
  await say("accept-models");
  const plain = await s.grant(bounds, "second");
  const view = await s.view();
  assert.deepEqual(Object.fromEntries(view.grants.map((g) => [g.id, g.ticked])), { [ticked]: [PERMITTED], [plain]: [] });
  assert.deepEqual(view.accepted, [PERMITTED]);
  const create = (grant: string, to = s.act) => to({ action: "create", grant, provider: "sample", model: "permitted", ...(grant === plain && other) });
  const assign = (grant: string, worker: string, to = s.act) => to({ action: "assign", grant, worker, ...(grant === plain && other) });
  const lists = async (to = s.act) => [await to({ action: "list" }), await to({ action: "list", ...other })];
  named("a");
  assert.equal((await create(ticked)).state, "waiting");
  named("b");
  assert.equal((await create(plain)).state, "waiting");

  // The run's acceptance is withdrawn. Under the tick everything goes on. Under the run's acceptance nothing more is
  // created, and the worker that waits is offered nothing: its first task would be its first turn.
  await say("withdraw-models");
  let [first, second] = await lists();
  assert.deepEqual(first.choices, [{ ...PERMITTED, available: true }]);
  assert.deepEqual(second.choices, [{ ...PERMITTED, available: false, reason: "not-accepted" }]);
  assert.deepEqual([first.workers!.includes("sample:a"), second.workers!.includes("sample:b")], [true, false]);
  assert.equal((await create(plain)).code, "model-not-accepted");
  assert.equal((await assign(plain, "sample:b")).code, "model-not-accepted");
  named("c");
  assert.equal((await create(ticked)).state, "waiting");
  assert.equal((await assign(ticked, "sample:a")).state, "assigned");
  assert.equal(s.status.launches, 3);

  // Each check reads it for itself. Accepted again, and withdrawn while the offer is on its way: the step that makes
  // the offer refuses, though the one before it passed.
  await say("accept-models");
  const once = (then: () => void) => {
    const hook = () => {
      s.status.during.list = s.status.during.eligibility = undefined;
      then();
    };
    s.status.during.list = s.status.during.eligibility = hook;
  };
  once(() => void say("withdraw-models"));
  assert.equal((await assign(plain, "sample:b")).code, "model-not-accepted");
  assert.equal(s.status.during.list, undefined, "it was withdrawn on the way");
  assert.equal(s.db.prepare("SELECT 1 FROM work_offers WHERE session='sample:b'").get(), undefined);
  // And withdrawn while a creation waits for the sessions to be listed: the step that would open it refuses.
  await say("accept-models");
  named("d");
  once(() => void say("withdraw-models"));
  assert.equal((await create(plain)).code, "model-not-accepted");
  assert.equal(s.status.during.list, undefined, "it was withdrawn on the way");
  assert.equal(s.status.launches, 3);
  await say("accept-models");
  assert.equal((await assign(plain, "sample:b")).state, "assigned");
  await say("withdraw-models");

  // Through a restart the comparison reads each for itself too. Under the tick the choice is taken up. Under the
  // run's acceptance, which is withdrawn, it waits, and is taken up once the owner accepts it again.
  let again = s.make();
  [first, second] = await lists(s.acting(again));
  assert.deepEqual([first.choices, second.choices], [[{ ...PERMITTED, available: true }], [{ ...PERMITTED, available: false, reason: "inactive" }]]);
  await say("accept-models", again);
  s.status.now += 61_000;
  assert.deepEqual((await s.acting(again)({ action: "list", ...other })).choices, [{ ...PERMITTED, available: true }]);
  // Withdrawn while the client is asked: what was read before that wait holds nothing after it, and the tick does.
  again = s.make();
  const engine = again;
  s.status.during.models = async () => {
    s.status.during.models = undefined;
    await say("withdraw-models", engine);
  };
  assert.deepEqual((await s.acting(again)({ action: "list", ...other })).choices, [{ ...PERMITTED, available: false, reason: "inactive" }]);
  assert.deepEqual((await s.acting(again)({ action: "list" })).choices, [{ ...PERMITTED, available: true }]);
  assert.deepEqual((await again.owner({ action: "view", run })).grants.map((g) => g.retired).flat(), []);
  assert.equal(s.status.launches, 3);
});

test("a grant for listed sessions only has nothing to compare: after a restart it is taken up at the leader's call with no client asked, and creates nothing", async () => {
  const s = await setup();
  const { run, task } = s.scope;
  const grant = await s.grant({ choices: [] });
  assert.deepEqual(
    { ...s.db.prepare("SELECT choices, pins, reuse FROM team_worker_grants WHERE id=?").get(grant) },
    {
      choices: "[]",
      pins: "[]",
      reuse: '["sample:existing"]',
    },
  );
  const again = s.make();
  const act = s.acting(again);
  // It stands, with nothing held for it, and a caller that may not act takes nothing up.
  assert.deepEqual(
    (await again.owner({ action: "view", run })).grants.map((g) => [g.id, g.active]),
    [[grant, false]],
  );
  assert.equal((await act({ action: "list" }, s.caller("existing"))).ok, false);
  assert.deepEqual(s.noted("worker-grant-resumed"), []);
  // The leader's call takes it up: the grant and its scope are read as for any other, and no client is asked anything.
  const list = await act({ action: "list" });
  assert.deepEqual([list.grant, list.choices, list.workers, list.limits], [grant, [], ["sample:existing"], { simultaneous: 1, total: 2, open: 0, started: 0 }]);
  assert.deepEqual(s.noted("worker-grant-resumed"), [{ actor: "engine", grant, task, active: [], inactive: [], reuse: 1 }]);
  assert.deepEqual([s.status.reads, s.status.spare.reads], [0, 0]);
  assert.equal((await again.owner({ action: "view", run })).grants[0].active, true);
  // No worker is created under it, whatever is named.
  assert.equal((await s.starting(again)(grant)).code, "model-not-permitted");
  assert.equal((await s.starting(again)(grant, { provider: "spare", model: "steady" })).code, "model-not-permitted");
  assert.deepEqual([s.status.launches, s.status.spare.launches], [0, 0]);
  // A listed session is checked at each act, as it always was, and a session the owner didn't list is none of its workers.
  s.status.ready = false;
  assert.deepEqual((await act({ action: "list" })).workers, []);
  assert.equal((await act({ action: "assign", grant, worker: "sample:existing" })).ok, false);
  s.status.ready = true;
  assert.equal((await act({ action: "assign", grant, worker: "sample:old" })).ok, false);
  assert.equal((await act({ action: "assign", grant, worker: "sample:existing" })).state, "assigned");
  // It ends when the owner said, also while the engine is stopped.
  s.status.now += 11 * 60_000;
  const later = s.make();
  assert.deepEqual((await later.owner({ action: "view", run })).grants, []);
  assert.notEqual(s.db.prepare("SELECT revoked FROM team_worker_grants WHERE id=?").get(grant)?.revoked, null);
  assert.equal((await s.acting(later)({ action: "assign", grant, worker: "sample:existing" })).ok, false);
});

test("an offer made before a restart stands and ends with its grant in the ledger, whatever the engine holds for that grant", async () => {
  for (const then of ["dormant", "retired", "revoked", "expired"] as const) {
    const s = await setup();
    const { run, task } = s.scope;
    const grant = await s.grant();
    const created = await s.start(grant);
    const offered = await s.act({ action: "assign", grant, worker: "sample:fresh" });
    assert.equal(offered.state, "assigned", then);
    const offer = () => ({ ...s.db.prepare("SELECT state, reason FROM work_offers WHERE id=?").get(offered.offer!) });
    assert.equal(offer().state, "pending", then);
    if (then === "retired") s.status.installation = "build-2";
    if (then === "expired") s.status.now += 11 * 60_000;
    const again = s.make();
    if (then === "revoked") await again.owner({ action: "revoke", grant, run });
    // The choice the worker was created on is no longer what the owner reviewed, and is retired for the grant.
    if (then === "retired") assert.deepEqual((await s.acting(again)({ action: "list" })).choices, [{ ...PERMITTED, available: false, reason: "inactive" }]);
    const reads = s.status.reads;
    const claim = await s.claims.claimTask(s.caller("fresh"), { task, offer: offered.offer });
    if (then === "dormant" || then === "retired") {
      // The leader's act was finished before the restart, to a session that is there. Taking it up starts nothing and
      // asks no client: the offer's own rules decide, here that the owner is asked. Nothing is compared for it.
      assert.ok(claim.ok && claim.state === "pending-approval", then + JSON.stringify(claim));
      assert.deepEqual([s.status.reads, s.status.launches], [reads, 1], then);
      if (then === "dormant") assert.equal((await again.owner({ action: "view", run })).grants[0].active, false);
    } else {
      // The grant is over in the ledger, by the owner or by its time while the engine was stopped: so is the offer.
      assert.equal(claim.ok, false, then);
      assert.equal(offer().state, "ended", then);
      if (then === "revoked") assert.equal(offer().reason, "team-rules-ended");
      assert.equal(s.db.prepare("SELECT 1 FROM work_claims WHERE state='active'").get(), undefined, then);
    }
    // Its worker holds its place either way, until the leader retires it or the owner releases it.
    assert.equal(s.db.prepare("SELECT state FROM team_worker_requests WHERE id=?").get(created.id)?.state, "assigned", then);
    s.db.close();
  }
});

// ---- Headless sessions a leader manages, and the same reviewer session across rounds (docs/team-headless-sessions.md) ----

/** The first provider's choice as a leader is listed it once its adapter declares headless sessions. */
const HEADLESS = { ...PERMITTED, available: true, headless: true };
const stateOf = (s: Awaited<ReturnType<typeof setup>>, id: string) => s.db.prepare("SELECT state FROM team_worker_requests WHERE id=?").get(id)?.state;

test("a leader starts a headless session under its delegation by the same creation: one grant, both bounds, one receipt, and a worker like any other", async () => {
  const s = await setup();
  s.status.headless.declared = true;
  const grant = await s.grant();
  const [first, same] = await Promise.all([s.ask("start-session", grant, "one"), s.ask("start-session", grant, "one")]);
  assert.deepEqual([first.ok, first.state, same.id], [true, "waiting", first.id], JSON.stringify(first));
  assert.deepEqual([s.status.headless.opens, s.status.launches], [1, 1]);
  // The same request later is its receipt. The id used for anything else is refused, whichever tool asks.
  assert.deepEqual([(await s.ask("start-session", grant, "one")).id, s.status.launches], [first.id, 1]);
  assert.equal((await s.ask("start-session", grant, "one", { model: "other" })).code, "request-reused");
  assert.equal((await s.ask("resume-session", grant, "one", { creation: first.id })).code, "request-reused");
  assert.equal((await s.start(grant, { request: "one" })).code, "request-reused");
  assert.deepEqual([s.status.headless.opens, s.status.launches, s.status.headless.resumes], [1, 1, []]);

  // It is a creation of the grant: listed as one, counted against both bounds, and nothing more starts beyond them.
  const list = await s.act({ action: "list" });
  assert.deepEqual(list.choices, [HEADLESS]);
  assert.deepEqual(list.limits, { simultaneous: 1, total: 2, open: 1, started: 1 });
  assert.deepEqual(list.creations, [{ ok: true, id: first.id, state: "waiting", offer: null, worker: "sample:fresh", headless: true }]);
  const full = await s.ask("start-session", grant, "two");
  assert.deepEqual([full.ok, full.code], [false, "worker-limit"]);
  assert.match(full.refused ?? "", /limit is reached/);
  assert.equal((await s.start(grant)).code, "worker-limit");

  // A worker like any other: offered its task by the leader's ordinary assignment, and never that task's reviewer.
  assert.equal((await s.act({ action: "assign", grant, worker: "sample:fresh" })).state, "assigned");
  await s.apply({ kind: "grant", session: "sample:fresh", role: "reviewer" });
  assert.equal(s.claims.reviewerStop("sample:fresh", s.scope.task), "not-separate");
  assert.equal(s.runs.tasks(s.scope.run)[0].reviewer, null);
  assert.equal(s.runs.run(s.scope.run)?.turnsUsed, 0);
});

test("no headless session without the owner's delegation, after it was revoked or ran out, or on an adapter that declares none", async () => {
  const s = await setup();
  s.status.headless.declared = true;
  const none = await s.ask("start-session", "none", "a");
  assert.deepEqual([none.ok, none.code], [false, "grant-expired"]);

  // Two approved choices. The second provider's adapter declares no headless sessions: the request says so, nothing is
  // launched and nothing is counted. The same for the first once it stops declaring them.
  const grant = await s.grant({ choices: [await s.choice(), await s.choice("steady", "spare")], simultaneous: 2, total: 2 });
  const spare = await s.ask("start-session", grant, "b", { provider: "spare", model: "steady" });
  assert.deepEqual([spare.ok, spare.code], [false, "headless-unsupported"]);
  assert.match(spare.refused ?? "", /declares no headless sessions/);
  s.status.headless.declared = false;
  assert.equal((await s.ask("start-session", grant, "c")).code, "headless-unsupported");
  assert.deepEqual([s.status.launches, s.status.spare.launches, s.status.headless.opens], [0, 0, 0]);
  const list = await s.act({ action: "list" });
  assert.deepEqual(list.limits, { simultaneous: 2, total: 2, open: 0, started: 0 });
  assert.deepEqual(
    list.choices?.map((c) => [c.id, c.headless]),
    [
      ["sample", undefined],
      ["spare", undefined],
    ],
  );
  // A model the delegation doesn't name is refused as for any creation.
  s.status.headless.declared = true;
  assert.equal((await s.ask("start-session", grant, "d", { model: "other" })).code, "model-not-permitted");

  // The total is the run's: two starts, and no third of either kind.
  s.status.open = async () => "h1";
  assert.equal((await s.ask("start-session", grant, "e")).state, "waiting");
  s.status.open = async () => "h2";
  assert.equal((await s.ask("start-session", grant, "f")).state, "waiting");
  assert.equal((await s.ask("start-session", grant, "g")).code, "worker-limit");
  assert.equal(s.status.headless.opens, 2);

  // Revoked by the owner: nothing more under it, and what it started is held for the owner as any creation is.
  await s.workers.owner({ action: "revoke", grant, run: s.scope.run });
  assert.equal((await s.ask("start-session", grant, "h")).code, "grant-expired");
  assert.equal((await s.ask("resume-session", grant, "i", { creation: "any" })).code, "grant-expired");
  assert.equal((await s.ask("end-session", grant, "j", { creation: "any" })).code, "grant-expired");
  assert.equal(s.status.headless.opens, 2);

  // Past its time, with no pass in between.
  const t = await setup();
  t.status.headless.declared = true;
  const short = await t.grant();
  t.status.now += 11 * 60_000;
  assert.equal((await t.ask("start-session", short, "a")).code, "grant-expired");
  assert.deepEqual([t.status.launches, t.status.headless.opens], [0, 0]);
});

test("a leader takes its headless session up again: the same session, one more start against the total, one receipt, and never one that is gone or isn't its own", async () => {
  const s = await setup(false, ["second"]);
  s.status.headless.declared = true;
  const grant = await s.grant({ total: 4 });
  const made = await s.ask("start-session", grant, "start");
  assert.equal(made.state, "waiting");
  const resume = (request: string, extra: Parameters<typeof s.ask>[3] = {}, person?: AgentCaller) =>
    s.ask("resume-session", grant, request, { creation: made.id, ...extra }, person);

  // While the session is there, there is nothing to take up.
  s.status.unavailable = false;
  assert.equal((await resume("open")).code, "session-open");
  s.status.unavailable = true;

  // Its process exited. The same request twice is one resume, also when asked again later.
  const [again, same] = await Promise.all([resume("r1"), resume("r1")]);
  assert.deepEqual([again.ok, again.state, same.id, s.status.headless.resumes], [true, "resumed", again.id, ["fresh"]], JSON.stringify(again));
  assert.deepEqual([(await resume("r1")).state, s.status.headless.resumes.length], ["resumed", 1]);
  // Nothing new was made: one creation, one place, and one more start against the total.
  const list = await s.act({ action: "list" });
  assert.deepEqual(list.limits, { simultaneous: 1, total: 4, open: 1, started: 2 });
  assert.deepEqual(
    list.creations?.map((c) => [c.id, c.state, c.headless]),
    [[made.id, "waiting", true]],
  );
  assert.deepEqual([s.status.headless.opens, s.status.launches], [1, 1]);
  const row = s.db.prepare("SELECT action, session, permission FROM team_worker_requests WHERE id=?").get(again.id);
  assert.deepEqual({ ...row }, { action: "create", session: null, permission: grant });

  // Its client no longer has the conversation: refused by the adapter's own word, and nothing is counted for it.
  s.status.headless.kept.delete("fresh");
  const gone = await resume("gone");
  assert.deepEqual([gone.ok, gone.code], [false, "session-gone"]);
  s.status.headless.kept.add("fresh");
  // The adapter stopped declaring headless sessions.
  s.status.headless.declared = false;
  assert.equal((await resume("undeclared")).code, "headless-unsupported");
  s.status.headless.declared = true;
  assert.deepEqual([(await s.act({ action: "list" })).limits?.started, s.status.headless.resumes.length], [2, 1]);

  // Another task of the run, with its own delegation and an ordinary worker created under it.
  const other = await s.grant({ simultaneous: 2, total: 4 }, "second");
  s.status.open = async () => "plain";
  const plain = await s.act({ action: "create", grant: other, provider: "sample", model: "permitted", task: "second" });
  assert.equal(plain.state, "waiting", JSON.stringify(plain));
  // An ordinary worker is no headless session, and a session is taken up only under the grant that started it.
  assert.equal((await s.ask("resume-session", other, "plain", { creation: plain.id, task: "second" })).code, "not-headless");
  assert.equal((await s.ask("resume-session", other, "cross-1", { creation: made.id, task: "second" })).ok, false);
  assert.equal((await s.ask("resume-session", other, "cross-2", { creation: made.id })).code, "grant-expired");
  assert.equal((await s.ask("end-session", other, "cross-3", { creation: made.id, task: "second" })).ok, false);
  // A creation that never was, and a resume named as if it were one.
  assert.equal((await resume("unknown", { creation: "nothing" })).ok, false);
  assert.equal((await resume("nested", { creation: again.id })).ok, false);
  // A session that doesn't lead the run, and one below the trust a leader's act needs.
  assert.equal((await resume("stranger", {}, s.caller("existing"))).ok, false);
  const routed = s.caller();
  routed.principal.trust = "routing";
  assert.equal((await resume("routed", {}, routed)).ok, false);
  assert.equal(s.status.headless.resumes.length, 1);

  // A resume is a start: the total holds for it. Four were allowed: the start, r1, the other task's worker and one more.
  assert.equal((await resume("r2")).state, "resumed");
  const over = await resume("r3");
  assert.deepEqual([over.code, s.status.headless.resumes.length], ["worker-limit", 2]);
});

test("a session that no longer leads its run resumes and ends nothing, and what its delegation started is held for the owner", async () => {
  const s = await setup();
  s.status.headless.declared = true;
  const grant = await s.grant({ total: 4 });
  const made = await s.ask("start-session", grant, "start");
  assert.equal(made.state, "waiting");
  await s.apply({ kind: "remove", designation: s.scope.designation });
  assert.equal((await s.ask("resume-session", grant, "r", { creation: made.id })).ok, false);
  assert.equal((await s.ask("end-session", grant, "e", { creation: made.id })).ok, false);
  assert.equal((await s.ask("start-session", grant, "s")).ok, false);
  assert.deepEqual([s.status.headless.resumes, s.status.headless.ends, s.status.headless.opens], [[], [], 1]);
  assert.equal(stateOf(s, made.id), "quarantined");
});

test("a leader ends its headless session once it is idle and holds nothing: its place is free, its client is told, and it is never taken up again", async () => {
  const s = await setup();
  s.status.headless.declared = true;
  const grant = await s.grant({ total: 4 });
  const made = await s.ask("start-session", grant, "start");
  s.status.idle = false;
  assert.equal((await s.ask("end-session", grant, "busy", { creation: made.id })).code, "worker-busy");
  s.status.idle = true;
  // While it holds an offer it is not ended either.
  const offered = await s.act({ action: "assign", grant, worker: "sample:fresh" });
  assert.equal(offered.state, "assigned");
  assert.equal((await s.ask("end-session", grant, "held", { creation: made.id })).code, "worker-busy");
  await s.claims.ownerWithdraws(offered.offer);
  assert.deepEqual(s.status.headless.ends, []);

  const ended = await s.ask("end-session", grant, "end", { creation: made.id });
  assert.deepEqual([ended.ok, ended.state, s.status.headless.ends], [true, "released", ["sample:fresh".split(":")[1]]], JSON.stringify(ended));
  assert.deepEqual([(await s.ask("end-session", grant, "end", { creation: made.id })).id, s.status.headless.ends.length], [ended.id, 1]);
  assert.equal(stateOf(s, made.id), "released");
  assert.deepEqual((await s.act({ action: "list" })).limits, { simultaneous: 1, total: 4, open: 0, started: 1 });
  const after = await s.ask("resume-session", grant, "after", { creation: made.id });
  assert.deepEqual([after.code, s.status.headless.resumes], ["session-ended", []]);
  assert.match(after.refused ?? "", /not taken up again/);
  assert.equal((await s.ask("end-session", grant, "twice", { creation: made.id })).code, "session-ended");

  // An ordinary worker is ended by its own tool, not as a headless session.
  s.status.open = async () => "plain";
  const plain = await s.start(grant);
  assert.equal(plain.state, "waiting");
  assert.equal((await s.ask("end-session", grant, "plain", { creation: plain.id })).code, "not-headless");
  assert.equal(stateOf(s, plain.id), "waiting");
});

test("a restart between a headless request and its start cancels the reservation, and one in the middle of a start launches nothing again", async () => {
  // Reserved, and the engine stops before anything reached the client.
  const s = await setup(true);
  s.status.headless.declared = true;
  const grant = await s.grant();
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  s.status.during.unavailable = () => {
    waiting.resolve();
    return release.promise;
  };
  const asked = s.ask("start-session", grant, "one");
  await waiting.promise;
  const reserved = (await s.view()).requests[0];
  assert.deepEqual([reserved.state, reserved.headless], ["reserved", true]);
  s.make();
  assert.equal(stateOf(s, reserved.id), "cancelled");
  release.resolve();
  assert.equal((await asked).ok, false);
  assert.deepEqual([s.status.launches, s.status.headless.opens], [0, 0]);

  // On its way to the client when the engine stops: it holds its place until the owner has looked, the same request
  // is answered with its receipt, and no second client is started for it.
  const t = await setup();
  t.status.headless.declared = true;
  const second = await t.grant();
  const started = Promise.withResolvers<void>();
  const launched = Promise.withResolvers<string>();
  t.status.open = () => {
    started.resolve();
    return launched.promise;
  };
  const pending = t.ask("start-session", second, "one");
  await started.promise;
  const again = t.make();
  const replay = await t.asking(again)("start-session", second, "one");
  assert.deepEqual([replay.state, t.status.launches], ["quarantined", 1]);
  assert.deepEqual((await t.acting(again)({ action: "list" })).limits, { simultaneous: 1, total: 2, open: 1, started: 1 });
  assert.equal((await t.asking(again)("start-session", second, "two")).code, "worker-limit");
  launched.resolve("late");
  assert.equal((await pending).state, "quarantined");
  // Held as uncertain: not resumed, and not a worker to offer anything to.
  assert.equal((await t.asking(again)("resume-session", second, "three", { creation: replay.id })).code, "session-held");
  assert.equal((await t.acting(again)({ action: "assign", grant: second, worker: "sample:late" })).ok, false);
  assert.deepEqual([t.status.launches, t.status.headless.resumes], [1, []]);
});

test("a restart between a headless start and its first turn keeps the session its place: the delegation is compared again first, and nothing is started twice", async () => {
  const s = await setup();
  s.status.headless.declared = true;
  const grant = await s.grant({ total: 3 });
  const made = await s.ask("start-session", grant, "one");
  assert.equal(made.state, "waiting");
  const reads = s.status.reads;
  const again = s.make();
  const [act, ask] = [s.acting(again), s.asking(again)];
  // The restart took nothing up, and a caller that may not act has no client asked for it.
  assert.equal((await ask("resume-session", grant, "stranger", { creation: made.id }, s.caller("existing"))).ok, false);
  assert.deepEqual([s.status.reads, s.status.headless.resumes], [reads, []]);
  // The leader's own request: the grant's choice is compared once with what the owner reviewed, and then it is as it was.
  const replay = await ask("start-session", grant, "one");
  assert.deepEqual([replay.id, replay.state, s.status.launches, s.status.reads], [made.id, "waiting", 1, reads + 1]);
  const list = await act({ action: "list" });
  assert.deepEqual(list.choices, [HEADLESS]);
  assert.deepEqual(list.limits, { simultaneous: 1, total: 3, open: 1, started: 1 });
  assert.deepEqual(list.creations, [{ ok: true, id: made.id, state: "waiting", offer: null, worker: "sample:fresh", headless: true }]);
  // Its process didn't outlive the engine: taken up again under the same grant, and offered its first task.
  assert.equal((await ask("resume-session", grant, "r1", { creation: made.id })).state, "resumed");
  assert.equal((await act({ action: "assign", grant, worker: "sample:fresh" })).state, "assigned");
  assert.deepEqual([s.status.launches, s.status.headless.opens, s.status.headless.resumes], [1, 1, ["fresh"]]);

  // After a restart the installation is no longer what the owner reviewed: the choice is retired, and nothing is
  // started or taken up on it.
  const t = await setup();
  t.status.headless.declared = true;
  const other = await t.grant({ total: 3 });
  const before = await t.ask("start-session", other, "one");
  t.status.installation = "build-2";
  const changed = t.make();
  assert.equal((await t.asking(changed)("resume-session", other, "r1", { creation: before.id })).code, "choice-unavailable");
  assert.equal((await t.asking(changed)("start-session", other, "two")).code, "choice-unavailable");
  assert.deepEqual([t.status.launches, t.status.headless.resumes], [1, []]);
});

test("a restart in the middle of a resume starts nothing again: the resume is held for the owner, and its release is no resume", async () => {
  const s = await setup();
  s.status.headless.declared = true;
  const grant = await s.grant({ total: 4 });
  const made = await s.ask("start-session", grant, "start");
  const started = Promise.withResolvers<void>();
  const taken = Promise.withResolvers<void>();
  s.status.headless.resume = () => {
    started.resolve();
    return taken.promise;
  };
  const pending = s.ask("resume-session", grant, "r1", { creation: made.id });
  await started.promise;
  const again = s.make();
  const [act, ask] = [s.acting(again), s.asking(again)];
  const replay = await ask("resume-session", grant, "r1", { creation: made.id });
  assert.deepEqual([replay.state, s.status.headless.resumes], ["quarantined", ["fresh"]]);
  // It may have reached the client: it counts as a start and holds a place until the owner has looked.
  assert.deepEqual((await act({ action: "list" })).limits, { simultaneous: 1, total: 4, open: 2, started: 2 });
  taken.resolve();
  assert.equal((await pending).state, "quarantined");
  const seen = (await again.owner({ action: "view", run: s.scope.run })).requests.find((r) => r.id === replay.id);
  assert.deepEqual([seen?.action, seen?.state, seen?.resumes, seen?.by], ["create", "quarantined", made.id, "run-leader"]);
  await again.owner({ action: "resolve", run: s.scope.run, id: replay.id });
  assert.equal((await ask("resume-session", grant, "r1", { creation: made.id })).state, "released");
  assert.deepEqual((await act({ action: "list" })).limits, { simultaneous: 1, total: 4, open: 1, started: 2 });
  // The session itself kept its place, and a new request takes it up.
  s.status.headless.resume = async () => {};
  assert.equal((await ask("resume-session", grant, "r2", { creation: made.id })).state, "resumed");
  assert.deepEqual([s.status.headless.resumes, s.status.launches], [["fresh", "fresh"], 1]);
});

// One resume of a session at a time, by the ledger (review round 1): whichever request id asks, and whoever asks.

test("while a resume of a session is held as uncertain no other request starts its client again or ends it: only after the owner has looked", async () => {
  // As far as the test before goes: the engine stopped in the middle of a resume, and the owner hasn't looked yet.
  const s = await setup();
  s.status.headless.declared = true;
  const grant = await s.grant({ total: 4 });
  const made = await s.ask("start-session", grant, "start");
  const started = Promise.withResolvers<void>();
  const taken = Promise.withResolvers<void>();
  s.status.headless.resume = () => {
    started.resolve();
    return taken.promise;
  };
  const pending = s.ask("resume-session", grant, "r1", { creation: made.id });
  await started.promise;
  const again = s.make();
  const [act, ask] = [s.acting(again), s.asking(again)];
  const replay = await ask("resume-session", grant, "r1", { creation: made.id });
  assert.deepEqual([replay.state, s.status.headless.resumes], ["quarantined", ["fresh"]]);
  assert.deepEqual((await act({ action: "list" })).limits, { simultaneous: 1, total: 4, open: 2, started: 2 });
  taken.resolve();
  assert.equal((await pending).state, "quarantined");

  // A new request id, and a client that would answer at once: refused, with why. Its client isn't reached, nothing
  // more is counted, and the first is still the owner's to look at.
  s.status.headless.resume = async () => {};
  const second = await ask("resume-session", grant, "r2", { creation: made.id });
  assert.deepEqual([second.ok, second.code, s.status.headless.resumes], [false, "session-held", ["fresh"]], JSON.stringify(second));
  assert.match(second.refused ?? "", /until the owner has looked/);
  assert.deepEqual([(await ask("resume-session", grant, "r2", { creation: made.id })).ok, s.status.headless.resumes.length], [false, 1]);
  assert.deepEqual((await act({ action: "list" })).limits, { simultaneous: 1, total: 4, open: 2, started: 2 });
  assert.deepEqual([stateOf(s, replay.id), stateOf(s, made.id)], ["quarantined", "waiting"]);
  // Nor is the session ended from under it, by either tool: the owner couldn't tell any more what the attempt left.
  assert.equal((await ask("end-session", grant, "e1", { creation: made.id })).code, "session-held");
  assert.equal((await act({ action: "retire", grant, creation: made.id })).code, "session-held");
  assert.deepEqual([stateOf(s, made.id), s.status.headless.ends], ["waiting", []]);

  // The owner looked and released the attempt: a new request takes the session up, and a later one ends it.
  await again.owner({ action: "resolve", run: s.scope.run, id: replay.id });
  const third = await ask("resume-session", grant, "r3", { creation: made.id });
  assert.deepEqual([third.state, s.status.headless.resumes, s.status.launches], ["resumed", ["fresh", "fresh"], 1], JSON.stringify(third));
  assert.deepEqual((await act({ action: "list" })).limits, { simultaneous: 1, total: 4, open: 1, started: 3 });
  // What was refused meanwhile stays refused under its own id.
  assert.deepEqual([(await ask("resume-session", grant, "r2", { creation: made.id })).ok, s.status.headless.resumes.length], [false, 2]);
  assert.equal((await ask("end-session", grant, "e2", { creation: made.id })).state, "released");
  assert.deepEqual([stateOf(s, made.id), s.status.headless.ends], ["released", ["fresh"]]);
  assert.deepEqual((await act({ action: "list" })).limits, { simultaneous: 1, total: 4, open: 0, started: 3 });
});

test("while a resume is on its way to its client the session is not ended, released or taken up a second time, and the resume ends with its creation standing", async () => {
  const s = await setup();
  s.status.headless.declared = true;
  const grant = await s.grant({ total: 4 });
  const made = await s.ask("start-session", grant, "start");
  // Its client was reached for a resume, after the last check, and hasn't answered.
  const started = Promise.withResolvers<void>();
  const taken = Promise.withResolvers<void>();
  s.status.headless.resume = () => {
    started.resolve();
    return taken.promise;
  };
  const pending = s.ask("resume-session", grant, "r1", { creation: made.id });
  await started.promise;
  assert.deepEqual([s.status.idle, s.status.headless.resumes], [true, ["fresh"]]);

  // Idle, and holding no claim, offer or review: still not ended, by either tool, and its client isn't told to stop.
  const ended = await s.ask("end-session", grant, "e1", { creation: made.id });
  assert.deepEqual([ended.ok, ended.code, s.status.headless.ends], [false, "session-resuming", []], JSON.stringify(ended));
  assert.match(ended.refused ?? "", /being taken up/);
  assert.equal((await s.act({ action: "retire", grant, creation: made.id })).code, "session-resuming");
  // Nor released by the owner while that is under way: the owner's release is for what has stopped.
  await assert.rejects(s.workers.owner({ action: "resolve", run: s.scope.run, id: made.id }));
  // Nor taken up by a second request with an id of its own.
  const second = await s.ask("resume-session", grant, "r2", { creation: made.id });
  assert.deepEqual([second.ok, second.code, s.status.headless.resumes], [false, "session-resuming", ["fresh"]], JSON.stringify(second));
  assert.deepEqual([stateOf(s, made.id), s.status.headless.ends], ["waiting", []]);
  assert.deepEqual((await s.act({ action: "list" })).limits, { simultaneous: 1, total: 4, open: 2, started: 2 });

  // The client answers: the resume was made, and the creation it belongs to still stands and holds its place.
  taken.resolve();
  assert.equal((await pending).state, "resumed");
  assert.deepEqual([stateOf(s, made.id), s.status.headless.resumes], ["waiting", ["fresh"]]);
  assert.deepEqual((await s.act({ action: "list" })).limits, { simultaneous: 1, total: 4, open: 1, started: 2 });
  // Then it is ended as before, and a resume after that is refused.
  s.status.headless.resume = async () => {};
  const later = await s.ask("end-session", grant, "e2", { creation: made.id });
  assert.deepEqual([later.state, s.status.headless.ends, stateOf(s, made.id)], ["released", ["fresh"], "released"], JSON.stringify(later));
  assert.equal((await s.ask("resume-session", grant, "r3", { creation: made.id })).code, "session-ended");
  assert.deepEqual([s.status.headless.resumes, (await s.act({ action: "list" })).limits], [["fresh"], { simultaneous: 1, total: 4, open: 0, started: 2 }]);

  // The leader's cancel releases nothing: it holds the creation for the owner, also with a resume on its way. That
  // resume ends as made, and the creation keeps its place until the owner has looked.
  const t = await setup();
  t.status.headless.declared = true;
  const other = await t.grant({ total: 4 });
  const held = await t.ask("start-session", other, "start");
  const begun = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  t.status.headless.resume = () => {
    begun.resolve();
    return answered.promise;
  };
  const asked = t.ask("resume-session", other, "r1", { creation: held.id });
  await begun.promise;
  assert.equal((await t.act({ action: "cancel", grant: other, creation: held.id })).state, "cancelled");
  assert.equal(stateOf(t, held.id), "quarantined");
  answered.resolve();
  assert.equal((await asked).state, "resumed");
  assert.deepEqual((await t.act({ action: "list" })).limits, { simultaneous: 1, total: 4, open: 1, started: 2 });
  assert.equal((await t.ask("resume-session", other, "r2", { creation: held.id })).code, "session-held");
  assert.deepEqual([t.status.headless.resumes, t.status.headless.ends], [["fresh"], []]);
});

// A resume that was held as uncertain while its client was still being reached (review round 2): the ledger says
// `quarantined`, and the adapter's call hasn't come back. Until it has, nothing of that session is released.

/** A headless session whose resume `r1` reached its client after the last check and hasn't been answered: `taken` answers it. */
async function midResume() {
  const s = await setup();
  s.status.headless.declared = true;
  const grant = await s.grant({ total: 4 });
  const made = await s.ask("start-session", grant, "start");
  const started = Promise.withResolvers<void>();
  const taken = Promise.withResolvers<void>();
  s.status.headless.resume = () => {
    started.resolve();
    return taken.promise;
  };
  const pending = s.ask("resume-session", grant, "r1", { creation: made.id });
  await started.promise;
  const replay = await s.ask("resume-session", grant, "r1", { creation: made.id });
  assert.deepEqual([stateOf(s, replay.id), stateOf(s, made.id)], ["opening", "waiting"]);
  const release = (id: string) => s.workers.owner({ action: "resolve", run: s.scope.run, id });
  const held = () => s.db.prepare(`SELECT count(*) n FROM team_worker_requests WHERE state IN ('opening','waiting','assigned','quarantined')`).get()?.n;
  return { s, grant, made, replay, taken, pending, release, held };
}

test("a resume the leader cancelled while its client was being reached keeps the owner from releasing its session until the client has answered", async () => {
  const { s, grant, made, replay, taken, pending, release, held } = await midResume();
  // The leader's cancel of the resume itself holds it as uncertain. Its client is still being reached.
  assert.equal((await s.act({ action: "cancel", grant, creation: replay.id })).state, "cancelled");
  assert.equal(stateOf(s, replay.id), "quarantined");
  // The owner's release, of the session's creation and of the attempt, waits for the client's answer.
  await assert.rejects(release(made.id));
  await assert.rejects(release(replay.id));
  assert.deepEqual([stateOf(s, made.id), stateOf(s, replay.id)], ["waiting", "quarantined"]);
  // And the leader neither ends the session nor takes it up under another id.
  assert.equal((await s.ask("end-session", grant, "e1", { creation: made.id })).code, "session-held");
  assert.equal((await s.ask("resume-session", grant, "r2", { creation: made.id })).code, "session-held");
  assert.deepEqual([stateOf(s, made.id), s.status.headless.resumes, s.status.headless.ends], ["waiting", ["fresh"], []]);

  // The client answered. The attempt stays held: it was cancelled, so nobody says it was made.
  taken.resolve();
  assert.equal((await pending).state, "quarantined");
  assert.deepEqual([stateOf(s, made.id), stateOf(s, replay.id)], ["waiting", "quarantined"]);
  // Now the owner releases the attempt, a new request takes the session up, and the owner's release of the session
  // goes through as it did before.
  await release(replay.id);
  s.status.headless.resume = async () => {};
  assert.equal((await s.ask("resume-session", grant, "r3", { creation: made.id })).state, "resumed");
  await release(made.id);
  assert.deepEqual([stateOf(s, made.id), stateOf(s, replay.id), held()], ["released", "released", 0]);
  assert.deepEqual([s.status.headless.resumes, s.status.headless.ends], [["fresh", "fresh"], []]);
});

test("a resume whose delegation the owner revoked while its client was being reached keeps its session from being released until the client has answered", async () => {
  const { s, grant, made, replay, taken, pending, release, held } = await midResume();
  // Storage holds what the revoked delegation had under way: the session's creation and the resume on its way.
  await s.workers.owner({ action: "revoke", grant, run: s.scope.run });
  assert.deepEqual([stateOf(s, made.id), stateOf(s, replay.id)], ["quarantined", "quarantined"]);
  // Its client is still being reached: the owner releases neither yet.
  await assert.rejects(release(made.id));
  await assert.rejects(release(replay.id));
  assert.deepEqual([stateOf(s, made.id), stateOf(s, replay.id), held()], ["quarantined", "quarantined", 2]);

  // The client answered: the attempt stays held, and both are the owner's to release, the session first here.
  taken.resolve();
  assert.equal((await pending).state, "quarantined");
  await release(made.id);
  assert.deepEqual([stateOf(s, made.id), stateOf(s, replay.id), held()], ["released", "quarantined", 1]);
  await release(replay.id);
  assert.deepEqual([stateOf(s, made.id), stateOf(s, replay.id), held()], ["released", "released", 0]);
  assert.deepEqual([s.status.headless.resumes, s.status.headless.ends], [["fresh"], []]);
});

test("the engine's own resume of a session, held while its client was being reached, keeps the owner from releasing that session until the client has answered", async () => {
  // As two tests further on: the session a leader started for one task is the reviewer named for another task.
  const s = await setup(false, ["second"]);
  s.status.headless.declared = true;
  const grant = await s.grant({ reuse: [], total: 4 });
  const made = await s.ask("start-session", grant, "start");
  await s.apply({ kind: "grant", session: "sample:fresh", role: "reviewer" });
  s.runs.setReviewer("second", "sample:fresh");
  const other = await s.grant({ reuse: [], simultaneous: 2, total: 4 }, "second");
  const started = Promise.withResolvers<void>();
  const taken = Promise.withResolvers<void>();
  s.status.headless.resume = () => {
    started.resolve();
    return taken.promise;
  };
  const pending = s.workers.reviewerRound({ run: s.scope.run, task: "second", session: "sample:fresh", proposal: "p1" }, () => true);
  await started.promise;
  // The delegation the engine's resume went by is revoked: the resume is held, and the session's creation is another's.
  await s.workers.owner({ action: "revoke", grant: other, run: s.scope.run });
  const resume = s.db.prepare("SELECT id, state FROM team_worker_requests WHERE caller='engine'").get();
  assert.deepEqual([resume?.state, stateOf(s, made.id)], ["quarantined", "waiting"]);
  const release = (id: string) => s.workers.owner({ action: "resolve", run: s.scope.run, id });
  await assert.rejects(release(made.id));
  assert.equal(stateOf(s, made.id), "waiting");
  taken.resolve();
  assert.deepEqual(await pending, { outcome: "not-resumed", reason: "start-uncertain" });
  await release(made.id);
  assert.equal(stateOf(s, made.id), "released");
});

test("a session whose client is being told that it ended is not taken up by the engine until that client has answered", async () => {
  // The same two tasks: the leader ends the session it started, which another task names as its reviewer.
  const s = await setup(false, ["second"]);
  s.status.headless.declared = true;
  const grant = await s.grant({ reuse: [], total: 4 });
  const made = await s.ask("start-session", grant, "start");
  await s.apply({ kind: "grant", session: "sample:fresh", role: "reviewer" });
  s.runs.setReviewer("second", "sample:fresh");
  await s.grant({ reuse: [], simultaneous: 2, total: 4 }, "second");
  const round = () => s.workers.reviewerRound({ run: s.scope.run, task: "second", session: "sample:fresh", proposal: "p1" }, () => true);
  const telling = Promise.withResolvers<void>();
  const told = Promise.withResolvers<void>();
  s.status.headless.end = () => {
    telling.resolve();
    return told.promise;
  };
  const ending = s.ask("end-session", grant, "e1", { creation: made.id });
  await telling.promise;
  // Its place is given back already, and its client hasn't answered: the engine's round does nothing meanwhile.
  assert.equal(stateOf(s, made.id), "released");
  assert.deepEqual(await round(), { outcome: "changed" });
  assert.deepEqual([s.status.headless.resumes, s.noted("reviewer-round")], [[], []]);
  told.resolve();
  assert.equal((await ending).state, "released");
  // The conversation is still the owner's and still the other task's reviewer: taken up for that task as before.
  assert.deepEqual(await round(), { outcome: "resumed" });
  assert.deepEqual([s.status.headless.resumes, s.status.headless.ends], [["fresh"], ["fresh"]]);
});

test("the engine takes no reviewer's session up while another resume of that session is on its way or held as uncertain, whichever round or request began it", async () => {
  // Room for two at once, so that only the rule about the one session can hold a second resume back.
  const { s, round, rounds } = await reviewed();
  await s.grant({ simultaneous: 2, total: 6 });
  const started = Promise.withResolvers<void>();
  const taken = Promise.withResolvers<void>();
  s.status.headless.resume = () => {
    started.resolve();
    return taken.promise;
  };
  const pending = round("p1");
  await started.promise;
  // Another proposal's round for the same session meanwhile: nothing is done, and nothing is said yet.
  assert.deepEqual(await round("p2"), { outcome: "changed" });
  assert.deepEqual([s.status.headless.resumes, rounds()], [["old"], []]);

  // The engine stops with the first on its way: it is held for the owner, and the other round starts nothing.
  const later = s.make();
  await s.acting(later)({ action: "list" });
  s.status.headless.resume = async () => {};
  assert.deepEqual(await round("p2", () => true, later), { outcome: "not-resumed", reason: "start-uncertain" });
  taken.resolve();
  assert.deepEqual(await pending, { outcome: "not-resumed", reason: "start-uncertain" });
  assert.deepEqual(s.status.headless.resumes, ["old"]);
  assert.deepEqual((await s.acting(later)({ action: "list" })).limits, { simultaneous: 2, total: 6, open: 1, started: 1 });

  // The owner looked: the round that waited is taken up, once.
  const held = s.db.prepare("SELECT id FROM team_worker_requests WHERE caller='engine' AND state='quarantined'").get();
  assert.ok(held);
  await later.owner({ action: "resolve", run: s.scope.run, id: String(held.id) });
  assert.deepEqual(await round("p2", () => true, later), { outcome: "resumed" });
  assert.deepEqual(s.status.headless.resumes, ["old", "old"]);
  assert.deepEqual(
    rounds().filter(([proposal]) => proposal === "p2"),
    [
      ["p2", "not-resumed", "start-uncertain"],
      ["p2", "resumed", null],
    ],
  );
});

test("a leader's request and the engine's own never reach the same session's client at once, under whichever delegation each was asked", async () => {
  // The headless session a leader started for one task is the reviewer the owner named for another task of the run.
  const s = await setup(false, ["second"]);
  s.status.headless.declared = true;
  const grant = await s.grant({ reuse: [], total: 4 });
  const made = await s.ask("start-session", grant, "start");
  assert.equal(made.state, "waiting");
  await s.apply({ kind: "grant", session: "sample:fresh", role: "reviewer" });
  s.runs.setReviewer("second", "sample:fresh");
  await s.grant({ reuse: [], simultaneous: 2, total: 4 }, "second");
  assert.equal(stateOf(s, made.id), "waiting");
  const round = (proposal: string) => s.workers.reviewerRound({ run: s.scope.run, task: "second", session: "sample:fresh", proposal }, () => true);

  // The engine's resume is on its way: the leader's own request for that session, and its end, wait for it.
  const started = Promise.withResolvers<void>();
  const taken = Promise.withResolvers<void>();
  s.status.headless.resume = () => {
    started.resolve();
    return taken.promise;
  };
  const pending = round("p1");
  await started.promise;
  assert.equal((await s.ask("resume-session", grant, "r1", { creation: made.id })).code, "session-resuming");
  assert.equal((await s.ask("end-session", grant, "e1", { creation: made.id })).code, "session-resuming");
  taken.resolve();
  assert.deepEqual(await pending, { outcome: "resumed" });
  assert.deepEqual([s.status.headless.resumes, s.status.headless.ends, stateOf(s, made.id)], [["fresh"], [], "waiting"]);

  // The leader's resume is on its way: the engine's round for the same session does nothing meanwhile.
  const begun = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  s.status.headless.resume = () => {
    begun.resolve();
    return answered.promise;
  };
  const asked = s.ask("resume-session", grant, "r2", { creation: made.id });
  await begun.promise;
  assert.deepEqual(await round("p2"), { outcome: "changed" });
  answered.resolve();
  assert.equal((await asked).state, "resumed");
  assert.deepEqual(s.status.headless.resumes, ["fresh", "fresh"]);
});

test("a headless session is resumed and ended only in its own run and workstream, by that run's leader under that run's delegation", async () => {
  const s = await setup();
  s.status.headless.declared = true;
  const grant = await s.grant({ reuse: [], total: 4 });
  const mine = await s.ask("start-session", grant, "mine");
  assert.equal(mine.state, "waiting");

  // A second workstream with its own leader, run, task and delegation, and a headless session started there.
  s.db.prepare("INSERT INTO workstreams(id,project,name,position,state,revision,created_at,updated_at) VALUES('two',?,'Two',1,'active',0,1,1)").run(project);
  s.ws.create([{ id: "other", title: "synthetic", objective: "other", acceptance: ["works"], project }]);
  await s.apply({ kind: "delegate", task: "other", scope: "two" });
  const { designation } = (await s.apply({ kind: "grant", scope: "two", session: "sample:old", role: "leader-2" })) as unknown as { designation: string };
  const epoch = s.runs.execution(project).targets.find((t) => t.scope === "two")!.epoch;
  const run = s.runs.start(project, { leader: designation, goal: "Other", scope: "two", epoch }).id;
  const revision = s.ws.task("other")!.revision;
  s.runs.recordTask(run, { task: "other", key: "other", revision });
  const theirs = { run, task: "other", designation, revision };
  const shown = (await s.workers.owner({ action: "view", run })).tasks.find((t) => t.task === "other");
  assert.ok(shown);
  const view = await s.workers.owner({
    ...theirs,
    action: "grant",
    binding: shown.binding,
    replace: shown.agent,
    reuse: [],
    choices: [await s.choice()],
    minutes: 10,
    simultaneous: 1,
    total: 4,
  });
  const foreign = view.grants.find((g) => g.task === "other")!.id;
  const old = () => s.caller("old");
  const to = (action: SessionCommand["action"], request: string, named: Record<string, unknown>, person: AgentCaller) =>
    sessionCall(s.workers, person, sessionCommand.parse({ action, request, ...named })) as Promise<{ ok: boolean; code?: string; state?: string; id?: string }>;
  s.status.open = async () => "theirs";
  const started = await to("start-session", "theirs", { ...theirs, grant: foreign, provider: "sample", model: "permitted" }, old());
  assert.equal(started.state, "waiting", JSON.stringify(started));

  // The first run's leader, in every way it could name the other run's session: its own run and grant with their
  // creation, their grant with its own task, and their run and task outright. And the other leader with the first's.
  for (const action of ["resume-session", "end-session"] as const) {
    const crossed = [
      await to(action, `a-${action}`, { ...s.scope, grant, creation: started.id }, s.caller()),
      await to(action, `b-${action}`, { ...s.scope, grant: foreign, creation: started.id }, s.caller()),
      await to(action, `c-${action}`, { ...theirs, grant: foreign, creation: started.id }, s.caller()),
      await to(action, `d-${action}`, { ...theirs, grant: foreign, creation: mine.id }, old()),
      await to(action, `e-${action}`, { ...s.scope, grant, creation: mine.id }, old()),
    ];
    assert.deepEqual(
      crossed.map((a) => a.ok),
      [false, false, false, false, false],
      action,
    );
  }
  assert.deepEqual([s.status.headless.resumes, s.status.headless.ends], [[], []]);
  assert.deepEqual([stateOf(s, mine.id), stateOf(s, String(started.id))], ["waiting", "waiting"]);
  // Each in its own run: taken up, and ended.
  assert.equal((await to("resume-session", "own", { ...theirs, grant: foreign, creation: started.id }, old())).state, "resumed");
  assert.equal((await to("end-session", "own-end", { ...s.scope, grant, creation: mine.id }, s.caller())).state, "released");
  assert.deepEqual([s.status.headless.resumes, s.status.headless.ends], [["theirs"], ["fresh"]]);
});

/**
 * A run whose task names a reviewer the owner chose, in a session that is one of the first provider's headless ones
 * and whose process has exited. `round`: the engine's own request to take it up again for a proposal's round.
 */
async function reviewed() {
  const s = await setup();
  s.status.headless.declared = true;
  s.status.headless.kept.add("old");
  await s.apply({ kind: "grant", session: "sample:old", role: "reviewer" });
  s.runs.setReviewer(s.scope.task, "sample:old");
  const at = (proposal: string) => ({ run: s.scope.run, task: s.scope.task, session: "sample:old", proposal });
  const round = (proposal = "p1", still = () => true, to = s.workers) => to.reviewerRound(at(proposal), still);
  const rounds = () => s.noted("reviewer-round").map((e) => [e.proposal, e.outcome, e.reason ?? null]);
  return { s, round, rounds };
}

test("with no delegation for the task the engine takes no reviewer's session up, and records nothing", async () => {
  const { s, round, rounds } = await reviewed();
  assert.deepEqual(await round(), { outcome: "off" });
  // A delegation for another task of the run is none for this one.
  assert.deepEqual([rounds(), s.status.headless.resumes, s.db.prepare("SELECT count(*) n FROM team_worker_requests").get()?.n], [[], [], 0]);
});

test("the engine takes a named reviewer's headless session up again under the task's delegation: once for a round, counted as a start, and it names nobody", async () => {
  const { s, round, rounds } = await reviewed();
  const stop = s.claims.reviewerStop("sample:old", s.scope.task);
  const grant = await s.grant();
  assert.deepEqual(await round(), { outcome: "resumed" });
  assert.deepEqual(s.status.headless.resumes, ["old"]);
  const [receipt] = s.db.prepare("SELECT id, caller, action, state, session, permission, transport FROM team_worker_requests").all();
  assert.deepEqual(
    [receipt.caller, receipt.action, receipt.state, receipt.session, receipt.permission],
    ["engine", "create", "released", null, grant],
    JSON.stringify(receipt),
  );
  assert.deepEqual(s.noted("reviewer-round"), [
    { actor: "engine", task: s.scope.task, proposal: "p1", session: "sample:old", outcome: "resumed", request: receipt.id },
  ]);
  // The owner's page lists it as what it was: the engine's resume of that session, no creation and nobody's worker.
  const [shown] = (await s.view()).requests;
  assert.deepEqual([shown.action, shown.state, shown.resumes, shown.by], ["create", "released", "sample:old", "engine"]);
  const list = await s.act({ action: "list" });
  assert.deepEqual([list.limits, list.creations, list.workers], [{ simultaneous: 1, total: 2, open: 0, started: 1 }, [], ["sample:existing"]]);
  // It named nobody and put nobody on the author's side: the reviewer is as separate from the task as it was, and
  // still the one the task names. Nothing was created, and no turn was counted.
  assert.equal(s.claims.reviewerStop("sample:old", s.scope.task), stop);
  assert.equal(s.runs.tasks(s.scope.run)[0].reviewer, "sample:old");
  assert.deepEqual([s.status.launches, s.status.headless.opens, s.runs.run(s.scope.run)?.turnsUsed], [0, 0, 0]);
  assert.notEqual(s.db.prepare("SELECT revoked FROM team_worker_grants WHERE id=?").get(grant), undefined);
  assert.equal(s.db.prepare("SELECT revoked FROM team_worker_grants WHERE id=?").get(grant)?.revoked, null);

  // One resume for a round, however often it is asked: the second answer says why not, and is written down once.
  assert.deepEqual(await round(), { outcome: "not-resumed", reason: "already-resumed" });
  assert.deepEqual(await round(), { outcome: "not-resumed", reason: "already-resumed" });
  assert.deepEqual(
    [rounds(), s.status.headless.resumes.length],
    [
      [
        ["p1", "resumed", null],
        ["p1", "not-resumed", "already-resumed"],
      ],
      1,
    ],
  );
  // The next round is another proposal: taken up again, and then the delegation's total is used up.
  assert.deepEqual(await round("p2"), { outcome: "resumed" });
  assert.deepEqual(await round("p3"), { outcome: "not-resumed", reason: "worker-limit" });
  assert.deepEqual([s.status.headless.resumes, (await s.act({ action: "list" })).limits?.started], [["old", "old"], 2]);
});

test("a reviewer's session is not taken up, and the reason is recorded, when it is gone, its adapter has no headless sessions, the delegation ended or its bounds are reached", async () => {
  const cases: Array<[string, (s: Awaited<ReturnType<typeof setup>>, grant: string) => Promise<void> | void]> = [
    ["gone", (s) => void s.status.headless.kept.delete("old")],
    ["no-capability", (s) => void (s.status.headless.declared = false)],
    ["grant-ended", (s, grant) => s.workers.owner({ action: "revoke", grant, run: s.scope.run }).then(() => {})],
    ["grant-ended", (s) => void (s.status.now += 11 * 60_000)],
    // The owner named another reviewer: storage ended the task's delegation with that.
    ["grant-ended", (s) => void s.runs.setReviewer(s.scope.task, "sample:existing")],
    ["resource-limit", (s) => void (s.status.capacity = false)],
    ["choice-unavailable", (s) => void (s.status.billing = false)],
    ["run-not-ready", (s) => void s.runs.pauseAll()],
    [
      "worker-limit",
      async (s, grant) => {
        // A worker the leader created holds the one place there is at once.
        assert.equal((await s.start(grant)).state, "waiting");
      },
    ],
  ];
  for (const [reason, change] of cases) {
    const { s, round, rounds } = await reviewed();
    const grant = await s.grant({ reuse: [] });
    await change(s, grant);
    const launches = s.status.launches;
    assert.deepEqual(await round(), { outcome: "not-resumed", reason }, reason);
    assert.deepEqual(await round(), { outcome: "not-resumed", reason }, reason);
    // Written once, nothing launched, and no receipt: a later pass may find it otherwise.
    assert.deepEqual([rounds(), s.status.headless.resumes, s.status.launches], [[["p1", "not-resumed", reason]], [], launches], reason);
    assert.equal(s.db.prepare("SELECT count(*) n FROM team_worker_requests WHERE caller='engine'").get()?.n, 0, reason);
    s.db.close();
  }

  // What the asker read is no longer so, or the session is there: nothing is done and nothing is said.
  const { s, round, rounds } = await reviewed();
  await s.grant();
  assert.deepEqual(await round("p1", () => false), { outcome: "changed" });
  s.status.unavailable = false;
  assert.deepEqual(await round(), { outcome: "changed" });
  assert.deepEqual([rounds(), s.status.headless.resumes], [[], []]);
  // A reason that passed is no bar: its client has the conversation again.
  s.status.unavailable = true;
  s.status.headless.kept.delete("old");
  assert.deepEqual(await round(), { outcome: "not-resumed", reason: "gone" });
  s.status.headless.kept.add("old");
  assert.deepEqual(await round(), { outcome: "resumed" });
  assert.deepEqual(rounds(), [
    ["p1", "not-resumed", "gone"],
    ["p1", "resumed", null],
  ]);
});

test("after a restart the engine takes no reviewer's session up from a timer: only once the leader's call had the delegation compared, and never a second time for a resume that was under way", async () => {
  const { s, round, rounds } = await reviewed();
  const grant = await s.grant({ total: 4 });
  const reads = s.status.reads;
  const again = s.make();
  // The grant stands in the ledger and the engine holds nothing for it. Nothing is compared for the engine's own pass.
  assert.deepEqual(await round("p1", () => true, again), { outcome: "not-resumed", reason: "grant-inactive" });
  assert.deepEqual([s.status.reads, s.status.headless.resumes], [reads, []]);
  assert.equal((await s.acting(again)({ action: "list" })).grant, grant);
  assert.equal(s.status.reads, reads + 1);
  assert.deepEqual(await round("p1", () => true, again), { outcome: "resumed" });

  // The engine stops while the client is being reached for the next round.
  const started = Promise.withResolvers<void>();
  const taken = Promise.withResolvers<void>();
  s.status.headless.resume = () => {
    started.resolve();
    return taken.promise;
  };
  const pending = round("p2", () => true, again);
  await started.promise;
  // Asked again meanwhile by the same engine: one is under way, and nothing more is done.
  assert.deepEqual(await round("p2", () => true, again), { outcome: "changed" });
  const later = s.make();
  await s.acting(later)({ action: "list" });
  assert.deepEqual(await round("p2", () => true, later), { outcome: "not-resumed", reason: "start-uncertain" });
  taken.resolve();
  assert.deepEqual(await pending, { outcome: "not-resumed", reason: "start-uncertain" });
  assert.deepEqual(s.status.headless.resumes, ["old", "old"]);
  // It holds a place until the owner has looked, and the owner's release makes it no resume.
  const held = s.db.prepare("SELECT id, state FROM team_worker_requests WHERE caller='engine' AND state='quarantined'").get();
  assert.ok(held);
  assert.deepEqual((await s.acting(later)({ action: "list" })).limits, { simultaneous: 1, total: 4, open: 1, started: 2 });
  await later.owner({ action: "resolve", run: s.scope.run, id: String(held.id) });
  assert.deepEqual(await round("p2", () => true, later), { outcome: "not-resumed", reason: "start-uncertain" });
  assert.deepEqual([s.status.headless.resumes.length, rounds().filter(([proposal]) => proposal === "p2")], [2, [["p2", "not-resumed", "start-uncertain"]]]);
});

test("a resume its client refused before it was reached starts nothing and is asked for again a few times, then no more", async () => {
  const { s, round, rounds } = await reviewed();
  await s.grant();
  let refuse = true;
  s.status.headless.resume = async () => {
    if (refuse) throw new LaunchRefusal("not now");
  };
  // Refused before the client was reached: nothing started, nothing counted, no place held.
  assert.deepEqual(await round(), { outcome: "not-resumed", reason: "start-refused" });
  assert.deepEqual((await s.act({ action: "list" })).limits, { simultaneous: 1, total: 2, open: 0, started: 0 });
  refuse = false;
  assert.deepEqual(await round(), { outcome: "resumed" });
  assert.deepEqual(rounds(), [
    ["p1", "not-resumed", "start-refused"],
    ["p1", "resumed", null],
  ]);

  // Refused every time: asked three times for the round, and then not again.
  refuse = true;
  const before = s.status.headless.resumes.length;
  for (let i = 0; i < 5; i++) assert.deepEqual(await round("p2"), { outcome: "not-resumed", reason: "start-refused" });
  assert.equal(s.status.headless.resumes.length, before + 3);
  assert.deepEqual((await s.act({ action: "list" })).limits, { simultaneous: 1, total: 2, open: 0, started: 1 });
});

// ---- A delegation the owner let go on with the leader the run's own policy names (docs/team-workers.md, "When the leader changes") ----

type Workers = Awaited<ReturnType<typeof setup>>;
/** The owner's policy for the run, as far as storage reads it: what lets the engine name the leader's successor. */
function allow(s: Workers) {
  s.db
    .prepare("INSERT INTO team_autonomy(run, revision, written_at, until, grace_ms, acts_max) VALUES (?, 1, ?, ?, 60000, 20)")
    .run(s.scope.run, s.status.now, s.status.now + 10 * 3_600_000);
}

/**
 * The run handed to another session as the engine's failover hands a workstream's run on (TeamAutonomy.failover, which
 * test/team/delegation-succession.test.ts runs whole): the same steps in the same transaction. Answers the new designation.
 */
async function handOn(s: Workers, to = "next", workers = s.workers) {
  const { run } = s.scope;
  const { leader: led, leaderSession: from } = s.runs.run(run)!;
  let next = "";
  await s.claims.succeed(
    { project, scope: "one", session: `sample:${to}`, role: "leader-2" },
    { replaces: led!, endOpen: true },
    { id: run },
    {
      policy: 1,
      reason: "The leader is gone.",
      still: () => workers.passing(run, 1),
      made: (designation) => {
        s.db.prepare("INSERT INTO team_autonomy_standbys(designation, run, made_at) VALUES (?, ?, ?)").run(designation, run, s.status.now);
        const detail = JSON.stringify({ from, to: `sample:${to}`, fromDesignation: led, toDesignation: designation });
        s.db
          .prepare("INSERT INTO team_autonomy_acts(run, revision, kind, detail, reason, at) VALUES (?, 1, 'failover', ?, 'The leader is gone.', ?)")
          .run(run, detail, s.status.now);
        workers.passed(run, designation);
        next = designation;
      },
    },
  );
  return next;
}
/** The calls of the session that leads the run now, to one engine. */
const leading =
  (s: Workers, designation: string, who = "next", workers = s.workers) =>
  (input: Parameters<Workers["act"]>[0]) =>
    s.acting(workers)({ designation, ...input }, s.caller(who));
const kept = (s: Workers, grant: string) => ({ ...s.db.prepare("SELECT * FROM team_worker_grants WHERE id=?").get(grant) }) as Record<string, unknown>;
const held = (s: Workers, id: string) => String(s.db.prepare("SELECT state FROM team_worker_requests WHERE id=?").get(id)?.state);

test("a delegation the owner ticked goes on with the successor the run's own policy names: the same one, compared again at its first call, with its end, its counts and the worker that waits", async () => {
  const s = await setup();
  allow(s);
  const grant = await s.grant({ continues: true, simultaneous: 2, total: 2 });
  assert.equal((await s.view()).grants[0].continues, true);
  const first = await s.start(grant);
  assert.equal(first.state, "waiting");
  const before = kept(s, grant);
  const reads = s.status.reads;

  const next = await handOn(s);
  // Nothing of it changed but whose it is, and the scope it is bound to, which names the leader.
  const after = kept(s, grant);
  assert.deepEqual({ ...after, leader: before.leader, binding: before.binding }, before);
  assert.deepEqual([after.leader, after.revoked, after.passing], [next, null, null]);
  assert.notEqual(after.binding, before.binding);
  assert.deepEqual(s.noted("worker-grant-passed"), [{ actor: "engine", grant, task: "write", from: s.scope.designation, to: next }]);
  assert.equal(held(s, first.id), "waiting");
  // Handing it on asked no client and started nothing: the engine holds nothing for it until its new leader asks.
  assert.deepEqual([s.status.reads, s.status.launches, (await s.view()).grants[0].active], [reads, 1, false]);

  const act = leading(s, next);
  const list = await act({ action: "list" });
  assert.deepEqual(
    [list.grant, list.expires, list.limits, list.workers, list.choices],
    [grant, before.expires, { simultaneous: 2, total: 2, open: 1, started: 1 }, ["sample:existing", "sample:fresh"], [{ ...PERMITTED, available: true }]],
  );
  assert.deepEqual([s.status.reads, s.noted("worker-grant-resumed").length], [reads + 1, 1], "compared with what the owner reviewed, once");

  // The former leader is back: refused under its own designation, and under the one that leads now.
  for (const designation of [s.scope.designation, next]) {
    assert.equal((await leading(s, designation, "leader")({ action: "list" })).ok, false);
    assert.equal((await leading(s, designation, "leader")({ action: "create", grant, provider: "sample", model: "permitted" })).ok, false);
  }
  assert.equal(s.status.launches, 1);

  // The successor starts what was left to start: one, and no third. And it takes the worker the former leader started.
  s.status.open = async () => "second";
  assert.equal((await act({ action: "create", grant, provider: "sample", model: "permitted" })).state, "waiting");
  assert.equal((await act({ action: "create", grant, provider: "sample", model: "permitted" })).code, "worker-limit");
  assert.equal(s.status.launches, 2);
  assert.equal((await act({ action: "assign", grant, worker: "sample:fresh" })).state, "assigned");
  assert.equal(s.db.prepare("SELECT session FROM work_offers WHERE task='write' AND state IN ('held','pending')").get()?.session, "sample:fresh");
});

test("the delegation ends with its leader, as before, where the owner didn't tick it, and where anybody but the run's own policy names the next one", async () => {
  const byCoordinator = async (s: Workers) => {
    await s.claims.grantUnder(
      { project, scope: "one", session: "sample:next", role: "leader-2", epoch: s.runs.execution(project).targets.find((t) => t.scope === "one")!.epoch },
      { identity: s.status.identity, ends: [s.scope.designation], endOpen: true },
      { policy: 1, reason: "The coordinator named it.", coordination: "request", still: () => {}, made: () => {} },
    );
  };
  const cases: Array<[string, boolean, (s: Workers) => Promise<unknown>]> = [
    ["the policy, and no tick", false, (s) => handOn(s)],
    ["the owner", true, (s) => s.apply({ kind: "grant", session: "sample:next", role: "leader-2" })],
    ["the coordinator", true, byCoordinator],
    ["the owner removed the leader", true, (s) => s.apply({ kind: "remove", designation: s.scope.designation })],
  ];
  for (const [what, ticked, change] of cases) {
    const s = await setup();
    allow(s);
    const grant = await s.grant(ticked ? { continues: true } : {});
    const first = await s.start(grant);
    await change(s);
    assert.deepEqual([kept(s, grant).revoked !== null, kept(s, grant).passing, kept(s, grant).leader], [true, null, s.scope.designation], what);
    assert.equal(held(s, first.id), "quarantined", what);
    assert.deepEqual([(await s.view()).grants, s.noted("worker-grant-passed")], [[], []], what);
    const now = s.runs.run(s.scope.run)!.leader;
    if (now) assert.equal((await leading(s, now)({ action: "list" })).mode, "owner", what);
  }
});

test("a delegation that couldn't be used at the moment the run is handed on ends there: it ran out, the run has no turn left, or a worker it started is to lead", async () => {
  const cases: Array<[string, string, (s: Workers) => unknown]> = [
    ["it ran out", "next", (s) => void (s.status.now += 11 * 60_000)],
    ["no turn left", "next", (s) => void s.db.prepare("UPDATE team_runs SET turns_used=turn_limit WHERE id=?").run(s.scope.run)],
    ["its own worker", "fresh", () => {}],
  ];
  for (const [what, to, change] of cases) {
    const s = await setup();
    allow(s);
    const grant = await s.grant({ continues: true });
    const first = await s.start(grant);
    await change(s);
    const next = await handOn(s, to);
    const row = kept(s, grant);
    assert.deepEqual([row.revoked !== null, row.passing], [true, null], what);
    assert.equal(held(s, first.id), "quarantined", what);
    s.db.prepare("UPDATE team_runs SET turn_limit=turn_limit+10 WHERE id=?").run(s.scope.run);
    const list = await leading(s, next, to)({ action: "list" });
    assert.ok(!list.grant, `${what}: ${JSON.stringify(list)}`);
    assert.equal((await leading(s, next, to)({ action: "create", grant, provider: "sample", model: "permitted" })).ok, false, what);
    assert.equal(s.status.launches, 1, what);
  }
});

test("storage hands no delegation on but as the engine's own failover does, and nobody changes the owner's tick", async () => {
  const s = await setup();
  allow(s);
  const [grant] = [await s.grant({ continues: true })];
  const set = (sql: string) => () => s.db.prepare(`UPDATE team_worker_grants SET ${sql} WHERE id=?`).run(grant);
  assert.throws(set("continues=0"), /delegation/);
  assert.throws(set("leader='another'"), /delegation/);
  assert.throws(set("binding='another'"), /delegation/);
  assert.throws(set("passing=2"), /delegation/, "no such policy");
  assert.throws(
    () =>
      s.db
        .prepare(`INSERT INTO team_worker_grants(id,run,task,revision,leader,binding,reuse,choices,simultaneous,total,created,expires,continues,passing)
        VALUES ('made','r','t',1,'d','b','[]','[]',1,1,1,2,1,1)`)
        .run(),
    /delegation/,
  );
  // Marked as the policy that stands allows: still nobody's but its leader's without the act that names the next one.
  set("passing=1")();
  assert.throws(set("leader='another', binding='another', passing=NULL"), /delegation/);
  // The mark is taken back, or the delegation ends: neither needs an act.
  set("passing=NULL")();
  s.db.prepare("UPDATE team_autonomy SET withdrawn_at=? WHERE run=?").run(s.status.now, s.scope.run);
  assert.throws(set("passing=1"), /delegation/, "the policy was withdrawn");

  // Without the tick it can't be marked at all.
  const other = await setup();
  allow(other);
  const plain = await other.grant();
  assert.throws(() => other.db.prepare("UPDATE team_worker_grants SET passing=1 WHERE id=?").run(plain), /constraint|delegation/i);
  assert.throws(() => other.db.prepare("UPDATE team_worker_grants SET continues=1 WHERE id=?").run(plain), /delegation/);
});

test("a handing on that is refused in its last step leaves the delegation with the leader it was given to, as usable as it was", async () => {
  const s = await setup();
  allow(s);
  const grant = await s.grant({ continues: true });
  const before = kept(s, grant);
  const real = s.workers.passed.bind(s.workers);
  s.workers.passed = (run, designation) => {
    real(run, designation);
    throw new Error("the last step");
  };
  await assert.rejects(handOn(s), /the last step/);
  assert.deepEqual([kept(s, grant), s.runs.run(s.scope.run)!.leader, s.noted("worker-grant-passed")], [before, s.scope.designation, []]);
  assert.equal((await s.start(grant)).state, "waiting");
});

test("a start the former leader had on its way when the run was handed on is held for the owner and keeps its place against the successor", async () => {
  const s = await setup();
  allow(s);
  const grant = await s.grant({ continues: true, total: 2 });
  let next = "";
  s.status.open = async () => {
    next = await handOn(s);
    return "fresh";
  };
  const answer = await s.start(grant);
  assert.deepEqual([answer.state, held(s, answer.id)], ["quarantined", "quarantined"]);
  const act = leading(s, next);
  assert.deepEqual((await act({ action: "list" })).limits, { simultaneous: 1, total: 2, open: 1, started: 1 });
  assert.equal((await act({ action: "create", grant, provider: "sample", model: "permitted" })).code, "worker-limit");
  assert.equal(s.status.launches, 1);
});

test("a restart between the handing on and the successor's first call changes nothing of it: its choices are compared then, and one that changed meanwhile is retired", async () => {
  for (const changed of [false, true]) {
    const s = await setup();
    allow(s);
    const grant = await s.grant({ continues: true });
    const next = await handOn(s);
    const again = s.make();
    if (changed) s.status.installation = "build-2";
    const act = leading(s, next, "next", again);
    const list = await act({ action: "list" });
    assert.deepEqual([list.grant, list.choices?.[0].available], [grant, !changed]);
    const made = await act({ action: "create", grant, provider: "sample", model: "permitted" });
    assert.deepEqual([made.state, made.code, s.status.launches], changed ? [undefined, "choice-unavailable", 0] : ["waiting", undefined, 1]);
    assert.equal((await leading(s, s.scope.designation, "leader", again)({ action: "list" })).ok, false);
  }
});

test("a comparison the former leader's call began holds nothing for the successor: its own first call has the choices compared again", async () => {
  const s = await setup();
  allow(s);
  const grant = await s.grant({ continues: true });
  const again = s.make();
  let next = "";
  s.status.during.models = async () => {
    s.status.during.models = undefined;
    next = await handOn(s, "next", again);
  };
  assert.equal((await s.acting(again)({ action: "list" })).ok, false, "it leads no more by the time its client answers");
  const reads = s.status.reads;
  assert.equal(s.noted("worker-grant-resumed").length, 0);
  const list = await leading(s, next, "next", again)({ action: "list" });
  assert.deepEqual([list.grant, s.status.reads, s.noted("worker-grant-resumed").length], [grant, reads + 1, 1]);
});

test("going back to before the delegation was handed on, or to after it, leaves it live for nobody", async (t) => {
  for (const taken of ["before", "after"] as const) {
    const dir = tempDir(t, "ac-worker-passed-");
    const ledger = join(dir, LEDGER);
    const s = await setup(false, [], ledger);
    allow(s);
    const grant = await s.grant({ continues: true, total: 2 });
    const checkpoint = join(dir, "checkpoint.db");
    if (taken === "before") await copyLedger(ledger, checkpoint);
    const next = await handOn(s);
    if (taken === "after") await copyLedger(ledger, checkpoint);
    const first = await leading(s, next)({ action: "create", grant, provider: "sample", model: "permitted" });
    assert.equal(first.state, "waiting");
    s.db.close();

    const r = await goBack(dir, checkpoint);
    const row = kept(r, grant);
    assert.deepEqual([row.revoked !== null, row.passing, row.continues], [true, null, 1], taken);
    assert.equal(held(r, first.id), "quarantined", taken);
    for (const [designation, who] of [
      [s.scope.designation, "leader"],
      [next, "next"],
    ]) {
      const asked = await leading(r, designation, who)({ action: "create", grant, provider: "sample", model: "permitted" });
      assert.equal(asked.ok, false, `${taken}, ${who}`);
    }
    assert.equal(r.status.launches, 0, taken);
    r.db.close();
  }
});
