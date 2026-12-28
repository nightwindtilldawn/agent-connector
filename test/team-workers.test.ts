import "./team/homes.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { LaunchRefusal, NativeStarts } from "../src/native-start.ts";
import { TeamRuns } from "../src/team-runs.ts";
import { TeamWorkers } from "../src/team-workers.ts";
import { ownerCommand, type WorkerAction, type WorkerPolicy } from "../src/team-worker-api.ts";
import { workerTool } from "../src/team-worker-tools.ts";
import { WorkClaims, type AgentCaller } from "../src/working-claims.ts";
import { WorkingState } from "../src/working-state.ts";
import { engine, LEAD, WORKER, task } from "./team-engine.ts";
import { serveWorkbench, wb } from "./workbench-client.ts";

const project = "C:\\synthetic";
async function setup(named = false) {
  const db = openDb(":memory:");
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
    during: {} as { unavailable?: () => Promise<void>; list?: () => void; eligibility?: () => void; window?: () => void },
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
  claims.setSettings(project, { mode: "ask", team: "ask", offers: "designated" });
  db.prepare("INSERT INTO workstreams(id,project,name,position,state,revision,created_at,updated_at) VALUES('one',?,'One',0,'active',0,1,1)").run(project);
  const task = "write";
  ws.create([{ id: task, title: "synthetic", objective: "write", acceptance: ["works"], project }]);
  const apply = async (input: Record<string, unknown>) =>
    claims.applyScope(claims.previewScope({ project, scope: "one", ...input } as Parameters<WorkClaims["previewScope"]>[0]).token);
  await apply({ kind: "delegate", task });
  const { designation } = (await apply({ kind: "grant", session: "sample:leader", role: "leader-2" })) as unknown as { designation: string };
  runs.setExecution(project, "workstreams", 0);
  const epoch = runs.execution(project).targets.find((t) => t.scope === "one")!.epoch;
  const run = runs.start(project, { leader: designation, goal: "Test", scope: "one", epoch }).id;
  runs.recordTask(run, { task, key: task, revision: ws.task(task)!.revision, ...(named && { agent: "sample:old" }) });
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
        models: async () => ({ models: [{ id: "permitted", name: "Permitted" }], current: () => status.current }),
        review: async () => ({ rows: [], key: "owner-reviewed" }),
        ready: async (id, root) => status.adapter.ready?.(id, root) ?? true,
        untouched: (id, root) => status.adapter.untouched?.(id, root) ?? true,
        async open(root, _name, check, model, key) {
          assert.equal(root, project);
          assert.equal(model, "permitted");
          assert.equal(key, "owner-reviewed");
          check();
          if (!status.settings) throw new LaunchRefusal("settings changed");
          status.launches++;
          return status.open();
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
      adapters: () => [{ id: "sample", startup: "unknown" }],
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
  const caller = (id = "leader"): AgentCaller => ({
    principal: { kind: "agent-session", agent: "sample", sessionId: id, trust: "corroborated", workspace: project, evidence: [] },
    integration: "sample",
    request: "transport-" + ++sequence,
    current: () => status.access,
  });
  const scope = { run, task, designation, revision: ws.task(task)!.revision };
  const act = (input: Pick<WorkerAction, "action"> & Partial<WorkerAction>, person = caller()) =>
    workers.act(person, { ...scope, request: "request-" + sequence, ...input }) as Promise<{
      ok: boolean;
      state: string;
      id: string;
      code: string;
      workers?: string[];
      offer?: string;
    }>;
  const view = () => workers.owner({ action: "view", run });
  const grant = async (extra: Partial<WorkerPolicy> = {}) => {
    const token = starts.preview(project).token!;
    await starts.models(token, "sample");
    const { id: review } = await starts.review(token, "sample", "permitted");
    const t = (await view()).tasks[0];
    assert.ok(t);
    const policy: WorkerPolicy = {
      ...scope,
      binding: t.binding,
      action: "grant",
      replace: t.agent,
      reuse: ["sample:existing"],
      choices: [{ id: "sample", token, model: "permitted", review }],
      minutes: 10,
      simultaneous: 1,
      total: 2,
      ...extra,
    };
    return (await workers.owner(policy)).grants[0].id;
  };
  const start = (grant: string, extra: Partial<WorkerAction> = {}) => act({ action: "create", grant, provider: "sample", model: "permitted", ...extra });
  return { db, ws, runs, claims, make, status, workers, caller, act, grant, start, view, scope, apply, integrations };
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
